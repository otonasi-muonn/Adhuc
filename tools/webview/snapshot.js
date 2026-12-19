// What the webview would store as "last looked at" for a report, so the
// harness can show the changes since then:
//   node tools/webview/snapshot.js old-report.json [views.json] > tools/webview/baseline.json
// then open ...?report=report.json&baseline=baseline.json
const fs = require("fs");
const M = require("../../extension/media/model.js");
const report = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const views = process.argv[3] ? JSON.parse(fs.readFileSync(process.argv[3], "utf8")) : [];
const m = M.build(report);
const found = M.discoveries(m, { limit: 24 });
process.stdout.write(JSON.stringify(M.snapshot(m, report, { found, views, at: Date.now() - 26 * 3600 * 1000 })));
