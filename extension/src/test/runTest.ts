// Launches VS Code on a throwaway project with this extension loaded and runs
// suite.ts inside it. Set VSCODE_PATH to use an installed VS Code instead of
// downloading one, or VSCODE_VERSION to pick the version to download.
import { runTests } from "@vscode/test-electron";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adhuc-it-"));
  const project = path.join(tmp, "project");
  fs.mkdirSync(path.join(project, "src"), { recursive: true });
  fs.writeFileSync(path.join(project, "src", "app.ts"), "export const a = 1;\n// TODO: split this file\n");
  fs.writeFileSync(path.join(project, "src", "greet.ts"), "export function greet(name: string) {\n  console.log(name);\n}\n");
  fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ dependencies: { react: "^18.0.0" } }));
  // A cloned repository must not be able to choose the executable Adhuc runs.
  // If this setting were honoured the engine would fail to start and the
  // suite would see the error.
  fs.mkdirSync(path.join(project, ".vscode"));
  fs.writeFileSync(path.join(project, ".vscode", "settings.json"), JSON.stringify({ "adhuc.enginePath": path.join(tmp, "not-the-engine.exe") }));
  execFileSync("git", ["init", "-q"], { cwd: project });

  await runTests({
    vscodeExecutablePath: process.env.VSCODE_PATH || undefined,
    // VSCODE_VERSION=min tests the oldest VS Code package.json claims to support.
    version: process.env.VSCODE_VERSION === "min" ? require("../../package.json").engines.vscode.replace(/^\^/, "") : process.env.VSCODE_VERSION || undefined,
    extensionDevelopmentPath: path.resolve(__dirname, "..", ".."),
    extensionTestsPath: path.resolve(__dirname, "suite"),
    launchArgs: [project, "--disable-extensions", "--disable-workspace-trust", "--skip-welcome", "--user-data-dir", path.join(tmp, "user-data")],
    extensionTestsEnv: { ADHUC_HOME: path.join(tmp, "home"), ADHUC_TEST_PROJECT: project, ADHUC_AGENTS_HOME: path.join(tmp, "userhome") },
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
