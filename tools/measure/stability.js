// Mean angular displacement of files between consecutive commits, for two
// layouts of the same radial tree: angle by size vs. the same angle per file.
// Usage: node tools/measure/stability.js <git repository>   (see docs/measurements.md)
const { execFileSync } = require("child_process");
const repo = process.argv[2];
const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", maxBuffer: 1 << 28 });
const commits = git("rev-list", "--reverse", "--first-parent", "HEAD").trim().split("\n");
function files(c) {
  return git("ls-tree", "-r", "-l", c).trim().split("\n").filter(Boolean).map((l) => {
    const m = l.match(/^\S+ blob \S+\s+(\d+)\t(.*)$/);
    return m && { path: m[2], size: +m[1] };
  }).filter(Boolean);
}
function angles(fs, bySize) {
  // order: directory-first, name order (as the map does)
  const root = { dirs: new Map(), files: [] };
  for (const f of fs) { const p = f.path.split("/"); let n = root; for (const d of p.slice(0, -1)) { if (!n.dirs.has(d)) n.dirs.set(d, { dirs: new Map(), files: [] }); n = n.dirs.get(d); } n.files.push(f); }
  const order = [];
  (function walk(n) { for (const k of [...n.dirs.keys()].sort()) walk(n.dirs.get(k)); for (const f of n.files.sort((a, b) => a.path.localeCompare(b.path))) order.push(f); })(root);
  const total = order.reduce((s, f) => s + (bySize ? Math.max(1, f.size) : 1), 0);
  const out = new Map(); let acc = 0;
  for (const f of order) { const w = bySize ? Math.max(1, f.size) : 1; out.set(f.path, ((acc + w / 2) / total) * 360); acc += w; }
  return out;
}
let prev = null, sums = { size: [], count: [] }, editOnly = { size: [], count: [] };
for (const c of commits) {
  const fs = files(c);
  const cur = { size: angles(fs, true), count: angles(fs, false), paths: new Set(fs.map((f) => f.path)) };
  if (prev) {
    const sameSet = cur.paths.size === prev.paths.size && [...cur.paths].every((p) => prev.paths.has(p));
    for (const k of ["size", "count"]) {
      const d = []; for (const [p, a] of cur[k]) if (prev[k].has(p)) d.push(Math.abs(a - prev[k].get(p)));
      const mean = d.reduce((s, x) => s + x, 0) / Math.max(1, d.length);
      sums[k].push(mean); if (sameSet) editOnly[k].push(mean);
    }
  }
  prev = cur;
}
const avg = (a) => (a.reduce((s, x) => s + x, 0) / Math.max(1, a.length)).toFixed(2);
const p90 = (a) => { const s = [...a].sort((x, y) => x - y); return (s[Math.floor(s.length * 0.9)] || 0).toFixed(2); };
console.log(`commits ${commits.length}, transitions ${sums.size.length}, edit-only transitions ${editOnly.size.length}`);
console.log(`angle by size : mean ${avg(sums.size)}°  p90 ${p90(sums.size)}°  edit-only mean ${avg(editOnly.size)}°`);
console.log(`same per file : mean ${avg(sums.count)}°  p90 ${p90(sums.count)}°  edit-only mean ${avg(editOnly.count)}°`);
