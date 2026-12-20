// What reading the past costs on a repository, and how much of it is saved by
// reading each content once. Prints one JSON object (see docs/measurements.md).
//
//   node tools/measure/history.js <adhuc> <repository> <commits> [runs] [peakmem] [observers]
//
// adhuc and peakmem (tools/measure/peakmem, Windows only) are built executables.
// The newest <commits> commits of the first-parent history are measured, as
// Adhuc sees them. Counts of files and blobs come from git alone; the number of
// parses is the number of entries that appear in an empty cache. observers is
// a list of IDs (loc,long_functions unless given; "none" for none). The cache is
// in a folder of its own: nothing of the user's, or of the repository, is changed.
const { execFileSync, spawn } = require("child_process");
const fs = require("fs"), os = require("os"), path = require("path");
const [adhuc, repo, count, runs = "3", peakmem, observers = "loc,long_functions"] = process.argv.slice(2);
const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", maxBuffer: 1 << 30 });
// linesOf counts the lines of blobs as an editor does, without a checkout.
const linesOf = (ids) => {
  const b = execFileSync("git", ["-C", repo, "cat-file", "--batch"], { input: ids.join("\n") + "\n", maxBuffer: 1 << 30 });
  let lines = 0;
  for (let i = 0; i < b.length; ) {
    const e = b.indexOf(10, i), end = e + 1 + Number(b.subarray(i, e).toString().split(" ")[2]);
    for (let k = b.indexOf(10, e + 1); k >= 0 && k < end; k = b.indexOf(10, k + 1)) lines++;
    if (end > e + 1 && b[end - 1] !== 10) lines++;
    i = end + 1;
  }
  return lines;
};
const cache = fs.mkdtempSync(path.join(os.tmpdir(), "adhuc-measure-"));
const empty = () => fs.rmSync(cache, { recursive: true, force: true });
const median = (l) => [...l].sort((a, b) => a - b)[l.length >> 1];
const say = (...a) => process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${path.basename(repo)} ${a.join(" ")}\n`);

// What engine/syntax.go reads the structure of.
const MAX_PARSE = 1 << 20;
const EXT = { ".ts": "typescript", ".mts": "typescript", ".cts": "typescript", ".tsx": "tsx", ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript" };
const lang = (p) => (/\.(d\.ts|min\.js)$/i.test(p) ? "" : EXT[path.extname(p).toLowerCase()] || "");

// run starts the engine and hands over its lines as they come.
function run(args, input, onLine) {
  return new Promise((done) => {
    const t0 = performance.now();
    const full = ["history", "--root", repo, ...args];
    const p = peakmem ? spawn(peakmem, [adhuc, ...full], { env: { ...process.env, ADHUC_CACHE: cache } }) : spawn(adhuc, full, { env: { ...process.env, ADHUC_CACHE: cache } });
    let errors = "", rest = [], first = 0, lines = 0, bytes = 0;
    p.stderr.on("data", (d) => (errors += d));
    p.stdout.on("data", (d) => {
      bytes += d.length;
      for (let a = 0; ; ) {
        const b = d.indexOf(10, a);
        if (b < 0) return void rest.push(d.subarray(a));
        rest.push(d.subarray(a, b));
        lines++;
        if (onLine(Buffer.concat(rest), lines) && !first) first = performance.now() - t0;
        rest = [];
        a = b + 1;
      }
    });
    p.on("close", (code) => {
      const m = errors.match(/\{"peakProcessMB":(\d+),"peakAllMB":(\d+)/);
      done({ ms: performance.now() - t0, first, lines, bytes, code, error: errors.replace(/\{"peakProcessMB".*\n?/, "").trim().slice(0, 300), peakProcessMB: m ? +m[1] : 0, peakAllMB: m ? +m[2] : 0 });
    });
    p.stdin.on("error", () => {});
    p.stdin.end(input || "");
  });
}

const entries = () => (fs.existsSync(path.join(cache, "syntax")) ? fs.readdirSync(path.join(cache, "syntax"), { recursive: true }).filter((f) => String(f).endsWith(".json")) : []);

// structures reads the structure of all the commits the way the page does: at
// most 64 at a time, saying which ones it has.
async function structures(commits, known = []) {
  const have = new Set(known), skipped = new Map();
  let ms = 0, peakProcessMB = 0, peakAllMB = 0, bytes = 0, error = "", first = 0;
  for (let i = 0; i < commits.length; i += 64) {
    const held = [...have].join("\n");
    const r = await run(["--at", commits.slice(i, i + 64).join(","), "--have", "-"], held, (line) => {
      const s = JSON.parse(line);
      for (const k of Object.keys(s.structures || {})) have.add(k), skipped.delete(k);
      for (const [k, why] of Object.entries(s.skipped || {})) skipped.set(k, why.replace(/:.*/, ""));
      return true;
    });
    first = first || r.first;
    (ms += r.ms), (bytes += r.bytes), (error = error || r.error);
    (peakProcessMB = Math.max(peakProcessMB, r.peakProcessMB)), (peakAllMB = Math.max(peakAllMB, r.peakAllMB));
  }
  const why = {};
  for (const w of skipped.values()) why[w] = (why[w] || 0) + 1;
  return { ms, first, peakProcessMB, peakAllMB, MB: bytes / 1048576, structures: have.size - known.length, skipped: why, error };
}

async function observer(id, commits) {
  const status = {};
  const r = await run(["--at", "-", "--observe", id], commits.join("\n") + "\n\n", (line, n) => {
    if (n === 1) return false; // which program it is
    const s = line.subarray(0, 200).toString().match(/"status":"(\w+)"/)[1];
    status[s] = (status[s] || 0) + 1;
    return true;
  });
  return { ms: r.ms, first: r.first, peakProcessMB: r.peakProcessMB, peakAllMB: r.peakAllMB, status, error: r.error };
}

// times repeats a measurement and gives the medians, with every time kept.
async function times(n, before, what) {
  const all = [];
  for (let i = 0; i < n; i++) before(), all.push(await what());
  const last = all[all.length - 1];
  return { ...last, ms: Math.round(median(all.map((r) => r.ms))), first: Math.round(median(all.map((r) => r.first))), MB: last.MB && Math.round(last.MB), peakProcessMB: Math.max(...all.map((r) => r.peakProcessMB)), peakAllMB: Math.max(...all.map((r) => r.peakAllMB)), runs: all.map((r) => Math.round(r.ms)) };
}

(async () => {
  const out = { repository: git("remote", "get-url", "origin").trim(), head: git("rev-parse", "HEAD").trim(), headDate: git("log", "-1", "--format=%cI").trim(), measured: new Date().toISOString(), engine: JSON.parse(execFileSync(adhuc, ["version"], { encoding: "utf8" })).engine, git: git("--version").trim(), node: process.version, os: `${os.version()} ${os.release()}`, cpu: `${os.cpus()[0].model.trim()} x${os.cpus().length}`, memoryGB: Math.round(os.totalmem() / 2 ** 30) };

  // The list of commits, and how much each changed: what is read when the panel opens.
  let commits = [];
  empty();
  out.list = await times(+runs, () => {}, () => run([], "", (line, n) => (n === 1 && (commits = JSON.parse(line).commits.map((c) => c.id)), true)));
  out.commitsListed = commits.length;
  commits = commits.slice(0, +count); // newest first
  out.commits = commits.length;

  // Counted with git alone.
  say("counting with git");
  const blobs = new Map(), seen = { files: 0, sources: 0, tooLarge: 0 };
  // Ten pairs of neighbours spread over the range, for what one step back costs.
  const pairs = new Map(Array.from({ length: Math.min(10, commits.length - 1) }, (_, k, n = Math.min(10, commits.length - 1)) => [Math.floor((k * (commits.length - 1)) / n), null]));
  commits.forEach((c, i) => {
    let files = 0, sources = 0, large = 0;
    const here = new Set(), heads = [];
    for (const l of git("ls-tree", "-r", "-l", "-z", c).split("\0")) {
      const m = l.match(/^100\d+ blob (\S+) +(\d+)\t(.*)$/s);
      if (!m || m[3].startsWith(".adhuc/")) continue;
      files++;
      const g = lang(m[3]);
      if (!g) continue;
      if (+m[2] > MAX_PARSE) large++;
      else sources++, here.add(`${m[1]}.${g}`), i || heads.push(m[1]), blobs.set(`${m[1]}.${g}`, +m[2]);
    }
    if (i === 0) out.atHead = { files, sources, tooLarge: large, distinct: here.size, sourceLines: linesOf(heads) };
    if (pairs.has(i)) pairs.set(i, [...here]);
    (seen.files += files), (seen.sources += sources), (seen.tooLarge += large);
  });
  const of = [...blobs.values()];
  out.history = { filesSeen: seen.files, sourcesSeen: seen.sources, tooLargeSeen: seen.tooLarge, distinctSources: blobs.size, distinctMB: +(of.reduce((a, b) => a + b, 0) / 1048576).toFixed(1) };

  // One commit with nothing known: what each commit would cost without reuse.
  say("one commit, empty cache");
  out.oneCommit = await times(+runs, empty, () => structures([commits[0]]));
  let functions = 0, statements = 0;
  const parsedHead = entries();
  for (const f of parsedHead) {
    const s = JSON.parse(fs.readFileSync(path.join(cache, "syntax", String(f)), "utf8"));
    (functions += s.functions.length), (statements += s.statements.length);
  }
  Object.assign(out.atHead, { parsed: parsedHead.length, functions, statements });
  const picks = Array.from({ length: Math.min(5, commits.length) }, (_, k, n = Math.min(5, commits.length)) => commits[Math.round((k * (commits.length - 1)) / Math.max(1, n - 1))]);
  const each = [];
  for (const c of picks) empty(), each.push(Math.round((await structures([c])).ms));
  out.withoutReuse = { sampleMs: each, estimateMs: Math.round((each.reduce((a, b) => a + b, 0) / each.length) * commits.length) };

  say("one step back from a commit already read, empty cache");
  const steps = [];
  for (const [i, have] of pairs) empty(), steps.push(await structures([commits[i + 1]], have));
  out.neighbour = { ms: Math.round(median(steps.map((r) => r.ms))), parsed: median(steps.map((r) => r.structures)), runs: steps.map((r) => [Math.round(r.ms), r.structures]) };

  say(commits.length, "commits, empty cache");
  out.structuresEmpty = await times(+runs, empty, () => structures(commits));
  out.parses = entries().length; // each content once, if it equals distinctSources
  out.cacheMB = Math.round(entries().reduce((n, f) => n + fs.statSync(path.join(cache, "syntax", String(f))).size, 0) / 1048576);
  // The first time new files are opened, a virus scanner may look at each.
  out.structuresFirstReuse = await times(1, () => {}, () => structures(commits));
  say(commits.length, "commits, full cache");
  out.structuresFull = await times(+runs, () => {}, () => structures(commits));

  out.observers = {};
  for (const id of observers.split(",").filter((x) => x !== "none")) {
    say("observer", id);
    out.observers[id] = { empty: await times(+runs, empty, () => observer(id, commits)), full: await times(+runs, () => {}, () => observer(id, commits)) };
  }
  out.reducedBy = +(1 - out.parses / out.history.sourcesSeen).toFixed(5);
  empty();
  console.log(JSON.stringify(out, null, 1));
})();
