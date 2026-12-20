import { ChildProcess, execFile, spawn } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { observeTour, parseTour, TourStage } from "./tour";

// Shapes produced by `adhuc run` (observation standard v1). The extension only
// knows shapes, never individual observers.
interface Report {
  version: number;
  engine: string;
  root: string;
  fileCount: number;
  scope: { mode: "git" | "walk"; truncated?: boolean };
  files: { path: string; size: number }[];
  dirs: { user?: string; project: string };
  observers: ObserverResult[];
  pending?: { id: string; path: string }[]; // the project's own observers, found but not run
  syntax?: unknown; // the structure index; read by the webview only
}

interface ObserverResult {
  id: string;
  source: "builtin" | "user" | "project";
  path?: string;
  title: string;
  status: "ok" | "skipped" | "error";
  error?: string;
  observations: Observation[];
  held?: boolean;
  method?: string; // what produced the result (see methodOf); changes are compared only within one method
}

interface Item {
  label: string;
  value?: number;
  path?: string;
  line?: number;
  severity?: "info" | "warning" | "error";
}

type Observation = { kind: string; label?: string; items?: Item[] };

interface ViewState {
  type: "state";
  running: boolean;
  generation: number; // increases with every new report
  report?: Report;
  error?: string;
  project?: { permission: Permission | "undecided"; trusted: boolean };
  views: View[];
  viewsError?: string;
}

// A saved way of looking: the places a feature occurs, compared. Views are
// plain data in <project>/.adhuc/views.json, so they travel with the
// repository like observers do, and an AI agent can write them too.
interface View {
  title: string;
  compare: string; // a feature id of the webview's model ("call:ctx.beginPath", "o:<observer>/<list>#<key>")
}

const REFRESH_DELAY_MS = 800;
const DUST = "adhuc.starsOfTodayInThePast"; // how the user likes to look at the past

let context: vscode.ExtensionContext;
let panel: vscode.WebviewPanel | undefined;
let statusItem: vscode.StatusBarItem;
let diagnostics: vscode.DiagnosticCollection;
let state: ViewState = { type: "state", running: false, generation: 0, views: [] };
let running = false;
let rerun = false;
let timer: NodeJS.Timeout | undefined;
const OBSERVER_POLL_MS = 2000;
let observerSignature = "";

// Names, times and sizes of the observer files: changes when one is added,
// edited, or removed.
function observerFiles(): string {
  const root = workspaceRoot();
  const dirs = [userObserverDir(), ...(root ? [path.join(root, ".adhuc", "observers")] : [])];
  return dirs
    .map((dir) => {
      try {
        return fs
          .readdirSync(dir)
          .filter((n) => n.endsWith(".star"))
          .sort()
          .map((n) => {
            const st = fs.statSync(path.join(dir, n), { throwIfNoEntry: false });
            return `${n}:${st?.mtimeMs}:${st?.size}`;
          })
          .join(",");
      } catch {
        return "-";
      }
    })
    .join("|");
}

// Observers that went over the time or memory limit are not run again on
// every change until their file changes (or the user asks): one runaway
// observer must not take a CPU on each save.
const held = new Map<string, { key: string; result: ObserverResult }>();
const LIMIT_HIT = /timed out after|used more than \d+ MB/;

// ---- running a project's own observers ---------------------------------------
//
// Observers in <project>/.adhuc/observers come with the repository. Adhuc runs
// them only once the user has allowed that project; builtin and user
// observers always run. The answer is kept in VS Code's global state, which
// nothing in a repository can write, and it covers later additions and
// changes to that project's observers. VS Code's Restricted Mode keeps them
// off regardless. Workspace Trust alone is not the permission: trusting a
// parent folder trusts every repository later cloned under it.

type Permission = "allowed" | "denied";
const PERMISSIONS = "adhuc.projectPermissions";
const PROJECT_LENS = "__project__";
let askedThisSession = false;

function projectKey(root: string): string {
  let p = root;
  try {
    p = fs.realpathSync.native(root);
  } catch {
    // keep the path as given
  }
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function permission(root: string): Permission | undefined {
  return context.globalState.get<Record<string, Permission>>(PERMISSIONS, {})[projectKey(root)];
}

async function setPermission(root: string, p: Permission) {
  const all = { ...context.globalState.get<Record<string, Permission>>(PERMISSIONS, {}) };
  all[projectKey(root)] = p;
  await context.globalState.update(PERMISSIONS, all);
}

function projectAllowed(root: string): boolean {
  return vscode.workspace.isTrusted && permission(root) === "allowed";
}

async function allowProject() {
  const root = workspaceRoot();
  if (root) {
    await setPermission(root, "allowed");
    await refresh(true);
  }
}

async function disallowProject() {
  const root = workspaceRoot();
  if (root) {
    await setPermission(root, "denied");
    if (state.report?.observers.find((o) => o.id === watchRun?.observer)?.source === "project") {
      stopWatching();
    }
    await refresh(true);
    vscode.window.showInformationMessage("Adhuc: このプロジェクトに含まれる観測は実行しません（組み込みと自分の観測はそのまま使えます）。");
  }
}

// ---- what the user last looked at ----------------------------------------------
//
// The webview sends a summary of each report the user actually looked at (see
// snapshot() in media/model.js). The latest one is kept in VS Code's storage
// for this workspace: personal, never in the repository. A visit's baseline is
// the latest summary from before the visit began, so observing in the
// background never moves it, and closing the panel or VS Code does not lose it.
// A visit begins when the panel opens, when the user comes back to it after a
// pause (the webview says so), or when they mark the changes as seen.

type Snapshot = { v: number; at: number; [k: string]: unknown };
const SEEN_FILE = "seen.json";
const MAX_SEEN_BYTES = 32 * 1024 * 1024;
let latestSeen: Snapshot | null | undefined; // undefined: not read yet
let baseline: Snapshot | null = null;
let seenWrite: NodeJS.Timeout | undefined;

function seenPath(): string | undefined {
  return context.storageUri ? path.join(context.storageUri.fsPath, SEEN_FILE) : undefined;
}

function loadSeen(): Snapshot | null {
  if (latestSeen === undefined) {
    latestSeen = null;
    const file = seenPath();
    try {
      if (file && fs.statSync(file).size <= MAX_SEEN_BYTES) {
        const data = JSON.parse(fs.readFileSync(file, "utf8"));
        latestSeen = data && typeof data.v === "number" ? data : null;
      }
    } catch {
      // none yet, or unreadable: as if nothing was seen
    }
  }
  return latestSeen ?? null;
}

// The webview's model.js, for merging summaries the same way it builds them.
function modelLib(): { mergeSnapshot(prev: Snapshot | null, cur: Snapshot): Snapshot } {
  return require(path.join(context.extensionPath, "media", "model.js"));
}

function storeSeen(snap: Snapshot) {
  latestSeen = modelLib().mergeSnapshot(loadSeen(), snap);
  const file = seenPath();
  if (!file) {
    return;
  }
  if (seenWrite) {
    clearTimeout(seenWrite);
  }
  seenWrite = setTimeout(writeSeen, 1000);
}

// writeSeen keeps the last snapshot on disk: a moment after the user looked,
// and on the way out, so a look just before closing is not lost.
function writeSeen() {
  const file = seenPath();
  if (seenWrite) {
    clearTimeout(seenWrite);
  }
  seenWrite = undefined;
  if (!file || !latestSeen) {
    return;
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(latestSeen));
  } catch (e) {
    console.error("Adhuc: could not keep what was seen", e);
  }
}

function beginVisit() {
  baseline = loadSeen();
  panel?.webview.postMessage({ type: "baseline", baseline });
}

// methodOf names what produced an observer's result: the engine's version for
// builtins, the program's content for the rest.
function methodOf(ob: ObserverResult, engine: string): string {
  if (!ob.path) {
    return `builtin:${engine}`;
  }
  try {
    return "sha:" + sha256(fs.readFileSync(ob.path)).slice(0, 16);
  } catch {
    return "unknown";
  }
}

// Asked once, when a project with observers is first observed. Dismissing the
// question leaves it undecided (asked again next session); either answer is
// remembered, and can be changed from the panel or the command palette.
async function askPermission(pending: { id: string }[]) {
  askedThisSession = true;
  const names = pending.slice(0, 3).map((p) => p.id).join("、") + (pending.length > 3 ? " など" : "");
  const choice = await vscode.window.showInformationMessage(
    `Adhuc: このプロジェクトには観測プログラムが ${pending.length} 個含まれています（${names}）。実行を許可しますか？ 許可しなくても標準の観測は使えます。`,
    "許可する",
    "許可しない",
    "内容を見る",
  );
  if (choice === "許可する") {
    await allowProject();
  } else if (choice === "許可しない") {
    await disallowProject();
  } else if (choice === "内容を見る") {
    openPanel();
    panel?.webview.postMessage({ type: "show", lens: PROJECT_LENS });
  }
}

export function activate(ctx: vscode.ExtensionContext) {
  context = ctx;
  diagnostics = vscode.languages.createDiagnosticCollection("adhuc");
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  statusItem.command = "adhuc.open";
  statusItem.text = "$(eye) Adhuc";
  statusItem.show();

  // Code changes and observer changes both mean "observe again". The watcher
  // also sees files written by AI agents outside the editor.
  const workspaceWatcher = vscode.workspace.createFileSystemWatcher("**/*");
  const onChange = (uri: vscode.Uri) => {
    if (/[\\/]\.adhuc[\\/]views\.json$/.test(uri.fsPath)) {
      reloadViews(); // a saved view is data: no need to observe again
    } else if (!/[\\/](\.git|node_modules)[\\/]/.test(uri.fsPath)) {
      scheduleRefresh();
    }
  };
  workspaceWatcher.onDidChange(onChange);
  workspaceWatcher.onDidCreate(onChange);
  workspaceWatcher.onDidDelete(onChange);

  const userDir = userObserverDir();
  fs.mkdirSync(userDir, { recursive: true });
  const userWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(userDir), "*.star"));
  userWatcher.onDidChange(scheduleRefresh);
  userWatcher.onDidCreate(scheduleRefresh);
  userWatcher.onDidDelete(scheduleRefresh);

  // Observers are also checked on a timer. They are what AI agents write,
  // often into a .adhuc/observers folder that did not exist when watching
  // began, and file watchers do not report changes in such folders everywhere
  // (in CI on Linux, a new .adhuc/observers/x.star caused no event at all).
  // Saved views live in .adhuc too, and are checked the same way.
  observerSignature = observerFiles();
  let viewsSignature = viewsStamp();
  const poll = setInterval(() => {
    if (observerFiles() !== observerSignature) {
      scheduleRefresh();
    }
    if (viewsStamp() !== viewsSignature) {
      viewsSignature = viewsStamp();
      reloadViews();
    }
    if (panel && historyWatch && fileStamp(historyWatch) !== historyStamp) {
      loadHistory(); // a commit, a pull, another branch
    }
  }, OBSERVER_POLL_MS);
  ctx.subscriptions.push({ dispose: () => clearInterval(poll) });

  ctx.subscriptions.push(
    diagnostics,
    statusItem,
    workspaceWatcher,
    userWatcher,
    vscode.workspace.onDidSaveTextDocument(() => scheduleRefresh()),
    vscode.commands.registerCommand("adhuc.open", openPanel),
    vscode.commands.registerCommand("adhuc.refresh", () => refresh(true)),
    vscode.commands.registerCommand("adhuc.newObserver", newObserver),
    vscode.commands.registerCommand("adhuc.setupAgents", () => setupAgents(false)),
    vscode.commands.registerCommand("adhuc.allowProjectObservers", allowProject),
    vscode.commands.registerCommand("adhuc.disallowProjectObservers", disallowProject),
    vscode.commands.registerCommand("adhuc.tour", () => {
      if (panel) {
        panel.reveal();
        panel.webview.postMessage({ type: "startTour" });
      } else {
        tourAsked = true; // said once the webview is ready
        openPanel();
      }
    }),
    vscode.workspace.registerTextDocumentContentProvider(TOUR_SCHEME, { provideTextDocumentContent: tourFile }),
    vscode.workspace.registerTextDocumentContentProvider(PAST_SCHEME, { provideTextDocumentContent: pastFile }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => refresh(false)),
  );

  refresh(false);
  offerAgentUpdate();
  // Right after installation, show Adhuc once instead of waiting to be found.
  if (workspaceRoot() && !ctx.globalState.get("adhuc.welcomed")) {
    ctx.globalState.update("adhuc.welcomed", true);
    openPanel();
  }
  // For the integration test: the current state, the way in for what the
  // webview sends, and what it is sent about the past.
  return { snapshot: (): ViewState => state, receive: onMessage, seen: () => ({ baseline, latest: loadSeen(), file: seenPath() }), onTime: (f: (msg: TimeMessage) => void) => (timeListener = f) };
}

export function deactivate() {
  stopReadingPast();
  if (seenWrite) {
    writeSeen();
  }
}

function workspaceRoot(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

// Same convention as the engine: $ADHUC_HOME or ~/.adhuc.
function adhucHome(): string {
  return process.env.ADHUC_HOME || path.join(os.homedir(), ".adhuc");
}

function userObserverDir(): string {
  return path.join(adhucHome(), "observers");
}

const EXE = process.platform === "win32" ? "adhuc.exe" : "adhuc";

function enginePath(): string {
  // Only the user's own settings may name an executable: a value in a cloned
  // repository's .vscode/settings.json would otherwise run on folder open.
  // ("scope": "machine" in package.json says the same to VS Code.)
  const configured = vscode.workspace.getConfiguration("adhuc").inspect<string>("enginePath")?.globalValue;
  if (configured) {
    return configured;
  }
  return bundledEngine();
}

// A packaged extension carries the engine for every platform
// (bin/<platform>-<arch>/); a development build has only this machine's (bin/).
function bundledEngine(): string {
  const specific = path.join(context.extensionPath, "bin", `${process.platform}-${process.arch}`, EXE);
  if (!fs.existsSync(specific)) {
    return path.join(context.extensionPath, "bin", EXE);
  }
  if (process.platform !== "win32") {
    // Packaged on Windows, the binaries lose their executable bit.
    try {
      fs.accessSync(specific, fs.constants.X_OK);
    } catch {
      fs.chmodSync(specific, 0o755);
    }
  }
  return specific;
}

function engine(args: string[], exe = enginePath()): Promise<string> {
  return new Promise((resolve, reject) => {
    // The engine bounds its report (32 MB of results, 64 MB of structure, and the file list).
    execFile(exe, args, { maxBuffer: 160 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(stderr.trim() || err.message));
      } else {
        resolve(stdout);
      }
    });
  });
}

function scheduleRefresh() {
  if (timer) {
    clearTimeout(timer);
  }
  timer = setTimeout(() => refresh(false), REFRESH_DELAY_MS);
}

function holdKey(ob: ObserverResult): string {
  if (!ob.path) {
    return `builtin:${enginePath()}`;
  }
  try {
    const st = fs.statSync(ob.path);
    return `${ob.path}:${st.mtimeMs}:${st.size}`;
  } catch {
    return `${ob.path}:gone`;
  }
}

// One run at a time; changes during a run cause exactly one more run.
async function refresh(manual: boolean) {
  const root = workspaceRoot();
  if (!root) {
    return;
  }
  if (running) {
    rerun = true;
    return;
  }
  running = true;
  observerSignature = observerFiles();
  if (manual) {
    held.clear();
  }
  for (const [id, h] of held) {
    if (holdKey(h.result) !== h.key) {
      held.delete(id);
    }
  }
  setState({ ...state, running: true });
  try {
    // The structure index is only for the panel: without it, a run in the
    // background (for the status bar and the Problems panel) is lighter, and
    // the extension does not hold megabytes of structure nobody is looking at.
    const args = ["run", "--root", root, "--files"];
    if (panel) {
      args.push("--syntax");
    }
    const allowed = projectAllowed(root);
    if (allowed) {
      args.push("--project");
    }
    if (held.size) {
      args.push("--except", [...held.keys()].join(","));
    }
    const report = JSON.parse(await engine(args)) as Report;
    for (const ob of report.observers) {
      ob.method = methodOf(ob, report.engine);
    }
    for (const ob of report.observers) {
      if (ob.status === "error" && LIMIT_HIT.test(ob.error ?? "")) {
        held.set(ob.id, { key: holdKey(ob), result: ob });
      }
    }
    for (const h of held.values()) {
      if (!report.observers.some((o) => o.id === h.result.id)) {
        report.observers.push({ ...h.result, held: true });
      }
    }
    publishDiagnostics(report);
    const decided = permission(root);
    const views = readViews(root);
    setState({
      type: "state",
      running: false,
      report,
      generation: state.generation + 1,
      project: { permission: decided ?? "undecided", trusted: vscode.workspace.isTrusted },
      views: views.views,
      viewsError: views.error,
    });
    countUncommitted();
    if (report.pending?.length && !decided && vscode.workspace.isTrusted && !askedThisSession) {
      askPermission(report.pending);
    }
  } catch (e) {
    setState({ ...state, running: false, error: String((e as Error).message ?? e) });
  } finally {
    running = false;
    if (rerun) {
      rerun = false;
      scheduleRefresh();
    }
  }
}

function setState(next: ViewState) {
  state = next;
  updateStatus();
  post();
}

// The status bar says when the code has changed since the user last looked
// in Adhuc: an invitation to look again. Without the panel there is no
// structure, so files are compared by their sizes (an edit that keeps a
// file's size is not seen here; the panel compares functions).
function updateStatus() {
  const failed = state.report?.observers.filter((o) => o.status === "error").length ?? 0;
  const count = state.report?.observers.length ?? 0;
  const changed = state.report ? filesChangedSinceSeen(state.report) : 0;
  statusItem.text = state.running ? "$(sync~spin) Adhuc" : `$(eye) Adhuc${changed ? ` $(sparkle) ${changed}` : ""}${failed ? ` $(warning) ${failed}` : ""}`;
  statusItem.tooltip = state.error
    ? `Adhuc: ${state.error}`
    : [`Adhuc: ${count} 個の観測${failed ? `（${failed} 個がエラー）` : ""}`, changed ? `前回 Adhuc で確認したあと、${changed} 個のファイルが追加・削除・変更されました（ファイルの大きさで比べています）。開くと、変わった関数の星に輪が付いています。` : ""].filter(Boolean).join("\n");
}

function filesChangedSinceSeen(report: Report): number {
  const seen = loadSeen() as { files?: Record<string, number>; filesTruncated?: boolean } | null;
  if (!seen?.files || seen.filesTruncated || !report.files) {
    return 0;
  }
  const now = new Map(report.files.map((f) => [f.path, f.size]));
  let n = 0;
  for (const [p, size] of now) {
    if (seen.files[p] !== size) {
      n++;
    }
  }
  for (const p of Object.keys(seen.files)) {
    if (!now.has(p)) {
      n++;
    }
  }
  return n;
}

// The report (which can hold megabytes of structure) is sent to the webview
// once per observation; other changes (running, saved views) go without it.
let postedGeneration = -1;
function post() {
  if (!panel) {
    return;
  }
  // A report from a background run has no structure; the panel waits for
  // the run its opening started.
  if (state.report && state.report.syntax === undefined) {
    panel.webview.postMessage({ ...state, report: undefined, running: true });
  } else if (state.generation === postedGeneration && state.report) {
    panel.webview.postMessage({ ...state, report: undefined, same: true });
  } else {
    postedGeneration = state.generation;
    panel.webview.postMessage(state);
  }
}

// Items an observer marks warning or error become ordinary VS Code problems:
// the observer author gets editor integration without writing any. Plain data
// and "info" stay in Adhuc, so many observers do not flood the Problems panel.
function publishDiagnostics(report: Report) {
  const byFile = new Map<string, vscode.Diagnostic[]>();
  for (const ob of report.observers) {
    if (ob.held) {
      continue;
    }
    for (const o of ob.observations) {
      for (const it of o.kind === "items" ? (o.items ?? []) : []) {
        if (!it.path || (it.severity !== "warning" && it.severity !== "error")) {
          continue;
        }
        const line = (it.line ?? 1) - 1;
        const sev = it.severity === "error" ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning;
        const d = new vscode.Diagnostic(new vscode.Range(line, 0, line, Number.MAX_SAFE_INTEGER), it.label, sev);
        d.source = `Adhuc: ${ob.title}`;
        const file = path.join(report.root, it.path);
        byFile.set(file, [...(byFile.get(file) ?? []), d]);
      }
    }
  }
  diagnostics.clear();
  for (const [file, ds] of byFile) {
    diagnostics.set(vscode.Uri.file(file), ds);
  }
}

// Paths the engine put in the current report: it has checked that they are
// files observers may see. The webview is not trusted to decide.
function reportedPaths(report: Report): Set<string> {
  const paths = new Set(report.files.map((f) => f.path));
  for (const ob of report.observers) {
    for (const o of ob.observations) {
      for (const item of o.items ?? []) {
        if (item.path) {
          paths.add(item.path);
        }
      }
    }
  }
  return paths;
}

function openPanel() {
  if (panel) {
    panel.reveal();
    return;
  }
  const media = vscode.Uri.joinPath(context.extensionUri, "media");
  panel = vscode.window.createWebviewPanel("adhuc", "Adhuc", vscode.ViewColumn.Beside, {
    enableScripts: true,
    retainContextWhenHidden: true,
    localResourceRoots: [media],
  });
  const nonce = crypto.randomBytes(16).toString("base64");
  const asset = (name: string) => panel!.webview.asWebviewUri(vscode.Uri.joinPath(media, name));
  panel.webview.html = `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${panel.webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${asset("main.css")}">
<title>Adhuc</title>
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${asset("model.js")}"></script>
<script nonce="${nonce}" src="${asset("sim.js")}"></script>
<script nonce="${nonce}" src="${asset("map.js")}"></script>
<script nonce="${nonce}" src="${asset("past.js")}"></script>
<script nonce="${nonce}" src="${asset("trend.js")}"></script>
<script nonce="${nonce}" src="${asset("timeline.js")}"></script>
<script nonce="${nonce}" src="${asset("main.js")}"></script>
</body>
</html>`;
  panel.webview.onDidReceiveMessage(onMessage);
  panel.onDidDispose(() => {
    panel = undefined;
    stopReadingPast();
    // The structure is only for the panel; let it go until the panel opens again.
    if (state.report?.syntax !== undefined) {
      state = { ...state, report: { ...state.report, syntax: undefined } };
    }
  });
  beginVisit();
  if (!state.report || state.report.syntax === undefined) {
    refresh(false);
  }
}

async function onMessage(msg: { type: string; path?: string; line?: number; compare?: string; title?: string; snapshot?: unknown; stage?: number; request?: number; commit?: string; commits?: unknown; have?: unknown; observer?: string | null; want?: unknown; dust?: boolean }) {
  switch (msg.type) {
    case "ready":
      postedGeneration = -1;
      panel?.webview.postMessage({ type: "settings", dust: context.globalState.get(DUST, false) });
      post();
      panel?.webview.postMessage({ type: "baseline", baseline });
      if (tourAsked || firstTime()) {
        panel?.webview.postMessage({ type: "startTour" });
      }
      tourAsked = false;
      loadHistory();
      break;
    case "past":
      readPast(Number(msg.request), strings(msg.commits), strings(msg.have));
      break;
    case "observe":
      if (msg.want !== undefined) {
        wantPast(Number(msg.request), strings(msg.want));
      } else {
        observePast(Number(msg.request), msg.observer, strings(msg.commits));
      }
      break;
    case "setting":
      await context.globalState.update(DUST, !!msg.dust);
      break;
    case "openPast":
      if (msg.commit && commitTimes.has(msg.commit) && msg.path) {
        await showReadOnly(pastUri(msg.commit, msg.path), msg.line);
      }
      break;
    case "seen":
      if (msg.snapshot && typeof msg.snapshot === "object") {
        storeSeen(msg.snapshot as Snapshot);
        updateStatus();
      }
      break;
    case "visit":
    case "markSeen":
      beginVisit();
      break;
    case "tour":
      postTour();
      break;
    case "tourShown":
      // Shown once by itself; after that, only when asked for.
      await context.globalState.update("adhuc.tourSeen", true);
      break;
    case "openTourFile":
      if (typeof msg.stage === "number" && msg.path && tourStages()[msg.stage]?.files[msg.path] !== undefined) {
        await showReadOnly(vscode.Uri.from({ scheme: TOUR_SCHEME, path: `/${msg.stage + 1}/${msg.path}` }), msg.line);
      }
      break;
    case "refresh":
      refresh(true);
      break;
    case "newObserver":
      newObserver();
      break;
    case "allowProject":
      allowProject();
      break;
    case "disallowProject":
      disallowProject();
      break;
    case "manageTrust":
      vscode.commands.executeCommand("workbench.trust.manage");
      break;
    case "openFile": {
      const report = state.report;
      if (report && msg.path && reportedPaths(report).has(msg.path)) {
        const file = path.join(report.root, msg.path);
        const line = Math.max(0, (msg.line ?? 1) - 1);
        const doc = await vscode.workspace.openTextDocument(file);
        await vscode.window.showTextDocument(doc, {
          viewColumn: besideMap(),
          selection: new vscode.Range(line, 0, line, 0),
        });
      }
      break;
    }
    case "saveView":
    case "removeView": {
      const root = workspaceRoot();
      if (!root || typeof msg.compare !== "string") {
        break;
      }
      try {
        const current = readViews(root);
        if (current.error) {
          throw new Error(current.error);
        }
        const views = current.views.filter((v) => v.compare !== msg.compare);
        if (msg.type === "saveView") {
          views.push({ title: String(msg.title ?? msg.compare).slice(0, MAX_VIEW_TEXT), compare: msg.compare.slice(0, MAX_VIEW_TEXT) });
        }
        writeViews(root, views);
        reloadViews();
      } catch (e) {
        vscode.window.showErrorMessage(`Adhuc: 見方を保存できませんでした：${(e as Error).message}`);
      }
      break;
    }
    case "openObserver": {
      // Only files the engine itself reported as observers may be opened.
      const known = [...(state.report?.observers ?? []), ...(state.report?.pending ?? [])].some((o) => o.path && o.path === msg.path);
      if (known && msg.path) {
        await vscode.window.showTextDocument(vscode.Uri.file(msg.path), { viewColumn: besideMap() });
      }
      break;
    }
  }
}

// showReadOnly opens a document Adhuc provides: one that is not a file, so it
// cannot be mistaken for the file of today, nor edited.
async function showReadOnly(uri: vscode.Uri, at?: number) {
  const doc = await vscode.workspace.openTextDocument(uri);
  const line = Math.max(0, (at ?? 1) - 1);
  await vscode.window.showTextDocument(doc, { viewColumn: besideMap(), preview: true, selection: new vscode.Range(line, 0, line, 0) });
}

// Code opens next to the map, not over it.
function besideMap(): vscode.ViewColumn {
  return panel?.viewColumn === vscode.ViewColumn.One ? vscode.ViewColumn.Two : vscode.ViewColumn.One;
}

// ---- the project's past ------------------------------------------------------------
//
// The engine reads the local git repository (engine/history.go) and prints one
// line per answer; they are handed to the page as they come. It is started for
// each request and stopped when a newer one makes it pointless, so nothing runs
// while the user only looks. The history is read once the panel is open, and
// again when HEAD moves.

type TimeMessage =
  | { type: "history"; history: { none?: string; commits: { id: string; time: number; subject: string }[]; truncated?: boolean; shallow?: boolean; watch?: string } }
  | { type: "scales"; scales: unknown[]; done: boolean; lines?: number }
  | { type: "worktree"; uncommitted: number | null }
  | { type: "past"; request: number; line?: string; done?: boolean; error?: string }
  | { type: "observed"; request: number; lines: string[]; done: boolean; error?: string };

const PAST_SCHEME = "adhuc-past";
const SCALES_EVERY_MS = 200;
const OBSERVED_EVERY_MS = 100;
const commitTimes = new Map<string, number>(); // the commits the engine listed: no others are asked for
let historyRun: ChildProcess | undefined;
let pastRun: ChildProcess | undefined;
let pastTimer: NodeJS.Timeout | undefined;
let pastAsked = 0;
let watchRun: { request: number; observer: string; child: ChildProcess } | undefined; // an observer on the past
let watchTimer: NodeJS.Timeout | undefined;
let historyWatch: string | undefined; // git writes it when HEAD moves
let historyStamp = "";
let statusRun = 0;
let timeListener: ((msg: TimeMessage) => void) | undefined;

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

function fileStamp(file: string): string {
  try {
    const st = fs.statSync(file, { throwIfNoEntry: false });
    return st ? `${st.mtimeMs}:${st.size}` : "-";
  } catch {
    return "-";
  }
}

function postTime(msg: TimeMessage) {
  panel?.webview.postMessage(msg);
  timeListener?.(msg);
}

// engineLines runs the engine and hands over its output line by line. After
// the process is stopped, nothing more is heard of it. open: there will be
// more input later.
function engineLines(args: string[], input: string | undefined, onLine: (line: string) => void, onEnd: (error?: string) => void, open = false): ChildProcess {
  const child = spawn(enginePath(), args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  let rest: string[] = []; // a line can be megabytes, in many chunks
  let errors = "";
  let ended = false;
  const end = (error?: string) => {
    if (!ended && !child.killed) {
      ended = true;
      onEnd(error);
    }
  };
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    if (child.killed) {
      return;
    }
    const lines = chunk.split("\n");
    for (const line of lines.slice(0, -1)) {
      onLine(rest.join("") + line);
      rest = [];
    }
    rest.push(lines[lines.length - 1]);
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (errors = (errors + chunk).slice(0, 4000)));
  child.stdin.on("error", () => undefined); // stopped before it read everything
  child.stdin.write(input ?? "");
  if (!open) {
    child.stdin.end();
  }
  child.on("error", (e) => end(e.message));
  child.on("close", (code) => end(code ? errors.trim().replace(/^adhuc: /, "") || `exit ${code}` : undefined));
  return child;
}

function stopReadingPast() {
  historyRun?.kill();
  pastRun?.kill();
  clearTimeout(pastTimer);
  historyRun = pastRun = pastTimer = undefined;
  stopWatching();
}

function loadHistory() {
  const root = workspaceRoot();
  if (!panel || !root) {
    return;
  }
  historyRun?.kill();
  let listed = false;
  let scales: unknown[] = [];
  let lines: number | undefined; // of a history that begins midway: all lines at its last commit
  let sent = Date.now();
  const flush = (done: boolean) => {
    postTime({ type: "scales", scales, done, lines });
    scales = [];
    sent = Date.now();
  };
  historyRun = engineLines(
    ["history", "--root", root],
    undefined,
    (line) => {
      const data = JSON.parse(line);
      if (listed && data.id === undefined) {
        lines = data.lines;
        return;
      }
      if (listed) {
        scales.push(data);
        if (Date.now() - sent > SCALES_EVERY_MS) {
          flush(false);
        }
        return;
      }
      listed = true;
      historyWatch = data.watch;
      historyStamp = historyWatch ? fileStamp(historyWatch) : "";
      commitTimes.clear();
      for (const c of data.commits) {
        commitTimes.set(c.id, c.time);
      }
      postTime({ type: "history", history: data });
    },
    (error) => (listed ? flush(true) : postTime({ type: "history", history: { none: error || "git を実行できませんでした", commits: [] } })),
  );
  countUncommitted();
}

// git status can run programs a repository's configuration names, so it is
// asked only in folders the user trusts.
async function countUncommitted() {
  const root = workspaceRoot();
  const run = ++statusRun;
  if (!panel || !root || !vscode.workspace.isTrusted) {
    return;
  }
  let uncommitted: number | null = null;
  try {
    uncommitted = JSON.parse(await engine(["history", "--root", root, "--status"])).uncommitted;
  } catch {
    // not a git repository, or no git: there is nothing to say
  }
  if (run === statusRun) {
    postTime({ type: "worktree", uncommitted });
  }
}

// readPast answers one request of the page; the one before it, if it is still
// being read, is no longer wanted. While the user drags through the history,
// requests follow each other faster than a process starts: those wait a moment.
function readPast(request: number, commits: string[], have: string[]) {
  const root = workspaceRoot();
  pastRun?.kill();
  clearTimeout(pastTimer);
  const ids = commits.filter((id) => commitTimes.has(id)).slice(0, 64);
  if (!root || !ids.length) {
    postTime({ type: "past", request, done: true, error: "履歴にないコミットです" });
    return;
  }
  const hurried = Date.now() - pastAsked < 150;
  pastAsked = Date.now();
  pastTimer = setTimeout(
    () => {
      pastRun = engineLines(
        ["history", "--root", root, "--at", ids.join(","), "--have", "-"],
        have.join("\n"),
        (line) => postTime({ type: "past", request, line }),
        (error) => postTime({ type: "past", request, done: true, error }),
      );
    },
    hurried ? 60 : 0,
  );
}

// observePast has one of today's observers run on the files of past commits, in
// processes that live only as long as someone wants the answer. The engine
// finds the program itself, by the ID it has in a run of today: what is not
// allowed to run now does not run on the past either, and what past commits
// carry is never run (engine/watch.go).
function observePast(request: number, id: string | null | undefined, commits: string[]) {
  const root = workspaceRoot();
  stopWatching();
  if (!id) {
    return;
  }
  const ob = state.report?.observers.find((o) => o.id === id);
  const ids = commits.filter((c) => commitTimes.has(c));
  if (!root || !ob || ob.held || !ids.length || (ob.source === "project" && !projectAllowed(root))) {
    postTime({ type: "observed", request, lines: [], done: true, error: "この観測は、今は実行できません" });
    return;
  }
  let lines: string[] = [];
  let sent = 0;
  const flush = (done = false, error?: string) => {
    clearTimeout(watchTimer);
    watchTimer = undefined;
    postTime({ type: "observed", request, lines, done, error });
    lines = [];
    sent = Date.now();
  };
  const child = engineLines(
    ["history", "--root", root, "--at", "-", "--observe", id, ...(projectAllowed(root) ? ["--project"] : [])],
    ids.join("\n") + "\n\n",
    (line) => {
      lines.push(line);
      watchTimer ??= setTimeout(flush, Math.max(0, sent + OBSERVED_EVERY_MS - Date.now()));
    },
    (error) => {
      watchRun = undefined;
      flush(true, error);
    },
    true,
  );
  watchRun = { request, observer: id, child };
}

// wantPast: the user is looking at these commits, so they go first.
function wantPast(request: number, commits: string[]) {
  if (watchRun?.request === request) {
    watchRun.child.stdin?.write(commits.filter((c) => commitTimes.has(c)).map((c) => c + "\n").join(""));
  }
}

function stopWatching() {
  watchRun?.child.kill();
  clearTimeout(watchTimer);
  watchRun = watchTimer = undefined;
}

// A past file says when it is from in its name, which is all a tab shows.
const PAST_NAME = /^\[\d{4}-\d{2}-\d{2}\] /;

function pastUri(commit: string, file: string): vscode.Uri {
  const t = new Date((commitTimes.get(commit) ?? 0) * 1000);
  const day = [t.getFullYear(), t.getMonth() + 1, t.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
  return vscode.Uri.from({ scheme: PAST_SCHEME, path: path.posix.join("/", commit.slice(0, 7), path.posix.dirname(file), `[${day}] ${path.posix.basename(file)}`), query: commit });
}

async function pastFile(uri: vscode.Uri): Promise<string> {
  const root = workspaceRoot();
  const file = path.posix.join(path.posix.dirname(uri.path).split("/").slice(2).join("/"), path.posix.basename(uri.path).replace(PAST_NAME, ""));
  if (!root || !/^[0-9a-f]{40,64}$/.test(uri.query)) {
    return "";
  }
  return engine(["history", "--root", root, "--at", uri.query, "--show", file]);
}

// ---- the tour -------------------------------------------------------------------
//
// A small Todo app growing in stages (media/tour.txt), observed by the real
// engine on demand: the tour shows what Adhuc computes, never a drawing of it.
// It runs by itself once, for someone who has not used Adhuc before (not for
// users of earlier versions, who know the map), and again whenever asked.

const TOUR_SCHEME = "adhuc-tour";
let stagesCache: TourStage[] | undefined;
let tourAsked = false;
let tourReports: Promise<unknown[]> | undefined;

function firstTime(): boolean {
  // (Earlier versions kept "guideSeen" when the map's key was closed.)
  return !context.globalState.get("adhuc.tourSeen") && !context.globalState.get("adhuc.guideSeen");
}

function tourStages(): TourStage[] {
  stagesCache ??= parseTour(fs.readFileSync(path.join(context.extensionPath, "media", "tour.txt"), "utf8"));
  return stagesCache;
}

async function postTour() {
  try {
    const stages = tourStages();
    tourReports ??= observeTour(enginePath(), stages);
    const reports = await tourReports;
    panel?.webview.postMessage({ type: "tourData", stages: stages.map((s, i) => ({ request: s.request, report: reports[i] })) });
  } catch (e) {
    tourReports = undefined;
    panel?.webview.postMessage({ type: "tourData", error: String((e as Error).message ?? e) });
  }
}

// The sample's files open read-only, as they were at that stage.
function tourFile(uri: vscode.Uri): string {
  const [, stage, ...rest] = uri.path.split("/");
  return tourStages()[Number(stage) - 1]?.files[rest.join("/")] ?? "";
}

// ---- saved views ---------------------------------------------------------------
//
// .adhuc/views.json comes with the repository, so it is read as untrusted
// data: a small regular file inside the project, a list of short strings.
// The webview shows them with textContent only.

const MAX_VIEWS = 100;
const MAX_VIEW_TEXT = 300;
const MAX_VIEWS_BYTES = 64 * 1024;

function viewsFile(root: string): string {
  return path.join(root, ".adhuc", "views.json");
}

function viewsStamp(): string {
  const root = workspaceRoot();
  try {
    const st = root ? fs.lstatSync(viewsFile(root), { throwIfNoEntry: false }) : undefined;
    return st ? `${st.mtimeMs}:${st.size}` : "-";
  } catch (e) {
    return `error:${(e as Error).message}`; // a link loop or no access: readViews says so
  }
}

function readViews(root: string): { views: View[]; error?: string } {
  const file = viewsFile(root);
  try {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st) {
      return { views: [] };
    }
    if (!st.isFile()) {
      throw new Error("通常のファイルではありません");
    }
    if (st.size > MAX_VIEWS_BYTES) {
      throw new Error(`${MAX_VIEWS_BYTES / 1024} KB を超えています`);
    }
    const rel = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(path.dirname(file)));
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error("プロジェクトの外を指しています");
    }
    const data = JSON.parse(fs.readFileSync(file, "utf8")) as { views?: unknown };
    if (!data || !Array.isArray(data.views)) {
      throw new Error('{"views": [...]} の形ではありません');
    }
    const views: View[] = [];
    for (const v of data.views.slice(0, MAX_VIEWS)) {
      if (v && typeof v.title === "string" && typeof v.compare === "string" && v.compare) {
        views.push({ title: v.title.slice(0, MAX_VIEW_TEXT), compare: v.compare.slice(0, MAX_VIEW_TEXT) });
      }
    }
    return { views };
  } catch (e) {
    return { views: [], error: `.adhuc/views.json を読めませんでした：${(e as Error).message}` };
  }
}

function writeViews(root: string, views: View[]) {
  const dir = observerDirForWriting(path.join(root, ".adhuc"), root);
  const file = path.join(dir, "views.json");
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st && !st.isFile()) {
    throw new Error(`${file} は通常のファイルではないため、書き込みません`);
  }
  fs.writeFileSync(file, JSON.stringify({ views }, null, 2) + "\n");
}

function reloadViews() {
  const root = workspaceRoot();
  if (!root) {
    return;
  }
  const v = readViews(root);
  setState({ ...state, views: v.views, viewsError: v.error });
}

// ---- adding an observer from Adhuc ------------------------------------------
//
// Adhuc has no AI of its own. "+" turns what the user wants to see into a
// placeholder observer (it is listed at once, as "not applicable
// yet") and a request on the clipboard for whatever agent the user works with.
// Agents can equally add observers straight from a conversation (see the skill).

async function newObserver() {
  const root = workspaceRoot();
  if (!root) {
    vscode.window.showWarningMessage("Adhuc: フォルダを開いてください。");
    return;
  }
  const wish = await vscode.window.showInputBox({
    title: "Adhuc: 何を見たいですか",
    // Stays open while the user looks at the code or another window.
    ignoreFocusOut: true,
    placeHolder: "例：各ファイルの TODO の数 / API のエンドポイント一覧 / 100 行を超える React コンポーネント",
    validateInput: (v) => (v.trim() ? undefined : "見たいことを書いてください"),
  });
  if (!wish) {
    return;
  }
  // Writing an observer into this project is the user's own act, so it also
  // allows the project's observers to run (said here, not asked again).
  const allowed = projectAllowed(root);
  const others = state.report?.pending?.length ?? 0;
  const projectNote = allowed
    ? undefined
    : !vscode.workspace.isTrusted
      ? "VS Code の制限モード中は実行されません"
      : `このプロジェクトの観測の実行を許可します${others ? `（すでにある ${others} 個も実行されます）` : ""}`;
  const scope = await vscode.window.showQuickPick(
    [
      { label: "このプロジェクト", description: ".adhuc/observers（リポジトリと一緒に共有）", detail: projectNote, dir: path.join(root, ".adhuc", "observers"), project: true },
      { label: "すべてのプロジェクト", description: userObserverDir(), dir: userObserverDir(), project: false },
    ],
    { title: "Adhuc: どこで使いますか", ignoreFocusOut: true },
  );
  if (!scope) {
    return;
  }
  const id = await vscode.window.showInputBox({
    title: "Adhuc: 観測のファイル名",
    prompt: "このままで構いません（拡張子は要りません）",
    ignoreFocusOut: true,
    value: suggestId(wish, scope.dir),
    validateInput: (v) =>
      !v || /[\\/:*?"<>|\s]/.test(v) || v.startsWith(".")
        ? "ファイル名に使えない文字が含まれています"
        : occupied(path.join(scope.dir, `${v}.star`))
          ? "同じ名前の観測（またはファイル）があります"
          : undefined,
  });
  if (!id) {
    return;
  }
  const file = path.join(scope.dir, `${id}.star`);
  try {
    const dir = observerDirForWriting(scope.dir, scope.project ? root : undefined);
    // "wx": create a new file only, never write through an existing file or link.
    fs.writeFileSync(path.join(dir, `${id}.star`), placeholder(wish), { flag: "wx" });
  } catch (e) {
    vscode.window.showErrorMessage(`Adhuc: 観測を作れませんでした：${(e as Error).message}`);
    return;
  }
  if (scope.project && !allowed && vscode.workspace.isTrusted) {
    await setPermission(root, "allowed");
  }
  refresh(false);

  // The request has to work for any agent, with or without the skill.
  const cli = fs.existsSync(cliPath()) ? cliPath() : enginePath();
  const request = [
    "Adhuc で次のことを見られるようにしてください。",
    "",
    `見たいこと：${wish}`,
    `観測プログラム：${file}（作成待ちの雛形を書き換えてください）`,
    `プロジェクト：${root}`,
    "",
    `書き方は adhuc スキル、または \`"${cli}" guide\` の説明に従ってください。`,
    `確認：\`"${cli}" run --root "${root}" --only ${id}\` の observers[0].status が "ok" になるまで直してください。`,
  ].join("\n");
  await vscode.env.clipboard.writeText(request);
  const installed = agentTargets().some((t) => t.state === "installed" || t.state === "outdated");
  const setup = "AI エージェントの設定（任意）";
  const actions = installed ? ["雛形を開く"] : [setup, "雛形を開く"];
  const choice = await vscode.window.showInformationMessage(
    "Adhuc: 依頼文をコピーしました。普段使っている AI エージェントに、そのまま貼り付けてください。できあがると、結果が「観測」に自動で出ます。",
    ...actions,
  );
  if (choice === "雛形を開く") {
    await vscode.window.showTextDocument(vscode.Uri.file(file), { viewColumn: vscode.ViewColumn.One });
  } else if (choice === setup) {
    await setupAgents(false);
  }
}

// Something is at p, even a link that points nowhere (fs.existsSync follows
// links, and says no for those).
function occupied(p: string): boolean {
  return fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined;
}

// The directory a new observer is written to, created if needed. In a
// project it must stay inside the project: .adhuc comes with the repository,
// and a link there (or at .adhuc/observers) must not make Adhuc write
// somewhere else. Links that stay inside the project are followed, as the
// engine does when it reads observers (os.Root).
function observerDirForWriting(dir: string, project?: string): string {
  if (!project) {
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  const base = fs.realpathSync.native(project);
  let current = base;
  for (const part of path.relative(project, dir).split(path.sep)) {
    const next = path.join(current, part);
    if (!occupied(next)) {
      fs.mkdirSync(next);
    }
    let real: string;
    try {
      real = fs.realpathSync.native(next);
    } catch {
      throw new Error(`${next} は存在しない場所へのリンクです`);
    }
    const rel = path.relative(base, real);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`${next} はプロジェクトの外（${real}）を指しているため、書き込みません`);
    }
    if (!fs.statSync(real).isDirectory()) {
      throw new Error(`${next} はフォルダーではありません`);
    }
    current = real;
  }
  return current;
}

function suggestId(wish: string, dir: string): string {
  const words = wish.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const base = words.slice(0, 3).join("_") || "observer";
  let id = base;
  for (let i = 2; occupied(path.join(dir, `${id}.star`)); i++) {
    id = `${base}_${i}`;
  }
  return id;
}

function placeholder(wish: string): string {
  const title = wish.length > 24 ? wish.slice(0, 24) + "…" : wish;
  return `# Adhuc: 作成待ちの観測です。AI エージェントがこのファイルを書き換えると表示されます。
# 書き方: adhuc guide（または Adhuc の「AI エージェントの設定」で入るスキル）
title = ${JSON.stringify(title)}
description = ${JSON.stringify("作成待ち：" + wish)}

def observe():
    return skip("作成待ち：AI エージェントにこの観測を書いてもらってください")
`;
}

// ---- setting up AI agents ---------------------------------------------------
//
// The skill and the CLI it calls come from the same engine binary (`adhuc
// skill`), and are installed together, so they cannot drift apart. Nothing is
// written without the user confirming it, and a skill Adhuc did not write (or
// one the user changed) is never overwritten silently.

interface AgentTarget {
  label: string;
  home: string; // the agent's own directory; its absence means "not installed here"
  dir: string; // the skill directory Adhuc would write
  state: "absent" | "installed" | "outdated" | "modified" | "foreign";
  version?: number;
}

const MARKER = ".adhuc-skill.json";

// Where AI agents keep their skills: the user's home. ADHUC_AGENTS_HOME
// exists for the integration test, so that it never writes to a real home
// (overriding HOME for all of VS Code breaks VS Code itself on macOS).
function agentsHome(): string {
  return process.env.ADHUC_AGENTS_HOME || os.homedir();
}

function cliPath(): string {
  return path.join(adhucHome(), "bin", EXE);
}

function agentTargets(bundledSkill?: number): AgentTarget[] {
  const targets = [
    { label: "Claude Code", home: path.join(agentsHome(), ".claude"), dir: path.join(agentsHome(), ".claude", "skills", "adhuc") },
    { label: "Codex など（~/.agents/skills を読むエージェント）", home: path.join(agentsHome(), ".agents"), dir: path.join(agentsHome(), ".agents", "skills", "adhuc") },
  ];
  return targets.map((t) => {
    const skill = path.join(t.dir, "SKILL.md");
    if (!fs.existsSync(t.dir)) {
      return { ...t, state: "absent" as const };
    }
    try {
      const marker = JSON.parse(fs.readFileSync(path.join(t.dir, MARKER), "utf8")) as { skill: number; sha256: string };
      if (sha256(fs.readFileSync(skill)) !== marker.sha256) {
        return { ...t, state: "modified" as const, version: marker.skill };
      }
      return { ...t, state: bundledSkill && marker.skill < bundledSkill ? ("outdated" as const) : ("installed" as const), version: marker.skill };
    } catch {
      return { ...t, state: "foreign" as const };
    }
  });
}

function sha256(data: Buffer | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

async function versions(exe?: string): Promise<{ engine: string; skill: number } | undefined> {
  try {
    return JSON.parse(await engine(["version"], exe));
  } catch {
    return undefined;
  }
}

async function setupAgents(updateOnly: boolean) {
  const bundled = await versions();
  if (!bundled) {
    vscode.window.showErrorMessage("Adhuc: エンジンを起動できませんでした。");
    return;
  }
  const targets = agentTargets(bundled.skill);
  const describe = (t: AgentTarget) =>
    ({
      absent: fs.existsSync(t.home) ? "未導入" : `未導入（${t.home} が見つかりません）`,
      installed: `導入済み（v${t.version}）`,
      outdated: `更新あり（v${t.version} → v${bundled.skill}）`,
      modified: "導入後に変更されています（上書きする場合は元を保存します）",
      foreign: "Adhuc が入れたものではない adhuc スキルがあります（上書きする場合は元を保存します）",
    })[t.state];
  // When only the CLI is behind, there is nothing to choose: confirm and update it.
  const onlyCli = updateOnly && !targets.some((t) => t.state === "outdated");
  const picked = onlyCli ? [] : await vscode.window.showQuickPick(
    targets.map((t) => ({
      label: t.label,
      description: describe(t),
      detail: t.dir,
      picked: updateOnly ? t.state === "outdated" : t.state === "outdated" || (t.state === "absent" && fs.existsSync(t.home)),
      target: t,
    })),
    {
      title: "Adhuc: どの AI エージェントに Adhuc の使い方（スキル）を入れますか",
      placeHolder: "スキルを入れると、普段の会話から「〜を Adhuc で見たい」と頼むだけで観測を追加できます",
      canPickMany: true,
    },
  );
  if (!picked || (picked.length === 0 && !onlyCli)) {
    return;
  }
  const cli = cliPath();
  const lines = [`CLI: ${cli}（v${bundled.engine}。スキルから呼ばれます）`, ...picked.map((p) => `スキル: ${path.join(p.target.dir, "SKILL.md")}`)];
  const risky = picked.filter((p) => p.target.state === "modified" || p.target.state === "foreign");
  if (risky.length) {
    lines.push("", `既存のものは ${path.join(adhucHome(), "backup")} に移してから書き込みます：`, ...risky.map((p) => `- ${p.target.dir}`));
  }
  const ok = await vscode.window.showWarningMessage("Adhuc: 次のファイルを書き込みます。", { modal: true, detail: lines.join("\n") }, "書き込む");
  if (ok !== "書き込む") {
    return;
  }
  try {
    installCli(cli);
    const skill = await engine(["skill", "--cli", cli], cli);
    for (const p of picked) {
      writeSkill(p.target, skill, bundled.skill);
    }
    vscode.window.showInformationMessage(`Adhuc: ${picked.length ? picked.map((p) => p.label.split("（")[0]).join("、") + " に設定しました。会話で「〜を Adhuc で見たい」と頼めます。" : "CLI を更新しました。"}`);
  } catch (e) {
    vscode.window.showErrorMessage(`Adhuc: 設定に失敗しました：${(e as Error).message}`);
  }
}

function installCli(dest: string) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const src = bundledEngine();
  const tmp = `${dest}.new`;
  fs.copyFileSync(src, tmp);
  if (fs.existsSync(dest)) {
    // A running executable cannot be replaced on Windows, but it can be renamed.
    const old = `${dest}.old`;
    fs.rmSync(old, { force: true });
    fs.renameSync(dest, old);
  }
  fs.renameSync(tmp, dest);
  fs.chmodSync(dest, 0o755);
}

function writeSkill(t: AgentTarget, skill: string, version: number) {
  if (t.state === "modified" || t.state === "foreign") {
    const backup = path.join(adhucHome(), "backup", `${path.basename(path.dirname(path.dirname(t.dir)))}-skill-${Date.now()}`);
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.renameSync(t.dir, backup);
  }
  fs.mkdirSync(t.dir, { recursive: true });
  fs.writeFileSync(path.join(t.dir, "SKILL.md"), skill);
  fs.writeFileSync(path.join(t.dir, MARKER), JSON.stringify({ skill: version, sha256: sha256(skill), note: "Written by the Adhuc VS Code extension. Edit freely; Adhuc will ask before replacing a changed SKILL.md." }, null, 2));
}

// After Adhuc itself is updated, the installed CLI and skill may be older.
// Only offer; never update without the user's confirmation.
async function offerAgentUpdate() {
  if (!fs.existsSync(cliPath())) {
    return;
  }
  const [bundled, installed] = await Promise.all([versions(), versions(cliPath())]);
  if (!bundled) {
    return;
  }
  const outdatedSkill = agentTargets(bundled.skill).some((t) => t.state === "outdated");
  if (!outdatedSkill && installed?.engine === bundled.engine) {
    return;
  }
  const choice = await vscode.window.showInformationMessage(
    `Adhuc: AI エージェント用の Adhuc（CLI${outdatedSkill ? " とスキル" : ""}）を v${bundled.engine} に更新できます。`,
    "更新する",
    "後で",
  );
  if (choice === "更新する") {
    await setupAgents(true);
  }
}
