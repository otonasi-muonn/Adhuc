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
  const env = { ...process.env, ADHUC_CACHE: path.join(dir, ".git", "adhuc-cache") };
  return (args, input) => execFileSync(ENGINE, ["history", "--root", dir, ...args], { input: input || "", encoding: "utf8", env }).trim().split("\n");
}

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
