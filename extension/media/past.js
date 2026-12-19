// The project's past, as far as the page holds it.
//
// A commit is a list of files, each a git blob; a blob's structure is kept once
// however many commits it is in. From these, a past state is put together as a
// report of the same shape the engine makes of the present, so everything
// that reads the present (model.js, the map, the screens) reads the past too.
// States are asked for when they are needed and let go when the user has moved
// far away; commits never change, so what arrives late is still right.
// No DOM here: the tests use it as is.
(function (root) {
  "use strict";
  const M = typeof module !== "undefined" && module.exports ? require("./model.js") : root.AdhucModel;

  const MAX_STATES = 48; // commits whose files are kept, the nearest ones
  const MAX_STATEMENTS = 200000; // as in the engine's index of the present
  const SKIP_AHEAD = 3; // a commit this close to its turn is not asked for again

  // create keeps the history of one project. send posts a request to the extension.
  function create(send) {
    const h = {
      loaded: false,
      none: null, // "no-git" | "no-commits" | an error message
      commits: [], // oldest first: [{ id, time, subject }]
      ids: [], // theirs
      scales: new Map(), // commit -> { files, added, removed }
      lines: null, // how many lines there were at each commit, once all scales are known
      truncated: false,
      indexOf: (id) => (index.has(id) ? index.get(id) : -1),
      before: (id) => (index.get(id) > 0 ? h.commits[index.get(id) - 1].id : null),
      ready: (id) => states.has(id),
      error: (id) => (states.get(id) || {}).error || "",
      list,
      addScales,
      receive,
      ask,
      forget,
      report: (id) => reportOf(filesAt(id)),
      model: (report) => M.outline(report, shapes),
      diff: (from, to) => diff(filesAt(from), filesAt(to)),
      size: () => ({ states: states.size, structures: structures.size }),
    };
    let index = new Map();
    const states = new Map(); // commit -> { files: [[path, size, blob, language]], error }
    const structures = new Map(); // "<blob>.<language>" -> structure, or { skipped: reason }
    let shapes = M.newShapes(); // what outlines share, for as long as a structure is held
    let request = 0;
    let waiting = []; // commits asked for, in the order they will come

    function list(msg) {
      h.loaded = true;
      h.none = msg.none || null;
      h.commits = [...msg.commits].reverse();
      h.ids = h.commits.map((c) => c.id);
      h.truncated = !!(msg.truncated || msg.shallow);
      h.lines = null;
      index = new Map(h.commits.map((c, i) => [c.id, i]));
    }

    // addScales takes in how much commits changed. With the last of them, the
    // lines at each commit are known: what was added so far, less what was
    // removed. When the oldest commits are missing, now says how many there are
    // at the newest, to count back from. Without that, or with a commit
    // missing, the lines stay unknown.
    function addScales(list, done, now) {
      for (const s of list) h.scales.set(s.id, s);
      if (!done || (h.truncated && now === undefined) || h.commits.some((c) => !h.scales.has(c.id))) return;
      let n = 0;
      const lines = h.commits.map((c) => {
        const s = h.scales.get(c.id);
        return (n += s ? s.added - s.removed : 0);
      });
      h.lines = now === undefined ? lines : lines.map((x) => x + now - n);
    }

    // ask makes sure the commits in need are on their way, and after them the
    // ones worth reading ahead. around is where the user is: what is far from
    // there is let go.
    function ask(need, ahead, around) {
      const missing = (ids) => ids.filter((id, i) => id && !states.has(id) && ids.indexOf(id) === i);
      const now = missing(need);
      const next = waiting.slice(0, SKIP_AHEAD + now.length);
      if (now.length ? now.every((id) => next.includes(id)) : waiting.length) return;
      const ids = missing([...need, ...ahead]);
      if (!ids.length) return;
      letGo(around, new Set([...need, ...ahead]));
      waiting = ids;
      send({ type: "past", request: ++request, commits: ids, have: [...structures.keys()] });
    }

    function letGo(around, keep) {
      if (states.size > MAX_STATES) {
        const far = [...states.keys()].filter((id) => !keep.has(id)).sort((a, b) => Math.abs(h.indexOf(b) - around) - Math.abs(h.indexOf(a) - around));
        for (const id of far.slice(0, states.size - MAX_STATES)) states.delete(id);
      }
      const used = new Set();
      for (const s of states.values()) for (const f of s.files) if (f[3]) used.add(f[2] + "." + f[3]);
      for (const key of structures.keys()) if (!used.has(key)) structures.delete(key);
    }

    // forget lets everything go that can be read again.
    function forget() {
      request++; // nothing on its way counts
      waiting = [];
      states.clear();
      structures.clear();
      shapes = M.newShapes();
    }

    // receive takes one state. One asked for earlier may leave out structures
    // that were let go since, so only the latest request counts.
    function receive(msg) {
      if (msg.request !== request) return null;
      if (msg.done) {
        // What did not come will not: say so instead of waiting for it.
        const first = waiting[0] || null;
        if (first) states.set(first, { files: [], error: msg.error || "読み取れませんでした" });
        waiting = [];
        return first;
      }
      const s = JSON.parse(msg.line);
      for (const [key, x] of Object.entries(s.structures || {})) structures.set(key, x);
      for (const [key, reason] of Object.entries(s.skipped || {})) structures.set(key, { skipped: reason });
      states.set(s.commit, { files: s.files || [], error: s.error || "" });
      waiting = waiting.filter((id) => id !== s.commit);
      return s.commit;
    }

    const filesAt = (id) => (id && states.has(id) ? states.get(id).files.map(([path, size, blob, lang]) => ({ path, size, blob, structure: lang ? structures.get(blob + "." + lang) || { skipped: "" } : null })) : []);
    return h;
  }

  function reportOf(files) {
    const parsed = [];
    const skipped = [];
    let statements = 0;
    for (const f of files) {
      if (!f.structure) continue;
      const n = f.structure.statements ? f.structure.statements.length : 0;
      if (f.structure.skipped !== undefined || statements + n > MAX_STATEMENTS) {
        skipped.push({ path: f.path, reason: f.structure.skipped || "the index is full" });
        continue;
      }
      statements += n;
      parsed.push(Object.assign({}, f.structure, { path: f.path }));
    }
    return {
      version: 2,
      engine: "",
      root: "",
      fileCount: files.length,
      scope: { mode: "git" },
      files: files.map((f) => ({ path: f.path, size: f.size })),
      observers: [], // what one of them says here is put in when it is known (trend.js)
      syntax: { status: "ok", files: parsed, skipped, statements },
    };
  }

  const baseName = (p) => p.slice(p.lastIndexOf("/") + 1);

  // diff says what changed from one state to another, in functions where the
  // structure is known and in files elsewhere. Only files whose blob differs
  // are looked into. A file that was moved is the same file: it is found by its
  // contents, or by a name that went and came once.
  function diff(before, after) {
    const a = new Map(before.map((f) => [f.path, f]));
    const b = new Map(after.map((f) => [f.path, f]));
    const changed = after.filter((f) => a.has(f.path) && a.get(f.path).blob !== f.blob);
    let removed = before.filter((f) => !b.has(f.path));
    let added = after.filter((f) => !a.has(f.path));
    const moved = [];
    for (const key of [(f) => f.blob, (f) => baseName(f.path)]) {
      const count = (list) => list.reduce((m, f) => m.set(key(f), (m.get(key(f)) || 0) + 1), new Map());
      const gone = count(removed), come = count(added);
      for (const f of added) {
        if (gone.get(key(f)) !== 1 || come.get(key(f)) !== 1) continue;
        moved.push({ from: removed.find((x) => key(x) === key(f)), to: f });
      }
      removed = removed.filter((f) => !moved.some((m) => m.from === f));
      added = added.filter((f) => !moved.some((m) => m.to === f));
    }
    // Both sides of what differs, built like any report and compared like the
    // changes since the user last looked.
    const edited = moved.filter((m) => m.from.blob !== m.to.blob);
    const old = part([...changed.map((f) => a.get(f.path)), ...edited.map((m) => Object.assign({}, m.from, { path: m.to.path })), ...removed]);
    const cur = part([...changed, ...edited.map((m) => m.to), ...added]);
    const fx = M.changes(old.snap, cur.snap).functions;
    const touched = new Set([...fx.added, ...fx.changed, ...fx.removed].map((f) => f.id.slice(0, f.id.indexOf("::"))));
    const source = (f) => M.isSource(f.path);
    const files = {
      added: added.filter(source).map((f) => f.path),
      // A change that no function shows is the file's own.
      changed: [...changed, ...edited.map((m) => m.to)].filter((f) => source(f) && !touched.has(f.path)).map((f) => f.path),
      removed: removed.filter(source).map((f) => f.path),
      moved: moved.map((m) => ({ from: m.from.path, to: m.to.path })),
      others: [...added, ...changed, ...removed].filter((f) => !source(f)).length,
    };
    const unit = (id) => old.model.unitById.get(id);
    return {
      first: false,
      since: 0,
      structure: "ok",
      functions: fx,
      files,
      observers: [],
      views: [],
      finds: [],
      // The stars that went: their units as they were.
      gone: [...files.removed.map((p) => unit(p + "::")), ...fx.removed.map((f) => unit(f.id))].filter(Boolean),
      // As many as there are marks on the map.
      stars: { added: fx.added.length + files.added.length, changed: fx.changed.length + files.changed.length, removed: fx.removed.length + files.removed.length },
      count: fx.added.length + fx.changed.length + fx.removed.length + files.added.length + files.changed.length + files.removed.length,
    };
  }

  function part(files) {
    const report = reportOf(files);
    const model = M.build(report);
    return { model, snap: M.snapshot(model, report, {}) };
  }

  // marks puts a diff's rings on the units of the state it leads to.
  function marks(model, d) {
    const out = new Map();
    const put = (id, mark) => model.unitById.has(id) && out.set(model.unitById.get(id).index, mark);
    for (const p of (d.files && d.files.changed) || []) put(p + "::", "changed");
    for (const p of (d.files && d.files.added) || []) put(p + "::", "new");
    for (const f of d.functions.changed) put(f.id, "changed");
    for (const f of d.functions.added) put(f.id, "new");
    return out;
  }

  // fixed is a history whose states are reports made beforehand (the tour's
  // sample). Its last report is the present.
  function fixed(commits, reports) {
    const index = new Map(commits.map((c, i) => [c.id, i]));
    const at = (id) => {
      if (id === null) return [];
      const r = reports[index.get(id)];
      const structure = new Map(r.syntax.files.map((f) => [f.path, f]));
      return r.files.map((f) => ({ path: f.path, size: f.size, blob: JSON.stringify(structure.get(f.path) || f.size), structure: structure.get(f.path) || null }));
    };
    const h = create(() => {});
    return Object.assign(h, {
      loaded: true,
      commits,
      ids: commits.map((c) => c.id),
      indexOf: (id) => (index.has(id) ? index.get(id) : -1),
      before: (id) => (index.get(id) > 0 ? commits[index.get(id) - 1].id : null),
      ready: () => true,
      ask: () => {},
      report: (id) => Object.assign({}, reports[index.get(id)]),
      forget: () => {},
      diff: (from, to) => diff(at(from), at(to)),
    });
  }

  const api = { create, fixed, diff, marks, reportOf };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.AdhucPast = api;
})(this);
