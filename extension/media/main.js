// The Adhuc home: the star map in the middle, what was noticed (or what is
// selected) at the side, and a shelf of observers and saved views below.
// Nothing here knows individual observers: they are read through the shapes
// of the observation standard (metric / items / table) and through the
// places and keys their items share (model.js). Observer output is
// untrusted, so the DOM is built with textContent only.
(function () {
  const vscode = acquireVsCodeApi();
  const M = window.AdhucModel;
  const app = document.getElementById("app");
  const saved = vscode.getState() || {};

  const ui = {
    panel: saved.panel || "home", // home | lens | compare | unit | pair | project
    lens: saved.lens || null, // observer id
    pivot: saved.pivot || null, // feature id being compared
    column: saved.column || null, // feature id the comparison is read by
    unit: saved.unit || null, // selected unit id
    pair: saved.pair || null, // [unit id, unit id]
    match: saved.match || null, // id of a name match
    place: saved.place === undefined ? 0.5 : saved.place,
    all: false,
    expanded: new Set(),
  };
  let state = null;
  let previous = null; // the report before the current one, for changes
  let seenIds = null;
  let lastGeneration = 0;
  let model = null;
  let found = []; // discoveries
  let counting = false; // discoveries are being counted for the current model
  let map = null;
  let mapHost = null;
  let tip = null;

  const persist = () => vscode.setState({ panel: ui.panel, lens: ui.lens, pivot: ui.pivot, column: ui.column, unit: ui.unit, pair: ui.pair, match: ui.match, place: ui.place });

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
  const FAMILY = { call: "呼び出し", assign: "代入", kind: "構文", observer: "観測" };
  const KIND = { function: "関数", arrow: "アロー関数", method: "メソッド", getter: "ゲッター", setter: "セッター", constructor: "コンストラクター", file: "ファイル" };
  const where = (path, line) => `${path.split("/").pop()}${line ? ":" + line : ""}`;
  const unitOf = (id) => (model && id ? model.unitById.get(id) : null);

  function go(panel, patch) {
    const place = () => [ui.panel, ui.pivot, ui.match, (ui.pair || []).join()].join("|");
    const before = place();
    Object.assign(ui, patch || {}, { panel });
    persist();
    render();
    // Opening a comparison, a pair, or a name match flies the map to its places.
    if (map && before !== place()) {
      const ov = overlayFor();
      if (ov && (ov.kind === "compare" || ov.kind === "pair" || ov.kind === "match") && ov.units.size) map.frame([...ov.units.keys()]);
      else if (panel === "home") map.fit();
    }
  }

  // ---- lenses: one observer seen through its shapes ---------------------------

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

  const located = (ob) => ob.status === "ok" && ob.observations.some((o) => o.kind === "items" && o.items.some((it) => it.path));

  // ---- overlays on the map ------------------------------------------------------

  function overlayFor() {
    if (!model) return null;
    if (ui.panel === "lens" && ui.lens) {
      const units = new Map();
      for (const f of model.features.values()) {
        if (f.family !== "observer" || f.observer !== ui.lens) continue;
        const values = f.sites.map((s) => (s.item && typeof s.item.value === "number" ? s.item.value : null)).filter((v) => v !== null);
        const max = values.length ? Math.max(...values.map(Math.abs)) || 1 : 1;
        for (const s of f.sites) {
          const e = units.get(s.unit) || { w: 0.3, sev: null };
          const sev = s.item && s.item.severity;
          if (sev === "error" || (sev === "warning" && e.sev !== "error") || (sev === "info" && !e.sev)) e.sev = sev;
          if (s.item && typeof s.item.value === "number") e.w = Math.max(e.w, Math.abs(s.item.value) / max);
          units.set(s.unit, e);
        }
      }
      return { kind: "lens", units };
    }
    if (ui.panel === "compare" && ui.pivot) {
      const c = comparison();
      if (!c) return null;
      const units = new Map();
      const sites = new Map();
      const col = c.columns.findIndex((x) => x.feature.id === ui.column);
      for (const s of c.sites) {
        const odd = oddSite(c, s, col);
        const e = units.get(s.unit.index) || { w: 0.6, odd: false };
        e.odd = e.odd || odd;
        units.set(s.unit.index, e);
        if (!sites.has(s.unit.index)) sites.set(s.unit.index, []);
        sites.get(s.unit.index).push({ cells: s.cells, odd });
      }
      return { kind: "compare", units, sites, path: c.sites.map((s) => s.unit.index) };
    }
    if (ui.panel === "unit" && unitOf(ui.unit)) {
      const u = unitOf(ui.unit);
      const units = new Map([[u.index, { w: 1 }]]);
      const near = mapNeighbours(u);
      for (const { unit, s } of near) units.set(unit, { w: s });
      return { kind: "unit", units };
    }
    if (ui.panel === "match" && ui.match) {
      const d = M.matches(model).find((x) => x.id === ui.match);
      if (!d) return null;
      const units = new Map();
      for (const r of d.missing)
        for (const x of r.in)
          for (const e of x || []) {
            if (!e.item.path || !model.files.has(e.item.path)) continue;
            const place = M.locate(model, e.item.path, e.item.line);
            units.set(place.unit, { w: 0.8, odd: true });
          }
      return { kind: "match", units };
    }
    if (ui.panel === "pair" && ui.pair) {
      const a = unitOf(ui.pair[0]), b = unitOf(ui.pair[1]);
      if (!a || !b) return null;
      return { kind: "pair", units: new Map([[a.index, { w: 1 }], [b.index, { w: 1 }]]) };
    }
    return null;
  }

  // A site is "odd" for the column the comparison is read by: the feature is
  // not around it, or only nested where most have it directly.
  function oddSite(c, s, col) {
    if (col < 0) return s.group > 0 && c.groups[0].length > 1;
    const { direct, any } = c.columns[col];
    if (any === c.sites.length && direct < any) return s.cells[col] === "deep";
    return any >= c.sites.length / 2 ? !s.cells[col] : !!s.cells[col];
  }

  let neighbourCache = null;
  function mapNeighbours(u) {
    if (!neighbourCache || neighbourCache.model !== model) neighbourCache = { model, data: M.neighbours(model, { k: 6, min: 0.2 }) };
    return neighbourCache.data.near[u.index] || [];
  }

  // Comparisons are kept per model, so the shelf's saved views and the
  // open comparison are counted once per report, not on every render.
  let compareCache = { model: null, map: new Map() };
  function compareOf(id, all) {
    if (compareCache.model !== model) compareCache = { model, map: new Map() };
    const key = id + "|" + !!all;
    if (!compareCache.map.has(key)) compareCache.map.set(key, M.compare(model, id, { all }));
    return compareCache.map.get(key);
  }
  const comparison = () => compareOf(ui.pivot, ui.all);

  // ---- the side: what was noticed ------------------------------------------------

  function homeView(report) {
    const syn = report.syntax;
    const fns = model ? model.units.filter((u) => u.kind !== "file").length : 0;
    const stats = [];
    if (syn && syn.status === "ok") {
      stats.push(h("div", { class: "metric" }, h("div", { class: "metric-label" }, "関数"), h("div", { class: "metric-value" }, fmt(fns))));
      stats.push(h("div", { class: "metric" }, h("div", { class: "metric-label" }, "文"), h("div", { class: "metric-value" }, fmt(syn.statements))));
      stats.push(h("div", { class: "metric" }, h("div", { class: "metric-label" }, "観測した特徴"), h("div", { class: "metric-value" }, fmt(model.features.size))));
    }
    const rules = found.filter((d) => d.type === "rule");
    const similar = found.filter((d) => d.type === "similar");
    const named = found.filter((d) => d.type === "match");
    return h(
      "article",
      { class: "details" },
      h("header", {}, h("h2", {}, "気付き")),
      h("p", { class: "desc" }, "観測した特徴が、どこで、何と一緒に現れるかを数えています。違いや外れ値が問題だとは限りません。気になったら、開いて確かめてください。"),
      stats.length ? h("div", { class: "metrics" }, stats) : null,
      coverage(report),
      named.length ? h("h3", { class: "sub" }, "名前が揃っていないもの") : null,
      named.length ? h("ul", { class: "finds" }, named.map(matchCard)) : null,
      rules.length ? h("h3", { class: "sub" }, "いつもと違う場所") : null,
      rules.length ? h("ul", { class: "finds" }, rules.map(ruleCard)) : null,
      similar.length ? h("h3", { class: "sub" }, "作りの似た関数") : null,
      similar.length ? h("ul", { class: "finds" }, similar.map(similarCard)) : null,
      counting ? h("p", { class: "empty" }, "数えています…") : null,
      !counting && !found.length && model && model.stmts.length ? h("p", { class: "empty" }, "目立った規則や似た関数は見つかりませんでした（観測を足すと、見えるものが増えます）。") : null,
      !model || !model.stmts.length ? h("p", { class: "empty" }, "TypeScript / JavaScript のファイルがないため、関数より細かい構造は読んでいません。観測の結果はファイル単位で地図に表示されます。") : null,
    );
  }

  function coverage(report) {
    const syn = report.syntax;
    if (!syn) return null;
    if (syn.status !== "ok") return h("p", { class: "note" }, `構造を読めませんでした：${syn.error || ""}（観測の結果はファイル単位で表示しています）`);
    const parts = [`構造を読んだファイル ${syn.files.length.toLocaleString()}`];
    if (syn.skipped && syn.skipped.length) parts.push(`読まなかったファイル ${syn.skipped.length}`);
    const errors = syn.files.filter((f) => f.errors).length;
    if (errors) parts.push(`構文エラーを含むファイル ${errors}`);
    if (model && model.unplaced) parts.push(`構造に置けなかった項目 ${model.unplaced}`);
    const stats = map ? map.stats() : null;
    if (stats && stats.hidden) parts.push(`小さい関数 ${stats.hidden.toLocaleString()} 個は地図で省略`);
    const title = (syn.skipped || []).slice(0, 30).map((s) => `${s.path}: ${s.reason}`).join("\n");
    return h("p", { class: "facts", title: title || null }, parts.join(" · ") + `（${syn.durationMs} ms${syn.cached ? `、うち ${syn.cached} ファイルは前回のまま` : ""}）`);
  }

  function chip(f, opts) {
    return h(
      "button",
      { class: `chip ${f.family}${opts && opts.on ? " on" : ""}`, title: `${FAMILY[f.family]}：${M.featureLabel(f)}（${f.sites.length} か所）— クリックで出現箇所を比べる`, onclick: (ev) => (ev.stopPropagation(), go("compare", { pivot: f.id, column: (opts && opts.column) || null })) },
      M.featureLabel(f),
    );
  }

  function siteLink(st) {
    const u = model.units[st.unit];
    return h("button", { class: "link", title: `${st.file}:${st.line}\n${st.text}`, onclick: (ev) => (ev.stopPropagation(), openFile(st.file, st.line)) }, `${where(st.file, st.line)}（${M.unitLabel(u)}）`);
  }

  function ruleCard(d) {
    const tail =
      d.rule === "missing"
        ? [`${d.n} か所中 ${d.held} か所で続く。続かない：`, d.exceptions.slice(0, 3).map((s, i) => [i ? "、" : "", siteLink(s)]), d.exceptions.length > 3 ? ` ほか ${d.exceptions.length - 3}` : ""]
        : [`${d.n} か所すべてで続くが、${d.n - d.held} か所は入れ子の中：`, d.exceptions.slice(0, 3).map((s, i) => [i ? "、" : "", siteLink(s)])];
    return h(
      "li",
      { class: "find", onclick: () => go("compare", { pivot: d.pivot.id, column: d.with.id }) },
      h("div", { class: "find-title" }, chip(d.pivot, { column: d.with.id }), h("span", { class: "arrow" }, "→"), chip(d.with)),
      h("div", { class: "find-body" }, tail),
    );
  }

  function similarCard(d) {
    const name = (u) => h("button", { class: "link strong", onclick: (ev) => (ev.stopPropagation(), go("unit", { unit: u.id })) }, M.unitLabel(u));
    return h(
      "li",
      { class: "find", onclick: () => go("pair", { pair: [d.a.id, d.b.id] }) },
      h("div", { class: "find-title" }, name(d.a), h("span", { class: "arrow" }, "≈"), name(d.b), h("span", { class: "meta" }, ` 共通 ${Math.round(d.s * 100)}%`)),
      h("div", { class: "find-body" }, `${where(d.a.path, d.a.line)} と ${where(d.b.path, d.b.line)}。共通：`, d.shared.slice(0, 4).map((f) => M.featureLabel(f)).join("、")),
    );
  }

  function matchCard(d) {
    const only = d.columns.map((c, i) => ({ c, keys: d.rows.filter((r) => r.in[i] && r.in.some((x) => !x)).map((r) => r.key) }));
    return h(
      "li",
      { class: "find", onclick: () => go("match", { match: d.id }) },
      h("div", { class: "find-title" }, d.columns.map((c, i) => [i ? h("span", { class: "arrow" }, "⇄") : null, h("span", { class: "strong" }, c.title)])),
      h(
        "div",
        { class: "find-body" },
        `同じ名前 ${d.shared} 個。`,
        only
          .filter((o) => o.keys.length && o.keys.length < d.rows.length)
          .map((o) => [h("br"), `${o.c.title}だけ ${o.keys.length}：`, o.keys.slice(0, 5).join("、"), o.keys.length > 5 ? " ほか" : ""]),
      ),
    );
  }

  function matchView() {
    const d = model && M.matches(model).find((x) => x.id === ui.match);
    if (!d) return h("article", { class: "details" }, back(), h("p", { class: "empty" }, "この組み合わせは、いまの観測結果には見当たりません。"));
    const cell = (x) => {
      if (!x) return h("td", { class: "cell none" }, "—");
      const first = x[0].item;
      const col = d.columns.find((c) => c.keys.get(x[0].item.key) === x);
      const lists = col && col.lists.length > 1 ? [...new Set(x.map((e) => e.list).filter(Boolean))].join("・") : "";
      return h(
        "td",
        { class: "cell direct" },
        first.path ? h("button", { class: "link", title: `${first.label}\n${first.path}${first.line ? ":" + first.line : ""}${x.length > 1 ? `（ほか ${x.length - 1} か所）` : ""}`, onclick: () => openFile(first.path, first.line) }, x.length > 1 ? `✓ ${x.length}` : "✓") : "✓",
        lists ? h("span", { class: "cell-note" }, " " + lists) : null,
      );
    };
    return h(
      "article",
      { class: "details" },
      back(),
      h("header", {}, h("h2", {}, "名前の照合"), h("span", { class: "meta" }, `${d.rows.length} 個の名前`)),
      h("p", { class: "desc" }, "別々の観測が出した項目を、名前（key）で並べています。観測どうしはお互いを知りません。片方にしかない名前は、そう観測されたという事実で、問題とは限りません。"),
      d.partial ? h("p", { class: "note" }, "上限で打ち切られた観測があるため、一部の名前だけで照合しています。") : null,
      h(
        "div",
        { class: "table-wrap" },
        h(
          "table",
          { class: "match" },
          h("thead", {}, h("tr", {}, h("th", {}, "名前"), d.columns.map((c) => h("th", {}, h("button", { class: "link", onclick: () => go("lens", { lens: c.observer }) }, c.title))))),
          h("tbody", {}, d.rows.map((r) => h("tr", { class: r.in.some((x) => !x) ? "odd" : "" }, h("td", { class: "key" }, r.key), r.in.map(cell)))),
        ),
      ),
    );
  }

  // ---- comparing the places a feature occurs ---------------------------------------

  function compareView() {
    const c = comparison();
    const saved = (state.views || []).some((v) => v.compare === ui.pivot);
    if (!c) return h("article", { class: "details" }, back(), h("p", { class: "empty" }, "この特徴は、いまのコードには見当たりません（コードか観測が変わった可能性があります）。"), h("div", { class: "actions" }, saveButton(saved)));
    const n = c.sites.length;
    const col = c.columns.findIndex((x) => x.feature.id === ui.column);
    const cols = c.columns.slice(0, ui.all ? 40 : 12);
    const pinned = saved;
    const LIMIT = 200; // rows drawn at first; the rest on request
    const head = h(
      "tr",
      {},
      h("th", { class: "sig" }),
      h("th", {}, "場所"),
      cols.map((x, i) =>
        h(
          "th",
          { class: "col" + (i === col ? " on" : ""), title: `${M.featureLabel(x.feature)}：${n} か所中 ${x.count} か所の周りにある（クリックでこの特徴で読む）`, onclick: () => go("compare", { column: i === col ? null : x.feature.id }) },
          h("span", { class: "col-label" }, M.featureLabel(x.feature)),
          h("span", { class: "col-count" }, `${x.count}/${n}`),
        ),
      ),
    );
    const rows = [];
    let drawn = 0;
    const everything = ui.expanded.has("compare:" + ui.pivot);
    c.groups.forEach((g, gi) => {
      if (!everything && drawn >= LIMIT) return;
      if (c.groups.length > 1) rows.push(h("tr", { class: "group" }, h("td", { colspan: String(cols.length + 2) }, gi === 0 && g.length > 1 ? `最も多い形 — ${g.length} か所` : `${g.length} か所`)));
      for (const s of g) {
        if (!everything && drawn++ >= LIMIT) break;
        const odd = oddSite(c, s, col);
        const sig = h("canvas", { class: "sigil", width: "40", height: "40" });
        drawSigil(sig, s.cells.slice(0, cols.length), odd);
        rows.push(
          h(
            "tr",
            { class: "site" + (odd ? " odd" : ""), onmouseenter: () => map && (map.select(s.unit.index), map.reveal(s.unit.index)), onclick: () => openFile(s.stmt.file, s.stmt.line) },
            h("td", { class: "sig" }, sig),
            h("td", { class: "place" }, h("div", { class: "place-where" }, `${where(s.stmt.file, s.stmt.line)} · ${M.unitLabel(s.unit)}`), h("code", { class: "place-code" }, s.stmt.text)),
            cols.map((x, i) => h("td", { class: "cell " + (s.cells[i] || "none") + (i === col ? " on" : "") }, s.cells[i] === "direct" ? "●" : s.cells[i] === "deep" ? "○" : "·")),
          ),
        );
      }
    });
    return h(
      "article",
      { class: "details compare" },
      back(),
      h("header", {}, h("h2", {}, M.featureLabel(c.pivot)), h("span", { class: `badge ${c.pivot.family}` }, c.pivot.family === "observer" ? c.pivot.title : FAMILY[c.pivot.family])),
      h("p", { class: "desc" }, `${n} か所に現れ、周りの作りは ${c.groups.length} 通り。各行は 1 か所で、列はその周り（同じ文と、同じブロックの後に続く文。次の ${M.featureLabel(c.pivot)} まで）にある特徴です。● は直接、○ は if や for などの入れ子の中。`),
      c.partial ? h("p", { class: "note" }, "この観測の項目は上限で打ち切られているため、一部の場所だけを比べています。") : null,
      c.unplaced ? h("p", { class: "note" }, `${c.unplaced} 件は行を持たないか、文の外にあるため比べていません。`) : null,
      n ? h("div", { class: "table-wrap" }, h("table", { class: "matrix" }, h("thead", {}, head), h("tbody", {}, rows))) : h("p", { class: "empty" }, "文の中に現れる場所がありません。"),
      c.sites.length > LIMIT ? more("compare:" + ui.pivot, c.sites.length, LIMIT) : null,
      c.columns.length > cols.length || ui.all ? h("button", { class: "more", onclick: () => ((ui.all = !ui.all), render()) }, ui.all ? "よく現れる特徴だけにする" : `すべての特徴を表示（${c.columns.length}）`) : null,
      h("div", { class: "actions" }, saveButton(pinned)),
    );
  }

  function saveButton(pinned) {
    if (!ui.pivot) return null;
    const f = model && model.features.get(ui.pivot);
    const kept = (state.views || []).find((v) => v.compare === ui.pivot);
    return pinned
      ? h("button", { class: "secondary", onclick: () => vscode.postMessage({ type: "removeView", compare: ui.pivot }) }, "保存した見方から外す")
      : h("button", { onclick: () => vscode.postMessage({ type: "saveView", compare: ui.pivot, title: f ? M.featureLabel(f) : kept ? kept.title : ui.pivot }) }, "見方として保存");
  }

  function drawSigil(canvas, cells, odd) {
    const dpr = window.devicePixelRatio || 1;
    canvas.width = 40 * dpr;
    canvas.height = 40 * dpr;
    canvas.style.width = "20px";
    canvas.style.height = "20px";
    const ctx = canvas.getContext("2d");
    ctx.scale(dpr * 2, dpr * 2);
    const s = getComputedStyle(document.body);
    const col = odd ? s.getPropertyValue("--vscode-charts-yellow").trim() || "#e2c08d" : s.getPropertyValue("--vscode-foreground").trim() || "#ccc";
    window.AdhucMap.sigil(ctx, 5, 5, 4, cells, col, 0.5, 1);
  }

  function back() {
    return h("button", { class: "link back", onclick: () => go("home") }, "← 気付き");
  }

  // ---- one function ----------------------------------------------------------------

  function unitView(u) {
    const feats = [...u.feats.keys()].map((id) => model.features.get(id));
    const said = feats.filter((f) => f.family === "observer");
    const own = feats.filter((f) => f.family !== "observer").sort((a, b) => a.sites.length - b.sites.length || (a.id < b.id ? -1 : 1));
    const near = mapNeighbours(u);
    const lines = u.kind === "file" ? null : u.end - u.line + 1;
    return h(
      "article",
      { class: "details" },
      back(),
      h(
        "header",
        {},
        h("h2", {}, M.unitLabel(u)),
        h("span", { class: "badge" }, KIND[u.kind] || u.kind),
        h("span", { class: "spacer" }),
        h("button", { class: "link", onclick: () => openFile(u.path, u.kind === "file" ? undefined : u.line) }, "コードを開く"),
      ),
      h("p", { class: "desc" }, `${u.path}${u.kind === "file" ? "" : `:${u.line}`}`),
      h(
        "div",
        { class: "metrics" },
        lines ? metricView({ label: "行", value: lines }) : null,
        metricView({ label: u.kind === "file" ? "トップレベルの文" : "文", value: u.stmts.length }),
        u.stmts.length ? metricView({ label: "入れ子の深さ", value: u.depth }) : null,
        u.stmts.length ? metricView({ label: "分岐・繰り返し", value: u.branches }) : null,
      ),
      u.kind === "file" && !model.files.get(u.path).syntax ? h("p", { class: "note" }, "このファイルの構造は読んでいません（TypeScript / JavaScript 以外）。観測の結果はファイル単位です。") : null,
      said.length ? h("h3", { class: "sub" }, "観測が言っていること") : null,
      said.length ? h("ul", { class: "items" }, said.map((f) => saidRow(f, u))) : null,
      own.length ? h("h3", { class: "sub" }, "書かれていること") : null,
      own.length ? h("p", { class: "note" }, "珍しいものから。クリックすると、その特徴が現れる場所を並べて比べます。") : null,
      own.length ? h("div", { class: "chips" }, own.slice(0, 60).map((f) => chip(f))) : null,
      near.length ? h("h3", { class: "sub" }, "作りの似た関数") : null,
      near.length
        ? h(
            "ul",
            { class: "items" },
            near.map(({ unit, s }) => {
              const v = model.units[unit];
              return h(
                "li",
                { class: "item" },
                h("div", { class: "item-main" }, h("button", { class: "link item-label", onclick: () => go("unit", { unit: v.id }) }, M.unitLabel(v)), h("span", { class: "item-where" }, where(v.path, v.kind === "file" ? 0 : v.line))),
                h("button", { class: "link", title: "2 つを並べて比べる", onclick: () => go("pair", { pair: [u.id, v.id] }) }, `共通 ${Math.round(s * 100)}%`),
              );
            }),
          )
        : null,
    );
  }

  function saidRow(f, u) {
    const mine = f.sites.filter((s) => s.unit === u.index && s.item);
    const first = mine[0] && mine[0].item;
    const value = first && typeof first.value === "number" ? ` ${fmt(first.value)}${f.unit ? " " + f.unit : ""}` : "";
    return h(
      "li",
      { class: "item" + (first && first.severity ? " " + first.severity : "") },
      first && first.severity ? h("span", { class: "sev" }, first.severity) : null,
      h("div", { class: "item-main" }, h("span", { class: "item-label" }, first ? first.label + value : M.featureLabel(f)), h("span", { class: "item-where" }, `${f.title}${f.listLabel ? " · " + f.listLabel : ""}${mine.length > 1 ? ` · ${mine.length} 件` : ""}`)),
      chip(f),
    );
  }

  function pairView() {
    const a = unitOf(ui.pair[0]), b = unitOf(ui.pair[1]);
    if (!a || !b) return h("article", { class: "details" }, back(), h("p", { class: "empty" }, "この関数は、いまのコードには見当たりません。"));
    const { w } = M.weights(model);
    const s = M.likeness(a, b, w);
    const sort = (list) => list.map((id) => model.features.get(id)).sort((x, y) => x.sites.length - y.sites.length);
    const shared = sort([...a.feats.keys()].filter((id) => b.feats.has(id)));
    const onlyA = sort([...a.feats.keys()].filter((id) => !b.feats.has(id)));
    const onlyB = sort([...b.feats.keys()].filter((id) => !a.feats.has(id)));
    const side = (u, list) =>
      h(
        "div",
        { class: "pair-side" },
        h("button", { class: "link strong", onclick: () => go("unit", { unit: u.id }) }, M.unitLabel(u)),
        h("div", { class: "item-where" }, where(u.path, u.line), " · ", h("button", { class: "link", onclick: () => openFile(u.path, u.line) }, "開く")),
        h("div", { class: "meta" }, `${u.stmts.length} 文 · 入れ子 ${u.depth}`),
        h("div", { class: "chips" }, list.slice(0, 24).map((f) => chip(f))),
      );
    return h(
      "article",
      { class: "details" },
      back(),
      h("header", {}, h("h2", {}, "似た作りの 2 つ"), h("span", { class: "meta" }, `特徴の共通度 ${Math.round(s * 100)}%`)),
      h("p", { class: "desc" }, "呼び出し・代入・構文と、観測の結果を特徴として比べています（珍しい特徴ほど重く数えます）。同じ処理を別の形で書いているのか、意図して分けているのかは、コードを見て判断してください。"),
      h("h3", { class: "sub" }, `共通（${shared.length}）`),
      h("div", { class: "chips" }, shared.slice(0, 40).map((f) => chip(f))),
      h("h3", { class: "sub" }, "片方だけ"),
      h("div", { class: "pair" }, side(a, onlyA), side(b, onlyB)),
    );
  }

  // ---- one observer (lens) -------------------------------------------------------------

  function more(key, total, limit) {
    if (total <= limit) return null;
    const open = ui.expanded.has(key);
    return h("button", { class: "more", onclick: () => (open ? ui.expanded.delete(key) : ui.expanded.add(key), render(true)) }, open ? "折りたたむ" : `すべて表示（${total.toLocaleString()} 件）`);
  }
  const visible = (key, list, limit) => (ui.expanded.has(key) ? list : list.slice(0, limit));

  function metricView(o, prev) {
    let delta = null;
    if (prev && prev.kind === "metric" && prev.label === o.label && typeof prev.value === "number" && typeof o.value === "number" && prev.value !== o.value) {
      const d = o.value - prev.value;
      delta = h("span", { class: "delta" }, (d > 0 ? "+" : "") + fmt(d));
    }
    return h("div", { class: "metric" }, h("div", { class: "metric-label" }, o.label || ""), h("div", { class: "metric-value" }, fmt(o.value), o.unit ? h("span", { class: "unit" }, o.unit) : null, delta));
  }

  function itemsView(ob, o, key, li) {
    const valued = o.items.some((it) => typeof it.value === "number");
    const max = valued ? Math.max(0, ...o.items.map((i) => i.value)) || 1 : 1;
    const fid = `o:${ob.id}/${o.label || li}`;
    const keyed = o.items.some((it) => it.key);
    const rows = visible(key, o.items, 12).map((it) => {
      const place = model && it.path && it.line ? M.locate(model, it.path, it.line) : null;
      const u = place && model.units[place.unit];
      return h(
        "li",
        { class: "item" + (it.severity ? " " + it.severity : "") },
        it.severity ? h("span", { class: "sev" }, it.severity) : null,
        h(
          "div",
          { class: "item-main" },
          it.path ? h("button", { class: "link item-label", title: `${it.path}${it.line ? ":" + it.line : ""} を開く`, onclick: () => openFile(it.path, it.line) }, it.label) : h("span", { class: "item-label" }, it.label),
          it.path ? h("span", { class: "item-where" }, `${it.path}${it.line ? ":" + it.line : ""}${u && u.kind !== "file" ? " · " + M.unitLabel(u) : ""}${it.key ? " · " + it.key : ""}`) : null,
        ),
        valued ? h("div", { class: "item-bar" }, fill(it.value / max), h("span", { class: "item-value" }, fmt(it.value))) : null,
      );
    });
    const pivotable = model && model.features.has(fid) && model.features.get(fid).sites.some((s) => s.stmt >= 0);
    return h(
      "section",
      { class: "list" },
      h(
        "header",
        {},
        h("h3", {}, o.label || "項目"),
        h("span", { class: "meta" }, `${o.items.length.toLocaleString()} 件${valued && o.unit ? ` · ${o.unit}` : ""}`),
        pivotable && !keyed ? h("button", { class: "chip", title: "この項目が現れる場所を、周りの作りで比べる", onclick: () => go("compare", { pivot: fid, column: null }) }, "場所を比べる") : null,
      ),
      o.items.length ? h("ul", { class: "items" }, rows) : h("p", { class: "empty" }, "0 件"),
      o.truncated ? h("p", { class: "note" }, "上限を超えたため、残りは省略されています") : null,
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
      h("div", { class: "table-wrap" }, h("table", {}, h("thead", {}, h("tr", {}, o.columns.map((c) => h("th", {}, c)))), h("tbody", {}, rows.map((r) => h("tr", {}, r.map((c) => h("td", { class: typeof c === "number" ? "num" : null }, c === null ? "" : fmt(c)))))))),
      o.rows.length ? null : h("p", { class: "empty" }, "0 行"),
      more(key, o.rows.length, 15),
    );
  }

  const rawView = (o) => h("pre", { class: "raw" }, JSON.stringify(o, null, 2));

  function lensView(ob) {
    const p = prevOf(ob.id);
    const body = [];
    if (ob.held) body.push(h("p", { class: "note" }, "前回、時間かメモリの上限を超えたため、この観測は自動では実行していません。観測プログラムを直すと再開します（「再観測」でもう一度試せます）。"));
    if (ob.status === "error") body.push(h("pre", { class: "error" }, ob.error));
    if (ob.status === "skipped") body.push(h("p", { class: "skipped" }, `このプロジェクトには当てはまりません：${ob.reason}`));
    if (ob.status === "ok") {
      const metrics = ob.observations.map((o, i) => (o.kind === "metric" ? metricView(o, p && p.observations[i]) : null)).filter(Boolean);
      if (metrics.length) body.push(h("div", { class: "metrics" }, metrics));
      const keyedFeatures = model ? [...model.features.values()].filter((f) => f.family === "observer" && f.observer === ob.id && f.key && f.sites.some((s) => s.stmt >= 0)) : [];
      ob.observations.forEach((o, i) => {
        const key = `${ob.id}/${i}`;
        if (o.kind === "items") body.push(itemsView(ob, o, key, i));
        else if (o.kind === "table") body.push(tableView(o, key));
        else if (o.kind !== "metric") body.push(rawView(o));
      });
      const met = model ? M.matches(model).filter((d) => d.columns.some((c) => c.observer === ob.id)) : [];
      for (const d of met) {
        body.push(
          h("h3", { class: "sub" }, "名前で照らし合わせている観測"),
          h(
            "p",
            { class: "note" },
            d.columns.filter((c) => c.observer !== ob.id).map((c) => c.title).join("、"),
            `：${d.rows.length} 個の名前のうち ${d.shared} 個が揃っている。`,
            h("button", { class: "link", onclick: () => go("match", { match: d.id }) }, "並べて見る"),
          ),
        );
      }
      if (keyedFeatures.length) {
        body.push(h("h3", { class: "sub" }, "名前（key）ごとに場所を比べる"), h("div", { class: "chips" }, keyedFeatures.sort((a, b) => b.sites.length - a.sites.length).slice(0, 30).map((f) => chip(f))));
      }
    }
    const cov = ob.coverage;
    const facts = [cov ? `files() ${cov.listed.toLocaleString()} · read() ${cov.read.toLocaleString()} ファイル` : null, `${ob.durationMs} ms`, ob.peakMemoryMB ? `${ob.peakMemoryMB} MB` : null].filter(Boolean);
    return h(
      "article",
      { class: "details" },
      back(),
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
      ob.unparsed && ob.unparsed.length ? h("p", { class: "note", title: ob.unparsed.join("\n") }, `${ob.unparsed.length} 個のファイルは構造を読めず、この結果に含まれていません`) : null,
      ob.logs && ob.logs.length ? h("details", { class: "logs" }, h("summary", {}, `print 出力（${ob.logs.length}）`), h("pre", {}, ob.logs.join("\n"))) : null,
      h("p", { class: "facts", title: "files() が返したファイル数と read() したファイル数。何を見たかの情報で、成否の判定ではありません" }, facts.join(" · ")),
      ob.source === "project" ? h("p", { class: "facts" }, h("button", { class: "link", onclick: () => vscode.postMessage({ type: "disallowProject" }) }, "このプロジェクトの観測を実行しないようにする")) : null,
    );
  }

  // ---- the project's own observers, until the user allows them -----------------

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
      back(),
      h("header", {}, h("h2", {}, "このプロジェクトの観測"), h("span", { class: "badge project" }, SOURCE.project)),
      h("p", { class: "desc" }, `このリポジトリには観測プログラムが ${pending.length} 個含まれています。リポジトリと一緒に届いたものなので、許可するまで実行しません。組み込みと自分の観測はそのまま使えます。`),
      !p.trusted ? h("p", { class: "note" }, "VS Code の制限モードで開いているため、許可の有無にかかわらず実行しません。") : null,
      p.trusted && p.permission === "denied" ? h("p", { class: "note" }, "以前に「許可しない」を選んでいます。") : null,
      h("ul", { class: "items" }, pending.map((o) => h("li", { class: "item" }, h("div", { class: "item-main" }, h("button", { class: "link item-label", title: o.path, onclick: () => vscode.postMessage({ type: "openObserver", path: o.path }) }, `${o.id}.star`))))),
      h("div", { class: "actions" }, actions),
      h("p", { class: "facts" }, "観測は、ファイルを読むことしかできない隔離された環境で、時間とメモリの上限つきで動きます。許可はこのフォルダーに記録され、あとから追加・変更された観測にも適用されます。"),
    );
  }

  // ---- shelf ------------------------------------------------------------------

  function order(observers) {
    const rank = { builtin: 0, user: 1, project: 2 };
    return [...observers].sort((a, b) => rank[a.source] - rank[b.source] || a.title.localeCompare(b.title));
  }

  function shelf(report) {
    const tiles = [];
    tiles.push(
      h(
        "button",
        { class: "tile home" + (ui.panel === "home" ? " on" : ""), title: "観測した特徴の規則と例外、似た関数", onclick: () => go("home") },
        h("span", { class: "tile-title" }, "気付き"),
        h("span", { class: "tile-value" }, fmt(found.length), h("span", { class: "unit" }, "件")),
      ),
    );
    for (const v of state.views || []) {
      const f = model && model.features.get(v.compare);
      const c = f ? compareOf(v.compare, false) : null;
      tiles.push(
        h(
          "button",
          { class: "tile view" + (ui.panel === "compare" && ui.pivot === v.compare ? " on" : ""), title: `保存した見方：${v.title}`, onclick: () => go("compare", { pivot: v.compare, column: null }) },
          h("span", { class: "tile-title" }, "◇ " + v.title),
          c ? h("span", { class: "tile-value" }, fmt(c.sites.length), h("span", { class: "unit" }, "か所"), h("span", { class: "tile-state" }, `　${c.groups.length} 通り`)) : h("span", { class: "tile-value" }, h("span", { class: "tile-state" }, "見当たらない")),
        ),
      );
    }
    for (const ob of order(report.observers)) {
      const hl = headline(ob);
      const d = change(ob);
      const isNew = seenIds && !seenIds.has(ob.id);
      const cls = ["tile", ob.status, ob.held ? "held" : "", ui.panel === "lens" && ob.id === ui.lens ? "on" : "", isNew ? "new" : "", located(ob) ? "spatial" : ""].join(" ");
      tiles.push(
        h(
          "button",
          { class: cls, title: ob.description || ob.title, onclick: () => go("lens", { lens: ob.id }) },
          h("span", { class: "tile-title" }, ob.title),
          h("span", { class: "tile-value" }, hl.text !== undefined ? h("span", { class: "tile-state" }, hl.text) : [fmt(hl.value), hl.unit ? h("span", { class: "unit" }, hl.unit) : null]),
          d !== null ? h("span", { class: "tile-delta" }, (d > 0 ? "+" : "") + fmt(d)) : null,
          located(ob) ? h("span", { class: "tile-mark", title: "地図に表示できます" }, "◎") : null,
        ),
      );
    }
    const n = (report.pending || []).length;
    if (n) {
      const trusted = !state.project || state.project.trusted;
      tiles.push(
        h(
          "button",
          { class: `tile pending ${ui.panel === "project" ? "on" : ""}`, title: "このプロジェクトに含まれる観測（まだ実行していません）", onclick: () => go("project") },
          h("span", { class: "tile-title" }, "プロジェクトの観測"),
          h("span", { class: "tile-value" }, fmt(n), h("span", { class: "tile-state" }, trusted ? "　未許可" : "　制限モード")),
        ),
      );
    }
    tiles.push(h("button", { class: "tile add", title: "観測を追加", onclick: () => vscode.postMessage({ type: "newObserver" }) }, "＋"));
    return h("nav", { class: "shelf", "aria-label": "観測" }, tiles);
  }

  // ---- tooltip -------------------------------------------------------------------

  function showTip(u, ev) {
    if (!tip) return;
    if (!u || !ev) {
      tip.style.display = "none";
      return;
    }
    const rows = [h("div", { class: "tip-title" }, M.unitLabel(u)), h("div", { class: "tip-meta" }, u.kind === "file" ? u.path : `${u.path}:${u.line} · ${u.stmts.length} 文${u.depth > 1 ? ` · 入れ子 ${u.depth}` : ""}`)];
    const said = [...u.feats.keys()].map((id) => model.features.get(id)).filter((f) => f.family === "observer");
    for (const f of said.slice(0, 6)) {
      const mine = f.sites.filter((s) => s.unit === u.index && s.item);
      const first = mine[0] && mine[0].item;
      const value = first && typeof first.value === "number" ? ` ${fmt(first.value)}${f.unit ? " " + f.unit : ""}` : "";
      rows.push(h("div", { class: "tip-row" + (f.observer === ui.lens ? " on" : "") }, h("span", { class: "tip-lens" }, f.listLabel || f.title), h("span", {}, first ? (mine.length > 1 ? `${mine.length} 件 — ${first.label}${value} ほか` : `${first.label}${value}`) : M.featureLabel(f))));
    }
    tip.replaceChildren(...rows);
    tip.style.display = "block";
    const box = mapHost.getBoundingClientRect();
    tip.style.left = Math.min(ev.clientX - box.left + 14, box.width - 280) + "px";
    tip.style.top = Math.min(ev.clientY - box.top + 14, box.height - 120) + "px";
  }

  // ---- page ---------------------------------------------------------------------

  function ensureMap() {
    if (map) return;
    mapHost = h("div", { class: "map-holder" });
    const canvas = h("canvas", { class: "map", tabindex: "0", "aria-label": "コードの星図" });
    tip = h("div", { class: "tip" });
    mapHost.append(canvas, tip);
    map = window.AdhucMap.createMap(canvas, {
      hover: (u, ev) => showTip(u, ev),
      select: (u) => (u ? go("unit", { unit: u.id }) : ui.panel === "unit" ? go("home") : null),
      open: (u) => openFile(u.path, u.kind === "file" ? undefined : u.line),
    });
  }

  function render(keepScroll) {
    if (!state) return;
    const report = state.report;
    const sideEl = document.querySelector(".side");
    const scroll = keepScroll && sideEl ? sideEl.scrollTop : 0;
    const slider = h("input", { type: "range", min: "0", max: "100", value: String(Math.round(ui.place * 100)), class: "place", title: "星の位置を決めるもの：左はコードが書かれている場所（ディレクトリ・ファイル）、右は作りの似かた（呼び出し・代入・観測の結果）" });
    const onPlace = () => {
      ui.place = Number(slider.value) / 100;
      persist();
      if (map) map.setPlace(ui.place);
    };
    slider.addEventListener("input", onPlace);
    slider.addEventListener("change", onPlace); // assistive technology sets the value without input events
    const header = h(
      "header",
      { class: "top" },
      h("div", { class: "brand", onclick: () => go("home") }, h("h1", {}, "Adhuc"), h("span", { class: "tagline" }, "コードを、みせものに。")),
      h("span", { class: "spacer" }),
      report ? h("label", { class: "placer" }, h("span", {}, "場所"), slider, h("span", {}, "性質")) : null,
      report ? h("span", { class: "meta", title: scopeText(report) }, `${report.fileCount.toLocaleString()} files${report.scope.mode === "git" ? "" : "（git 管理外）"}${report.scope.truncated ? "・上限で打ち切り" : ""}`) : null,
      h("span", { class: "meta running" }, state.running ? "観測中…" : ""),
      h("button", { class: "secondary", title: "地図を全体が見える大きさに戻す", onclick: () => map && map.fit() }, "全体"),
      h("button", { class: "secondary", onclick: () => vscode.postMessage({ type: "refresh" }) }, "再観測"),
    );
    const error = state.error ? h("pre", { class: "error banner" }, state.error) : null;
    if (!report) {
      app.replaceChildren(header, error || "", h("p", { class: "empty" }, state.running ? "観測中…" : "まだ観測していません"));
      return;
    }
    if (ui.panel === "lens" && !report.observers.some((o) => o.id === ui.lens)) ui.panel = "home";
    if (ui.panel === "project" && !(report.pending || []).length) ui.panel = "home";
    if (ui.panel === "unit" && !unitOf(ui.unit)) ui.panel = "home";

    let side;
    if (ui.panel === "lens") side = lensView(report.observers.find((o) => o.id === ui.lens));
    else if (ui.panel === "compare") side = compareView();
    else if (ui.panel === "unit") side = unitView(unitOf(ui.unit));
    else if (ui.panel === "pair") side = pairView();
    else if (ui.panel === "match") side = matchView();
    else if (ui.panel === "project") side = projectView(report);
    else side = homeView(report);

    ensureMap();
    const stage = h("div", { class: "stage" }, h("main", { class: "home" }, h("section", { class: "map-area" }, mapHost), h("aside", { class: "side" }, side)));
    app.replaceChildren(header, error || "", stage, shelf(report));
    map.resize();
    map.setOverlay(overlayFor());
    map.select(ui.panel === "unit" && unitOf(ui.unit) ? unitOf(ui.unit).index : null);
    const s = document.querySelector(".side");
    if (s && keepScroll) s.scrollTop = scroll;
  }

  function scopeText(report) {
    return report.scope.mode === "git"
      ? "git が管理するファイル（追跡中、または未追跡で .gitignore の対象外）だけを観測しています"
      : `git リポジトリではないため、隠しファイル・node_modules を除くファイルを観測しています${report.scope.truncated ? "（ファイル数の上限で打ち切り）" : ""}`;
  }

  // Left / right walk the shelf, like a home screen.
  window.addEventListener("keydown", (ev) => {
    if (!state || !state.report || ev.target.closest("input, textarea")) return;
    if (ev.key === "Escape") return go("home");
    if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
    const stops = [{ panel: "home" }, ...(state.views || []).map((v) => ({ panel: "compare", pivot: v.compare })), ...order(state.report.observers).map((o) => ({ panel: "lens", lens: o.id }))];
    const i = stops.findIndex((s) => s.panel === ui.panel && (s.panel !== "compare" || s.pivot === ui.pivot) && (s.panel !== "lens" || s.lens === ui.lens));
    const next = stops[(Math.max(0, i) + (ev.key === "ArrowRight" ? 1 : stops.length - 1)) % stops.length];
    go(next.panel, next);
    ev.preventDefault();
  });

  window.addEventListener("message", (ev) => {
    const msg = ev.data;
    if (msg.type === "show") {
      go(msg.panel || "project");
      return;
    }
    if (msg.type !== "state") return;
    if (msg.same) msg.report = state && state.report; // only the rest changed
    const fresh = msg.report && (!model || msg.generation !== lastGeneration);
    if (msg.generation !== lastGeneration && state && state.report) {
      previous = state.report;
      seenIds = new Set(previous.observers.map((o) => o.id));
    }
    lastGeneration = msg.generation;
    state = msg;
    if (fresh) {
      model = M.build(msg.report);
      ensureMap();
      map.setModel(model, { place: ui.place });
      // Counting discoveries is the slow part on large projects: the map is
      // drawn first, and the list follows on the next turn.
      const mine = model;
      counting = true;
      setTimeout(() => {
        if (model !== mine) return;
        try {
          found = M.discoveries(model, { limit: 24 });
        } catch (e) {
          found = [];
          console.error("Adhuc: counting discoveries failed", e);
        } finally {
          counting = false;
          render(true);
        }
      }, 30);
    }
    render(true);
  });
  vscode.postMessage({ type: "ready" });
})();
