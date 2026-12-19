// The tour's sample project: a small Todo app in stages (media/tour.txt).
// Each stage is written to a temporary folder and observed by the real engine,
// the same way a user's project is, so what the tour shows is computed. This
// module does not use the VS Code API: the tests and the browser harness for
// the webview (tools/webview) use it as is.
import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export interface TourStage {
  request: string; // what was asked of the AI agent at this stage
  files: Record<string, string>; // the whole project at this stage
}

// parseTour reads media/tour.txt: "=== <request>" starts a stage, "--- <path>"
// a file; a stage carries over every file it does not write.
export function parseTour(text: string): TourStage[] {
  const stages: TourStage[] = [];
  let file: string | undefined;
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    if (line.startsWith("=== ")) {
      const prev = stages[stages.length - 1];
      stages.push({ request: line.slice(4).trim(), files: { ...(prev ? prev.files : {}) } });
      file = undefined;
    } else if (line.startsWith("--- ") && stages.length) {
      file = line.slice(4).trim();
      stages[stages.length - 1].files[file] = "";
    } else if (file !== undefined) {
      const files = stages[stages.length - 1].files;
      files[file] += line + "\n";
    }
  }
  for (const s of stages) {
    for (const f of Object.keys(s.files)) {
      s.files[f] = s.files[f].replace(/\n+$/, "\n");
    }
  }
  return stages;
}

// observeTour observes every stage with the engine and returns the reports.
// The user's own observers are left out (ADHUC_HOME points to an empty
// folder), so the tour is the same for everyone; the sample's own observer
// (.adhuc/observers in a later stage) runs as a project observer. On the stages
// before it was written it runs too: what it says about them is put in "later",
// as a project's past is observed with the observers of today.
export async function observeTour(exe: string, stages: TourStage[]): Promise<unknown[]> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adhuc-tour-"));
  try {
    const home = path.join(base, "home");
    fs.mkdirSync(path.join(home, "observers"), { recursive: true });
    for (const [rel, content] of Object.entries(stages[stages.length - 1].files)) {
      if (rel.startsWith(".adhuc/observers/")) {
        fs.writeFileSync(path.join(home, "observers", path.posix.basename(rel)), content);
      }
    }
    const env = { ...process.env, ADHUC_HOME: home };
    const reports: unknown[] = [];
    for (let i = 0; i < stages.length; i++) {
      const root = path.join(base, String(i + 1));
      for (const [rel, content] of Object.entries(stages[i].files)) {
        const file = path.join(root, ...rel.split("/"));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
      }
      const out = await new Promise<string>((resolve, reject) =>
        execFile(exe, ["run", "--root", root, "--files", "--syntax", "--project"], { env, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) =>
          err ? reject(new Error(stderr.trim() || err.message)) : resolve(stdout),
        ),
      );
      const report = JSON.parse(out) as { root: string; engine: string; observers: { source: string; path?: string; method?: string }[]; later?: unknown[]; dirs?: unknown };
      // The folder is temporary: paths are kept relative to the sample.
      report.root = "";
      delete report.dirs;
      for (const ob of report.observers) {
        ob.method = ob.path ? "tour" : `builtin:${report.engine}`;
        if (ob.path) {
          ob.path = path.relative(root, ob.path).split(path.sep).join("/");
        }
      }
      report.later = report.observers.filter((ob) => ob.source === "user");
      report.observers = report.observers.filter((ob) => ob.source !== "user");
      reports.push(report);
    }
    return reports;
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}
