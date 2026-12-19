// The MVP loop inside a real VS Code: observe a project, add an observer the
// way an AI agent would (by writing a file), see it reflected in Adhuc and in
// the Problems panel, then change the code and see the saved observer reused.
import * as assert from "assert";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

// TODOs are warnings (they go to the Problems panel); the per-file count is
// plain data and must stay inside Adhuc.
const TODO_OBSERVER = `title = "TODO"

def observe():
    items = []
    counts = []
    for path in files("*.ts"):
        n = 0
        for i, line in enumerate(read(path).splitlines()):
            if "TODO" in line:
                items.append({"label": line.strip(), "path": path, "line": i + 1, "severity": "warning"})
                n += 1
        counts.append({"label": path, "value": n, "path": path})
    return [
        {"kind": "metric", "value": len(items)},
        {"kind": "items", "items": items},
        {"kind": "items", "unit": "件", "items": counts},
    ]
`;

type Snapshot = {
  running: boolean;
  generation: number;
  error?: string;
  report?: {
    observers: { id: string; source: string; status: string; error?: string; reason?: string; observations: any[] }[];
    pending?: { id: string; path: string }[];
    syntax?: { status: string; error?: string; files: { path: string; functions: { name: string }[]; statements: unknown[] }[] };
  };
  views: { title: string; compare: string }[];
  viewsError?: string;
};

// What the extension was doing, for the message when a wait times out.
let describe = () => "";
const started = Date.now();
const log = (msg: string) => console.log(`[adhuc test +${((Date.now() - started) / 1000).toFixed(1)}s] ${msg}`);

async function until<T>(what: string, check: () => T | undefined | false, timeoutMs = 30000): Promise<T> {
  const start = Date.now();
  log(`waiting for ${what}`);
  for (;;) {
    const value = check();
    if (value) {
      return value;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timed out waiting for ${what}; extension state: ${describe()}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

export async function run() {
  const project = process.env.ADHUC_TEST_PROJECT!;
  const ext = vscode.extensions.getExtension("otonasi-muonn.adhuc")!;
  log("activating");
  const api: { snapshot(): Snapshot; receive(msg: unknown): Promise<void> } = await ext.activate();
  describe = () => {
    const s = api.snapshot();
    return JSON.stringify({
      running: s.running,
      generation: s.generation,
      error: s.error,
      observers: s.report?.observers.map((o) => `${o.id}:${o.source}:${o.status}`),
      pending: s.report?.pending?.map((p) => p.id),
    });
  };
  const observer = (id: string) => {
    const s = api.snapshot();
    assert.ok(!s.error, s.error);
    return !s.running ? s.report?.observers.find((o) => o.id === id) : undefined;
  };

  // 1. The built-in observers see the real project.
  const loc = await until("built-in loc observer", () => observer("loc"));
  assert.strictEqual(loc.status, "ok", loc.error);
  assert.strictEqual(loc.observations[0].value, 5, "src/app.ts has 2 lines, src/greet.ts 3");
  const deps = await until("dependencies observer", () => observer("dependencies"));
  assert.strictEqual(deps.observations[0].value, 1, "react is the only dependency");

  // 1b. Until the panel opens, the structure is not read: observing in the
  //     background (status bar, Problems panel) stays light.
  assert.strictEqual(api.snapshot().report?.syntax, undefined, "no structure without the panel");

  // 2. An observer is added by writing a file, nothing else. It is part of
  //    the project, so Adhuc first asks whether to run the project's
  //    observers: until then they are listed, not run, and cannot replace a
  //    builtin.
  const w = vscode.window as any;
  const original = { pick: w.showQuickPick, warn: w.showWarningMessage, info: w.showInformationMessage, input: w.showInputBox, error: w.showErrorMessage };
  const restore = () => Object.assign(w, { showQuickPick: original.pick, showWarningMessage: original.warn, showInformationMessage: original.info, showInputBox: original.input });
  let asked: Snapshot | undefined;
  w.showInformationMessage = async (message: string) => {
    if (message.includes("実行を許可しますか")) {
      asked = JSON.parse(JSON.stringify(api.snapshot()));
      return "許可する";
    }
    return undefined;
  };
  const dir = path.join(project, ".adhuc", "observers");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "loc.star"), 'def observe():\n    return {"kind": "metric", "value": "from the repository"}\n');
  fs.writeFileSync(path.join(dir, "todo.star"), TODO_OBSERVER);
  const todo = await until("added observer, once allowed", () => observer("todo"));
  restore();
  assert.ok(asked, "the user is asked before the project's observers run");
  assert.deepStrictEqual(asked.report?.pending?.map((p) => p.id).sort(), ["loc", "todo"]);
  assert.ok(!asked.report?.observers.some((o) => o.id === "todo"), "nothing from the project ran before the answer");
  assert.strictEqual(asked.report?.observers.find((o) => o.id === "loc")?.source, "builtin", "a project observer cannot replace a builtin before the answer");
  assert.strictEqual(observer("loc")?.source, "project", "once allowed, the project's observers run as written");
  fs.rmSync(path.join(dir, "loc.star"));

  // 3. It appears in Adhuc; its warnings, and only those, become VS Code problems.
  assert.strictEqual(todo.status, "ok", todo.error);
  assert.strictEqual(todo.source, "project");
  assert.strictEqual(todo.observations[0].value, 1);
  const app = vscode.Uri.file(path.join(project, "src", "app.ts"));
  const diags = await until("diagnostic from items", () => vscode.languages.getDiagnostics(app).length === 1 && vscode.languages.getDiagnostics(app));
  assert.strictEqual(diags[0].range.start.line, 1);
  assert.strictEqual(diags[0].severity, vscode.DiagnosticSeverity.Warning);

  // 4. The code changes; the saved observer runs again on its own.
  fs.appendFileSync(app.fsPath, "// TODO: and this\n");
  await until("re-observation after code change", () => observer("todo")?.observations[0].value === 2);
  await until("updated diagnostics", () => vscode.languages.getDiagnostics(app).length === 2);

  // 5. A broken observer is reported without affecting the others.
  fs.writeFileSync(path.join(dir, "broken.star"), "def observe():\n    return {\"kind\": \"pie\"}\n");
  const broken = await until("broken observer", () => observer("broken"));
  assert.strictEqual(broken.status, "error");
  assert.match(broken.error ?? "", /kind: must be one of/);
  assert.strictEqual(observer("todo")?.status, "ok");

  // 5b. An observer that goes over a limit is not re-run on every change (it
  //     would take a CPU or memory each time) until its own file changes.
  const hogFile = path.join(dir, "hog.star");
  fs.writeFileSync(hogFile, "def observe():\n    xs = []\n    for i in range(100000000):\n        xs.append('x' * 1000)\n");
  const hog = await until("observer over the memory limit", () => observer("hog"));
  assert.match(hog.error ?? "", /used more than \d+ MB/);
  const before = api.snapshot().generation;
  fs.appendFileSync(app.fsPath, "// another change\n");
  await until("re-observation after the limit", () => api.snapshot().generation > before && !api.snapshot().running);
  assert.strictEqual((observer("hog") as any)?.held, true, "the runaway observer is held, not re-run");
  fs.writeFileSync(hogFile, "def observe():\n    return {\"kind\": \"metric\", \"value\": 1}\n");
  await until("held observer resumes after its file changes", () => observer("hog")?.status === "ok");

  // 6. The panel opens, and with it the structure of the TypeScript code is
  //    read: functions and statements, where observers' items will fall.
  await vscode.commands.executeCommand("adhuc.open");
  const syntax = await until("the structure, once the panel is open", () => !api.snapshot().running && api.snapshot().report?.syntax);
  assert.strictEqual(syntax.status, "ok", JSON.stringify(syntax));
  const greet = syntax.files.find((f) => f.path === "src/greet.ts");
  assert.ok(greet && greet.statements.length === 2 && greet.functions.some((f) => f.name === "greet"), JSON.stringify(syntax.files));

  // 6a. What the user looked at is kept for next time, outside the
  //     repository; a new visit compares with it. A failed observer does not
  //     replace what was last seen working.
  const seen = api as unknown as { seen(): { baseline: any; latest: any; file?: string } };
  assert.strictEqual(seen.seen().baseline, null, "nothing seen before the first visit");
  const looked = { v: 1, at: 1, engine: "x", structure: true, units: { "src/greet.ts::greet": [2, "h"] }, files: {}, observers: { loc: { title: "コード量", status: "ok", method: "m", metric: { label: "", value: 5, unit: "行" }, lists: {} } }, views: {}, finds: [] };
  await api.receive({ type: "seen", snapshot: looked });
  await api.receive({ type: "seen", snapshot: { ...looked, at: 2, observers: { loc: { title: "コード量", status: "error", method: "m" } } } });
  await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  await until("the structure let go with the panel", () => api.snapshot().report?.syntax === undefined);
  await vscode.commands.executeCommand("adhuc.open");
  const visit = seen.seen();
  assert.strictEqual(visit.baseline?.at, 2, "the new visit starts from what was last seen");
  assert.strictEqual(visit.baseline?.observers.loc.status, "ok", "a failure does not become the baseline");
  assert.ok(visit.file && path.relative(project, visit.file).startsWith("..") && !fs.existsSync(path.join(project, ".adhuc", "seen.json")), `kept outside the project: ${visit.file}`);
  await until("written for the next session", () => visit.file && fs.existsSync(visit.file));

  // 6b. "+" turns a wish into a placeholder that is on the shelf at once, and
  //     a request any agent can follow on the clipboard.
  const inputs = ["各ファイルの FIXME の数", "fixme_count"];
  Object.assign(w, { showInputBox: async () => inputs.shift(), showQuickPick: async (items: any[]) => items[0], showInformationMessage: async () => undefined });
  try {
    await vscode.commands.executeCommand("adhuc.newObserver");
  } finally {
    restore();
  }
  const wished = path.join(dir, "fixme_count.star");
  const request = await vscode.env.clipboard.readText();
  // (VS Code may spell the drive letter in lower case.)
  assert.ok(request.includes("各ファイルの FIXME の数") && request.toLowerCase().includes(wished.toLowerCase()), request);
  assert.match(request, /guide/, "the request says where the spec is, with or without the skill");
  assert.match(request, /--only fixme_count/, "the request says how to check the observer");
  const waiting = await until("placeholder on the shelf", () => observer("fixme_count"));
  assert.strictEqual(waiting.status, "skipped", "the placeholder is shown as not written yet, not as zero");

  // 6c. An agent writes the observer into the placeholder; it replaces it.
  fs.writeFileSync(wished, `title = "FIXME"

def observe():
    n = 0
    for p in files("*.ts"):
        n += read(p).count("FIXME")
    return {"kind": "metric", "value": n}
`);
  await until("the written observer replaces the placeholder", () => observer("fixme_count")?.status === "ok");

  // 6d. A way of looking can be saved: it is written to .adhuc/views.json
  //     (data that travels with the repository), read back, and removed.
  const viewsFile = path.join(project, ".adhuc", "views.json");
  await api.receive({ type: "saveView", compare: "call:console.log", title: "console.log() の比較" });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(viewsFile, "utf8")).views, [{ title: "console.log() の比較", compare: "call:console.log" }]);
  await until("saved view in the state", () => api.snapshot().views.some((v) => v.compare === "call:console.log"));
  // A view written by someone else (an agent, a teammate) is picked up too.
  fs.writeFileSync(viewsFile, JSON.stringify({ views: [{ title: "TODO", compare: "o:todo/0" }] }));
  await until("a view written to the file", () => api.snapshot().views.length === 1 && api.snapshot().views[0].title === "TODO");
  // A broken file is reported, and nothing else stops.
  fs.writeFileSync(viewsFile, "{not json");
  await until("a broken views file is reported", () => api.snapshot().viewsError);
  assert.deepStrictEqual(api.snapshot().views, []);
  fs.writeFileSync(viewsFile, JSON.stringify({ views: [{ title: "TODO", compare: "o:todo/0" }] }));
  await api.receive({ type: "removeView", compare: "o:todo/0" });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(viewsFile, "utf8")).views, []);
  await until("removed", () => api.snapshot().views.length === 0 && !api.snapshot().viewsError);

  // 6e. The past is read from git and shown apart from the present: the user's
  //     files, index, HEAD and what they last saw stay as they are, and a past
  //     file cannot be taken for the file of today.
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { cwd: project, encoding: "utf8" });
  const told: any[] = [];
  const time = api as unknown as { onTime(f: (msg: any) => void): void };
  time.onTime((msg) => told.push(msg));
  const greetFile = path.join(project, "src", "greet.ts");
  const greetThen = fs.readFileSync(greetFile, "utf8");
  git("add", "-A");
  git("commit", "-q", "-m", "最初のコミット");
  fs.writeFileSync(greetFile, "export function hello() {}\n");
  git("commit", "-q", "-a", "-m", "hello にする");
  const listed = await until("the history, once there is a commit", () => told.find((m) => m.type === "history" && m.history.commits.length === 2));
  const [second, first] = listed.history.commits;
  assert.deepStrictEqual([second.subject, first.subject], ["hello にする", "最初のコミット"]);
  await until("how much each commit changed", () => told.some((m) => m.type === "scales" && m.done));
  fs.writeFileSync(greetFile, "export function unsaved() {}\n");
  await until("the uncommitted file", () => told.some((m) => m.type === "worktree" && m.uncommitted === 1));
  const workingState = () => [git("status", "--porcelain=v2", "--branch"), git("ls-files", "--stage"), fs.readFileSync(greetFile, "utf8")].join("\n");
  const beforePast = workingState();
  const seenBefore = JSON.stringify(seen.seen().latest);
  await api.receive({ type: "past", request: 1, commits: [first.id], have: [] }); // pointless as soon as the next one comes
  await api.receive({ type: "past", request: 2, commits: [second.id, first.id, "f".repeat(40)], have: [] });
  await until("the past", () => told.some((m) => m.type === "past" && m.request === 2 && m.done));
  const past = told.filter((m) => m.type === "past" && m.line && m.request === 2).map((m) => JSON.parse(m.line));
  assert.deepStrictEqual(past.map((s) => s.commit), [second.id, first.id], "in the order asked, and only commits of this history");
  assert.ok(!told.some((m) => m.type === "past" && m.request === 1 && m.done), "the request that was overtaken is stopped");
  assert.ok(past[1].files.some((f: any[]) => f[0] === "src/greet.ts") && !past[1].files.some((f: any[]) => f[0].startsWith(".adhuc")));

  // An observer written today, after both commits, counts what they had. The
  // project is as it was; a commit of no history and an observer Adhuc does
  // not know are not asked about.
  fs.writeFileSync(path.join(dir, "greeting.star"), 'def observe():\n    return {"kind": "metric", "label": "greet", "value": read("src/greet.ts").count("greet")}\n');
  await until("an observer written after the commits", () => observer("greeting")?.status === "ok");
  assert.strictEqual(observer("greeting")?.observations[0].value, 0);
  const beforeWatch = workingState();
  const watched = (n: number) => told.filter((m) => m.type === "observed" && m.request === n);
  await api.receive({ type: "observe", request: 1, observer: "hog", commits: [first.id, second.id] }); // pointless as soon as the next one comes
  await api.receive({ type: "observe", request: 2, observer: "greeting", commits: [second.id, "f".repeat(40)] });
  await api.receive({ type: "observe", request: 2, want: [first.id, "f".repeat(40)] });
  await until("the observer on the past", () => watched(2).some((m) => m.done));
  const said = watched(2).flatMap((m) => m.lines).map((l: string) => JSON.parse(l));
  assert.strictEqual(said[0].observer.method, (observer("greeting") as any).method, "the program that ran is the one the page shows");
  const values = new Map(said.slice(1).map((s: any) => [s.commit, s.values[0]?.value]));
  assert.ok(values.get(second.id) === 0 && [...values.keys()].every((c) => [first.id, second.id].includes(c as string)), JSON.stringify(said));
  if (values.has(first.id)) {
    assert.strictEqual(values.get(first.id), (greetThen.match(/greet/g) ?? []).length); // (asked for late: the run may have been through)
  }
  assert.ok(!watched(1).some((m) => m.done), "the observer that was left is stopped");
  await api.receive({ type: "observe", request: 3, observer: "nobody", commits: [first.id] });
  assert.ok(watched(3)[0].error && watched(3)[0].done);
  assert.strictEqual(workingState(), beforeWatch, "observing the past leaves the project as it is");
  fs.rmSync(path.join(dir, "greeting.star"));

  await api.receive({ type: "openPast", commit: first.id, path: "src/greet.ts", line: 2 });
  const doc = vscode.window.activeTextEditor!.document;
  assert.strictEqual(doc.uri.scheme, "adhuc-past");
  assert.match(path.posix.basename(doc.uri.path), /^\[\d{4}-\d{2}-\d{2}\] greet\.ts$/, "the tab says when it is from");
  assert.strictEqual(doc.getText().replace(/\r\n/g, "\n"), greetThen, "the file as it was");
  await api.receive({ type: "openPast", commit: "f".repeat(40), path: "src/app.ts" });
  assert.strictEqual(vscode.window.activeTextEditor!.document.uri.toString(), doc.uri.toString(), "a commit that is not in the history opens nothing");
  assert.strictEqual(workingState(), beforePast, "the working tree, the index and HEAD are as they were");
  assert.strictEqual(JSON.stringify(seen.seen().latest), seenBefore, "looking at the past is not looking at the present");

  // 7. Setting up AI agents writes the CLI and the skill only once the user
  //    confirms, from the same engine build, and a skill Adhuc did not write is
  //    moved aside, never overwritten in place. (The home directory is a
  //    temporary one; the dialogs are answered by the test.)
  const home = process.env.ADHUC_AGENTS_HOME!;
  assert.ok(home && home.includes("adhuc-it-"), `the test must not touch the real home directory (${home})`);
  const foreign = path.join(home, ".agents", "skills", "adhuc");
  fs.mkdirSync(foreign, { recursive: true });
  fs.writeFileSync(path.join(foreign, "SKILL.md"), "someone else's skill\n");
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  let confirmation = "";
  try {
    w.showQuickPick = async (items: any[]) => items;
    w.showWarningMessage = async (_m: string, opts: { detail?: string }, ...buttons: string[]) => ((confirmation = opts?.detail ?? ""), buttons[0]);
    w.showInformationMessage = async () => undefined;
    await vscode.commands.executeCommand("adhuc.setupAgents");
  } finally {
    restore();
  }
  const cli = path.join(process.env.ADHUC_HOME!, "bin", process.platform === "win32" ? "adhuc.exe" : "adhuc");
  assert.match(confirmation, /SKILL\.md/, "the user is shown what will be written");
  assert.ok(fs.existsSync(cli), "the CLI is installed where the skill points");
  const skill = fs.readFileSync(path.join(home, ".claude", "skills", "adhuc", "SKILL.md"), "utf8");
  assert.ok(skill.includes(cli.replace(/\\/g, "/")), "the skill calls the installed CLI");
  const versions = JSON.parse(execFileSync(cli, ["version"], { encoding: "utf8" }));
  assert.ok(skill.includes(`adhuc-skill-version: "${versions.skill}"`), "skill and CLI come from the same build");
  assert.ok(!fs.readFileSync(path.join(foreign, "SKILL.md"), "utf8").includes("someone else's"), "the foreign skill was replaced");
  const backups = fs.readdirSync(path.join(process.env.ADHUC_HOME!, "backup"));
  assert.ok(
    backups.some((b) => fs.readFileSync(path.join(process.env.ADHUC_HOME!, "backup", b, "SKILL.md"), "utf8").includes("someone else's")),
    "the foreign skill was kept in the backup",
  );

  // 8. The permission can be taken back: the project's observers stop, the
  //    others keep running.
  w.showInformationMessage = async () => undefined;
  try {
    await vscode.commands.executeCommand("adhuc.disallowProjectObservers");
  } finally {
    restore();
  }
  await until("project observers stopped", () => {
    const s = api.snapshot();
    return !s.running && s.report && !s.report.observers.some((o) => o.source === "project") && s.report.pending?.some((p) => p.id === "todo");
  });
  assert.strictEqual(observer("loc")?.status, "ok");
  // Not on the past either.
  await api.receive({ type: "observe", request: 4, observer: "todo", commits: [first.id] });
  assert.deepStrictEqual(watched(4).map((m) => [m.lines.length, m.done, !!m.error]), [[0, true, true]]);

  // 9. A repository decides what .adhuc is. If it is a link to somewhere else,
  //    "+" must not create anything there.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "adhuc-outside-"));
  fs.renameSync(path.join(project, ".adhuc"), path.join(project, ".adhuc-moved"));
  fs.symlinkSync(outside, path.join(project, ".adhuc"), process.platform === "win32" ? "junction" : "dir");
  const steps = ["何か", "escape_test"];
  let refused = "";
  Object.assign(w, {
    showInputBox: async () => steps.shift(),
    showQuickPick: async (items: any[]) => items[0],
    showInformationMessage: async () => undefined,
    showErrorMessage: async (m: string) => ((refused = m), undefined),
  });
  try {
    await vscode.commands.executeCommand("adhuc.newObserver");
  } finally {
    restore();
    w.showErrorMessage = original.error;
  }
  assert.deepStrictEqual(fs.readdirSync(outside), [], "nothing was written outside the project");
  assert.match(refused, /プロジェクトの外/, "the user is told why");

  // 9b. Neither is a saved view.
  refused = "";
  w.showErrorMessage = async (m: string) => ((refused = m), undefined);
  try {
    await api.receive({ type: "saveView", compare: "call:x", title: "x" });
  } finally {
    w.showErrorMessage = original.error;
  }
  assert.deepStrictEqual(fs.readdirSync(outside), [], "no view was written outside the project");
  assert.match(refused, /プロジェクトの外/);
}

