// The tour's sample observed by the built engine, for the browser harness:
//   node tools/webview/tour.js > tools/webview/tour.json   (after npm run build in extension/)
// then open ...?report=report.json&tour=1 (or press 使い方).
const fs = require("fs");
const path = require("path");
const ext = path.join(__dirname, "..", "..", "extension");
const { parseTour, observeTour } = require(path.join(ext, "out", "tour.js"));
const exe = path.join(ext, "bin", process.platform === "win32" ? "adhuc.exe" : "adhuc");
const stages = parseTour(fs.readFileSync(path.join(ext, "media", "tour.txt"), "utf8"));
observeTour(exe, stages).then((reports) => process.stdout.write(JSON.stringify({ stages: stages.map((s, i) => ({ request: s.request, report: reports[i] })) })));
