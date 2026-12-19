// The star map. Every function is a star; every source file a small ring it
// is tied to; directories are invisible anchors that hold files in place.
// Two kinds of springs decide where a star goes:
//   - place: the directory tree (function -> file -> directory -> parent);
//   - nature: likeness of make-up (the features observed in a function).
// The "place <-> nature" slider trades one for the other, so the same code
// can be seen where it is written and as what it does. Adding an observer
// adds features, and with them, new likeness: the shape changes.
(function (root) {
  "use strict";
  const M = root.AdhucModel;
  const S = root.AdhucSim;

  const SOURCE = /\.(go|ts|tsx|mts|cts|js|jsx|mjs|cjs|vue|svelte|py|rb|rs|java|kt|swift|c|h|cc|cpp|hpp|cs|php|dart|lua|scala|ex|exs|hs|sh|ps1|star|zig|gd|css|scss|html|sql)$/i;
  const MAX_FUNCTIONS = 2500;
  const ANIMATED_TICKS = 2; // simulation steps per frame while the user watches the map form
  const BIRTH_MS = 900;
  const PULSE_MS = 2400;

  const parentDir = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

  function createMap(canvas, hooks) {
    const ctx = canvas.getContext("2d");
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
      neighbours: null,
      marks: new Map(), // unit index -> "new" | "changed": since the user last looked
      saved: null, // the view before a comparison was framed, to come back to
      pace: Infinity, // simulation steps per frame at most
      bornUntil: 0, // new stars are growing until then
    };

    // ---- scene -------------------------------------------------------------

    // setModel shows a new report. opts.animate lets the user watch the map
    // take shape (the tour; a first look), instead of settling it first.
    function setModel(model, opts) {
      const o = opts || {};
      const prevFeats = new Map();
      if (st.model) for (const u of st.model.units) prevFeats.set(u.id, [...u.feats.keys()].sort().join("\n"));
      for (const n of st.nodes) st.positions.set(n.id, { x: n.x, y: n.y });
      const update = st.positions.size > 0;
      st.model = model;
      st.neighbours = M.neighbours(model, { k: 5, min: 0.14 });
      const now = performance.now();
      if (prevFeats.size)
        for (const u of model.units) {
          const before = prevFeats.get(u.id);
          if (before !== undefined && before !== [...u.feats.keys()].sort().join("\n")) st.changed.set(u.id, now);
        }
      build();
      if (o.place !== undefined) st.place = o.place;
      applyPlace();
      const fresh = st.nodes.filter((n) => !st.positions.has(n.id)).length / Math.max(1, st.nodes.length);
      // New stars are born where they appear.
      // On a first look, they light up one after another.
      const stagger = o.animate && !update ? 700 : 0;
      if (update || o.animate) for (const n of st.nodes) if (n.type !== "dir" && !st.positions.has(n.id)) n.born = now + S.hash(n.id) * stagger;
      st.bornUntil = now + stagger + BIRTH_MS;
      // After a change in the code, the stars whose code did not change hold
      // their place: only new and changed ones move, so what moves is what
      // changed. Moving the slider lets them all go again (setPlace).
      if (fresh <= 0.5) hold((n) => st.positions.has(n.id) && !(n.unit && st.changed.has(n.id)));
      st.sim.alpha = fresh > 0.5 ? 1 : 0.35;
      st.pace = o.animate ? ANIMATED_TICKS : Infinity;
      if (!o.animate) {
        // Settle most of the way before the first frame, then animate the rest.
        const budget = performance.now() + (fresh > 0.5 ? 220 : 40);
        while (!st.sim.done() && performance.now() < budget) st.sim.tick();
      }
      if (!st.touched) fit(false);
      st.autofit = !st.touched;
      kick();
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
    }

    function release() {
      for (const n of st.nodes) {
        if (!n.held) continue;
        n.held = false;
        n.pinned = false;
      }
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
    }

    function build() {
      const m = st.model;
      const nodes = [];
      const links = [];
      const byUnit = new Map();
      const dirs = new Map();
      const add = (n) => {
        n.index = nodes.length;
        const p = st.positions.get(n.id);
        n.x = p ? p.x : n.x;
        n.y = p ? p.y : n.y;
        n.vx = n.vy = 0;
        nodes.push(n);
        return n;
      };
      // Which units are drawn: functions (the largest, when there are very
      // many) and the files they are in, plus source files and files that
      // observers said something about.
      const fns = m.units.filter((u) => u.kind !== "file" && u.stmts.length > 0);
      fns.sort((a, b) => b.size - a.size || (a.id < b.id ? -1 : 1));
      st.hidden = Math.max(0, fns.length - MAX_FUNCTIONS);
      const shown = fns.slice(0, MAX_FUNCTIONS);
      const files = new Set(shown.map((u) => u.path));
      for (const u of m.units) if (u.kind === "file" && (SOURCE.test(u.path) || u.feats.size || m.files.get(u.path).syntax)) files.add(u.path);
      const sorted = [...files].sort();
      const order = new Map(sorted.map((p, i) => [p, i]));
      // Each directory its own hue; the golden angle keeps neighbours apart.
      const dirList = [...new Set(sorted.map(parentDir))];
      st.hues = new Map(dirList.map((d, i) => [d, (i * 137.508 + 200) % 360]));

      // Directory anchors, placed on a radial tree for a calm start.
      const dirNode = (path) => {
        if (dirs.has(path)) return dirs.get(path);
        const depth = path ? path.split("/").length : 0;
        const first = sorted.findIndex((p) => p === path || p.startsWith(path ? path + "/" : ""));
        const a = (first / Math.max(1, sorted.length)) * Math.PI * 2;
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
        const own = parsed ? Math.max(0, u.stmts.length) : u.size;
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
      // Likeness.
      const seen = new Set();
      st.neighbours.near.forEach((list, a) => {
        const na = byUnit.get(a);
        if (!na || na.type !== "fn") return;
        for (const { unit: b, s } of list) {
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
        if (n.type === "dir") continue;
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
      st.sim = S.create(nodes, links, { charge: -26, gravity: 0.012 });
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
      for (const [id, t] of st.changed) if (now - t >= PULSE_MS) st.changed.delete(id);
      draw();
      // When the layout comes to rest, frame it, unless the user moved the view.
      if (st.wasBusy && !busy && !st.touched) fit(true);
      st.wasBusy = busy;
      if (busy || st.changed.size || now < st.bornUntil) kick();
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
      };
    }

    function color(h, l, a, c) {
      return c.light ? `hsla(${h}, 48%, ${Math.max(18, l - 30)}%, ${a})` : `hsla(${h}, 62%, ${l}%, ${a})`;
    }

    // A soft round glow, drawn once per hue and reused.
    function sprite(h, c) {
      const key = h + (c.light ? "l" : "d");
      let img = st.sprites.get(key);
      if (img) return img;
      img = document.createElement("canvas");
      img.width = img.height = 64;
      const g = img.getContext("2d");
      const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
      grad.addColorStop(0, color(h, 80, c.light ? 0.5 : 0.9, c));
      grad.addColorStop(0.25, color(h, 66, c.light ? 0.25 : 0.35, c));
      grad.addColorStop(1, color(h, 50, 0, c));
      g.fillStyle = grad;
      g.fillRect(0, 0, 64, 64);
      st.sprites.set(key, img);
      return img;
    }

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
      for (const n of st.nodes) far = Math.max(far, Math.hypot(n.x, n.y) + n.r);
      ctx.save();
      ctx.strokeStyle = c.muted;
      ctx.lineWidth = 1;
      const R = (far + 30) * view.k * 1.0;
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

      // Threads: the directory tree and each function's home.
      ctx.lineWidth = px;
      for (const l of st.links) {
        if (l.type === "like") continue;
        const a = st.nodes[l.a], b = st.nodes[l.b];
        const alpha = l.type === "tree" ? 0.06 + (1 - t) * 0.12 : 0.04 + (1 - t) * 0.1;
        ctx.strokeStyle = l.type === "tree" ? c.muted : color(b.hue === undefined ? a.hue : b.hue, 60, 1, c);
        ctx.globalAlpha = focus ? alpha * 0.4 : alpha;
        line(a, b);
      }
      // Likeness: brighter as nature takes over.
      for (const l of st.links) {
        if (l.type !== "like") continue;
        const a = st.nodes[l.a], b = st.nodes[l.b];
        const on = st.selected && (a === st.selected || b === st.selected);
        ctx.strokeStyle = on ? c.fg : color(a.hue, 70, 1, c);
        ctx.globalAlpha = on ? 0.7 : (0.08 + t * 0.5) * Math.min(1, l.s * 1.5) * (focus ? 0.4 : 1);
        ctx.lineWidth = on ? 1.5 * px : px;
        line(a, b);
      }
      ctx.lineWidth = px;
      ctx.globalAlpha = 1;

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

      // Stars.
      ctx.globalCompositeOperation = c.light ? "source-over" : "lighter";
      for (const n of st.nodes) {
        if (n.type !== "fn") continue;
        const emph = focus ? focus.get(n.unit.index) : undefined;
        const dim = focus && emph === undefined;
        const g = sprite(emphHue(n, emph, ov), c);
        const b = growth(n, now);
        // A star being born flares a little before it settles.
        const glow = n.r * (dim ? 2.2 : 3.2 + (emph ? emph.w * 0.8 : 0)) * (b < 1 ? b * (1 + (1 - b) * 1.6) : 1);
        ctx.globalAlpha = (dim ? 0.18 : c.light ? 0.5 : 0.85) * b;
        ctx.drawImage(g, n.x - glow, n.y - glow, glow * 2, glow * 2);
      }
      ctx.globalCompositeOperation = "source-over";
      for (const n of st.nodes) {
        if (n.type === "dir") continue;
        const emph = focus ? focus.get(n.unit.index) : undefined;
        const dim = focus && emph === undefined;
        const b = growth(n, now);
        if (n.type === "file") {
          ctx.globalAlpha = (dim ? 0.25 : 0.85) * b;
          ctx.strokeStyle = emph ? emphColor(emph, c) : color(n.hue, 62, 1, c);
          ctx.lineWidth = (emph ? 2 : 1.2) * px;
          ctx.beginPath();
          if (n.parsed) ctx.arc(n.x, n.y, n.r * b, 0, Math.PI * 2);
          else diamond(n.x, n.y, n.r * b);
          ctx.stroke();
          continue;
        }
        const core = Math.max(1.2 * px, n.r * 0.42) * b;
        ctx.globalAlpha = (dim ? 0.3 : 1) * b;
        ctx.fillStyle = emph ? emphColor(emph, c) : color(n.hue, c.light ? 50 : 82, 1, c);
        ctx.beginPath();
        ctx.arc(n.x, n.y, core, 0, Math.PI * 2);
        ctx.fill();
        // Nesting depth as fine orbits: deeper functions look more intricate.
        if (n.unit.depth > 1 && !dim) {
          ctx.strokeStyle = color(n.hue, 70, 0.35, c);
          ctx.lineWidth = 0.8 * px;
          for (let d = 1; d < Math.min(n.unit.depth, 6); d++) {
            ctx.beginPath();
            ctx.arc(n.x, n.y, core + d * Math.max(1.6 * px, n.r * 0.16), 0, Math.PI * 2);
            ctx.stroke();
          }
        }
        const mark = st.marks.get(n.unit.index);
        if (mark && !dim) {
          ctx.strokeStyle = c.accent;
          ctx.globalAlpha = 0.75;
          ctx.lineWidth = 1.2 * px;
          ctx.setLineDash(mark === "new" ? [] : [2.5 * px, 2.5 * px]);
          ctx.beginPath();
          ctx.arc(n.x, n.y, n.r + 3 * px, 0, Math.PI * 2);
          ctx.stroke();
          ctx.setLineDash([]);
        }
        const changed = st.changed.get(n.id);
        if (changed) {
          const p = Math.min(1, (now - changed) / PULSE_MS);
          ctx.strokeStyle = c.accent;
          ctx.globalAlpha = 1 - p;
          ctx.lineWidth = 1.5 * px;
          ctx.beginPath();
          ctx.arc(n.x, n.y, n.r + (4 + p * 18) * px, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
      ctx.globalAlpha = 1;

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

    function line(a, b) {
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }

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
    // rest, the largest first, as long as they do not overlap.
    function labels(c, focus) {
      const placed = [];
      const font = getComputedStyle(document.body).getPropertyValue("--vscode-font-family") || "sans-serif";
      ctx.textBaseline = "middle";
      const want = [];
      const now = performance.now();
      for (const n of st.nodes) {
        if (n.type === "dir" || (n.born && n.born > now)) continue;
        const s = toScreen(n);
        if (s.x < -50 || s.y < -20 || s.x > st.size.w + 50 || s.y > st.size.h + 20) continue;
        // A few highlighted places are all named; many (the changes since
        // the last visit) go first but give way where names would overlap.
        const lit = focus && focus.has(n.unit.index);
        const special = n === st.selected || n === st.hover || (lit && focus.size <= 12);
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
      for (const w of want) if (w.rank < 1e9) place(w);
      ctx.globalAlpha = 1;

      function hits(box) {
        return placed.some((b) => b.x0 < box.x1 && box.x0 < b.x1 && b.y0 < box.y1 && box.y0 < b.y1);
      }
      function place({ n, s, special }) {
        const text = n.type === "file" ? n.unit.path.split("/").pop() : M.unitLabel(n.unit);
        const size = special ? 12 : n.type === "file" ? 10 : 11;
        ctx.font = `${n.type === "file" ? "" : "500 "}${size}px ${font}`;
        const tw = ctx.measureText(text).width;
        const x = s.x + n.r * view.k + 5;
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
    // only some is a choice the settling layout must not undo.
    function fit(animate, follow, only) {
      const pts = only || st.nodes.filter((n) => n.type !== "dir");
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
        kick();
        return;
      }
      st.touched = !!only;
      glide(target);
    }

    function glide(target) {
      const from = { ...view };
      const start = performance.now();
      const step = (now) => {
        // A frame's timestamp can be earlier than start: below 0, the easing
        // overshoots backwards and the zoom can turn negative.
        const p = Math.max(0, Math.min(1, (now - start) / 450));
        const e = 1 - Math.pow(1 - p, 3);
        view.k = from.k + (target.k - from.k) * e;
        view.x = from.x + (target.x - from.x) * e;
        view.y = from.y + (target.y - from.y) * e;
        draw();
        if (p < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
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
        if (Math.abs(dx) + Math.abs(dy) > 2) st.dragging.moved = true;
        view.x = st.dragging.vx + dx;
        view.y = st.dragging.vy + dy;
        kick();
        return;
      }
      const n = at(ev);
      if (n !== st.hover) {
        st.hover = n;
        canvas.style.cursor = n ? "pointer" : "grab";
        hooks.hover(n ? n.unit : null, ev);
        kick();
      } else if (n) hooks.hover(n.unit, ev);
    });
    canvas.addEventListener("mouseleave", () => {
      st.hover = null;
      hooks.hover(null);
      kick();
    });
    canvas.addEventListener("mousedown", (ev) => {
      st.dragging = { x: ev.clientX, y: ev.clientY, vx: view.x, vy: view.y, moved: false };
      st.touched = true;
      canvas.style.cursor = "grabbing";
    });
    window.addEventListener("mouseup", (ev) => {
      const d = st.dragging;
      st.dragging = null;
      canvas.style.cursor = st.hover ? "pointer" : "grab";
      if (d && !d.moved && ev.target === canvas) {
        const n = at(ev);
        st.selected = n;
        hooks.select(n ? n.unit : null);
        kick();
      }
    });
    canvas.addEventListener("dblclick", (ev) => {
      const n = at(ev);
      if (n) hooks.open(n.unit);
      else fit(true);
    });
    canvas.addEventListener(
      "wheel",
      (ev) => {
        ev.preventDefault();
        st.touched = true;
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

    return { setModel, reset, setPlace, setOverlay, setMarks, select, reveal, frame: frameUnits, restoreView, fit: () => ((st.saved = null), fit(true)), resize, stats: () => ({ nodes: st.nodes.length, hidden: st.hidden, links: st.links.length }), screenOf: (ui) => (st.byUnit.get(ui) ? toScreen(st.byUnit.get(ui)) : null) };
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
