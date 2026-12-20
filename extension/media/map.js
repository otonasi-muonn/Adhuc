// The star map. Every function is a star; every source file a small ring it
// is tied to; directories are invisible anchors that hold files in place.
// Two kinds of springs decide where a star goes:
//   - place: the directory tree (function -> file -> directory -> parent);
//   - nature: likeness of make-up (the features observed in a function).
// The "place <-> nature" slider trades one for the other, so the same code
// can be seen where it is written and as what it does. Adding an observer
// adds features, and with them, new likeness: the shape changes.
//
// The past is shown in the same sky (see "time" below): a star keeps one
// place whenever it exists, so what the user sees move through time is the
// code, not the layout.
(function (root) {
  "use strict";
  const M = root.AdhucModel;
  const S = root.AdhucSim;

  const MAX_FUNCTIONS = 2500;
  const ANIMATED_TICKS = 2; // simulation steps per frame while the user watches the map form
  const BIRTH_MS = 900;
  const PULSE_MS = 2400;
  const FADE_MS = 800; // a star that is gone
  const FEW_NAMES = 12; // so many emphasised stars are all named; of more, as many
  const STILL = root.matchMedia && root.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const parentDir = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

  function createMap(canvas, hooks) {
    let ctx = canvas.getContext("2d"); // what is painted on: the map, or its layer (see draw)
    const view = { x: 0, y: 0, k: 1 }; // pan and zoom (world -> screen: (p - 0) * k + centre + pan)
    const st = {
      model: null,
      nodes: [],
      links: [],
      byUnit: new Map(), // unit index -> node
      sim: null,
      size: { w: 0, h: 0, dpr: 1 },
      hover: null,
      selected: null,
      overlay: null, // { kind: "lens"|"compare"|"pair", ... }
      place: 0.5,
      raf: 0,
      dragging: null,
      fitted: false,
      hidden: 0,
      changed: new Map(), // unit id -> time it changed (a pulse)
      sprites: new Map(),
      positions: new Map(), // id -> {x, y}, kept across reports
      near: [], // unit index -> the units most like it
      layer: null, // what stands still, painted once (see draw)
      glide: null, // the view is on its way: { from, to, start }
      dust: false, // the stars of today are drawn while they are not there yet
      marks: new Map(), // unit index -> "new" | "changed": since the user last looked
      saved: null, // the view before a comparison was framed, to come back to
      pace: Infinity, // simulation steps per frame at most
      bornUntil: 0, // new stars are growing until then
      hues: new Map(), // directory -> hue, kept while the project is shown
      sky: null, // while the past is shown: the places of all stars (see enterPast)
      ghosts: [], // stars of other times: kept clear of, and drawn as dust
      dying: [], // stars of what was shown before, fading
      far: 0, // how far the stars reach (eased)
    };

    // ---- scene -------------------------------------------------------------

    // setModel shows a new report. opts.animate lets the user watch the map
    // take shape (the tour; a first look), instead of settling it first.
    // opts.past shows the code of another time: { gone, changed } are the
    // units removed on the way there and the ids of those that changed.
    function setModel(model, opts) {
      const o = opts || {};
      const now = performance.now();
      const was = new Map(st.nodes.map((n) => [n.id, n]));
      const back = !o.past && !!st.sky; // coming back to the present
      const inTime = !!o.past || back;
      const prevFeats = new Map();
      if (st.model && !inTime) for (const u of st.model.units) prevFeats.set(u.id, [...u.feats.keys()].sort().join("\n"));
      if (o.past && !st.sky) enterPast();
      else if (st.sky) rememberPast();
      else for (const n of st.nodes) st.positions.set(n.id, { x: n.x, y: n.y });
      if (back) st.sky = null;
      const update = st.positions.size > 0;
      st.model = model;
      st.near = M.neighbours(model, { k: 6, min: 0.14 });
      if (prevFeats.size)
        for (const u of model.units) {
          const before = prevFeats.get(u.id);
          if (before !== undefined && before !== [...u.feats.keys()].sort().join("\n")) st.changed.set(u.id, now);
        }
      if (inTime) st.changed.clear();
      if (o.past && !STILL) for (const id of o.past.changed || []) if (was.has(id)) st.changed.set(id, now);
      build((o.past && o.past.gone) || []);
      if (o.place !== undefined) st.place = o.place;
      applyPlace();
      if (inTime && was.size) {
        const ids = new Set(st.nodes.map((n) => n.id));
        const appear = st.nodes.filter((n) => n.type !== "dir" && !n.gone && !was.has(n.id));
        const spread = Math.min(500, appear.length * 25);
        if (!STILL) for (const n of appear) n.born = now + S.hash(n.id) * spread;
        st.bornUntil = now + spread + BIRTH_MS;
        st.dying = STILL ? [] : [...was.values()].filter((n) => n.type !== "dir" && !n.gone && !ids.has(n.id)).map((n) => ({ x: n.x, y: n.y, r: n.r, hue: n.hue, type: n.type, at: now }));
      }
      if (o.past) {
        // Every star that has a place keeps it; only those seen for the
        // first time look for one, clear of all the others.
        hold((n) => placeOf(n.id) && !placeOf(n.id).loose);
        st.sim.alpha = st.nodes.some((n) => !n.pinned) ? 0.6 : 0;
        st.sim.opts.alphaDecay = 0.05; // few stars move: settled before the next commit comes
        // Within a frame: while playing this happens at every commit, and the
        // rest of the way goes by while the new stars are still being born.
        const budget = performance.now() + 10;
        while (!st.sim.done() && performance.now() < budget) st.sim.tick();
        st.pace = Infinity;
        st.autofit = false;
        inSight();
        return kick();
      }
      const fresh = st.nodes.filter((n) => !st.positions.has(n.id)).length / Math.max(1, st.nodes.length);
      // New stars are born where they appear.
      // On a first look, they light up one after another.
      const stagger = o.animate && !update ? 700 : 0;
      if ((update || o.animate) && !inTime) {
        for (const n of st.nodes) if (n.type !== "dir" && !st.positions.has(n.id)) n.born = now + S.hash(n.id) * stagger;
        st.bornUntil = now + stagger + BIRTH_MS;
      }
      // After a change in the code, the stars whose code did not change hold
      // their place: only new and changed ones move, so what moves is what
      // changed. Moving the slider lets them all go again (setPlace).
      if (fresh <= 0.5) hold((n) => st.positions.has(n.id) && !(n.unit && st.changed.has(n.id)));
      st.sim.alpha = fresh > 0.5 ? 1 : st.nodes.some((n) => !n.pinned) ? 0.35 : 0;
      st.pace = o.animate ? ANIMATED_TICKS : Infinity;
      if (!o.animate) {
        // Settle most of the way before the first frame, then animate the rest.
        const budget = performance.now() + (fresh > 0.5 ? 220 : 40);
        while (!st.sim.done() && performance.now() < budget) st.sim.tick();
      }
      if (!st.touched) fit(back);
      st.autofit = !st.touched && !back;
      kick();
    }

    // ---- time ----------------------------------------------------------------
    //
    // While the past is shown, the present map is the reference: its stars
    // stay where the user knows them. A star of another time gets a place once
    // (among the present ones, which it keeps clear of even when they are not
    // there yet) and has it from then on, whichever way the user travels.

    function enterPast() {
      const home = new Map();
      const kin = new Map(); // file name and function -> the one star called that, or null when several are
      for (const n of st.nodes) {
        home.set(n.id, { x: n.x, y: n.y, r: n.r, type: n.type, hue: n.hue });
        if (n.type === "dir") continue;
        const k = kinOf(n.id);
        kin.set(k, kin.has(k) ? null : n.id);
      }
      st.sky = { home, kin, known: new Map() };
      st.positions = new Map([...home].map(([id, p]) => [id, { x: p.x, y: p.y }]));
    }

    function rememberPast() {
      // One still looking for its place may go on from where it got to.
      const loose = !st.sim.done();
      for (const n of st.nodes) if (!st.sky.home.has(n.id)) st.sky.known.set(n.id, { x: n.x, y: n.y, r: n.r, type: n.type, hue: n.hue, loose: loose && !n.pinned });
    }

    // A file that was moved is found by its name: its stars were here before
    // the folder was called that.
    const kinOf = (id) => id.slice(id.lastIndexOf("/", id.indexOf("::")) + 1);

    function placeOf(id) {
      if (!st.sky) return st.positions.get(id);
      const p = st.sky.home.get(id) || st.sky.known.get(id);
      if (p || id.startsWith("dir:")) return p;
      const k = st.sky.kin.get(kinOf(id));
      return k && !st.model.unitById.has(k) ? st.sky.home.get(k) : undefined;
    }

    // The view stays as it is while everything shown is in it.
    function inSight() {
      if (st.touched) return;
      const out = st.nodes.some((n) => {
        if (n.type === "dir") return false;
        const s = toScreen(n);
        return s.x < 12 || s.y < 12 || s.x > st.size.w - 12 || s.y > st.size.h - 12;
      });
      if (out) fit(true);
    }

    // hold keeps the chosen nodes where they are (a settled layout is not
    // exactly at rest: heating it again would move everything a little);
    // release lets them go.
    function hold(which) {
      for (const n of st.nodes) {
        if (n.pinned || !which(n)) continue;
        n.held = true;
        n.pinned = true;
      }
      st.sim.repin();
    }

    function release() {
      for (const n of st.nodes) {
        if (!n.held) continue;
        n.held = false;
        n.pinned = false;
      }
      st.sim.repin();
    }

    // reset forgets where everything was (another project is shown).
    function reset() {
      st.positions.clear();
      st.changed.clear();
      st.nodes = [];
      st.model = null;
      st.saved = null;
      st.touched = false;
      st.selected = st.hover = null;
      st.marks = new Map();
      st.overlay = st.rawOverlay = null;
      st.hues = new Map();
      st.sky = null;
      st.ghosts = [];
      st.dying = [];
      st.far = 0;
    }

    function build(goneUnits) {
      const m = st.model;
      const nodes = [];
      const links = [];
      const byUnit = new Map();
      const dirs = new Map();
      const add = (n) => {
        n.index = nodes.length;
        const p = placeOf(n.id);
        n.x = p ? p.x : n.x;
        n.y = p ? p.y : n.y;
        n.vx = n.vy = 0;
        nodes.push(n);
        return n;
      };
      // Which units are drawn: functions (the largest, when there are very
      // many) and the files they are in, plus source files and files that
      // observers said something about (in the past: the ones they do today).
      const fns = m.units.filter((u) => u.kind !== "file" && u.count > 0);
      fns.sort((a, b) => b.size - a.size || (a.id < b.id ? -1 : 1));
      st.hidden = Math.max(0, fns.length - MAX_FUNCTIONS);
      const shown = fns.slice(0, MAX_FUNCTIONS);
      const files = new Set(shown.map((u) => u.path));
      const spoken = (u) => (st.sky ? st.sky.home.has(u.id) : u.feats.size);
      for (const u of m.units) if (u.kind === "file" && (M.isSource(u.path) || m.files.get(u.path).syntax || spoken(u))) files.add(u.path);
      const sorted = [...files].sort();
      const order = new Map(sorted.map((p, i) => [p, i]));
      // Each directory its own hue; the golden angle keeps neighbours apart.
      // Once given it stays, whatever folders come and go.
      for (const p of [...sorted, ...goneUnits.map((u) => u.path)]) {
        const d = parentDir(p);
        if (!st.hues.has(d)) st.hues.set(d, (st.hues.size * 137.508 + 200) % 360);
      }

      // Directory anchors, placed on a radial tree for a calm start.
      const firstIn = new Map(); // directory -> its first file
      sorted.forEach((p, i) => {
        for (let d = parentDir(p); !firstIn.has(d); d = parentDir(d)) firstIn.set(d, i);
      });
      const dirNode = (path) => {
        if (dirs.has(path)) return dirs.get(path);
        const depth = path ? path.split("/").length : 0;
        const a = ((firstIn.has(path) ? firstIn.get(path) : -1) / Math.max(1, sorted.length)) * Math.PI * 2;
        const n = add({ id: "dir:" + path, type: "dir", path, r: 0, charge: 0.6, x: Math.cos(a) * depth * 60, y: Math.sin(a) * depth * 60, gravity: depth ? 0.01 : 0.05 });
        dirs.set(path, n);
        if (path) {
          const parent = dirNode(path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
          links.push({ a: n.index, b: parent.index, len: 46, k: 0.9, type: "tree" });
        }
        return n;
      };
      dirNode("");
      for (const path of sorted) {
        const u = m.units[m.files.get(path).unit];
        const parsed = !!m.files.get(path).syntax;
        const dir = dirNode(path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
        const a = (order.get(path) / Math.max(1, sorted.length)) * Math.PI * 2;
        const own = u.size;
        const r = parsed ? 3.2 + Math.min(6, Math.sqrt(own) * 0.6) : 2.4 + Math.min(9, Math.sqrt(own) * 0.9);
        const n = add({ id: u.id, type: "file", unit: u, parsed, r, charge: 1 + r / 5, x: dir.x + Math.cos(a) * 30 + S.hash(u.id) * 8, y: dir.y + Math.sin(a) * 30 + S.hash(u.id + "y") * 8, hue: hue(path) });
        byUnit.set(u.index, n);
        links.push({ a: n.index, b: dir.index, len: 26, k: 0.8, type: "tree" });
      }
      for (const u of shown) {
        const file = byUnit.get(m.files.get(u.path).unit);
        const r = 2 + Math.sqrt(u.size) * 1.45;
        const j = S.hash(u.id) * Math.PI * 2;
        const n = add({ id: u.id, type: "fn", unit: u, r, charge: 1 + r / 4, x: file.x + Math.cos(j) * (10 + r), y: file.y + Math.sin(j) * (10 + r), hue: file.hue });
        byUnit.set(u.index, n);
      }
      // Functions hang from the function they are written in, or their file.
      for (const u of shown) {
        const n = byUnit.get(u.index);
        const home = (u.parent >= 0 && byUnit.get(u.parent)) || byUnit.get(m.files.get(u.path).unit);
        links.push({ a: n.index, b: home.index, len: home.r + n.r + 8, k: 1, type: "home" });
      }
      // What was removed on the way here is still shown, as an empty ring.
      const gone = new Map(); // path of a removed file -> its star
      const goneStar = (u, at, r) => {
        const j = S.hash(u.id) * Math.PI * 2;
        const n = add({ id: "gone:" + u.id, gone: true, type: u.kind === "file" ? "file" : "fn", unit: u, parsed: u.kind === "file" && !!u.count, r, charge: 1 + r / 4, x: at.x + Math.cos(j) * (12 + r), y: at.y + Math.sin(j) * (12 + r), hue: hue(u.path) });
        const p = placeOf(u.id);
        if (p) Object.assign(n, { x: p.x, y: p.y, pinned: true });
        links.push({ a: n.index, b: at.index, len: at.r + r + 8, k: 1, type: "gone" });
        return n;
      };
      for (const u of goneUnits) if (u.kind === "file") gone.set(u.path, goneStar(u, dirNode(parentDir(u.path)), 3 + Math.min(6, Math.sqrt(u.size) * 0.7)));
      for (const u of goneUnits) {
        if (u.kind === "file") continue;
        const f = m.files.get(u.path);
        goneStar(u, gone.get(u.path) || (f && byUnit.get(f.unit)) || dirNode(parentDir(u.path)), 2 + Math.sqrt(u.size) * 1.45);
      }
      // Likeness.
      const seen = new Set();
      st.near.forEach((list, a) => {
        const na = byUnit.get(a);
        if (!na || na.type !== "fn") return;
        for (const { unit: b, s } of list.slice(0, 5)) {
          const nb = byUnit.get(b);
          if (!nb || nb.type !== "fn") continue;
          const key = Math.min(a, b) + "," + Math.max(a, b);
          if (seen.has(key)) continue;
          seen.add(key);
          links.push({ a: na.index, b: nb.index, len: na.r + nb.r + 8, k: 0, s, type: "like" });
          na.best = Math.max(na.best || 0, s);
          nb.best = Math.max(nb.best || 0, s);
        }
      });
      // Directories are named on the map by what they hold.
      for (const n of nodes) {
        if (n.type === "dir" || n.gone) continue;
        let d = dirs.get(parentDir(n.unit.path));
        while (d) {
          d.holds = (d.holds || 0) + 1;
          d = d.path ? dirs.get(parentDir(d.path)) : null;
        }
      }
      // The largest functions are named at any zoom: landmarks to follow
      // when the stars move.
      shown.slice(0, 8).forEach((u) => (byUnit.get(u.index).landmark = true));
      // A function left off a crowded map is found at the star it is written
      // in, or else its file: selecting, framing and lighting it land there.
      const drawn = new Set(shown.map((u) => u.index));
      for (const u of fns.slice(MAX_FUNCTIONS)) {
        let p = u.parent;
        while (p >= 0 && !drawn.has(p)) p = m.units[p].parent;
        const at = p >= 0 ? byUnit.get(p) : byUnit.get(m.files.get(u.path).unit);
        if (at) byUnit.set(u.index, at);
      }
      st.nodes = nodes;
      st.links = links;
      st.byUnit = byUnit;
      st.overlay = onMap(st.rawOverlay);
      st.ghosts = [];
      if (st.sky) {
        const here = new Set(nodes.map((n) => n.id));
        const ghost = (home) => (p, id) => {
          if (here.has(id) || here.has("gone:" + id)) return;
          st.ghosts.push({ id, index: nodes.length + st.ghosts.length, x: p.x, y: p.y, vx: 0, vy: 0, r: p.type === "dir" ? 0 : p.r, charge: p.type === "dir" ? 0.6 : 1 + p.r / 5, pinned: true, type: p.type, hue: p.hue, home });
        };
        st.sky.home.forEach(ghost(true));
        st.sky.known.forEach(ghost(false));
      }
      st.sim = S.create(nodes.concat(st.ghosts), links, { charge: -26, gravity: 0.012 });
      for (const n of nodes) if (n.type === "dir" && !n.path) n.pinned = true, (n.x = 0), (n.y = 0);
      if (st.selected && !st.nodes.some((n) => n.id === st.selected.id)) st.selected = null;
      else if (st.selected) st.selected = st.nodes.find((n) => n.id === st.selected.id);
    }

    // place: 0 = where code is written, 1 = what it is like.
    function applyPlace() {
      const t = st.place;
      for (const l of st.links) {
        if (l.type === "like") l.k = t * (0.15 + 1.1 * l.s);
        else if (l.type === "home") {
          // A function with a strong look-alike leaves home; one with none stays.
          const best = Math.min(1, (st.nodes[l.a].best || 0) * 2);
          l.k = 0.05 + (1 - t) * 0.9 + t * 0.7 * (1 - best);
        } else if (l.type === "tree") l.k = 0.35 + (1 - t) * 0.55;
      }
      for (const n of st.nodes) if (n.type === "fn") n.gravity = 0.002 + t * 0.006;
    }

    function setPlace(t, opts) {
      st.place = t;
      release();
      applyPlace();
      st.sim.heat(0.5);
      if (opts && opts.animate) st.pace = ANIMATED_TICKS;
      kick();
    }

    function hue(path) {
      return st.hues.get(parentDir(path)) || 0;
    }

    // ---- drawing -----------------------------------------------------------

    function kick() {
      if (!st.raf) st.raf = requestAnimationFrame(frame);
    }

    function frame() {
      st.raf = 0;
      let busy = false;
      if (st.sim && !st.sim.done() && !document.hidden) {
        const until = performance.now() + 10;
        let ticks = 0;
        do st.sim.tick();
        while (!st.sim.done() && performance.now() < until && ++ticks < st.pace);
        busy = true;
        // Until the user moves the view, it follows the layout as it settles.
        if (st.autofit && !st.touched) fit(false, true);
      } else st.pace = Infinity;
      // A pulse that has run its course goes before drawing: the last frame
      // drawn stays on screen once nothing moves.
      const now = performance.now();
      if (st.glide) along(now);
      for (const [id, t] of st.changed) if (now - t >= PULSE_MS) st.changed.delete(id);
      draw();
      // When the layout comes to rest, frame it, unless the user moved the view.
      if (st.wasBusy && !busy && !st.touched) st.sky ? inSight() : fit(true);
      st.wasBusy = busy;
      if (busy || st.changed.size || st.dying.length || now < st.bornUntil || st.reaching || st.glide) kick();
    }

    function resize() {
      const box = canvas.parentElement.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      if (box.width === st.size.w && box.height === st.size.h && dpr === st.size.dpr) return;
      st.size = { w: box.width, h: box.height, dpr };
      canvas.width = Math.max(1, Math.round(box.width * dpr));
      canvas.height = Math.max(1, Math.round(box.height * dpr));
      canvas.style.width = box.width + "px";
      canvas.style.height = box.height + "px";
      if (!st.touched && st.model) fit(false);
      kick();
    }

    function theme() {
      const s = getComputedStyle(document.body);
      const v = (name, fallback) => s.getPropertyValue(name).trim() || fallback;
      const light = document.body.classList.contains("vscode-light") || document.body.classList.contains("vscode-high-contrast-light");
      return {
        light,
        bg: v("--vscode-editor-background", light ? "#ffffff" : "#1e1e1e"),
        fg: v("--vscode-foreground", light ? "#333" : "#ccc"),
        muted: v("--vscode-descriptionForeground", "#888"),
        accent: v("--vscode-charts-yellow", "#e2c08d"),
        info: v("--vscode-charts-blue", "#3794ff"),
        warning: v("--vscode-charts-orange", "#d18616"),
        error: v("--vscode-charts-red", "#f14c4c"),
        focus: v("--vscode-focusBorder", "#007fd4"),
        // The colours git changes have everywhere else in VS Code.
        added: v("--vscode-gitDecoration-addedResourceForeground", light ? "#587c0c" : "#81b88b"),
        modified: v("--vscode-gitDecoration-modifiedResourceForeground", light ? "#895503" : "#e2c08d"),
        removed: v("--vscode-gitDecoration-deletedResourceForeground", light ? "#ad0707" : "#c74e39"),
      };
    }

    function color(h, l, a, c) {
      return c.light ? `hsla(${h}, 48%, ${Math.max(18, l - 30)}%, ${a})` : `hsla(${h}, 62%, ${l}%, ${a})`;
    }

    // A soft round glow, drawn once per hue and reused.
    function sprite(h, c) {
      h = Math.round(h);
      const key = c.light ? h : -1 - h;
      let img = st.sprites.get(key);
      if (img) return img;
      const own = new OffscreenCanvas(64, 64);
      const g = own.getContext("2d");
      const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
      grad.addColorStop(0, color(h, 80, c.light ? 0.5 : 0.9, c));
      grad.addColorStop(0.25, color(h, 66, c.light ? 0.25 : 0.35, c));
      grad.addColorStop(1, color(h, 50, 0, c));
      g.fillStyle = grad;
      g.fillRect(0, 0, 64, 64);
      img = own.transferToImageBitmap(); // (drawn thousands of times a frame: much faster than a canvas)
      st.sprites.set(key, img);
      return img;
    }

    // Thousands of stars and lines have a few dozen looks between them: a hue,
    // and how opaque, in sixteenths. Setting a colour costs more than a circle
    // does, so what looks the same is painted one after another. (Not as one
    // path: long paths take the graphics processor longer.) style sets the
    // colours, shape paints a list of what was put in.
    function looks(style, shape) {
      const all = new Map();
      return {
        put(hue, opacity, ...what) {
          const look = Math.round(hue) * 32 + Math.round(opacity * 16);
          const list = all.get(look);
          if (list) list.push(...what);
          else all.set(look, what);
        },
        paint() {
          for (const [look, list] of all) {
            ctx.globalAlpha = (look % 32) / 16;
            style(Math.floor(look / 32));
            shape(list);
          }
        },
      };
    }

    const circles = (how) => (list) => {
      for (let i = 0; i < list.length; i += 3) {
        ctx.beginPath();
        ctx.arc(list[i], list[i + 1], list[i + 2], 0, Math.PI * 2);
        ctx[how]();
      }
    };
    const diamonds = (list) => {
      for (let i = 0; i < list.length; i += 3) {
        ctx.beginPath();
        diamond(list[i], list[i + 1], list[i + 2]);
        ctx.stroke();
      }
    };
    const segments = (list) => {
      for (let i = 0; i < list.length; i += 2) {
        ctx.beginPath();
        ctx.moveTo(list[i].x, list[i].y);
        ctx.lineTo(list[i + 1].x, list[i + 1].y);
        ctx.stroke();
      }
    };

    function toScreen(n) {
      return { x: n.x * view.k + st.size.w / 2 + view.x, y: n.y * view.k + st.size.h / 2 + view.y };
    }

    function draw() {
      if (!st.model) return;
      const c = theme();
      const { w, h, dpr } = st.size;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const t = st.place;
      const now = performance.now();
      const ov = st.overlay;
      const focus = ov ? ov.units : null; // unit index -> emphasis

      // The frame: faint rings around the root, like a star chart, as large
      // as the farthest star.
      const o = toScreen(st.nodes[0] || { x: 0, y: 0 });
      let far = 0;
      for (const n of st.nodes) if (n.type !== "dir" && !n.gone) far = Math.max(far, Math.hypot(n.x, n.y) + n.r);
      // In time, the chart grows and shrinks with what is in it.
      st.reaching = !STILL && st.far > 0 && Math.abs(far - st.far) > 1;
      st.far = st.reaching ? st.far + (far - st.far) * 0.12 : far;
      ctx.save();
      ctx.strokeStyle = c.muted;
      ctx.lineWidth = 1;
      const R = (st.far + 30) * view.k;
      for (let i = 1; i <= 7; i++) {
        ctx.globalAlpha = 0.05 + (i % 3 === 0 ? 0.04 : 0);
        ctx.beginPath();
        ctx.arc(o.x, o.y, (R * i) / 7, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.globalAlpha = 0.05;
      for (let i = 0; i < 72; i++) {
        const a = (i / 72) * Math.PI * 2;
        const r1 = (R * 6) / 7, r2 = r1 - (i % 6 === 0 ? 10 : 4);
        ctx.beginPath();
        ctx.moveTo(o.x + Math.cos(a) * r1, o.y + Math.sin(a) * r1);
        ctx.lineTo(o.x + Math.cos(a) * r2, o.y + Math.sin(a) * r2);
        ctx.stroke();
      }
      ctx.restore();

      ctx.save();
      ctx.translate(w / 2 + view.x, h / 2 + view.y);
      ctx.scale(view.k, view.k);
      const px = 1 / view.k;

      // Overlay lines (compare: the sites of the pivot form a figure).
      if (ov && ov.kind === "compare" && ov.path && ov.path.length > 1) {
        ctx.strokeStyle = c.accent;
        ctx.globalAlpha = 0.5;
        ctx.setLineDash([4 * px, 4 * px]);
        ctx.beginPath();
        ov.path.forEach((ui, i) => {
          const n = st.byUnit.get(ui);
          if (!n) return;
          if (i) ctx.lineTo(n.x, n.y);
          else ctx.moveTo(n.x, n.y);
        });
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
      }

      // Stars that are going out.
      ctx.globalCompositeOperation = c.light ? "source-over" : "lighter";
      st.dying = st.dying.filter((n) => now - n.at < FADE_MS);
      for (const n of st.dying) {
        const p = (now - n.at) / FADE_MS;
        const glow = n.r * 3.2 * (1 + p * 0.8);
        ctx.globalAlpha = (c.light ? 0.5 : 0.85) * (1 - p) * (1 - p);
        ctx.drawImage(sprite(n.hue, c), n.x - glow, n.y - glow, glow * 2, glow * 2);
      }
      ctx.globalCompositeOperation = "source-over";

      // What stands still is painted once, on a layer, and again only when
      // something about it changes. In the past that is nearly everything: the
      // stars that are born or find their place move over it. While the view
      // glides outwards, the layer is as it will be at the end, scaled.
      if (st.sky) {
        let moving = 0; // which ones do
        for (const n of st.nodes) if ((n.moves = !n.pinned || (n.born !== undefined && now < st.bornUntil) || st.changed.has(n.id))) moving = (moving * 31 + n.index + 1) | 0;
        const at = st.glide && st.glide.to.k <= view.k ? st.glide.to : view;
        const of = [st.nodes, ov, st.marks, st.selected, st.dust, moving, t, at.x, at.y, at.k, w, h, dpr, ...Object.values(c)];
        if (!st.layer || of.some((x, i) => x !== st.layer.of[i])) {
          const on = st.layer ? st.layer.on : new OffscreenCanvas(1, 1);
          Object.assign(on, { width: canvas.width, height: canvas.height }); // (clears it)
          st.layer = { on, of };
          const map = ctx;
          ctx = on.getContext("2d");
          ctx.setTransform(dpr * at.k, 0, 0, dpr * at.k, dpr * (w / 2 + at.x), dpr * (h / 2 + at.y));
          paint((n) => !n.moves, true, c, 1 / at.k, now);
          ctx = map;
        }
        ctx.save();
        const by = view.k / at.k;
        ctx.setTransform(by, 0, 0, by, dpr * (w / 2 + view.x - (w / 2 + at.x) * by), dpr * (h / 2 + view.y - (h / 2 + at.y) * by));
        ctx.drawImage(st.layer.on, 0, 0);
        ctx.restore();
        paint((n) => n.moves, false, c, px, now);
      } else {
        st.layer = null;
        paint(() => true, true, c, px, now);
      }

      // Sigils: in a comparison, each site shows which of the columns are
      // around it. The same sigil means the same make-up.
      if (ov && ov.kind === "compare") {
        for (const [ui, sites] of ov.sites) {
          const n = st.byUnit.get(ui);
          if (!n) continue;
          // Several sites of one function sit on a ring around it, far
          // enough apart not to touch.
          const k = sites.length;
          const ring = n.r + px * Math.max(20, (k * 19) / (Math.PI * 2));
          sites.forEach((s, i) => {
            const a = -Math.PI / 2 + (k === 1 ? 0 : (i / k) * Math.PI * 2);
            sigil(ctx, n.x + Math.cos(a) * ring, n.y + Math.sin(a) * ring, 8 * px, s.cells, s.odd ? c.accent : c.fg, px, s.odd ? 1 : 0.75, now);
          });
        }
      }

      // Selection and hover.
      for (const [n, col] of [[st.selected, c.focus], [st.hover, c.fg]]) {
        if (!n || n.type === "dir") continue;
        ctx.strokeStyle = col;
        ctx.globalAlpha = 0.9;
        ctx.lineWidth = 1.5 * px;
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.r + 4 * px, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
      ctx.restore();
      labels(c, focus);
    }

    // paint draws the stars that are in, and their threads; a thread goes with
    // the end that is in when still is false, and needs both when it is true.
    function paint(isIn, still, c, px, now) {
      const t = st.place;
      const ov = st.overlay;
      const focus = ov ? ov.units : null; // unit index -> emphasis
      const nodes = st.nodes.filter(isIn);

      // Dust: the stars of today that are not there at this time, when the
      // user wants to see them. (What is drawn never changes what is where.)
      const dust = looks((hue) => (ctx.fillStyle = color(hue, 60, 1, c)), circles("fill"));
      for (const n of still && st.dust ? st.ghosts : []) if (n.home && n.type !== "dir") dust.put(n.hue, c.light ? 0.3 : 0.22, n.x, n.y, Math.max(0.9 * px, n.r * 0.14));
      dust.paint();

      // Threads: the directory tree and each function's home.
      // Likeness: brighter as nature takes over.
      ctx.lineWidth = px;
      const threads = (style, alpha) => looks((hue) => ((ctx.strokeStyle = style(hue)), (ctx.globalAlpha *= alpha * (focus ? 0.4 : 1))), segments);
      const tree = threads(() => c.muted, 0.06 + (1 - t) * 0.12);
      const home = threads((hue) => color(hue, 60, 1, c), 0.04 + (1 - t) * 0.1);
      const like = threads((hue) => color(hue, 70, 1, c), 0.08 + t * 0.5);
      const own = []; // those of the selected star
      for (const l of st.links) {
        const a = st.nodes[l.a], b = st.nodes[l.b];
        if (still ? !isIn(a) || !isIn(b) : !isIn(a) && !isIn(b)) continue;
        const grown = Math.min(growth(a, now), growth(b, now));
        if (l.type === "tree") tree.put(0, grown, a, b);
        else if (l.type === "home") home.put(b.hue === undefined ? a.hue : b.hue, grown, a, b);
        else if (l.type === "like" && st.selected && (a === st.selected || b === st.selected)) own.push(a, b);
        else if (l.type === "like") like.put(a.hue, Math.min(1, l.s * 1.5) * grown, a, b);
      }
      for (const some of [tree, home, like]) some.paint();
      ctx.globalAlpha = 0.7;
      ctx.strokeStyle = c.fg;
      ctx.lineWidth = 1.5 * px;
      segments(own);
      ctx.lineWidth = px;
      ctx.globalAlpha = 1;

      // Next to what changed, what did not glows less. In the past always, so
      // that the sky does not flicker while it plays.
      const calm = st.sky || st.marks.size ? 0.55 : 1;
      for (const n of nodes) {
        if (n.type !== "fn" || n.gone) continue;
        const emph = focus ? focus.get(n.unit.index) : undefined;
        const dim = focus && emph === undefined;
        const g = sprite(emphHue(n, emph, ov), c);
        const b = growth(n, now);
        // A star being born flares a little before it settles.
        const glow = n.r * (dim ? 2.2 : 3.2 + (emph ? emph.w * 0.8 : 0)) * (b < 1 ? b * (1 + (1 - b) * 1.6) : 1);
        ctx.globalAlpha = (dim ? 0.18 : (c.light ? 0.5 : 0.85) * (emph || st.marks.has(n.unit.index) ? 1 : calm)) * b;
        ctx.drawImage(g, n.x - glow, n.y - glow, glow * 2, glow * 2);
      }
      ctx.globalCompositeOperation = "source-over";
      const fileStyle = (hue) => (ctx.strokeStyle = color(hue, 62, 1, c));
      const files = looks(fileStyle, circles("stroke")), others = looks(fileStyle, diamonds);
      const cores = looks((hue) => (ctx.fillStyle = color(hue, c.light ? 50 : 82, 1, c)), circles("fill"));
      const orbits = looks((hue) => (ctx.strokeStyle = color(hue, 70, 0.35, c)), circles("stroke"));
      for (const n of nodes) {
        if (n.type === "dir" || n.gone) continue;
        const emph = focus ? focus.get(n.unit.index) : undefined;
        const dim = focus && emph === undefined;
        const b = growth(n, now);
        if (n.type === "file") {
          if (!emph) (n.parsed ? files : others).put(n.hue, (dim ? 0.25 : 0.85) * b, n.x, n.y, n.r * b);
          continue;
        }
        const core = coreOf(n, px) * b;
        if (!emph) cores.put(n.hue, (dim ? 0.3 : 1) * b, n.x, n.y, core);
        // Nesting depth as fine orbits: deeper functions look more intricate.
        for (let d = 1; !dim && d < Math.min(n.unit.depth, 6); d++) orbits.put(n.hue, b, n.x, n.y, core + d * Math.max(1.6 * px, n.r * 0.16));
      }
      ctx.lineWidth = 1.2 * px;
      files.paint();
      others.paint();
      cores.paint();
      ctx.lineWidth = 0.8 * px;
      orbits.paint();
      // What stands out is painted one by one, over the rest.
      for (const n of nodes) {
        if (n.type === "dir") continue;
        if (n.gone) {
          ctx.globalAlpha = focus ? 0.25 : 0.8;
          ctx.strokeStyle = c.removed;
          ctx.lineWidth = 1.2 * px;
          const r = Math.max(3 * px, n.r * 0.6);
          ctx.beginPath();
          if (n.type === "file" && !n.parsed) diamond(n.x, n.y, r);
          else ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
          ctx.moveTo(n.x - r * 1.35, n.y + r * 1.35);
          ctx.lineTo(n.x + r * 1.35, n.y - r * 1.35);
          ctx.stroke();
          continue;
        }
        const emph = focus ? focus.get(n.unit.index) : undefined;
        const dim = focus && emph === undefined;
        const b = growth(n, now);
        if (emph) {
          ctx.globalAlpha = (n.type === "file" ? 0.85 : 1) * b;
          ctx.strokeStyle = ctx.fillStyle = emphColor(emph, c);
          ctx.lineWidth = 2 * px;
          ctx.beginPath();
          if (n.type === "file" && !n.parsed) diamond(n.x, n.y, n.r * b);
          else ctx.arc(n.x, n.y, (n.type === "file" ? n.r : coreOf(n, px)) * b, 0, Math.PI * 2);
          if (n.type === "file") ctx.stroke();
          else ctx.fill();
        }
        ring(n, dim, b, c, px);
        const changed = n.type === "fn" && st.changed.get(n.id);
        if (changed) {
          const p = Math.min(1, (now - changed) / PULSE_MS);
          ctx.strokeStyle = st.sky ? c.modified : c.accent;
          ctx.globalAlpha = 1 - p;
          ctx.lineWidth = 1.5 * px;
          ctx.beginPath();
          ctx.arc(n.x, n.y, n.r + (4 + p * 18) * px, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
      ctx.globalAlpha = 1;
    }

    // ring marks a star as new (solid) or changed (dashed), against whatever
    // the map is being compared with.
    function ring(n, dim, b, c, px) {
      const mark = st.marks.get(n.unit.index);
      if (!mark || dim) return;
      ctx.strokeStyle = mark === "new" ? c.added : c.modified;
      ctx.beginPath();
      ctx.arc(n.x, n.y, n.r + 3.5 * px, 0, Math.PI * 2);
      ctx.globalAlpha = 0.22 * b;
      ctx.lineWidth = 6 * px;
      ctx.stroke();
      ctx.globalAlpha = b;
      ctx.lineWidth = 1.6 * px;
      ctx.setLineDash(mark === "new" ? [] : [2.5 * px, 2.5 * px]);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // growth: 0 to 1 while a new star is born, then 1.
    function growth(n, now) {
      if (!n.born) return 1;
      const p = (now - n.born) / BIRTH_MS;
      if (p >= 1) {
        n.born = 0;
        return 1;
      }
      return 1 - Math.pow(1 - Math.max(0, p), 3);
    }

    function emphHue(n, emph, ov) {
      if (!emph) return n.hue;
      if (emph.sev === "error") return 0;
      if (emph.sev === "warning") return 30;
      // In a comparison only the places that differ glow yellow.
      if (ov && ov.kind === "compare") return emph.odd ? 45 : n.hue;
      return n.hue;
    }

    function emphColor(emph, c) {
      return emph.sev ? c[emph.sev] || c.accent : emph.odd ? c.accent : c.fg;
    }

    const coreOf = (n, px) => Math.max(1.2 * px, n.r * 0.42);

    function diamond(x, y, r) {
      ctx.moveTo(x, y - r);
      ctx.lineTo(x + r, y);
      ctx.lineTo(x, y + r);
      ctx.lineTo(x - r, y);
      ctx.closePath();
    }

    function dist(a, b) {
      return Math.hypot(a.x - b.x, a.y - b.y);
    }

    // Names: always for the selected, hovered, and emphasised stars; for the
    // rest, the largest first, as long as they do not overlap. Of many
    // emphasised stars only some are named: the light is what is to be seen.
    function labels(c, focus) {
      const placed = [];
      const font = getComputedStyle(document.body).getPropertyValue("--vscode-font-family") || "sans-serif";
      ctx.textBaseline = "middle";
      const want = [];
      const now = performance.now();
      for (const n of st.nodes) {
        if (n.type === "dir" || (n.gone && n !== st.hover) || (n.born && n.born > now)) continue;
        const s = toScreen(n);
        if (s.x < -50 || s.y < -20 || s.x > st.size.w + 50 || s.y > st.size.h + 20) continue;
        // A few highlighted places are all named; many (the changes since
        // the last visit) go first but give way where names would overlap.
        const lit = focus ? focus.has(n.unit.index) && !n.gone : st.marks.size && st.marks.size <= 16 && st.marks.has(n.unit.index);
        const special = n === st.selected || n === st.hover || (lit && focus && focus.size <= FEW_NAMES);
        if (!special && n.type === "fn" && !n.unit.name) continue; // nothing to call it by
        const rank = special ? 1e9 : lit ? 1e7 + n.r : n.landmark && !focus ? 1e6 + n.r : n.type === "file" ? n.r * view.k * 0.5 - 2 : n.r * view.k;
        if (!special && rank < (n.type === "file" ? 8 : 9)) continue;
        want.push({ n, s, rank, special });
      }
      want.sort((a, b) => b.rank - a.rank);
      // The selected and hovered names go first; directory names next, while
      // stars are still arranged by folder (by likeness, a folder's stars
      // drift apart and its name would sit among others).
      for (const w of want) if (w.rank >= 1e9) place(w);
      const t = st.place;
      if (t < 0.65 && !focus) {
        const dirs = st.nodes
          .filter((n) => n.type === "dir" && n.path && n.holds >= 4)
          .map((n) => ({ n, s: toScreen(n) }))
          .filter(({ s }) => s.x > 0 && s.y > 0 && s.x < st.size.w && s.y < st.size.h)
          .sort((a, b) => b.n.holds - a.n.holds);
        ctx.font = `600 11px ${font}`;
        ctx.textAlign = "center";
        for (const { n, s } of dirs.slice(0, 40)) {
          const text = n.path.split("/").pop() + "/";
          const tw = ctx.measureText(text).width;
          const box = { x0: s.x - tw / 2 - 3, y0: s.y - 8, x1: s.x + tw / 2 + 3, y1: s.y + 8 };
          if (hits(box)) continue;
          placed.push(box);
          ctx.globalAlpha = Math.min(1, (0.65 - t) / 0.3) * 0.75;
          // A folder with files of its own has their colour; one with only folders, none.
          const own = st.hues.get(n.path);
          ctx.fillStyle = own === undefined ? c.muted : color(own, c.light ? 40 : 78, 1, c);
          ctx.fillText(text, s.x, s.y);
        }
        ctx.textAlign = "start";
      }
      const rest = want.filter((w) => w.rank < 1e9);
      for (const w of focus && focus.size > FEW_NAMES ? rest.slice(0, FEW_NAMES) : rest) place(w);
      ctx.globalAlpha = 1;

      function hits(box) {
        return placed.some((b) => b.x0 < box.x1 && box.x0 < b.x1 && b.y0 < box.y1 && box.y0 < b.y1);
      }
      function place({ n, s, special }) {
        const full = n.type === "file" ? n.unit.path.split("/").pop() : M.unitLabel(n.unit);
        const text = special || full.length <= 28 ? full : full.slice(0, 27) + "…";
        const size = special ? 12 : n.type === "file" ? 10 : 11;
        ctx.font = `${n.type === "file" ? "" : "500 "}${size}px ${font}`;
        const tw = ctx.measureText(text).width;
        const x = s.x + n.r * view.k + (st.marks.has(n.unit.index) ? 9 : 5); // clear of its ring
        let y = s.y;
        let box = { x0: x - 2, y0: y - 7, x1: x + tw + 2, y1: y + 7 };
        // Names that must show move aside instead of hiding.
        for (let k = 1; special && hits(box) && k < 8; k++) {
          y = s.y + (k % 2 ? 1 : -1) * Math.ceil(k / 2) * 14;
          box = { x0: x - 2, y0: y - 7, x1: x + tw + 2, y1: y + 7 };
        }
        if (!special && hits(box)) return;
        placed.push(box);
        ctx.globalAlpha = special ? 1 : n.type === "file" ? 0.55 : 0.8;
        ctx.fillStyle = special ? c.fg : n.type === "file" ? c.muted : c.fg;
        ctx.fillText(text, x, y);
      }
    }

    // ---- fitting, hit testing, input -----------------------------------------

    // fit frames all stars, or only some (a comparison's places). Framing
    // only some is a choice the settling layout must not undo. While the past
    // is shown, "all" includes the stars of today: the frame stays the same
    // however many stars there are at a time.
    function fit(animate, follow, only) {
      const pts = only || st.nodes.concat(st.ghosts.filter((n) => n.home)).filter((n) => n.type !== "dir");
      if (!pts.length) return;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const n of pts) {
        x0 = Math.min(x0, n.x - n.r);
        y0 = Math.min(y0, n.y - n.r);
        x1 = Math.max(x1, n.x + n.r);
        y1 = Math.max(y1, n.y + n.r);
      }
      const w = st.size.w || 600, h = st.size.h || 400;
      const pad = only ? 180 : 60; // room for sigils and names around framed stars
      const k = Math.min(only ? 2 : 2.5, Math.max(0.05, Math.min((w - pad) / Math.max(1, x1 - x0), (h - pad) / Math.max(1, y1 - y0))));
      const target = { k, x: -((x0 + x1) / 2) * k, y: -((y0 + y1) / 2) * k };
      st.fitted = true;
      if (follow) {
        // Ease toward the target, so the view drifts with the layout.
        view.k += (target.k - view.k) * 0.15;
        view.x += (target.x - view.x) * 0.15;
        view.y += (target.y - view.y) * 0.15;
        return;
      }
      if (!animate) {
        Object.assign(view, target);
        st.glide = null;
        kick();
        return;
      }
      st.touched = !!only;
      glide(target);
    }

    function glide(target) {
      st.glide = { from: { ...view }, to: target, start: performance.now() };
      kick();
    }

    // along takes the view to where it is at this time of a glide.
    function along(now) {
      const { from, to, start } = st.glide;
      const p = Math.min(1, (now - start) / 450);
      const e = 1 - Math.pow(1 - p, 3);
      for (const c of ["k", "x", "y"]) view[c] = p === 1 ? to[c] : from[c] + (to[c] - from[c]) * e;
      if (p === 1) st.glide = null;
    }

    // frameUnits flies the view to some units; restoreView goes back to
    // where the user was before, so leaving a comparison does not lose
    // their place on the map.
    function frameUnits(units) {
      const nodes = units.map((u) => st.byUnit.get(u)).filter(Boolean);
      if (!nodes.length) return;
      if (!st.saved) st.saved = { view: { ...view }, touched: st.touched };
      fit(true, false, nodes);
    }

    function restoreView() {
      if (!st.saved) return;
      const { view: v, touched } = st.saved;
      st.saved = null;
      st.touched = touched;
      if (touched) glide(v);
      else fit(true);
    }

    function showAll() {
      st.saved = null;
      fit(true);
      hooks.moved(false);
    }

    function at(ev) {
      const rect = canvas.getBoundingClientRect();
      const mx = ev.clientX - rect.left, my = ev.clientY - rect.top;
      const wx = (mx - st.size.w / 2 - view.x) / view.k, wy = (my - st.size.h / 2 - view.y) / view.k;
      let best = null, bd = Infinity;
      for (const n of st.nodes) {
        if (n.type === "dir") continue;
        const d = Math.hypot(n.x - wx, n.y - wy);
        const reach = n.r + 5 / view.k;
        if (d < reach && d < bd) {
          best = n;
          bd = d;
        }
      }
      return best;
    }

    canvas.addEventListener("mousemove", (ev) => {
      if (st.dragging) {
        const dx = ev.clientX - st.dragging.x, dy = ev.clientY - st.dragging.y;
        if (Math.abs(dx) + Math.abs(dy) > 2 && !st.dragging.moved) {
          st.dragging.moved = true;
          hooks.moved(true);
        }
        view.x = st.dragging.vx + dx;
        view.y = st.dragging.vy + dy;
        kick();
        return;
      }
      const n = at(ev);
      if (n !== st.hover) {
        st.hover = n;
        canvas.style.cursor = n ? "pointer" : "grab";
        hooks.hover(n ? n.unit : null, ev, !!n && n.gone);
        kick();
      } else if (n) hooks.hover(n.unit, ev, n.gone);
    });
    canvas.addEventListener("mouseleave", () => {
      st.hover = null;
      hooks.hover(null);
      kick();
    });
    canvas.addEventListener("mousedown", (ev) => {
      st.dragging = { x: ev.clientX, y: ev.clientY, vx: view.x, vy: view.y, moved: false };
      st.touched = true;
      st.glide = null;
      canvas.style.cursor = "grabbing";
    });
    window.addEventListener("mouseup", (ev) => {
      const d = st.dragging;
      st.dragging = null;
      canvas.style.cursor = st.hover ? "pointer" : "grab";
      if (d && !d.moved && ev.target === canvas) {
        const n = at(ev);
        st.selected = n;
        hooks.select(n ? n.unit : null, !!n && n.gone);
        kick();
      }
    });
    canvas.addEventListener("dblclick", (ev) => {
      const n = at(ev);
      if (n) hooks.open(n.unit, n.gone);
      else showAll();
    });
    canvas.addEventListener(
      "wheel",
      (ev) => {
        ev.preventDefault();
        st.touched = true;
        st.glide = null;
        hooks.moved(true);
        const rect = canvas.getBoundingClientRect();
        const mx = ev.clientX - rect.left - st.size.w / 2, my = ev.clientY - rect.top - st.size.h / 2;
        const k = Math.min(12, Math.max(0.03, view.k * Math.exp(-ev.deltaY * 0.0015)));
        view.x = mx - ((mx - view.x) * k) / view.k;
        view.y = my - ((my - view.y) * k) / view.k;
        view.k = k;
        kick();
      },
      { passive: false },
    );
    new ResizeObserver(resize).observe(canvas.parentElement);

    // ---- overlays -----------------------------------------------------------

    function setOverlay(ov) {
      st.rawOverlay = ov;
      st.overlay = onMap(ov);
      kick();
    }

    // onMap moves what an overlay says about functions left off the map to
    // the stars that stand for them.
    const SEV = { info: 1, warning: 2, error: 3 };
    function onMap(ov) {
      if (!ov || !ov.units || !st.hidden) return ov;
      const key = (ui) => {
        const n = st.byUnit.get(ui);
        return n && n.unit ? n.unit.index : ui;
      };
      const units = new Map();
      for (const [ui, e] of ov.units) {
        const k = key(ui), was = units.get(k);
        units.set(k, was ? Object.assign({}, was, { w: Math.max(was.w || 0, e.w || 0), odd: was.odd || e.odd, sev: (SEV[e.sev] || 0) > (SEV[was.sev] || 0) ? e.sev : was.sev }) : e);
      }
      const out = Object.assign({}, ov, { units });
      if (ov.sites) {
        out.sites = new Map();
        for (const [ui, list] of ov.sites) out.sites.set(key(ui), [...(out.sites.get(key(ui)) || []), ...list]);
      }
      return out;
    }

    function setDust(on) {
      st.dust = on;
      kick();
    }

    function setMarks(marks) {
      st.marks = marks || new Map();
      kick();
    }

    function select(unitIndex) {
      st.selected = unitIndex === null || unitIndex === undefined ? null : st.byUnit.get(unitIndex) || null;
      kick();
    }

    function reveal(unitIndex) {
      const n = st.byUnit.get(unitIndex);
      if (!n) return;
      const s = toScreen(n);
      if (s.x > 40 && s.y > 40 && s.x < st.size.w - 40 && s.y < st.size.h - 40) return;
      view.x -= s.x - st.size.w / 2;
      view.y -= s.y - st.size.h / 2;
      kick();
    }

    return { setModel, near: (ui) => st.near[ui] || [], reset, setPlace, setOverlay, setMarks, setDust, select, reveal, frame: frameUnits, restoreView, fit: showAll, resize, stats: () => ({ nodes: st.nodes.length, hidden: st.hidden, links: st.links.length }), screenOf: (ui) => (st.byUnit.get(ui) ? toScreen(st.byUnit.get(ui)) : null) };
  }

  // sigil draws a site's make-up: one spoke per column, solid when the
  // feature is around the site directly, short when only nested, a dot at
  // the rim when it is missing.
  function sigil(ctx, x, y, r, cells, col, px, alpha, now) {
    const k = cells.length;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = col;
    ctx.fillStyle = col;
    ctx.lineWidth = 1.1 * px;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.stroke();
    for (let i = 0; i < Math.min(k, 12); i++) {
      const a = -Math.PI / 2 + (i / Math.min(k, 12)) * Math.PI * 2;
      const cx = Math.cos(a), cy = Math.sin(a);
      if (cells[i] === "direct") {
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x + cx * r, y + cy * r);
        ctx.stroke();
      } else if (cells[i] === "deep") {
        ctx.beginPath();
        ctx.moveTo(x + cx * r * 0.45, y + cy * r * 0.45);
        ctx.lineTo(x + cx * r, y + cy * r);
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.arc(x + cx * r, y + cy * r, 1.2 * px, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    void now;
    ctx.restore();
  }

  root.AdhucMap = { createMap, sigil };
})(this);
