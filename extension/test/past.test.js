// The project's past as the page holds it, on what the engine really prints:
// a repository with a few commits is read by the built engine (bin/) and goes
// through media/past.js as it does in the webview.
//
//   npm run test:model
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const M = require("../media/model.js");
const P = require("../media/past.js");
const T = require("../media/trend.js");

const ENGINE = (() => {
  const exe = process.platform === "win32" ? "adhuc.exe" : "adhuc";
  const specific = path.join(__dirname, "..", "bin", `${process.platform}-${process.arch}`, exe);
  return fs.existsSync(specific) ? specific : path.join(__dirname, "..", "bin", exe);
})();

// Each commit: what it writes (null deletes).
const COMMITS = [
  { "src/a.js": "function one() { go(); }\nfunction two() { go(); stay(); }\n", "src/same.js": "function same() { x(); }\n", "README.md": "1\n" },
  { "src/a.js": "function one() { go(); go(); }\nfunction three() { go(); }\n", "README.md": "2\n" },
  { "src/a.js": null, "lib/a.js": "function one() { go(); go(); }\nfunction three() { go(); }\n", "src/b.js": "function b() { x(); }\n" },
];

function repository(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adhuc-past-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q");
  COMMITS.forEach((files, i) => {
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(dir, name);
      if (text === null) fs.rmSync(file);
      else fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text);
    }
    git("add", "-A");
    git("commit", "-q", "-m", `commit ${i}`);
  });
  const home = path.join(dir, ".git", "adhuc-home");
  const env = { ...process.env, ADHUC_CACHE: path.join(dir, ".git", "adhuc-cache"), ADHUC_HOME: home };
  const engine = (args, input) => execFileSync(ENGINE, ["history", "--root", dir, ...args], { input: input || "", encoding: "utf8", env }).trim().split("\n");
  // An observer of the user's own, which no commit knows of.
  engine.observer = (id, code) => (fs.mkdirSync(path.join(home, "observers"), { recursive: true }), fs.writeFileSync(path.join(home, "observers", id + ".star"), code));
  return engine;
}

// The page reads the past through a light model. Whatever it says is what the
// full model of the same commit says.
test("the light model of a commit says what the full one says", (t) => {
  const engine = repository(t);
  const h = P.create(() => {});
  h.list(JSON.parse(engine([])[0]));
  const ids = h.commits.map((c) => c.id);
  h.ask(ids, [], 0);
  for (const line of engine(["--at", ids.join(","), "--have", "-"])) h.receive({ request: 1, line });
  for (const id of ids) {
    const full = M.build(h.report(id));
    const light = h.model(h.report(id));
    const unit = (u) => [u.id, u.index, u.kind, u.name, u.path, u.line, u.end, u.depth, u.hash, u.count];
    assert.deepEqual(light.units.map(unit), full.units.map(unit));
    assert.deepEqual([...light.files.keys()], [...full.files.keys()]);
    assert.deepEqual(M.neighbours(light, { k: 6, min: 0 }), M.neighbours(full, { k: 6, min: 0 }));
    for (const u of full.units) assert.equal(M.unitAt(light, u.path, u.line), M.locate(full, u.path, u.line).unit);
    assert.deepEqual(light.units.map((u) => [...u.feats.keys()].sort()), full.units.map((u) => [...u.feats.keys()].sort()), "and the rest when it is asked for");
  }
});

test("the lines at each commit are the real ones, or unknown", (t) => {
  const engine = repository(t);
  const [first, ...rest] = engine([]);
  const scales = rest.map((l) => JSON.parse(l));
  const history = JSON.parse(first);
  const count = (i) => Object.values(COMMITS.slice(0, i + 1).reduce((all, c) => ({ ...all, ...c }), {})).reduce((n, text) => n + (text ? text.split("\n").length - 1 : 0), 0);
  const h = P.create(() => {});
  h.list(history);
  h.addScales(scales.slice(0, 2), false);
  assert.equal(h.lines, null, "not before all are there");
  h.addScales(scales.slice(2), true);
  assert.deepEqual(h.lines, [count(0), count(1), count(2)]);

  // A history that begins midway is counted back from the newest commit.
  const midway = { ...history, commits: history.commits.slice(0, 2), truncated: true };
  h.list(midway);
  h.addScales(scales.slice(0, 2), true);
  assert.equal(h.lines, null, "a sum of changes is not a number of lines");
  h.addScales([], true, count(2));
  assert.deepEqual(h.lines, [count(1), count(2)]);
});

test("an observer of today on the past: numbers, and why there is none", (t) => {
  const engine = repository(t);
  const observer = (word) => `def observe():
    readme = read("README.md").strip()
    if readme == "1":
        return skip("対象がない")
    n = len([p for p in files("*.js") if "${word}" in read(p)])
    return [{"kind": "metric", "label": "数", "unit": "個", "value": n}] + ([{"kind": "items", "label": "名前", "items": []}] if files("lib/*") else [])
`;
  engine.observer("mine", observer("stay"));
  const sent = [];
  const trend = T.create((msg) => sent.push(msg));
  const h = P.create(() => {});
  h.list(JSON.parse(engine([])[0]));
  const [c0, c1, c2] = h.ids;
  const run = (msg) => engine(["--at", "-", "--observe", msg.observer], msg.commits.join("\n") + "\n\n");
  const method = (lines) => JSON.parse(lines[0]).observer.method;

  const m1 = method(run({ observer: "mine", commits: [c0] }));
  trend.follow({ id: "mine", method: m1 }, h.ids, c2);
  assert.deepEqual([sent.length, sent[0].commits], [1, [c2, c0, c1]], "where the user is comes first");
  trend.follow({ id: "mine", method: m1 }, h.ids, c1);
  assert.equal(sent.length, 1, "what is running is not started again");
  const lines = run(sent[0]);
  assert.deepEqual(trend.receive({ request: sent[0].request, lines: lines.slice(0, 2) }), [c2]);
  assert.deepEqual(trend.point(c2, "metric:数"), { v: 0, more: undefined }, "a real zero");
  assert.deepEqual(trend.point(c0, "metric:数"), { gap: "waiting" }, "not counted yet is not a zero");
  trend.receive({ request: sent[0].request, lines: lines.slice(2), done: true });
  assert.deepEqual(trend.point(c0, "metric:数"), { gap: "skipped", text: "対象がない" });
  assert.equal(trend.point(c1, "items:名前").gap, "absent", "the observer gave no such number there");
  assert.deepEqual(trend.point(c2, "items:名前"), { v: 0, more: undefined });
  assert.equal(trend.result(c2).observations[0].value, 0, "all it said is there too");
  assert.deepEqual([trend.count().done, trend.count().running], [3, false]);
  trend.follow(null, h.ids);
  trend.follow({ id: "mine", method: m1 }, h.ids, c2);
  assert.equal(sent.length, 1, "nothing is counted twice: commits do not change");

  // Another program is another question, with its own answers. If the file
  // changed again after the page heard of it, what comes is not taken.
  engine.observer("mine", observer("go"));
  const m2 = method(run({ observer: "mine", commits: [c0] }));
  trend.follow({ id: "mine", method: m2 }, h.ids, c2);
  assert.equal(trend.point(c2, "metric:数").gap, "waiting", "the old program's number is not shown for the new one");
  engine.observer("mine", observer("x"));
  assert.deepEqual(trend.receive({ request: sent[1].request, lines: run(sent[1]) }), []);
  assert.equal(trend.point(c2, "metric:数").gap, "none");
  assert.match(trend.count().stopped, /方法が変わりました/);
  assert.equal(sent[2].observer, null, "and the run is stopped");

  // Looking at another observer stops the one before; late answers are let go.
  trend.follow({ id: "loc", method: "builtin:x" }, h.ids, c0);
  trend.follow({ id: "mine", method: m1 }, h.ids, c0);
  assert.deepEqual([sent[4].observer, sent.length], [null, 5]);
  assert.deepEqual(trend.receive({ request: sent[3].request, lines: lines.slice(1), done: true }), []);

  // A failure is said as one, and what did come stays.
  trend.follow({ id: "other", method: "builtin:x" }, h.ids, c0);
  trend.receive({ request: sent[5].request, lines: [JSON.stringify({ commit: c0, status: "error", error: "boom", values: [], result: {} })], done: true, error: "stopped" });
  assert.deepEqual([trend.point(c0, "metric:数"), trend.point(c1, "metric:数"), trend.count().stopped], [{ gap: "error", text: "boom" }, { gap: "none" }, "stopped"]);
});

test("the past is asked for once, and put together as the present is", (t) => {
  const engine = repository(t);
  const sent = [];
  const h = P.create((msg) => sent.push(msg));
  h.list(JSON.parse(engine([])[0]));
  assert.deepEqual(h.commits.map((c) => c.subject), ["commit 0", "commit 1", "commit 2"], "oldest first");
  const [c0, c1, c2] = h.commits.map((c) => c.id);
  const answer = () => {
    const msg = sent[sent.length - 1];
    for (const line of engine(["--at", msg.commits.join(","), "--have", "-"], msg.have.join("\n"))) h.receive({ request: msg.request, line });
    h.receive({ request: msg.request, done: true });
  };

  h.ask([c1, c0], [], 1);
  h.ask([c1, c0], [], 1);
  assert.equal(sent.length, 1, "what is on its way is not asked for again");
  assert.equal(h.ready(c0), false);
  answer();
  assert.ok(h.ready(c0) && h.ready(c1));
  const m = M.build(h.report(c0));
  assert.deepEqual(m.units.filter((u) => u.kind !== "file").map((u) => u.id).sort(), ["src/a.js::one", "src/a.js::two", "src/same.js::same"]);

  // What the page has is not sent again; an answer to an older question is let go.
  h.ask([c2], [], 2);
  assert.equal(sent[1].have.length, 3, "the structures of two a.js and same.js are there");
  h.receive({ request: sent[0].request, done: true, error: "late" });
  assert.equal(h.ready(c2), false);
  answer();
  assert.equal(h.error(c2), "");

  // What does not come is said, not waited for.
  const missing = P.create((msg) => sent.push(msg));
  missing.list({ commits: [{ id: "x", time: 0, subject: "" }] });
  missing.ask(["x"], [], 0);
  missing.receive({ request: 1, done: true, error: "gone" });
  assert.equal(missing.error("x"), "gone");

  // A commit against the one before it: what was added, changed and removed,
  // by function; a file of another language by itself.
  const d = h.diff(c0, c1);
  const ids = (list) => list.map((f) => f.id);
  assert.deepEqual([ids(d.functions.added), ids(d.functions.changed), ids(d.functions.removed)], [["src/a.js::three"], ["src/a.js::one"], ["src/a.js::two"]]);
  assert.deepEqual(d.gone.map((u) => u.id), ["src/a.js::two"], "a star that went is there to be drawn");
  assert.equal(d.stars.added + d.stars.changed + d.stars.removed, 3);
  const after = M.build(h.report(c1));
  const marked = [...P.marks(after, d)].map(([i, mark]) => `${after.units[i].id}:${mark}`).sort();
  assert.deepEqual(marked.filter((x) => x.includes("a.js")), ["src/a.js::one:changed", "src/a.js::three:new"]);

  // A file that moved is the same file: nothing in it is new or gone.
  const moved = h.diff(c1, c2);
  assert.deepEqual(moved.files.moved, [{ from: "src/a.js", to: "lib/a.js" }]);
  assert.deepEqual(moved.functions.removed, []);
  assert.ok(moved.functions.added.every((f) => f.id.startsWith("src/b.js::")), JSON.stringify(moved.functions.added));
});
