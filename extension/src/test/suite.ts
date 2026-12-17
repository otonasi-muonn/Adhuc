// The MVP loop inside a real VS Code: observe a project, add an observer the
// way an AI agent would (by writing a file), see it reflected in Adhuc and in
// the Problems panel, then change the code and see the saved observer reused.
import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";

const TODO_OBSERVER = `title = "TODO"

def observe():
    items = []
    for path in files("*.ts"):
        for i, line in enumerate(read(path).splitlines()):
            if "TODO" in line:
                items.append({"message": line.strip(), "path": path, "line": i + 1, "severity": "warning"})
    return [{"kind": "metric", "value": len(items)}, {"kind": "findings", "items": items}]
`;

type Snapshot = {
  running: boolean;
  generation: number;
  error?: string;
  report?: { observers: { id: string; source: string; status: string; error?: string; observations: any[] }[] };
};

async function until<T>(what: string, check: () => T | undefined | false, timeoutMs = 30000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = check();
    if (value) {
      return value;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

export async function run() {
  const project = process.env.ADHUC_TEST_PROJECT!;
  const ext = vscode.extensions.getExtension("otonasi-muonn.adhuc")!;
  const api: { snapshot(): Snapshot } = await ext.activate();
  const observer = (id: string) => {
    const s = api.snapshot();
    assert.ok(!s.error, s.error);
    return !s.running ? s.report?.observers.find((o) => o.id === id) : undefined;
  };

  // 1. The built-in observers see the real project.
  const loc = await until("built-in loc observer", () => observer("loc"));
  assert.strictEqual(loc.status, "ok", loc.error);
  assert.strictEqual(loc.observations[0].value, 2, "src/app.ts has 2 lines");
  const deps = await until("dependencies observer", () => observer("dependencies"));
  assert.strictEqual(deps.observations[0].value, 1, "react is the only dependency");

  // 2. An observer is added by writing a file, nothing else.
  const dir = path.join(project, ".adhuc", "observers");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "todo.star"), TODO_OBSERVER);

  // 3. It appears in Adhuc and its findings appear as VS Code problems.
  const todo = await until("added observer", () => observer("todo"));
  assert.strictEqual(todo.status, "ok", todo.error);
  assert.strictEqual(todo.source, "project");
  assert.strictEqual(todo.observations[0].value, 1);
  const app = vscode.Uri.file(path.join(project, "src", "app.ts"));
  const diags = await until("diagnostic from findings", () => vscode.languages.getDiagnostics(app).length === 1 && vscode.languages.getDiagnostics(app));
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

  // 6. The panel opens.
  await vscode.commands.executeCommand("adhuc.open");
}
