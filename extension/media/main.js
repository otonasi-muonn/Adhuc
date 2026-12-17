// The Adhuc home: a code map in the middle, a shelf of lenses (one per
// observer) at the bottom, and the selected lens's details at the side.
// Nothing here knows individual observers: lenses are built from the shapes
// of the observation standard (metric / items / table). Observer output is
// untrusted, so the DOM is built with textContent only.
(function () {
  const vscode = acquireVsCodeApi();
  const app = document.getElementById("app");
  const saved = vscode.getState() || {};

  const ui = {
    lens: saved.lens || null, // selected observer ID
    list: saved.list || {}, // observer ID -> index of the items list painted on the map
    focus: saved.focus || "", // directory the map is centred on ("" = root)
    expanded: new Set(),
  };
  let state = null;
  let previous = null; // report before the current one, for changes
  let seenIds = null;
  let lastGeneration = 0;

  const persist = () => vscode.setState({ lens: ui.lens, list: ui.list, focus: ui.focus });

  // ---- small helpers -------------------------------------------------------

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? "" : v);
    }
    for (const c of children.flat(Infinity)) {
      if (c === undefined || c === null || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }
  const fmt = (v) => (typeof v === "number" ? v.toLocaleString(undefined, { maximumFractionDigits: 2 }) : String(v));
  const openFile = (path, line) => vscode.postMessage({ type: "openFile", path, line });
  const SOURCE = { builtin: "組み込み", user: "ユーザー", project: "プロジェクト" };
  const SEVERITY = { info: "info", warning: "warning", error: "error" };

  // ---- lenses ---------------------------------------------------------------

  // A lens is one observer seen through the shapes it returned.
  function lens(ob) {
    const lists = [];
    ob.observations.forEach((o, i) => {
      if (o.kind === "items") lists.push({ o, i, located: o.items.some((it) => it.path) });
    });
    const located = lists.filter((l) => l.located);
    return { ob, lists, located, spatial: ob.status === "ok" && located.length > 0 };
  }

  // The one number a tile shows: the observer's first metric, else the size of
  // its first list. Nothing is computed across observations.
  function headline(ob) {
    if (ob.held) return { text: "停止中" };
    if (ob.status === "error") return { text: "エラー" };
    if (ob.status === "skipped") return { text: "対象外" };
    const m = ob.observations.find((o) => o.kind === "metric");
    if (m) return { value: m.value, unit: m.unit, label: m.label };
    const l = ob.observations.find((o) => o.kind === "items" || o.kind === "table");
    if (l) return { value: (l.items || l.rows).length, unit: "件", label: l.label };
    return { text: "—" };
  }

  function prevOf(id) {
    return previous && previous.observers.find((o) => o.id === id);
  }

  function change(ob) {
    const p = prevOf(ob.id);
    if (!p) return null;
    const a = headline(p), b = headline(ob);
    if (typeof a.value === "number" && typeof b.value === "number" && a.label === b.label && a.value !== b.value) return b.value - a.value;
    return null;
  }

  // The items list painted on the map for a lens (the user can pick another).
  function mapList(L) {
    if (!L.located.length) return null;
    const want = ui.list[L.ob.id];
    return L.located.find((l) => l.i === want) || L.located[0];
  }

  // ---- code map -------------------------------------------------------------
  //
  // Directories are rings around the centre; every file is a spoke at the rim.
  // Angles depend only on which files exist (each file gets the same angle,
  // in name order), so editing code never moves anything: only adding or
  // removing files shifts their neighbours a little, and those changes are
  // animated. Spoke length is the file's size, or the value of the selected
  // lens when that lens gives one value per file.

  const map = {
    canvas: null,
    ctx: null,
    tip: null,
    size: 0,
    geo: null, // current target geometry
    shown: new Map(), // key -> geometry currently drawn (animated toward geo)
    anim: null,
    hover: null,
  };

  function buildTree(files, focus) {
    const root = { name: focus.split("/").pop() || "", path: focus, dirs: new Map(), files: [], depth: 0 };
    const prefix = focus ? focus + "/" : "";
    for (const f of files) {
      if (prefix && !f.path.startsWith(prefix)) continue;
      const parts = f.path.slice(prefix.length).split("/");
      let n = root;
      for (let i = 0; i < parts.length - 1; i++) {
        if (!n.dirs.has(parts[i])) n.dirs.set(parts[i], { name: parts[i], path: prefix + parts.slice(0, i + 1).join("/"), dirs: new Map(), files: [], depth: i + 1 });
        n = n.dirs.get(parts[i]);
      }
      n.files.push(f);
    }
    return root;
  }

  function layout(report, L) {
    const root = buildTree(report.files || [], ui.focus); // an older engine may not send files
    const spokes = [];
    const rings = [];
    let maxDepth = 0;
    (function walk(n) {
      const start = spokes.length;
      for (const d of [...n.dirs.values()].sort((a, b) => a.name.localeCompare(b.name))) walk(d);
      for (const f of n.files.sort((a, b) => a.path.localeCompare(b.path))) spokes.push({ f, depth: n.depth, top: n.depth === 0 ? f.path : null });
      if (n.depth > 0) rings.push({ path: n.path, name: n.name, depth: n.depth, from: start, to: spokes.length });
      maxDepth = Math.max(maxDepth, n.depth);
    })(root);

    // What the selected lens says about each file. Items are kept apart: a
    // file with three items gets three marks, never a sum.
    const list = L ? mapList(L) : null;
    const byFile = new Map();
    if (list) for (const it of list.o.items) if (it.path) byFile.set(it.path, [...(byFile.get(it.path) || []), it]);
    const perFileValue = list && list.o.items.some((it) => typeof it.value === "number") && [...byFile.values()].every((v) => v.length === 1);
    const maxSize = Math.max(1, ...spokes.map((s) => s.f.size));
    // Scales are local to the directory in focus: its largest file reaches the rim.
    const inFocus = spokes.map((s) => byFile.get(s.f.path)).filter(Boolean);
    const maxValue = perFileValue ? Math.max(1e-9, ...inFocus.map((v) => v[0].value)) : 1;

    const n = Math.max(1, spokes.length);
    const top = new Map();
    spokes.forEach((s, i) => {
      s.a0 = (i / n) * Math.PI * 2 - Math.PI / 2;
      s.a1 = ((i + 1) / n) * Math.PI * 2 - Math.PI / 2;
      s.items = byFile.get(s.f.path) || null;
      s.len = perFileValue ? (s.items ? Math.sqrt(Math.max(0, s.items[0].value) / maxValue) : 0) : Math.sqrt(s.f.size / maxSize);
      const t = s.f.path.slice(ui.focus ? ui.focus.length + 1 : 0).split("/")[0];
      if (!top.has(t)) top.set(t, top.size);
      s.group = top.get(t);
    });
    for (const r of rings) {
      r.a0 = (r.from / n) * Math.PI * 2 - Math.PI / 2;
      r.a1 = (r.to / n) * Math.PI * 2 - Math.PI / 2;
    }
    return { spokes, rings, maxDepth, list, perFileValue, groups: top.size, lensed: !!list };
  }

  function colors() {
    const s = getComputedStyle(document.body);
    const v = (name, fallback) => s.getPropertyValue(name).trim() || fallback;
    return {
      light: document.body.classList.contains("vscode-light"),
      fg: v("--vscode-foreground", "#ccc"),
      muted: v("--vscode-descriptionForeground", "#888"),
      bg: v("--vscode-editor-background", "#1e1e1e"),
      accent: v("--vscode-charts-yellow", "#e2c08d"),
      info: v("--vscode-charts-blue", "#3794ff"),
      warning: v("--vscode-charts-orange", "#d18616"),
      error: v("--vscode-charts-red", "#f14c4c"),
    };
  }

  function groupColor(g, alpha, c) {
    const hue = (g * 137.508 + 200) % 360; // golden angle: neighbours differ
    return `hsla(${hue}, ${c.light ? 45 : 50}%, ${c.light ? 45 : 62}%, ${alpha})`;
  }

  function radii(geo) {
    const R = map.size / 2;
    const r0 = R * 0.17;
    const band = geo.maxDepth ? Math.min(16, (R * 0.3) / geo.maxDepth) : 0;
    const rf = r0 + band * geo.maxDepth + 10;
    return { R, r0, band, rf, L: R * 0.86 - rf };
  }

  function mountMap(container) {
    if (!map.canvas) {
      map.canvas = h("canvas", { class: "map", tabindex: "0", "aria-label": "コードの地図" });
      map.ctx = map.canvas.getContext("2d");
      map.tip = h("div", { class: "tip" });
      map.canvas.addEventListener("mousemove", onMove);
      map.canvas.addEventListener("mouseleave", () => {
        map.hover = null;
        map.tip.style.display = "none";
        draw();
      });
      map.canvas.addEventListener("click", onClick);
      new ResizeObserver(() => resize()).observe(container);
    }
    container.append(map.canvas, map.tip);
    resize(container);
  }

  function resize(container) {
    const box = (container || map.canvas.parentElement);
    if (!box) return;
    const size = Math.max(240, Math.min(box.clientWidth, box.clientHeight || box.clientWidth));
    if (size === map.size) return;
    map.size = size;
    const dpr = window.devicePixelRatio || 1;
    map.canvas.width = size * dpr;
    map.canvas.height = size * dpr;
    map.canvas.style.width = size + "px";
    map.canvas.style.height = size + "px";
    map.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    draw();
  }

  // New geometry is reached by animation from what is on screen, so the eye
  // can follow files that moved, appeared, or grew.
  function setGeometry(geo) {
    map.geo = geo;
    const from = new Map(map.shown);
    const start = performance.now();
    const ease = (t) => 1 - Math.pow(1 - t, 3);
    cancelAnimationFrame(map.anim);
    const step = (now) => {
      const t = from.size ? ease(Math.min(1, (now - start) / 450)) : 1;
      map.shown = new Map();
      for (const s of geo.spokes) {
        const p = from.get(s.f.path);
        const a = p || { a0: (s.a0 + s.a1) / 2, a1: (s.a0 + s.a1) / 2, len: 0 };
        map.shown.set(s.f.path, { a0: a.a0 + (s.a0 - a.a0) * t, a1: a.a1 + (s.a1 - a.a1) * t, len: a.len + (s.len - a.len) * t });
      }
      draw();
      if (t < 1) map.anim = requestAnimationFrame(step);
    };
    map.anim = requestAnimationFrame(step);
  }

  function arcBand(ctx, r0, r1, a0, a1) {
    ctx.beginPath();
    ctx.arc(0, 0, r1, a0, a1);
    ctx.arc(0, 0, r0, a1, a0, true);
    ctx.closePath();
  }

  function draw() {
    const geo = map.geo;
    const ctx = map.ctx;
    if (!geo || !ctx || !map.size) return;
    const c = colors();
    const { R, r0, band, rf, L } = radii(geo);
    ctx.save();
    ctx.clearRect(0, 0, map.size, map.size);
    ctx.translate(R, R);

    // The circle: guide rings and a fine tick scale, quiet enough to read through.
    ctx.strokeStyle = c.muted;
    ctx.globalAlpha = 0.18;
    ctx.lineWidth = 1;
    for (const r of [r0 - 4, rf - 5, rf + L + 6, R * 0.95]) {
      ctx.beginPath();
      ctx.arc(0, 0, r, 0, Math.PI * 2);
      ctx.stroke();
    }
    for (let i = 0; i < 120; i++) {
      const a = (i / 120) * Math.PI * 2, l = i % 10 === 0 ? 7 : 3, r = R * 0.95;
      ctx.beginPath();
      ctx.moveTo(Math.cos(a) * r, Math.sin(a) * r);
      ctx.lineTo(Math.cos(a) * (r - l), Math.sin(a) * (r - l));
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // Directories.
    for (const ring of geo.rings) {
      const top = geo.spokes[ring.from];
      const hovered = map.hover && map.hover.ring === ring;
      ctx.fillStyle = groupColor(top ? top.group : 0, hovered ? 0.7 : geo.lensed ? 0.18 : 0.32, c);
      const gap = Math.min(0.004, (ring.a1 - ring.a0) * 0.1);
      arcBand(ctx, r0 + band * (ring.depth - 1) + 1, r0 + band * ring.depth - 1, ring.a0 + gap, ring.a1 - gap);
      ctx.fill();
    }

    // Files.
    const n = geo.spokes.length;
    for (const s of geo.spokes) {
      const g = map.shown.get(s.f.path) || s;
      const span = g.a1 - g.a0;
      // Spokes, not slices: with few files each one stays a thin ray.
      const width = Math.min(span * (n > 600 ? 1 : 0.7), 0.045);
      const gap = (span - width) / 2;
      const len = Math.max(geo.perFileValue && !s.items ? 0.004 : 0.012, g.len) * L;
      let color;
      if (!geo.lensed) color = groupColor(s.group, 0.85, c);
      else if (!s.items) color = groupColor(s.group, 0.16, c);
      else color = c[worst(s.items)] || c.accent;
      if (map.hover && map.hover.spoke === s) color = c.fg;
      ctx.fillStyle = color;
      arcBand(ctx, rf, rf + len, g.a0 + gap, g.a1 - gap);
      ctx.fill();
      // One mark per item beyond the tip: several items stay several.
      if (s.items && !geo.perFileValue) {
        const am = (g.a0 + g.a1) / 2;
        const shown = Math.min(s.items.length, 5);
        for (let k = 0; k < shown; k++) {
          const r = rf + len + 6 + k * 6;
          ctx.beginPath();
          ctx.arc(Math.cos(am) * r, Math.sin(am) * r, 2.2, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    // Names of the top-level directories run along the rim, like an inscription.
    ctx.fillStyle = c.muted;
    const fontPx = Math.max(10, Math.round(R * 0.034));
    ctx.font = `${fontPx}px var(--vscode-font-family), sans-serif`;
    ctx.textBaseline = "middle";
    ctx.textAlign = "center";
    const rText = R * 0.905;
    for (const ring of geo.rings) {
      const name = ring.name + "/";
      const width = ctx.measureText(name).width;
      if (ring.depth !== 1 || (ring.a1 - ring.a0) * rText < width + 8) continue;
      const a = (ring.a0 + ring.a1) / 2;
      const bottom = Math.sin(a) > 0; // keep text upright on the lower half
      ctx.save();
      ctx.rotate(a + (bottom ? -Math.PI / 2 : Math.PI / 2));
      ctx.translate(0, bottom ? rText : -rText);
      ctx.globalAlpha = 0.9;
      ctx.fillText(name, 0, 0);
      ctx.restore();
    }

    // The centre names where the map is; clicking it goes up.
    ctx.fillStyle = c.fg;
    ctx.textAlign = "center";
    ctx.font = `600 ${Math.max(11, Math.round(R * 0.05))}px var(--vscode-font-family), sans-serif`;
    ctx.fillText(ui.focus ? ui.focus.split("/").pop() + "/" : state.report.root.split(/[\\/]/).pop(), 0, ui.focus ? -6 : 0);
    if (ui.focus) {
      ctx.fillStyle = c.muted;
      ctx.font = `${Math.max(10, Math.round(R * 0.032))}px var(--vscode-font-family), sans-serif`;
      ctx.fillText("↑ 上へ", 0, Math.round(R * 0.05));
    }
    ctx.restore();
  }

  function worst(items) {
    let w = null;
    for (const it of items) {
      if (it.severity === "error") return "error";
      if (it.severity === "warning") w = "warning";
      else if (it.severity === "info" && !w) w = "info";
    }
    return w || "accent";
  }

  function hit(ev) {
    const geo = map.geo;
    if (!geo) return null;
    const rect = map.canvas.getBoundingClientRect();
    const { R, r0, band, rf, L } = radii(geo);
    const x = ev.clientX - rect.left - R, y = ev.clientY - rect.top - R;
    const r = Math.hypot(x, y);
    let a = Math.atan2(y, x);
    if (a < -Math.PI / 2) a += Math.PI * 2;
    if (r < r0 - 4) return { center: true };
    const idx = Math.floor(((a + Math.PI / 2) / (Math.PI * 2)) * geo.spokes.length);
    if (r >= rf - 4 && r <= rf + L + 40) return { spoke: geo.spokes[idx] };
    if (r >= r0 && r < rf - 4) {
      const depth = Math.ceil((r - r0) / (band || 1));
      return { ring: geo.rings.find((g) => g.depth === depth && idx >= g.from && idx < g.to) || null };
    }
    return null;
  }

  function onMove(ev) {
    const t = hit(ev);
    const same = map.hover && t && map.hover.spoke === t.spoke && map.hover.ring === t.ring;
    map.hover = t && (t.spoke || t.ring) ? t : null;
    map.canvas.style.cursor = t && (t.spoke || t.ring || (t.center && ui.focus)) ? "pointer" : "default";
    if (!map.hover) {
      map.tip.style.display = "none";
    } else {
      map.tip.replaceChildren(...tipContent(map.hover));
      map.tip.style.display = "block";
      const box = map.canvas.parentElement.getBoundingClientRect();
      map.tip.style.left = Math.min(ev.clientX - box.left + 14, box.width - 260) + "px";
      map.tip.style.top = ev.clientY - box.top + 14 + "px";
    }
    if (!same) draw();
  }

  // Hovering a file shows what every lens says about it, each in its own
  // terms: this is where observers combine without being merged.
  function tipContent(t) {
    if (t.ring) {
      const files = t.ring.to - t.ring.from;
      return [h("div", { class: "tip-title" }, t.ring.path + "/"), h("div", { class: "tip-meta" }, `${files} files · クリックで中心に`)];
    }
    const f = t.spoke.f;
    const out = [h("div", { class: "tip-title" }, f.path), h("div", { class: "tip-meta" }, `${fmtBytes(f.size)}`)];
    for (const ob of state.report.observers) {
      if (ob.status !== "ok") continue;
      for (const o of ob.observations) {
        if (o.kind !== "items") continue;
        const mine = o.items.filter((it) => it.path === f.path);
        if (!mine.length) continue;
        const first = mine[0];
        const value = typeof first.value === "number" ? ` ${fmt(first.value)}${o.unit ? " " + o.unit : ""}` : "";
        out.push(
          h(
            "div",
            { class: "tip-row" + (ob.id === ui.lens ? " on" : "") },
            h("span", { class: "tip-lens" }, o.label || ob.title),
            h("span", {}, mine.length > 1 ? `${mine.length} 件 — ${first.label}${value} ほか` : `${first.label}${value}`),
          ),
        );
      }
    }
    return out;
  }

  function fmtBytes(n) {
    return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`;
  }

  function onClick(ev) {
    const t = hit(ev);
    if (!t) return;
    if (t.center && ui.focus) {
      setFocus(ui.focus.includes("/") ? ui.focus.slice(0, ui.focus.lastIndexOf("/")) : "");
    } else if (t.ring) {
      setFocus(t.ring.path);
    } else if (t.spoke) {
      const it = t.spoke.items && t.spoke.items.find((i) => i.line);
      openFile(t.spoke.f.path, it ? it.line : undefined);
    }
  }

  function setFocus(path) {
    ui.focus = path;
    map.hover = null;
    if (map.tip) map.tip.style.display = "none";
    persist();
    render();
  }

  // ---- details: one renderer per shape --------------------------------------

  function more(key, total, limit) {
    if (total <= limit) return null;
    const open = ui.expanded.has(key);
    return h(
      "button",
      {
        class: "more",
        onclick: () => {
          open ? ui.expanded.delete(key) : ui.expanded.add(key);
          render(true);
        },
      },
      open ? "折りたたむ" : `すべて表示（${total.toLocaleString()} 件）`,
    );
  }
  const visible = (key, list, limit) => (ui.expanded.has(key) ? list : list.slice(0, limit));

  function metricView(o, prev) {
    let delta = null;
    if (prev && prev.kind === "metric" && prev.label === o.label && typeof prev.value === "number" && typeof o.value === "number" && prev.value !== o.value) {
      const d = o.value - prev.value;
      delta = h("span", { class: "delta" }, (d > 0 ? "+" : "") + fmt(d));
    }
    return h(
      "div",
      { class: "metric" },
      h("div", { class: "metric-label" }, o.label || ""),
      h("div", { class: "metric-value" }, fmt(o.value), o.unit ? h("span", { class: "unit" }, o.unit) : null, delta),
    );
  }

  function itemsView(o, key, L, idx) {
    const valued = o.items.some((it) => typeof it.value === "number");
    const max = valued ? Math.max(0, ...o.items.map((i) => i.value)) || 1 : 1;
    const onMap = L && L.spatial && mapList(L) && mapList(L).i === idx;
    const located = o.items.some((it) => it.path);
    const rows = visible(key, o.items, 12).map((it) =>
      h(
        "li",
        { class: "item" + (it.severity ? " " + SEVERITY[it.severity] : "") },
        it.severity ? h("span", { class: "sev" }, it.severity) : null,
        h(
          "div",
          { class: "item-main" },
          it.path
            ? h("button", { class: "link item-label", title: `${it.path}${it.line ? ":" + it.line : ""} を開く`, onclick: () => openFile(it.path, it.line) }, it.label)
            : h("span", { class: "item-label" }, it.label),
          it.path ? h("span", { class: "item-where" }, `${it.path}${it.line ? ":" + it.line : ""}`) : null,
        ),
        valued ? h("div", { class: "item-bar" }, fill(it.value / max), h("span", { class: "item-value" }, fmt(it.value))) : null,
      ),
    );
    return h(
      "section",
      { class: "list" },
      h(
        "header",
        {},
        h("h3", {}, o.label || "項目"),
        h("span", { class: "meta" }, `${o.items.length.toLocaleString()} 件${valued && o.unit ? ` · ${o.unit}` : ""}`),
        located && L && L.located.length > 1
          ? h(
              "button",
              {
                class: "chip" + (onMap ? " on" : ""),
                onclick: () => {
                  ui.list[L.ob.id] = idx;
                  persist();
                  render();
                },
              },
              onMap ? "地図に表示中" : "地図に表示",
            )
          : null,
      ),
      o.items.length ? h("ul", { class: "items" }, rows) : h("p", { class: "empty" }, "0 件"),
      o.truncated ? h("p", { class: "note" }, "2000 件を超えたため、残りは省略されています") : null,
      more(key, o.items.length, 12),
    );
  }

  function fill(ratio) {
    const el = h("div", { class: "fill" });
    el.style.width = `${Math.max(0, Math.min(1, ratio)) * 100}%`;
    return el;
  }

  function tableView(o, key) {
    const rows = visible(key, o.rows, 15);
    return h(
      "section",
      { class: "list" },
      o.label ? h("header", {}, h("h3", {}, o.label), h("span", { class: "meta" }, `${o.rows.length} 行`)) : null,
      h(
        "div",
        { class: "table-wrap" },
        h(
          "table",
          {},
          h("thead", {}, h("tr", {}, o.columns.map((c) => h("th", {}, c)))),
          h("tbody", {}, rows.map((r) => h("tr", {}, r.map((c) => h("td", { class: typeof c === "number" ? "num" : null }, c === null ? "" : fmt(c)))))),
        ),
      ),
      o.rows.length ? null : h("p", { class: "empty" }, "0 行"),
      more(key, o.rows.length, 15),
    );
  }

  // Unknown kinds come from a newer engine; show the data rather than nothing.
  const rawView = (o) => h("pre", { class: "raw" }, JSON.stringify(o, null, 2));

  function details(L) {
    const ob = L.ob;
    const p = prevOf(ob.id);
    const body = [];
    if (ob.held) {
      body.push(h("p", { class: "note" }, "前回、時間かメモリの上限を超えたため、この観測は自動では実行していません。観測プログラムを直すと再開します（「再観測」でもう一度試せます）。"));
    }
    if (ob.status === "error") body.push(h("pre", { class: "error" }, ob.error));
    if (ob.status === "skipped") body.push(h("p", { class: "skipped" }, `このプロジェクトには当てはまりません：${ob.reason}`));
    if (ob.status === "ok") {
      const metrics = ob.observations.map((o, i) => (o.kind === "metric" ? metricView(o, p && p.observations[i]) : null)).filter(Boolean);
      if (metrics.length) body.push(h("div", { class: "metrics" }, metrics));
      ob.observations.forEach((o, i) => {
        const key = `${ob.id}/${i}`;
        if (o.kind === "items") body.push(itemsView(o, key, L, i));
        else if (o.kind === "table") body.push(tableView(o, key));
        else if (o.kind !== "metric") body.push(rawView(o));
      });
    }
    const cov = ob.coverage;
    const facts = [
      cov ? `files() ${cov.listed.toLocaleString()} · read() ${cov.read.toLocaleString()} ファイル` : null,
      `${ob.durationMs} ms`,
      ob.peakMemoryMB ? `${ob.peakMemoryMB} MB` : null,
    ].filter(Boolean);
    return h(
      "article",
      { class: "details" },
      h(
        "header",
        {},
        h("h2", {}, ob.title),
        h("span", { class: `badge ${ob.source}` }, SOURCE[ob.source] || ob.source),
        h("span", { class: "spacer" }),
        ob.path ? h("button", { class: "link", title: ob.path, onclick: () => vscode.postMessage({ type: "openObserver", path: ob.path }) }, "観測プログラム") : null,
      ),
      ob.description ? h("p", { class: "desc" }, ob.description) : null,
      body,
      ob.tooLarge && ob.tooLarge.length ? h("p", { class: "note", title: ob.tooLarge.join("\n") }, `${ob.tooLarge.length} 個のファイルは大きすぎて読めず、この結果に含まれていません`) : null,
      ob.logs && ob.logs.length ? h("details", { class: "logs" }, h("summary", {}, `print 出力（${ob.logs.length}）`), h("pre", {}, ob.logs.join("\n"))) : null,
      h("p", { class: "facts", title: "files() が返したファイル数と read() したファイル数。何を見たかの情報で、成否の判定ではありません" }, facts.join(" · ")),
      ob.source === "project"
        ? h("p", { class: "facts" }, h("button", { class: "link", onclick: () => vscode.postMessage({ type: "disallowProject" }) }, "このプロジェクトの観測を実行しないようにする"))
        : null,
    );
  }

  // ---- the project's own observers, until the user allows them -----------------

  const PROJECT = "__project__";

  function projectView(report) {
    const pending = report.pending || [];
    const p = state.project || { permission: "undecided", trusted: true };
    const post = (type) => () => vscode.postMessage({ type });
    const actions = p.trusted
      ? [h("button", { onclick: post("allowProject") }, "許可して実行"), p.permission === "undecided" ? h("button", { class: "secondary", onclick: post("disallowProject") }, "許可しない") : null]
      : [h("button", { class: "secondary", onclick: post("manageTrust") }, "ワークスペースの信頼を管理")];
    return h(
      "article",
      { class: "details" },
      h("header", {}, h("h2", {}, "このプロジェクトの観測"), h("span", { class: "badge project" }, SOURCE.project)),
      h(
        "p",
        { class: "desc" },
        `このリポジトリには観測プログラムが ${pending.length} 個含まれています。リポジトリと一緒に届いたものなので、許可するまで実行しません。組み込みと自分の観測はそのまま使えます。`,
      ),
      !p.trusted ? h("p", { class: "note" }, "VS Code の制限モードで開いているため、許可の有無にかかわらず実行しません。") : null,
      p.trusted && p.permission === "denied" ? h("p", { class: "note" }, "以前に「許可しない」を選んでいます。") : null,
      h(
        "ul",
        { class: "items" },
        pending.map((o) =>
          h("li", { class: "item" }, h("div", { class: "item-main" }, h("button", { class: "link item-label", title: o.path, onclick: () => vscode.postMessage({ type: "openObserver", path: o.path }) }, `${o.id}.star`))),
        ),
      ),
      h("div", { class: "actions" }, actions),
      h(
        "p",
        { class: "facts" },
        "観測は、ファイルを読むことしかできない隔離された環境で、時間とメモリの上限つきで動きます。許可はこのフォルダーに記録され、あとから追加・変更された観測にも適用されます。",
      ),
    );
  }

  function projectTile(report) {
    const n = (report.pending || []).length;
    if (!n) return null;
    const trusted = !state.project || state.project.trusted;
    return h(
      "button",
      { class: `tile pending ${ui.lens === PROJECT ? "on" : ""}`, title: "このプロジェクトに含まれる観測（まだ実行していません）", onclick: () => select(PROJECT) },
      h("span", { class: "tile-title" }, "プロジェクトの観測"),
      h("span", { class: "tile-value" }, fmt(n), h("span", { class: "tile-state" }, trusted ? "　未許可" : "　制限モード")),
    );
  }

  // ---- shelf ------------------------------------------------------------------

  function shelf(lenses, report) {
    return h(
      "nav",
      { class: "shelf", "aria-label": "観測" },
      lenses.map((L) => {
        const ob = L.ob;
        const hl = headline(ob);
        const d = change(ob);
        const isNew = seenIds && !seenIds.has(ob.id);
        const cls = ["tile", ob.status, ob.held ? "held" : "", ob.id === ui.lens ? "on" : "", isNew ? "new" : "", L.spatial ? "spatial" : ""].join(" ");
        return h(
          "button",
          { class: cls, title: ob.description || ob.title, onclick: () => select(ob.id) },
          h("span", { class: "tile-title" }, ob.title),
          h(
            "span",
            { class: "tile-value" },
            hl.text !== undefined ? h("span", { class: "tile-state" }, hl.text) : [fmt(hl.value), hl.unit ? h("span", { class: "unit" }, hl.unit) : null],
          ),
          d !== null ? h("span", { class: "tile-delta" }, (d > 0 ? "+" : "") + fmt(d)) : null,
          L.spatial ? h("span", { class: "tile-mark", title: "地図に表示できます" }, "◎") : null,
        );
      }),
      projectTile(report),
      h("button", { class: "tile add", title: "観測を追加", onclick: () => vscode.postMessage({ type: "newObserver" }) }, "＋"),
    );
  }

  function select(id) {
    ui.lens = id;
    persist();
    render();
  }

  // ---- page ---------------------------------------------------------------------

  function order(observers) {
    const rank = { builtin: 0, user: 1, project: 2 };
    return [...observers].sort((a, b) => rank[a.source] - rank[b.source] || a.title.localeCompare(b.title));
  }

  function render(keepScroll) {
    if (!state) return;
    const report = state.report;
    const scroll = keepScroll ? document.querySelector(".side") && document.querySelector(".side").scrollTop : 0;
    const header = h(
      "header",
      { class: "top" },
      h("div", { class: "brand" }, h("h1", {}, "Adhuc"), h("span", { class: "tagline" }, "コードを、みせものに。")),
      h("span", { class: "spacer" }),
      report
        ? h(
            "span",
            { class: "meta", title: scopeText(report) },
            `${report.fileCount.toLocaleString()} files${report.scope.mode === "git" ? "" : "（git 管理外）"}${report.scope.truncated ? "・上限で打ち切り" : ""}`,
          )
        : null,
      h("span", { class: "meta running" }, state.running ? "観測中…" : ""),
      h("button", { class: "secondary", onclick: () => vscode.postMessage({ type: "refresh" }) }, "再観測"),
    );
    const error = state.error ? h("pre", { class: "error banner" }, state.error) : null;
    if (!report) {
      app.replaceChildren(header, error || "", h("p", { class: "empty" }, state.running ? "観測中…" : "まだ観測していません"));
      return;
    }

    const lenses = order(report.observers).map(lens);
    if (ui.lens === PROJECT && (report.pending || []).length) {
      app.replaceChildren(header, error || "", h("div", { class: "stage" }, h("main", { class: "home wide" }, h("section", { class: "side" }, projectView(report)))), shelf(lenses, report));
      return;
    }
    let L = lenses.find((x) => x.ob.id === ui.lens);
    if (!L) {
      L = lenses.find((x) => x.spatial) || lenses[0];
      ui.lens = L && L.ob.id;
    }
    if (ui.focus && !(report.files || []).some((f) => f.path.startsWith(ui.focus + "/"))) ui.focus = "";

    const crumbs = h(
      "div",
      { class: "crumbs" },
      ["", ...(ui.focus ? ui.focus.split("/") : [])].map((part, i, all) => {
        const path = all.slice(1, i + 1).join("/");
        const label = i === 0 ? report.root.split(/[\\/]/).pop() : part;
        return [i ? h("span", { class: "sep" }, "/") : null, i === all.length - 1 ? h("span", {}, label) : h("button", { class: "link", onclick: () => setFocus(path) }, label)];
      }),
      L && !L.spatial ? h("span", { class: "meta" }, "　この観測は場所を持たないため、地図には表示されません") : null,
    );

    // The map is the centre only for lenses that say where things are; the
    // others take the whole stage in their own shape.
    const stage = h("div", { class: "stage" });
    let main;
    if (!L || L.spatial || L.ob.status !== "ok") {
      const holder = h("div", { class: "map-holder" });
      main = h("main", { class: "home" }, h("section", { class: "map-area" }, crumbs, holder), h("aside", { class: "side" }, L ? details(L) : null));
      stage.append(main);
      app.replaceChildren(header, error || "", stage, shelf(lenses, report));
      mountMap(holder);
      setGeometry(layout(report, L && L.spatial ? L : null));
    } else {
      main = h("main", { class: "home wide" }, h("section", { class: "side" }, details(L)));
      stage.append(main);
      app.replaceChildren(header, error || "", stage, shelf(lenses, report));
    }
    const side = document.querySelector(".side");
    if (side && keepScroll) side.scrollTop = scroll;
  }

  function scopeText(report) {
    return report.scope.mode === "git"
      ? "git が管理するファイル（追跡中、または未追跡で .gitignore の対象外）だけを観測しています"
      : `git リポジトリではないため、隠しファイル・node_modules を除くファイルを観測しています${report.scope.truncated ? "（ファイル数の上限で打ち切り）" : ""}`;
  }

  // Left / right walk the shelf, like a home screen.
  window.addEventListener("keydown", (ev) => {
    if (!state || !state.report || ev.target.closest("input, textarea")) return;
    if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
    const ids = order(state.report.observers).map((o) => o.id).concat((state.report.pending || []).length ? [PROJECT] : []);
    const i = ids.indexOf(ui.lens);
    select(ids[(i + (ev.key === "ArrowRight" ? 1 : ids.length - 1)) % ids.length]);
    ev.preventDefault();
  });

  window.addEventListener("message", (ev) => {
    const msg = ev.data;
    if (msg.type === "show") {
      select(msg.lens);
      return;
    }
    if (msg.type !== "state") return;
    if (msg.generation !== lastGeneration && state && state.report) {
      previous = state.report;
      seenIds = new Set(previous.observers.map((o) => o.id));
      lastGeneration = msg.generation;
    }
    lastGeneration = msg.generation;
    state = msg;
    render(true);
  });
  vscode.postMessage({ type: "ready" });
})();
