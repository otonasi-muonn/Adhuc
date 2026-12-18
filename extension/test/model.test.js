// The core of the view, checked on what the engine really reports: a fixture
// project is observed by the built engine (bin/), and its report goes through
// media/model.js as it does in the webview.
//
//   node --test test/
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const M = require("../media/model.js");

const ENGINE = (() => {
  const exe = process.platform === "win32" ? "adhuc.exe" : "adhuc";
  const specific = path.join(__dirname, "..", "bin", `${process.platform}-${process.arch}`, exe);
  return fs.existsSync(specific) ? specific : path.join(__dirname, "..", "bin", exe);
})();

// Three patterns from real code (Adhuc 0.2's map and Code Grimoire): the
// same counts, with differences in where things are.
const FILES = {
  "src/draw.js": `export function arcBand(ctx, r0, r1) {
  ctx.beginPath();
  ctx.arc(0, 0, r1, 0, 1);
  ctx.arc(0, 0, r0, 1, 0, true);
  ctx.closePath();
}

export function draw(ctx, rings) {
  for (const r of rings) {
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, 7);
    ctx.stroke();
  }
  for (let i = 0; i < 120; i++) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.stroke();
  }
  for (const s of stars) {
    ctx.beginPath();
    ctx.arc(s.x, s.y, 2, 0, 7);
    ctx.fill();
  }
}
`,
  "src/loading.ts": `import { render } from "pixi.js";
export function recover() {
  state.isLoading = false;
  callbacks.stopParticleLoading();
  callbacks.updateStatusText();
}
export function onDone(msg: any) {
  switch (msg.type) {
    case "DONE":
      state.isLoading = false;
      callbacks.stopParticleLoading();
      callbacks.updateStatusText();
      break;
  }
}
export function onGraph() {
  if (!graph) {
    state.isLoading = false;
    callbacks.updateStatusText();
    return;
  }
}
export function onError() {
  state.isLoading = false;
  renderError();
}
`,
  "src/worker.ts": `function init() {
  sendPositions(1);
  sendDone();
}
function focus() {
  sendPositions(1);
  sendDone();
}
function layout() {
  sendPositions(1);
  sendDone();
}
function step(frame: number) {
  sendPositions(frame / 30);
  if (frame >= 30) {
    sendDone();
  }
}
`,
  "package.json": JSON.stringify({ dependencies: { "pixi.js": "^8.0.0", "d3-force": "^3.0.0" } }, null, 2),
};

// An observer written without knowing any other: where drawing is committed.
const COMMIT = `title = "描画の確定"
def observe():
    items = []
    for path in files("*.js"):
        for i, line in enumerate(read(path).splitlines()):
            if "ctx.stroke()" in line or "ctx.fill()" in line:
                items.append({"label": line.strip(), "path": path, "line": i + 1})
    return {"kind": "items", "label": "描画の確定", "items": items}
`;

function setup(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adhuc-model-"));
  const project = path.join(dir, "project");
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(project, name)), { recursive: true });
    fs.writeFileSync(path.join(project, name), body);
  }
  execFileSync("git", ["init", "-q"], { cwd: project });
  const home = path.join(dir, "home");
  fs.mkdirSync(path.join(home, "observers"), { recursive: true });
  return { dir, project, home };
}

function observe(s, only) {
  const env = { ...process.env, ADHUC_HOME: s.home, ADHUC_CACHE: path.join(s.dir, "cache") };
  const out = execFileSync(ENGINE, ["run", "--root", s.project, "--files", "--syntax", "--only", only], { env, encoding: "utf8", maxBuffer: 64 << 20 });
  return M.build(JSON.parse(out));
}

test("a feature's places are compared by what follows each of them in its block", () => {
  const s = setup(FILES);
  const m = observe(s, "loc");
  const c = M.compare(m, "call:ctx.beginPath");
  assert.equal(c.sites.length, 4);
  const col = (id) => c.columns.findIndex((x) => x.feature.id === id);
  const arc = col("call:ctx.arc");
  assert.equal(c.columns[arc].count, 3, "ctx.arc follows 3 of 4");
  const without = c.sites.filter((x) => !x.cells[arc]);
  assert.deepEqual(without.map((x) => x.stmt.line), [15], "the one without arc is the moveTo loop");
  // Columns are what at least two places share: arc and stroke. By those, the
  // arcBand and star-loop places look alike; with every feature, all differ.
  assert.equal(c.groups.length, 3);
  assert.equal(M.compare(m, "call:ctx.beginPath", { all: true }).groups.length, 4);

  // The rule with an exception, and one where the difference is nesting.
  const found = M.discoveries(m, { limit: 100 });
  const rule = (p, w) => found.find((d) => d.type === "rule" && d.pivot.id === p && d.with.id === w);
  const loading = M.compare(m, "assign:state.isLoading = false");
  assert.equal(loading.sites.length, 4);
  assert.equal(loading.columns.find((x) => x.feature.id === "call:callbacks.updateStatusText").count, 3);
  assert.ok(!loading.columns.some((x) => x.feature.id === "assign:state.isLoading ="), "the pivot itself is not a column");
  const done = rule("call:sendPositions", "call:sendDone");
  assert.ok(done && done.rule === "position", "sendDone follows sendPositions everywhere, once only nested");
  assert.deepEqual(done.exceptions.map((x) => x.line), [14], "the place in step(), where sendDone is inside an if");
});

test("an observer added later gives the old features a new reading", () => {
  const s = setup(FILES);
  const before = observe(s, "loc");
  const findsWith = (m, id) => M.discoveries(m, { limit: 100 }).filter((d) => d.type === "rule" && (d.with.id === id || d.pivot.id === id));
  assert.equal(findsWith(before, "o:commit/描画の確定").length, 0);

  fs.writeFileSync(path.join(s.home, "observers", "commit.star"), COMMIT);
  const after = observe(s, "loc,commit");
  // The observer's items land on statements, so the comparison of
  // ctx.beginPath() gains a column no structure could give: "committed".
  const c = M.compare(after, "call:ctx.beginPath");
  const commit = c.columns.find((x) => x.feature.id === "o:commit/描画の確定");
  assert.ok(commit, "the new observer is a column of an old comparison");
  assert.equal(commit.count, 3, "3 of 4 are committed");
  const i = c.columns.indexOf(commit);
  assert.deepEqual(c.sites.filter((x) => !x.cells[i]).map((x) => M.unitLabel(x.unit)), ["arcBand"], "the one that is not is arcBand (its caller fills)");
  assert.ok(findsWith(after, "o:commit/描画の確定").length > 0, "and it is found without being asked for");
});

test("observers that never heard of each other meet by key", () => {
  const s = setup(FILES);
  const m = observe(s, "dependencies,imports");
  const [match] = M.matches(m);
  assert.ok(match, "dependencies and imports are lined up by package name");
  assert.deepEqual(match.columns.map((c) => c.observer).sort(), ["dependencies", "imports"]);
  assert.equal(match.shared, 1);
  assert.deepEqual(match.missing.map((r) => r.key), ["d3-force"], "declared, never imported");
});

test("lines fall in the innermost function and statement", () => {
  const s = setup(FILES);
  const m = observe(s, "loc");
  const at = (line) => {
    const p = M.locate(m, "src/draw.js", line);
    return [M.unitLabel(m.units[p.unit]), p.stmt ? p.stmt.line : null];
  };
  assert.deepEqual(at(1), ["arcBand", null], "a function's first line belongs to the function");
  assert.deepEqual(at(11), ["draw", 11]);
  assert.deepEqual(at(9), ["draw", 9], "a loop's header line is the loop");
  assert.deepEqual(at(7), ["draw.js", null], "between functions: the file");
});

test("a change in the code changes the comparison", () => {
  const s = setup(FILES);
  assert.equal(M.compare(observe(s, "loc"), "call:ctx.beginPath").columns.find((x) => x.feature.id === "call:ctx.arc").count, 3);
  fs.writeFileSync(path.join(s.project, "src/draw.js"), FILES["src/draw.js"].replace("ctx.moveTo(i, 0);", "ctx.arc(i, 0, 1, 0, 7);"));
  const c = M.compare(observe(s, "loc"), "call:ctx.beginPath");
  assert.equal(c.columns.find((x) => x.feature.id === "call:ctx.arc").count, 4);
});
