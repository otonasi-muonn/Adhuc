import { execFile } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

// Shapes produced by `adhuc run` (observation standard v0). The extension only
// knows kinds, never individual observers.
interface Report {
  version: number;
  root: string;
  fileCount: number;
  scope: { mode: "git" | "walk"; truncated?: boolean };
  dirs: { user?: string; project: string };
  observers: ObserverResult[];
}

interface ObserverResult {
  id: string;
  source: "builtin" | "user" | "project";
  path?: string;
  title: string;
  status: "ok" | "error";
  observations: Observation[];
}

interface Finding {
  message: string;
  path?: string;
  line?: number;
  severity: "info" | "warning" | "error";
}

type Observation = { kind: string; items?: unknown[] };

interface ViewState {
  type: "state";
  running: boolean;
  generation: number; // increases with every new report
  report?: Report;
  error?: string;
}

const REFRESH_DELAY_MS = 800;

let context: vscode.ExtensionContext;
let panel: vscode.WebviewPanel | undefined;
let statusItem: vscode.StatusBarItem;
let diagnostics: vscode.DiagnosticCollection;
let state: ViewState = { type: "state", running: false, generation: 0 };
let running = false;
let rerun = false;
let timer: NodeJS.Timeout | undefined;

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
    if (!/[\\/](\.git|node_modules)[\\/]/.test(uri.fsPath)) {
      scheduleRefresh();
    }
  };
  workspaceWatcher.onDidChange(onChange);
  workspaceWatcher.onDidCreate(onChange);
  workspaceWatcher.onDidDelete(onChange);

  const userDir = userObserverDir();
  fs.mkdirSync(userDir, { recursive: true });
  const userWatcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(vscode.Uri.file(userDir), "*.star"),
  );
  userWatcher.onDidChange(scheduleRefresh);
  userWatcher.onDidCreate(scheduleRefresh);
  userWatcher.onDidDelete(scheduleRefresh);

  ctx.subscriptions.push(
    diagnostics,
    statusItem,
    workspaceWatcher,
    userWatcher,
    vscode.workspace.onDidSaveTextDocument(() => scheduleRefresh()),
    vscode.commands.registerCommand("adhuc.open", openPanel),
    vscode.commands.registerCommand("adhuc.refresh", refresh),
    vscode.commands.registerCommand("adhuc.newObserver", newObserver),
  );

  refresh();
  // Read-only view of the current state, used by the integration test.
  return { snapshot: (): ViewState => state };
}

export function deactivate() {}

function workspaceRoot(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

// Same convention as the engine: $ADHUC_HOME/observers or ~/.adhuc/observers.
function userObserverDir(): string {
  return path.join(process.env.ADHUC_HOME || path.join(os.homedir(), ".adhuc"), "observers");
}

function enginePath(): string {
  // Only the user's own settings may name an executable: a value in a cloned
  // repository's .vscode/settings.json would otherwise run on folder open.
  // ("scope": "machine" in package.json says the same to VS Code.)
  const configured = vscode.workspace.getConfiguration("adhuc").inspect<string>("enginePath")?.globalValue;
  if (configured) {
    return configured;
  }
  return path.join(context.extensionPath, "bin", process.platform === "win32" ? "adhuc.exe" : "adhuc");
}

function engine(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(enginePath(), args, { maxBuffer: 256 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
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
  timer = setTimeout(refresh, REFRESH_DELAY_MS);
}

// One run at a time; changes during a run cause exactly one more run.
async function refresh() {
  const root = workspaceRoot();
  if (!root) {
    return;
  }
  if (running) {
    rerun = true;
    return;
  }
  running = true;
  setState({ ...state, running: true });
  try {
    const report = JSON.parse(await engine(["run", "--root", root])) as Report;
    publishDiagnostics(report);
    setState({ type: "state", running: false, report, generation: state.generation + 1 });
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
  const failed = state.report?.observers.filter((o) => o.status === "error").length ?? 0;
  const count = state.report?.observers.length ?? 0;
  statusItem.text = state.running ? "$(sync~spin) Adhuc" : failed ? `$(eye) Adhuc $(warning) ${failed}` : "$(eye) Adhuc";
  statusItem.tooltip = state.error ? `Adhuc: ${state.error}` : `Adhuc: ${count} 個の観測${failed ? `（${failed} 個がエラー）` : ""}`;
  panel?.webview.postMessage(state);
}

// Findings with a path become ordinary VS Code problems: the observer author
// gets editor integration without writing any.
function publishDiagnostics(report: Report) {
  const byFile = new Map<string, vscode.Diagnostic[]>();
  for (const ob of report.observers) {
    for (const o of ob.observations) {
      if (o.kind !== "findings") {
        continue;
      }
      for (const f of o.items as Finding[]) {
        if (!f.path) {
          continue;
        }
        const line = (f.line ?? 1) - 1;
        const d = new vscode.Diagnostic(new vscode.Range(line, 0, line, Number.MAX_SAFE_INTEGER), f.message, severity(f.severity));
        d.source = `Adhuc: ${ob.title}`;
        const file = path.join(report.root, f.path);
        byFile.set(file, [...(byFile.get(file) ?? []), d]);
      }
    }
  }
  diagnostics.clear();
  for (const [file, ds] of byFile) {
    diagnostics.set(vscode.Uri.file(file), ds);
  }
}

function reportedPaths(report: Report): Set<string> {
  const paths = new Set<string>();
  for (const ob of report.observers) {
    for (const o of ob.observations) {
      for (const item of (o.items ?? []) as { path?: string }[]) {
        if (item.path) {
          paths.add(item.path);
        }
      }
    }
  }
  return paths;
}

function severity(s: Finding["severity"]): vscode.DiagnosticSeverity {
  return s === "error" ? vscode.DiagnosticSeverity.Error : s === "warning" ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information;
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
<script nonce="${nonce}" src="${asset("main.js")}"></script>
</body>
</html>`;
  panel.webview.onDidReceiveMessage(onMessage);
  panel.onDidDispose(() => (panel = undefined));
}

async function onMessage(msg: { type: string; path?: string; line?: number }) {
  switch (msg.type) {
    case "ready":
      panel?.webview.postMessage(state);
      break;
    case "refresh":
      refresh();
      break;
    case "newObserver":
      newObserver();
      break;
    case "openFile": {
      // Only paths the engine put in the current report: it has checked they
      // are files observers may see. The webview is not trusted to decide.
      const report = state.report;
      if (report && msg.path && reportedPaths(report).has(msg.path)) {
        const file = path.join(report.root, msg.path);
        const line = Math.max(0, (msg.line ?? 1) - 1);
        const doc = await vscode.workspace.openTextDocument(file);
        await vscode.window.showTextDocument(doc, {
          viewColumn: vscode.ViewColumn.One,
          selection: new vscode.Range(line, 0, line, 0),
        });
      }
      break;
    }
    case "openObserver": {
      // Only files the engine itself reported as observers may be opened.
      const known = state.report?.observers.some((o) => o.path && o.path === msg.path);
      if (known && msg.path) {
        await vscode.window.showTextDocument(vscode.Uri.file(msg.path), { viewColumn: vscode.ViewColumn.One });
      }
      break;
    }
  }
}

async function newObserver() {
  const root = workspaceRoot();
  if (!root) {
    vscode.window.showWarningMessage("Adhuc: フォルダを開いてください。");
    return;
  }
  const scope = await vscode.window.showQuickPick(
    [
      { label: "このプロジェクト", description: ".adhuc/observers", dir: path.join(root, ".adhuc", "observers") },
      { label: "すべてのプロジェクト", description: userObserverDir(), dir: userObserverDir() },
    ],
    { title: "Adhuc: 観測方法をどこに追加しますか" },
  );
  if (!scope) {
    return;
  }
  const id = await vscode.window.showInputBox({
    title: "Adhuc: 観測方法の名前（ファイル名）",
    placeHolder: "todo_comments",
    validateInput: (v) =>
      !v || /[\\/:*?"<>|]/.test(v) || v.startsWith(".")
        ? "ファイル名に使えない文字が含まれています"
        : fs.existsSync(path.join(scope.dir, `${v}.star`))
          ? "同じ名前の観測方法があります"
          : undefined,
  });
  if (!id) {
    return;
  }
  fs.mkdirSync(scope.dir, { recursive: true });
  const guidePath = path.join(scope.dir, "README.md");
  if (!fs.existsSync(guidePath)) {
    try {
      fs.writeFileSync(guidePath, await engine(["guide"]));
    } catch {
      // The guide is a convenience; the observer still works without it.
    }
  }
  const file = path.join(scope.dir, `${id}.star`);
  fs.writeFileSync(file, template(id));
  await vscode.window.showTextDocument(vscode.Uri.file(file), { viewColumn: vscode.ViewColumn.One });
}

function template(id: string): string {
  return `# Adhuc 観測プログラム。書き方は同じフォルダの README.md（または \`adhuc guide\`）
# 使える関数: files(*patterns) / read(path) / re.findall・search・sub / json.decode・encode / print
# 返す値: {"kind": "metric" | "bars" | "table" | "findings", ...} またはそのリスト

title = "${id}"
description = ""

def observe():
    return {"kind": "metric", "label": "ファイル数", "value": len(files())}
`;
}
