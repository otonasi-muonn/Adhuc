// The model behind the Adhuc view: where observations meet.
//
// Observers never see each other. They meet here, in two ways:
//   - by place: an item's (path, line) falls in a statement and a function
//     of the structure index, so what different observers say about the same
//     code ends up on the same statement or function;
//   - by name: items with the same "key" are the same thing, wherever they are.
// The structure index itself adds the code's own features: the calls and
// assignments each statement makes, and its kind.
//
// From that, without knowing any observer:
//   - compare(): the places a feature occurs, side by side, by what follows
//     each of them in its block;
//   - discoveries(): rules with exceptions ("4 of 5 are followed by X") and
//     functions of a similar make-up;
//   - neighbours(): which functions resemble each other (for the map).
// Everything here is a count of what was observed; nothing is a verdict.
(function (root) {
  "use strict";

  const CONTROL = new Set(["if", "for", "while", "do", "switch", "try", "return", "throw", "break", "continue"]);
  // Relations of a feature to a site: on the site's own statement, inside it,
  // in a following statement of the same block, or nested in one of those.
  const SAME = 0, INSIDE = 1, NEXT = 2, DEEP = 3;
  const MAX_REGION = 200; // following statements of a block that count as around a site
  const branches = (kind) => CONTROL.has(kind) && kind !== "break" && kind !== "continue" && kind !== "return";

  // ---- building --------------------------------------------------------------

  function build(report) {
    const m = {
      files: new Map(), // path -> file
      units: [], // functions, then one per file (its top level, or the whole file when it has no structure)
      unitById: new Map(),
      stmts: [], // every statement of every parsed file, as flat records
      blocks: [], // block id -> statement indices in order
      features: new Map(), // feature id -> feature
      unplaced: 0, // located items whose line fell outside any statement
      syntax: report.syntax || null,
      partial: new Set(), // feature ids built from a truncated list
      keyed: new Map(), // list id -> { observer, title, listLabel, keys: Map key -> items }
    };
    const syntaxByPath = new Map();
    if (m.syntax && m.syntax.status === "ok") for (const f of m.syntax.files) syntaxByPath.set(f.path, f);

    // Files and their structure.
    for (const f of report.files || []) {
      const s = syntaxByPath.get(f.path);
      m.files.set(f.path, { path: f.path, size: f.size, syntax: s || null, top: topDir(f.path), unit: -1, fnBase: 0, stmtBase: 0, fns: [] });
    }
    for (const [path, s] of syntaxByPath) if (!m.files.has(path)) m.files.set(path, { path, size: 0, syntax: s, top: topDir(path), unit: -1, fnBase: 0, stmtBase: 0, fns: [] });

    for (const file of m.files.values()) {
      const s = file.syntax;
      if (!s) continue;
      file.fnBase = m.units.length;
      file.stmtBase = m.stmts.length;
      const siblings = new Map(); // parent -> count of anonymous children, for stable ids
      s.functions.forEach((fn, i) => {
        const parent = fn.parent >= 0 ? file.fnBase + fn.parent : -1;
        let local = fn.name;
        if (!local) {
          const k = siblings.get(parent) || 0;
          siblings.set(parent, k + 1);
          local = `λ${k + 1}`;
        }
        let chain = parent >= 0 ? m.units[parent].chain + "/" + local : local;
        // Siblings can share a name (two useEffect(…) in one component, a
        // getter and a setter): the later ones are told apart by their order.
        if (m.unitById.has(`${file.path}::${chain}`)) {
          let k = 2;
          while (m.unitById.has(`${file.path}::${chain}#${k}`)) k++;
          chain = `${chain}#${k}`;
        }
        const u = unit(m, { id: `${file.path}::${chain}`, chain, name: fn.name, kind: fn.kind, path: file.path, line: fn.line, end: fn.end, parent, params: fn.params });
        file.fns.push(u.index);
        void i;
      });
      const blockBase = m.blocks.length;
      let maxBlock = -1;
      for (const st of s.statements) {
        const g = m.stmts.length;
        const block = blockBase + st.block;
        maxBlock = Math.max(maxBlock, st.block);
        m.stmts.push({
          index: g,
          file: file.path,
          kind: st.kind,
          line: st.line,
          end: st.end,
          unit: st.fn >= 0 ? file.fnBase + st.fn : -1, // -1 resolved to the file unit below
          parent: st.parent >= 0 ? file.stmtBase + st.parent : -1,
          block,
          depth: st.depth,
          text: st.text,
          feats: [],
          children: [], // blocks nested in this statement
        });
        void g;
      }
      for (let b = 0; b <= maxBlock; b++) m.blocks.push([]);
    }
    // File units come after functions so that function indices stay those of
    // the index; each file has one, parsed or not.
    for (const file of m.files.values()) {
      const u = unit(m, { id: `${file.path}::`, chain: "", name: "", kind: "file", path: file.path, line: 1, end: 0, parent: -1, params: 0 });
      file.unit = u.index;
    }
    for (const st of m.stmts) {
      if (st.unit < 0) st.unit = m.files.get(st.file).unit;
      m.blocks[st.block].push(st.index);
      if (st.parent >= 0) {
        const kids = m.stmts[st.parent].children;
        if (kids[kids.length - 1] !== st.block) kids.push(st.block);
      }
      st.pos = m.blocks[st.block].length - 1;
      const u = m.units[st.unit];
      u.stmts.push(st.index);
      u.depth = Math.max(u.depth, st.depth);
      if (branches(st.kind)) u.branches++;
    }

    // The code's own features.
    for (const st of m.stmts) {
      const s = m.files.get(st.file).syntax.statements[st.index - m.files.get(st.file).stmtBase];
      for (const c of s.calls || []) addSite(m, feature(m, "call:" + c, "call", c), st, null);
      for (const a of s.assigns || []) addSite(m, feature(m, "assign:" + a, "assign", a), st, null);
      if (CONTROL.has(st.kind)) addSite(m, feature(m, "kind:" + st.kind, "kind", st.kind), st, null);
    }

    // What observers said, placed in the structure.
    for (const ob of report.observers || []) {
      if (ob.status !== "ok" || ob.held) continue;
      ob.observations.forEach((o, li) => {
        if (o.kind !== "items" || !Array.isArray(o.items)) return;
        const base = `o:${ob.id}/${o.label || li}`; // the list's label keeps saved views valid when lists move
        for (const it of o.items) {
          if (it.key) {
            if (!m.keyed.has(base)) m.keyed.set(base, { id: base, observer: ob.id, title: ob.title, listLabel: o.label || "", keys: new Map(), truncated: !!o.truncated });
            const keys = m.keyed.get(base).keys;
            if (!keys.has(it.key)) keys.set(it.key, []);
            keys.get(it.key).push(it);
          }
          if (!it.path || !m.files.has(it.path)) continue;
          const id = it.key ? `${base}#${it.key}` : base;
          const f = feature(m, id, "observer", it.key || "", { observer: ob.id, list: li, title: ob.title, listLabel: o.label || "", unit: o.unit || "" });
          if (o.truncated) m.partial.add(id);
          const place = locate(m, it.path, it.line);
          // A line outside every statement and function (a comment at the top, say).
          if (it.line && !place.stmt && place.unit === m.files.get(it.path).unit && m.files.get(it.path).syntax) m.unplaced++;
          addSite(m, f, place.stmt, it, place.unit);
        }
      });
    }

    // Unit fingerprints: the features of a unit's own statements.
    for (const f of m.features.values()) {
      for (const site of f.sites) {
        const u = m.units[site.unit];
        u.feats.set(f.id, (u.feats.get(f.id) || 0) + 1);
      }
    }
    for (const u of m.units) {
      u.count = u.stmts.length;
      u.size = sizeOf(u, m.files.get(u.path));
    }
    return m;
  }

  // How large a unit is: its statements, or for a file not read, its bytes.
  const sizeOf = (u, file) => (u.kind === "file" && !file.syntax ? Math.round((file.size || 0) / 40) : u.count);

  // ---- an outline ------------------------------------------------------------
  //
  // Moving through time shows another state of the whole project at every step,
  // though only a few files differ. An outline is the part of a model the map
  // needs: the files, and their functions with what they are made of. That
  // depends only on a file's contents, so it is worked out once for each
  // structure (shapes keeps it) and put together anew for each commit. The
  // statements and features are built when somebody looks into them.

  const newShapes = () => ({ of: new WeakMap(), ids: new Map() }); // ids: feature -> its number in prints

  // shape is what build would say of one file's units, in places of its own.
  function shape(s, shapes) {
    let out = shapes.of.get(s.statements); // (the same array in every report a structure is in)
    if (out) return out;
    const units = [];
    const chains = new Set();
    const siblings = new Map();
    const add = (u) => units.push(Object.assign(u, { count: 0, depth: 0, branches: 0, print: new Set() }));
    for (const fn of s.functions) {
      let local = fn.name;
      if (!local) {
        const k = (siblings.get(fn.parent) || 0) + 1;
        siblings.set(fn.parent, k);
        local = `λ${k}`;
      }
      let chain = fn.parent >= 0 ? units[fn.parent].chain + "/" + local : local;
      if (chains.has(chain)) {
        let k = 2;
        while (chains.has(`${chain}#${k}`)) k++;
        chain = `${chain}#${k}`;
      }
      chains.add(chain);
      add({ chain, name: fn.name, kind: fn.kind, line: fn.line, end: fn.end, parent: fn.parent, params: fn.params });
    }
    add({ chain: "", name: "", kind: "file", line: 1, end: 0, parent: -1, params: 0 });
    const number = (id) => shapes.ids.get(id) ?? (shapes.ids.set(id, shapes.ids.size), shapes.ids.size - 1);
    for (const st of s.statements) {
      const u = units[st.fn >= 0 ? st.fn : units.length - 1];
      u.count++;
      u.depth = Math.max(u.depth, st.depth);
      if (branches(st.kind)) u.branches++;
      for (const c of st.calls || []) u.print.add(number("call:" + c));
      for (const a of st.assigns || []) u.print.add(number("assign:" + a));
      if (CONTROL.has(st.kind)) u.print.add(number("kind:" + st.kind));
    }
    for (const u of units) u.print = Int32Array.from(u.print);
    out = { functions: units.slice(0, -1), top: units[units.length - 1] };
    shapes.of.set(s.statements, out);
    return out;
  }

  const NOTHING = { chain: "", name: "", kind: "file", line: 1, end: 0, parent: -1, params: 0, count: 0, depth: 0, branches: 0, print: new Int32Array(0) };

  class Unit {
    constructor(m, path, s, base) {
      this.m = m;
      this.index = m.units.length;
      this.id = `${path}::${s.chain}`;
      this.path = path;
      this.parent = s.parent >= 0 ? base + s.parent : -1;
      for (const k of ["chain", "name", "kind", "line", "end", "params", "count", "depth", "branches", "print"]) this[k] = s[k];
      this.size = sizeOf(this, m.files.get(path));
      m.units.push(this);
      m.unitById.set(this.id, this);
    }
    get stmts() {
      return this.m.full().units[this.index].stmts;
    }
    get feats() {
      return this.m.full().units[this.index].feats;
    }
  }

  class Outline {
    constructor(report, shapes) {
      this.report = report;
      this.files = new Map();
      this.units = [];
      this.unitById = new Map();
      this.syntax = report.syntax;
      const parsed = new Map(report.syntax.files.map((f) => [f.path, f]));
      for (const f of report.files) this.files.set(f.path, { path: f.path, size: f.size, syntax: parsed.get(f.path) || null, unit: -1, fns: [] });
      for (const file of this.files.values()) {
        if (!file.syntax) continue;
        file.shape = shape(file.syntax, shapes);
        const base = this.units.length;
        for (const s of file.shape.functions) file.fns.push(new Unit(this, file.path, s, base).index);
      }
      for (const file of this.files.values()) file.unit = new Unit(this, file.path, file.shape ? file.shape.top : NOTHING, 0).index;
    }
    full() {
      return this.deep || (this.deep = build(this.report));
    }
    // say puts in what observers say, once it is known.
    say(observers) {
      this.report.observers = observers;
      this.deep = null;
    }
  }
  for (const part of ["stmts", "blocks", "features", "keyed", "partial", "unplaced"])
    Object.defineProperty(Outline.prototype, part, {
      get() {
        return this.full()[part];
      },
    });
  const full = (m) => (m.full ? m.full() : m);

  // Files that are stars on the map even when nothing was read or said about them.
  const SOURCE = /\.(go|ts|tsx|mts|cts|js|jsx|mjs|cjs|vue|svelte|py|rb|rs|java|kt|swift|c|h|cc|cpp|hpp|cs|php|dart|lua|scala|ex|exs|hs|sh|ps1|star|zig|gd|css|scss|html|sql)$/i;
  const isSource = (path) => SOURCE.test(path);

  function topDir(path) {
    const i = path.indexOf("/");
    return i < 0 ? "" : path.slice(0, i);
  }

  function unit(m, u) {
    u.index = m.units.length;
    u.stmts = [];
    u.feats = new Map(); // feature id -> occurrences
    u.depth = 0;
    u.branches = 0;
    m.units.push(u);
    m.unitById.set(u.id, u);
    return u;
  }

  function feature(m, id, family, key, extra) {
    let f = m.features.get(id);
    if (!f) {
      f = Object.assign({ id, family, key, sites: [] }, extra || {});
      m.features.set(id, f);
    }
    return f;
  }

  // A site is one occurrence of a feature: on a statement (stmt) and/or a
  // unit. item is the observer's item when the feature comes from one.
  function addSite(m, f, st, item, unitIndex) {
    const site = { stmt: st ? st.index : -1, unit: st ? st.unit : unitIndex, item };
    f.sites.push(site);
    if (st && st.feats[st.feats.length - 1] !== f.id && !st.feats.includes(f.id)) st.feats.push(f.id);
  }

  // locate finds the innermost statement containing a line and the innermost
  // function containing it. A function's own first line belongs to the
  // function, not to the statement that declares it.
  function locate(m, path, line) {
    m = full(m);
    const file = m.files.get(path);
    if (!file || !file.syntax || !line) return { stmt: null, unit: file ? file.unit : -1 };
    if (!file.lines) lineIndex(m, file);
    const unitIndex = line < file.lines.unit.length && file.lines.unit[line] >= 0 ? file.lines.unit[line] : file.unit;
    const si = line < file.lines.stmt.length ? file.lines.stmt[line] : -1;
    const stmt = si >= 0 && m.stmts[si].unit === unitIndex ? m.stmts[si] : null;
    return { stmt, unit: unitIndex };
  }

  // unitAt is the unit locate finds, without looking into statements.
  function unitAt(m, path, line) {
    const file = m.files.get(path);
    if (!file) return -1;
    // In document order the innermost function comes last.
    for (let i = line ? file.fns.length - 1 : -1; i >= 0; i--) {
      const u = m.units[file.fns[i]];
      if (u.line <= line && line <= u.end) return u.index;
    }
    return file.unit;
  }

  // lineIndex records, for each line of a file, the innermost function and
  // the innermost statement covering it. Functions and statements are in
  // document order, so a nested one comes later and overwrites its parent.
  function lineIndex(m, file) {
    let last = 0;
    for (const ui of file.fns) last = Math.max(last, m.units[ui].end);
    const n = file.syntax.statements.length;
    for (let i = 0; i < n; i++) last = Math.max(last, m.stmts[file.stmtBase + i].end);
    const unit = new Int32Array(last + 1).fill(-1);
    const stmt = new Int32Array(last + 1).fill(-1);
    for (const ui of file.fns) {
      const u = m.units[ui];
      unit.fill(ui, u.line, u.end + 1);
    }
    // A statement owns its lines only within its own function: the line that
    // opens a function belongs to the function, not to the statement around it.
    for (let i = 0; i < n; i++) {
      const st = m.stmts[file.stmtBase + i];
      const own = st.unit;
      for (let l = st.line; l <= st.end; l++) {
        const u = unit[l] >= 0 ? unit[l] : file.unit;
        if (u === own) stmt[l] = st.index;
      }
    }
    file.lines = { unit, stmt };
  }

  // ---- comparing the places a feature occurs ---------------------------------

  // region collects the features around one site of pivot: its own statement,
  // what is nested in it, the statements after it in its block up to the next
  // site of the same pivot, and what is nested in those. Nested functions are
  // their own units and do not count.
  function region(m, s, pivot) {
    const out = new Map(); // feature id -> closest relation
    const put = (st, rel) => {
      for (const id of st.feats) {
        if (id === pivot) continue;
        const r = out.get(id);
        if (r === undefined || rel < r) out.set(id, rel);
      }
    };
    const within = (st, rel) => {
      for (const b of st.children) {
        for (const i of m.blocks[b]) {
          const d = m.stmts[i];
          if (d.unit !== st.unit) continue;
          put(d, rel);
          within(d, rel);
        }
      }
    };
    const st = m.stmts[s];
    put(st, SAME);
    // An import is a fact about the whole file: what follows it is not "after" it.
    if (st.kind === "import") return out;
    within(st, INSIDE);
    const block = m.blocks[st.block];
    // Far enough down a long block, "after" stops meaning "together".
    const last = Math.min(block.length, st.pos + 1 + MAX_REGION);
    for (let k = st.pos + 1; k < last; k++) {
      const t = m.stmts[block[k]];
      if (t.feats.includes(pivot)) break;
      put(t, NEXT);
      within(t, DEEP);
    }
    return out;
  }

  // compare lines up the statement sites of a feature by what surrounds each
  // of them. Columns are the features found around at least two sites (or
  // any, with all), most common first.
  function compare(m, pivotId, opts) {
    m = full(m);
    const pivot = m.features.get(pivotId);
    if (!pivot) return null;
    const all = opts && opts.all;
    const sites = [];
    const seen = new Set();
    let unplaced = 0;
    for (const site of pivot.sites) {
      if (site.stmt < 0) {
        unplaced++;
        continue;
      }
      if (seen.has(site.stmt)) continue;
      seen.add(site.stmt);
      sites.push({ stmt: m.stmts[site.stmt], unit: m.units[site.unit], around: region(m, site.stmt, pivotId) });
    }
    sites.sort((a, b) => (a.stmt.file < b.stmt.file ? -1 : a.stmt.file > b.stmt.file ? 1 : a.stmt.line - b.stmt.line));
    const count = new Map();
    for (const s of sites) for (const id of s.around.keys()) count.set(id, (count.get(id) || 0) + 1);
    const min = all || sites.length <= 2 ? 1 : 2;
    const columns = [...count.entries()]
      .filter(([id, n]) => n >= min && !related(pivot, m.features.get(id)))
      .sort((a, b) => b[1] - a[1] || familyRank(m, a[0]) - familyRank(m, b[0]) || (a[0] < b[0] ? -1 : 1))
      .map(([id, n]) => ({ feature: m.features.get(id), count: n }));
    // Sites with the same columns present (and as close) share a pattern.
    const patterns = new Map();
    for (const s of sites) {
      s.cells = columns.map((c) => (s.around.has(c.feature.id) ? (s.around.get(c.feature.id) <= NEXT ? "direct" : "deep") : ""));
      const key = s.cells.join("|");
      if (!patterns.has(key)) patterns.set(key, []);
      patterns.get(key).push(s);
    }
    const groups = [...patterns.values()].sort((a, b) => b.length - a.length);
    groups.forEach((g, i) => g.forEach((s) => (s.group = i)));
    // How many sites have each column at all, and directly.
    columns.forEach((c, i) => {
      c.direct = sites.filter((s) => s.cells[i] === "direct").length;
      c.any = sites.filter((s) => s.cells[i]).length;
    });
    return { pivot, sites, columns, groups, unplaced, partial: m.partial.has(pivotId) };
  }

  function familyRank(m, id) {
    const f = m.features.get(id);
    return f.family === "observer" ? 0 : f.family === "call" ? 1 : f.family === "assign" ? 2 : 3;
  }

  // ---- discoveries -------------------------------------------------------------

  const MAX_SITES = 400;
  const TEST_FILE = /(^|\/)(tests?|__tests__|spec|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$/;

  // discoveries finds features whose sites mostly share something around
  // them, and lists the sites that do not: "followed by X in 4 of 5". It also
  // finds functions of a similar make-up in different places.
  function discoveries(m, opts) {
    m = full(m);
    const limit = (opts && opts.limit) || 24;
    const presence = blockPresence(m);
    const out = [];
    for (const f of m.features.values()) {
      if (f.family === "kind") continue;
      const stmtSites = new Set(f.sites.filter((s) => s.stmt >= 0).map((s) => s.stmt));
      const n = stmtSites.size;
      if (n < 3 || n > MAX_SITES) continue;
      const regions = [...stmtSites].map((s) => ({ s, around: region(m, s, f.id) }));
      const count = new Map();
      const direct = new Map();
      for (const r of regions) {
        for (const [id, rel] of r.around) {
          count.set(id, (count.get(id) || 0) + 1);
          if (rel <= NEXT) direct.set(id, (direct.get(id) || 0) + 1);
        }
      }
      const best = [];
      for (const [id, k] of count) {
        const c = m.features.get(id);
        if (related(f, c)) continue;
        const d = direct.get(id) || 0;
        let rule = null;
        let held = 0;
        if (k < n && k >= 2 && k / n >= 0.6) {
          rule = "missing";
          held = k;
        } else if (k === n && d >= 2 && d < n && d / n >= 0.5) {
          rule = "position";
          held = d;
        }
        if (!rule) continue;
        // How much more often c is around this feature than in any block.
        const lift = held / n / Math.max(presence.get(id) || 0, 1e-6);
        const specific = Math.min(1, Math.max(0.1, Math.log2(lift) / 5)) * (c.family === "kind" ? 0.5 : 1);
        // Small rules with few exceptions are the surprising ones; a pattern
        // repeated hundreds of times is regular, not news.
        const tests = regions.every((r) => TEST_FILE.test(m.stmts[r.s].file)) ? 0.5 : 1;
        // Two things that are nearly always in one statement are one way of
        // writing (dispatchEvent(new Event(…)), or an observer marking the
        // very line of a call): their exceptions say little about the code.
        const same = rule === "missing" ? regions.filter((r) => r.around.get(id) === SAME).length / held : 0;
        const score = (held / n) * Math.log2(1 + Math.min(n, 12)) * specific * tests * (same >= 0.8 ? 0.35 : 1) * (f.family === "observer" || c.family === "observer" ? 1.5 : 1);
        best.push({
          type: "rule",
          rule,
          pivot: f,
          with: c,
          n,
          held,
          score,
          exceptions: regions.filter((r) => (rule === "missing" ? !r.around.has(id) : r.around.get(id) > NEXT)).map((r) => m.stmts[r.s]),
        });
      }
      best.sort((a, b) => b.score - a.score);
      out.push(...best.slice(0, 2));
    }
    out.push(...similarPairs(m));
    out.push(...matches(m).filter((d) => d.missing.length));
    out.sort((a, b) => b.score - a.score);
    // One discovery per feature (and per pair), so that one busy feature does
    // not fill the list; each kind has its own share of it.
    const used = new Set();
    const share = { rule: Math.ceil(limit * 0.7), similar: Math.ceil(limit * 0.25), match: 6 };
    const result = [];
    for (const d of out) {
      const keys = d.type === "rule" ? [d.pivot.id, d.pivot.id + "|" + d.with.id, d.with.id + "|" + d.pivot.id] : d.type === "match" ? [d.id] : [d.a.id + "~" + d.b.id];
      if (keys.some((k) => used.has(k)) || share[d.type] <= 0) continue;
      keys.forEach((k) => used.add(k));
      share[d.type]--;
      result.push(d);
    }
    return result;
  }

  // related: two features that are one thing written two ways (an assignment
  // to x and "x = false"; a call and the call chained on it).
  function related(a, b) {
    if (a.family === "assign" && b.family === "assign") return target(a.key) === target(b.key);
    if (a.family === "call" && b.family === "call") return b.key.startsWith(a.key + "()") || a.key.startsWith(b.key + "()");
    return false;
  }

  function target(key) {
    return key.replace(/\s*(=.*|[-+*/%&|^<>?]+=.*|\+\+|--)$/, "");
  }

  // blockPresence: for each feature, the share of blocks it occurs in
  // (directly or nested), the base rate a rule is compared with.
  function blockPresence(m) {
    const blocks = new Map();
    for (const f of m.features.values()) {
      const set = new Set();
      for (const site of f.sites) {
        let st = site.stmt >= 0 ? m.stmts[site.stmt] : null;
        while (st) {
          set.add(st.block);
          st = st.parent >= 0 ? m.stmts[st.parent] : null;
        }
      }
      blocks.set(f.id, set.size / Math.max(1, m.blocks.length));
    }
    return blocks;
  }

  // ---- likeness between functions ----------------------------------------------

  // weights gives each feature its rarity among units: sharing a rare feature
  // says more than sharing a common one.
  function weights(m) {
    m = full(m);
    const df = new Map();
    let units = 0;
    for (const u of m.units) {
      if (!u.feats.size) continue;
      units++;
      for (const id of u.feats.keys()) df.set(id, (df.get(id) || 0) + 1);
    }
    const w = new Map();
    for (const [id, n] of df) w.set(id, Math.log(1 + units / n));
    return w;
  }

  function likeness(a, b, w) {
    let both = 0, either = 0;
    for (const [id, x] of a.feats) {
      const wi = w.get(id);
      if (wi === undefined) continue;
      if (b.feats.has(id)) both += wi;
      either += wi;
    }
    for (const id of b.feats.keys()) {
      const wi = w.get(id);
      if (wi !== undefined && !a.feats.has(id)) either += wi;
    }
    return either ? both / either : 0;
  }

  // prints gives each unit the features it has, as numbers.
  function prints(m) {
    if (m.full) return m.units.map((u) => u.print);
    const ids = new Map();
    for (const id of m.features.keys()) ids.set(id, ids.size);
    return m.units.map((u) => Int32Array.from(u.feats.keys(), (id) => ids.get(id)));
  }

  // neighbours returns, for each unit, its most alike units: likeness() with
  // weights(), for every pair that could reach min. Candidates come from shared
  // features that are not everywhere, so the cost follows the data, not the
  // square of the units. It is counted for every commit that is shown: numbers
  // in arrays instead of names in maps make it several times faster.
  function neighbours(m, opts) {
    const k = (opts && opts.k) || 4;
    const min = (opts && opts.min) || 0.22;
    const has = prints(m);
    const features = has.reduce((max, print) => print.reduce((x, id) => Math.max(x, id + 1), max), 0);
    const df = new Int32Array(features);
    let units = 0;
    for (const print of has) {
      if (print.length) units++;
      for (const id of print) df[id]++;
    }
    const w = Float64Array.from(df, (n) => (n ? Math.log(1 + units / n) : 0));
    const cap = Math.max(8, Math.min(60, Math.ceil(units * 0.05)));
    // The units of each feature that counts for candidates, one list after another.
    const next = new Int32Array(features + 1);
    for (let id = 0; id < features; id++) next[id + 1] = next[id] + (df[id] >= 2 && df[id] <= cap ? df[id] : 0);
    const end = next.slice(1);
    const list = new Int32Array(next[features]);
    const fill = next.slice();
    const total = new Float64Array(has.length);
    has.forEach((print, a) => {
      for (const id of print) {
        total[a] += w[id];
        if (fill[id] < end[id]) list[fill[id]++] = a;
      }
    });
    const near = has.map(() => []);
    const shared = new Int32Array(has.length); // how many of those features a later unit shares with a
    const mine = new Int32Array(features).fill(-1);
    has.forEach((print, a) => {
      const met = [];
      for (const id of print) {
        mine[id] = a;
        if (next[id] === end[id]) continue;
        next[id]++; // past a itself: units come in order
        for (let i = next[id]; i < end[id]; i++) if (shared[list[i]]++ === 0) met.push(list[i]);
      }
      for (const b of met) {
        const n = shared[b];
        shared[b] = 0;
        if (n < 2) continue;
        let both = 0;
        for (const id of has[b]) if (mine[id] === a) both += w[id];
        // Rounded, so that equals are equal in whatever order they were added up.
        const s = Math.round((both / (total[a] + total[b] - both)) * 1e9) / 1e9;
        if (s < min) continue;
        near[a].push({ unit: b, s });
        near[b].push({ unit: a, s });
      }
    });
    for (const l of near) {
      l.sort((x, y) => y.s - x.s || x.unit - y.unit);
      l.length = Math.min(l.length, k);
    }
    return near;
  }

  // similarPairs: functions in different places whose make-up is alike.
  function similarPairs(m) {
    const near = neighbours(m, { k: 3, min: 0.5 });
    const w = weights(m);
    const out = [];
    const done = new Set();
    near.forEach((list, a) => {
      const A = m.units[a];
      if (A.kind === "file" || A.stmts.length < 4) return;
      for (const { unit: b, s } of list) {
        const B = m.units[b];
        if (B.kind === "file" || B.stmts.length < 4 || A.parent === b || B.parent === a) continue;
        const key = Math.min(a, b) + "," + Math.max(a, b);
        if (done.has(key)) continue;
        done.add(key);
        const sharedF = [...A.feats.keys()].filter((id) => B.feats.has(id) && w.has(id));
        const onlyA = [...A.feats.keys()].filter((id) => !B.feats.has(id) && w.has(id));
        const onlyB = [...B.feats.keys()].filter((id) => !A.feats.has(id) && w.has(id));
        const byW = (x, y) => w.get(y) - w.get(x);
        out.push({
          type: "similar",
          a: A,
          b: B,
          s,
          shared: sharedF.sort(byW).map((id) => m.features.get(id)),
          onlyA: onlyA.sort(byW).map((id) => m.features.get(id)),
          onlyB: onlyB.sort(byW).map((id) => m.features.get(id)),
          score: s * Math.log2(1 + Math.min(A.stmts.length, B.stmts.length)) * (A.path === B.path ? 0.6 : 1) * 0.9,
        });
      }
    });
    return out;
  }

  // ---- meeting by name ---------------------------------------------------------

  // matches lines up lists from different observers by the keys of their
  // items: lists that share enough keys are about the same things, so a key
  // missing from one of them stands out. Neither observer knows the other.
  function matches(m) {
    m = full(m);
    // One column per observer: its lists together say which keys it knows.
    const byObserver = new Map();
    for (const l of m.keyed.values()) {
      if (!l.keys.size) continue;
      if (!byObserver.has(l.observer)) byObserver.set(l.observer, { observer: l.observer, title: l.title, lists: [], keys: new Map(), truncated: false });
      const c = byObserver.get(l.observer);
      c.lists.push(l);
      c.truncated = c.truncated || l.truncated;
      for (const [k, items] of l.keys) c.keys.set(k, (c.keys.get(k) || []).concat(items.map((it) => ({ item: it, list: l.listLabel }))));
    }
    const cols = [...byObserver.values()];
    // Observers join when they share at least two keys, or most of the smaller one's.
    const parent = cols.map((_, i) => i);
    const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
    for (let i = 0; i < cols.length; i++)
      for (let j = i + 1; j < cols.length; j++) {
        let both = 0;
        for (const k of cols[i].keys.keys()) if (cols[j].keys.has(k)) both++;
        if (both >= 2 || (both >= 1 && both / Math.min(cols[i].keys.size, cols[j].keys.size) >= 0.5)) parent[find(i)] = find(j);
      }
    const groups = new Map();
    cols.forEach((c, i) => {
      const r = find(i);
      if (!groups.has(r)) groups.set(r, []);
      groups.get(r).push(c);
    });
    const out = [];
    for (const g of groups.values()) {
      if (g.length < 2) continue;
      g.sort((a, b) => (a.title < b.title ? -1 : 1));
      const keys = new Set();
      for (const c of g) for (const k of c.keys.keys()) keys.add(k);
      const rows = [...keys].map((k) => ({ key: k, in: g.map((c) => c.keys.get(k) || null) }));
      rows.sort((a, b) => a.in.filter(Boolean).length - b.in.filter(Boolean).length || (a.key < b.key ? -1 : 1));
      const missing = rows.filter((r) => r.in.some((x) => !x));
      out.push({
        type: "match",
        id: "match:" + g.map((c) => c.observer).sort().join("|"),
        columns: g,
        rows,
        missing,
        shared: rows.length - missing.length,
        partial: g.some((c) => c.truncated),
        score: missing.length ? 1.3 + Math.log2(1 + rows.length - missing.length) * 0.4 : 0,
      });
    }
    return out;
  }

  // ---- what was seen, and what changed since -----------------------------------
  //
  // A snapshot is a small summary of one report, kept (outside the
  // repository) as "what the user last looked at". changes() compares the
  // current one with it. Only like is compared with like:
  //   - a failed or held observer is a change of state, never a drop to zero;
  //   - an observer whose program (method) changed is not compared at all;
  //   - functions are compared only when the structure was read both times by
  //     the same engine (a new parser could name or count them differently).

  const SNAPSHOT = 1;
  const MAX_SNAP_ITEMS = 2000; // per list; past it only the count is kept
  const MAX_SNAP_FILES = 20000;

  function hash(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(36);
  }

  const itemId = (it) => hash(`${it.label}\u0000${it.path || ""}\u0000${it.key || ""}`);

  // findKey names a discovery the same way from one report to the next.
  function findKey(d) {
    if (d.type === "rule") return `rule:${d.pivot.id}|${d.with.id}`;
    if (d.type === "similar") return `similar:${[d.a.id, d.b.id].sort().join("|")}`;
    return d.id;
  }

  // snapshot summarises a report as built into m. opts: { found, views, at }.
  function snapshot(m, report, opts) {
    m = full(m);
    const o = opts || {};
    const structure = !!(m.syntax && m.syntax.status === "ok");
    const units = {};
    // A function's own statements: how many, what they call and assign, and
    // the first line of each (so a changed condition or value counts too).
    if (structure)
      for (const u of m.units) {
        if (u.kind === "file") continue;
        const own = [...u.feats.keys()].filter((id) => !id.startsWith("o:")).sort();
        units[u.id] = [u.stmts.length, hash(own.join("\n")), hash(u.stmts.map((i) => m.stmts[i].text).join("\n"))];
      }
    const files = {};
    const list = report.files || [];
    for (const f of list.slice(0, MAX_SNAP_FILES)) files[f.path] = f.size;
    const observers = {};
    for (const ob of report.observers || []) {
      const e = { title: ob.title, status: ob.held ? "held" : ob.status, method: ob.method || "" };
      if (e.status === "ok") {
        const metric = ob.observations.find((x) => x.kind === "metric");
        if (metric && typeof metric.value === "number") e.metric = { label: metric.label || "", value: metric.value, unit: metric.unit || "" };
        e.lists = {};
        ob.observations.forEach((x, i) => {
          if (x.kind !== "items" || !Array.isArray(x.items)) return;
          const key = x.label || String(i);
          const l = { n: x.items.length, unit: x.unit || "" };
          if (!x.truncated && x.items.length <= MAX_SNAP_ITEMS) l.ids = x.items.map(itemId);
          e.lists[key] = l;
        });
      }
      observers[ob.id] = e;
    }
    for (const p of report.pending || []) if (!observers[p.id]) observers[p.id] = { title: p.id, status: "pending", method: "" };
    const views = {};
    if (structure)
      for (const v of o.views || []) {
        const c = m.features.has(v.compare) ? compare(m, v.compare) : null;
        views[v.compare] = c ? { n: c.sites.length, groups: c.groups.length } : { n: 0, groups: 0 };
      }
    return {
      v: SNAPSHOT,
      at: o.at || 0,
      engine: report.engine || "",
      structure,
      units,
      files,
      filesTruncated: list.length > MAX_SNAP_FILES,
      observers,
      views,
      finds: structure && o.found ? o.found.map(findKey) : null,
    };
  }

  // changes compares the current snapshot with the one the user last saw.
  function changes(base, cur) {
    const out = { first: !base || base.v !== SNAPSHOT, since: base ? base.at : 0, structure: "ok", functions: null, files: null, observers: [], views: [], finds: [], count: 0 };
    if (out.first) return out;
    if (!base.structure || !cur.structure) out.structure = "unavailable";
    else if (base.engine !== cur.engine) out.structure = "method";
    else {
      const fx = { added: [], removed: [], changed: [] };
      for (const [id, [n, h, t]] of Object.entries(cur.units)) {
        const b = base.units[id];
        if (!b) fx.added.push({ id, to: n });
        // A summary from before the first lines were kept has no b[2].
        else if (b[0] !== n || b[1] !== h || (b[2] !== undefined && b[2] !== t)) fx.changed.push({ id, from: b[0], to: n });
      }
      for (const [id, [n]] of Object.entries(base.units)) if (!cur.units[id]) fx.removed.push({ id, from: n });
      out.functions = fx;
      out.count += fx.added.length + fx.removed.length + fx.changed.length;
    }
    if (!base.filesTruncated && !cur.filesTruncated) {
      const added = Object.keys(cur.files).filter((p) => !(p in base.files));
      const removed = Object.keys(base.files).filter((p) => !(p in cur.files));
      out.files = { added, removed };
      out.count += added.length + removed.length;
    }
    const ids = new Set([...Object.keys(base.observers), ...Object.keys(cur.observers)]);
    for (const id of ids) {
      const b = base.observers[id], c = cur.observers[id];
      let e = null;
      if (!b) e = { id, title: c.title, kind: "new", to: c.status };
      else if (!c) e = { id, title: b.title, kind: "gone", from: b.status };
      else if (b.status !== c.status) e = { id, title: c.title, kind: "status", from: b.status, to: c.status };
      else if (c.status !== "ok") e = null;
      else if (b.method !== c.method) e = { id, title: c.title, kind: "method" };
      else {
        const lists = [];
        for (const [label, l] of Object.entries(c.lists || {})) {
          const old = (b.lists || {})[label];
          if (!old) continue;
          const entry = { label, from: old.n, to: l.n, added: null, removed: null };
          if (old.ids && l.ids) {
            const was = new Set(old.ids), now = new Set(l.ids);
            entry.added = l.ids.filter((x) => !was.has(x));
            entry.removed = old.ids.filter((x) => !now.has(x)).length;
          }
          if (entry.from !== entry.to || (entry.added && entry.added.length) || entry.removed) lists.push(entry);
        }
        const metric = b.metric && c.metric && b.metric.label === c.metric.label && b.metric.value !== c.metric.value ? { from: b.metric.value, to: c.metric.value, unit: c.metric.unit } : null;
        if (metric || lists.length) e = { id, title: c.title, kind: "value", metric, lists };
      }
      if (e) out.observers.push(e);
    }
    out.count += out.observers.length;
    if (cur.structure && base.structure && base.engine === cur.engine) {
      for (const [id, v] of Object.entries(cur.views)) {
        const b = base.views[id];
        if (b && (b.n !== v.n || b.groups !== v.groups)) out.views.push({ compare: id, from: b, to: v });
      }
      if (base.finds && cur.finds) {
        const was = new Set(base.finds);
        out.finds = cur.finds.filter((k) => !was.has(k));
      }
    }
    out.count += out.views.length + out.finds.length;
    return out;
  }

  // mergeSnapshot keeps, for the parts the current run could not see, what
  // was last seen working: a failed run must not become the new baseline.
  function mergeSnapshot(prev, cur) {
    if (!prev || prev.v !== SNAPSHOT) return cur;
    const out = Object.assign({}, cur, { observers: Object.assign({}, cur.observers) });
    if (!cur.structure && prev.structure) Object.assign(out, { structure: true, units: prev.units, views: prev.views, finds: prev.finds, engine: prev.engine });
    for (const [id, e] of Object.entries(cur.observers)) {
      const p = prev.observers[id];
      if ((e.status === "error" || e.status === "held") && p && p.status === "ok" && p.method === e.method) out.observers[id] = p;
    }
    return out;
  }

  // ---- naming ----------------------------------------------------------------

  function featureLabel(f) {
    switch (f.family) {
      case "call":
        return f.key + "()";
      case "assign":
        return f.key.endsWith(" =") ? f.key + " …" : f.key;
      case "kind":
        return f.key;
      default:
        return (f.listLabel || f.title) + (f.key ? " · " + f.key : "");
    }
  }

  function unitLabel(u) {
    if (u.kind === "file") return u.path.split("/").pop();
    return u.name || `名前のない関数（${u.line} 行目）`;
  }

  const outline = (report, shapes) => new Outline(report, shapes);
  const api = { build, outline, newShapes, locate, unitAt, region, compare, discoveries, matches, neighbours, likeness, weights, featureLabel, unitLabel, snapshot, changes, mergeSnapshot, findKey, itemId, isSource, REL: { SAME, INSIDE, NEXT, DEEP } };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.AdhucModel = api;
})(this);
