// The tour tells a story about its sample (media/tour.txt). The webview reads
// every number and name in it from what Adhuc counts, and says the story's
// sentences only when the counts agree; this test makes sure they do, with
// the built engine, so that a change to the sample, the parser or the model
// cannot quietly turn the tour into a drawing of something Adhuc no longer finds.
//
//   npm run test:model
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const M = require("../media/model.js");
const T = require("../media/trend.js");
const { parseTour, observeTour } = require("../out/tour.js");

const ENGINE = (() => {
  const exe = process.platform === "win32" ? "adhuc.exe" : "adhuc";
  const specific = path.join(__dirname, "..", "bin", `${process.platform}-${process.arch}`, exe);
  return fs.existsSync(specific) ? specific : path.join(__dirname, "..", "bin", exe);
})();

test("the tour's sample shows what the tour says it shows", async () => {
  const stages = parseTour(fs.readFileSync(path.join(__dirname, "..", "media", "tour.txt"), "utf8"));
  assert.equal(stages.length, 5);
  assert.equal(stages[1].files["index.html"], stages[0].files["index.html"], "a stage keeps the files it does not write");

  const reports = await observeTour(ENGINE, stages);
  for (const r of reports) {
    assert.ok(r.syntax && r.syntax.status === "ok", "the structure is read");
    for (const ob of r.observers) assert.ok(ob.source !== "user", "the user's own observers stay out of the tour");
    assert.equal(r.root, "", "nothing of the temporary folder is kept");
  }
  const models = reports.map((r) => M.build(r));
  const finds = models.map((m) => M.discoveries(m, { limit: 24 }));
  const snaps = models.map((m, i) => M.snapshot(m, reports[i], { found: finds[i], views: [] }));
  const names = (m, list) => list.map((st) => M.unitLabel(m.units[st.unit]));

  // 1 -> 2: saving is asked for; toggling is the one place that does not save.
  const grew = M.changes(snaps[0], snaps[1]).functions;
  assert.ok(grew.added.length > 0 && grew.changed.length > 0, "new stars and changed stars to ring");
  assert.ok(!grew.changed.some((f) => f.id === "app.js::toggleTodo"), "toggleTodo was left as it was");
  const rule = finds[1].find((d) => d.type === "rule");
  assert.ok(rule, "a place unlike the rest is found");
  assert.deepEqual([rule.pivot.id, rule.with.id, rule.n, rule.held], ["call:render", "call:saveTodos", 5, 4]);
  assert.deepEqual(names(models[1], rule.exceptions), ["toggleTodo"]);

  // 3: the archive's list is drawn by a copy of render, in another folder.
  const pair = finds[2].find((d) => d.type === "similar");
  assert.ok(pair, "a look-alike is found");
  assert.deepEqual([pair.a.id, pair.b.id].sort(), ["app.js::render", "archive/archive.js::renderArchive"]);

  // 4: fixed and merged; nothing stands out any more.
  assert.equal(finds[3].length, 0);
  assert.ok(M.changes(snaps[2], snaps[3]).functions.changed.some((f) => f.id === "app.js::toggleTodo"));
  assert.ok(models[3].unitById.has("view.js::renderList"));

  // 5: an observer is added, and lights up the functions that save.
  const saving = reports[4].observers.find((o) => o.id === "saving");
  assert.equal(saving && saving.status, "ok");
  assert.ok(saving.observations.find((o) => o.kind === "metric").value >= 5);
  assert.ok([...models[4].features.values()].some((f) => f.observer === "saving" && f.sites.some((s) => M.unitLabel(models[4].units[s.unit]) === "toggleTodo")));
  // It is counted back through the stages before it was written: the number
  // rises where saving was added, and where toggling was made to save.
  const trend = T.fixed(stages.map((_, i) => ({ id: i })), reports);
  trend.follow({ id: "saving" });
  const through = stages.map((_, i) => trend.point(i, "metric:保存している場所").v);
  assert.deepEqual([through[0], through[1] > 0, through[3] > through[2]], [0, true, true], through.join());
  assert.equal(M.changes(snaps[3], snaps[4]).observers.find((o) => o.id === "saving").kind, "new");
});
