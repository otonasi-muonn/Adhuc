// The Adhuc home: the star map, the player that moves it through time, and at
// the side the project's history, what stands out, or the observers, each a
// tab, with the details of what the user picked in the same place.
// Nothing here knows individual observers: they are read through the shapes
// of the observation standard (metric / items / table) and through the
// places and keys their items share (model.js). Observer output is
// untrusted, so the DOM is built with textContent only.
(function () {
  const api = acquireVsCodeApi();
  // Everything the page sends goes through here. During the tour the page
  // shows a sample, so nothing may reach the user's project: what was seen,
  // saved views and permissions are dropped, and opening a file opens the
  // sample's file instead.
  const vscode = {
    getState: () => api.getState(),
    postMessage(msg) {
      if (!tour || msg.type === "setting") return api.postMessage(msg);
      if (["openFile", "openPast", "openObserver"].includes(msg.type)) api.postMessage({ type: "openTourFile", stage: tourStage(msg.commit), path: msg.path, line: msg.line });
      else if (["refresh", "newObserver", "tour", "tourShown"].includes(msg.type)) api.postMessage(msg);
    },
  };
  const M = window.AdhucModel;
  const P = window.AdhucPast;
  const T = window.AdhucTrend;
  const app = document.getElementById("app");
  const saved = api.getState() || {};

  const ui = {
    tab: saved.tab || "history", // history | finds | observers: what the side shows first
    panel: (saved.tab && saved.panel) || "history", // a tab, or changes | lens | compare | unit | pair | match | project
    lens: saved.lens || null, // observer id
    pivot: saved.pivot || null, // feature id being compared
    column: saved.column || null, // feature id the comparison is read by
    unit: saved.unit || null, // selected unit id
    pair: saved.pair || null, // [unit id, unit id]
    match: saved.match || null, // id of a name match
    place: saved.place === undefined ? 0.5 : saved.place,
    legend: false, // the map's key is open
    dust: false, // in the past, the stars still to come are drawn faintly
    all: false,
    expanded: new Set(),
  };
  // Where the user came from, for "back", and where each screen was scrolled
  // to: picking something never throws away the place they were reading.
  let stack = Array.isArray(saved.stack) ? saved.stack : [];
  const scrolls = new Map();

  let state = null;
  let lastGeneration = 0;
  let model = null;
  let found = []; // discoveries
  let counting = false; // discoveries are being counted for the current model
  let map = null;
  let mapHost = null;
  let tip = null;
  let legendEl = null;
  let momentEl = null;
  let shell = null; // the parts of the page that stay (see ensureShell)

  // What the user last looked at (from the extension) and what changed since.
  let baseline; // undefined until the extension says; null when nothing was seen yet
  let snap = null;
  let diff = null;
  let shownAt = 0;
  let seenGeneration = -1;
  let lastTouch = 0;
  const VISIT_GAP_MS = 10 * 60 * 1000; // a pause this long starts a new visit
  const DWELL_MS = 1500; // a report counts as seen once shown this long and touched

  const persist = () => !tour && api.setState({ tab: ui.tab, panel: ui.panel, lens: ui.lens, pivot: ui.pivot, column: ui.column, unit: ui.unit, pair: ui.pair, match: ui.match, place: ui.place, stack });

  // ---- words -------------------------------------------------------------------
  // The user-facing language in one place (reviewed as a whole).

  const SOURCE = { builtin: "組み込み", user: "自分用", project: "このプロジェクト" };
  const FAMILY = { call: "呼び出し", assign: "代入", kind: "構文", observer: "観測" };
  const KIND = { function: "関数", arrow: "アロー関数", method: "メソッド", getter: "ゲッター", setter: "セッター", constructor: "コンストラクター", file: "ファイル" };
  const SEVERITY = { info: "情報", warning: "注意", error: "要確認" };
  const STATUS = { error: "エラー", skipped: "対象外", held: "一時停止", pending: "未許可" };
  const STATUS_TO = {
    error: (t) => `${t}：エラーになりました`,
    held: (t) => `${t}：上限を超えたため一時停止しました`,
    skipped: (t) => `${t}：対象外になりました`,
    pending: (t) => `${t}：未許可になりました`,
    ok: (t) => `${t}：観測できるようになりました`,
  };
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
  const signed = (d) => (d > 0 ? "+" : "") + fmt(d);
  // A file opens as it was at the time shown; only the present is the real file.
  const openFile = (path, line, commit) => vscode.postMessage(commit || at ? { type: "openPast", commit: commit || at, path, line } : { type: "openFile", path, line });
  const where = (path, line) => `${path.split("/").pop()}${line ? ":" + line : ""}`;
  const unitOf = (id) => (model && id ? model.unitById.get(id) : null);
  const code = (text) => h("code", { class: "code" }, text);
  const short = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
  // A unit id that is gone: its name is the last part of "path::a/b".
  const nameOfId = (id) => {
    const [path, chain] = id.split("::");
    const last = (chain || "").split("/").pop().replace(/#\d+$/, "");
    return { path, name: last && !last.startsWith("λ") ? last : "名前のない関数" };
  };

  function since(t) {
    if (!t) return "";
    const d = new Date(t), now = new Date();
    const hm = d.toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
    const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const days = Math.round((day(now) - day(d)) / 86400000);
    if (days === 0) return `今日 ${hm}`;
    if (days === 1) return `昨日 ${hm}`;
    return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
  }

  // ---- navigation ------------------------------------------------------------

  const here = () => ({ panel: ui.panel, lens: ui.lens, pivot: ui.pivot, column: ui.column, unit: ui.unit, pair: ui.pair, match: ui.match });
  const TABS = [
    ["history", "履歴"],
    ["finds", "気になるところ"],
    ["observers", "観測"],
  ];
  const isTab = (panel) => TABS.some(([t]) => t === panel);
  const keyOf = (p) => [p.panel, p.lens, p.pivot, p.unit, (p.pair || []).join(), p.match].join("|");
  const FRAMED = new Set(["compare", "pair", "match", "changes"]);

  // go opens a screen. "push" remembers where the user was (back returns
  // there), "root" starts over from a tab.
  function go(panel, patch, how) {
    how = how || "push";
    const before = here();
    const next = Object.assign({}, before, patch || {}, { panel });
    if (isTab(panel)) ui.tab = panel;
    if (isTab(panel) || how === "root") stack = [];
    else if (how === "push" && keyOf(next) !== keyOf(before)) stack = [...stack, before].slice(-30);
    const ovBefore = overlayFor();
    Object.assign(ui, patch || {}, { panel });
    if (panel === "lens") watch(ui.lens);
    persist();
    render();
    if (!map) return;
    const ov = overlayFor();
    const framed = ov && FRAMED.has(ov.kind) && ov.units.size;
    // Opening a comparison, a pair, a name match or the changes flies the map
    // to their places; leaving them brings back the view the user had.
    if (framed && keyOf(next) !== keyOf(before)) map.frame([...ov.units.keys()]);
    else if (!framed && ovBefore && FRAMED.has(ovBefore.kind)) map.restoreView();
  }

  function back() {
    const prev = stack[stack.length - 1];
    stack = stack.slice(0, -1);
    if (!prev) go(ui.tab, null, "root");
    else go(prev.panel, prev, "back");
  }

  function titleOf(p) {
    if (p.panel === "lens") {
      const ob = observerOf(p.lens);
      return ob ? ob.title : "観測";
    }
    if (p.panel === "compare") {
      const f = model && model.features.get(p.pivot);
      return f ? M.featureLabel(f) : "比べる";
    }
    if (p.panel === "unit") {
      const u = unitOf(p.unit);
      return u ? M.unitLabel(u) : "関数";
    }
    const tab = TABS.find(([t]) => t === p.panel);
    return tab ? tab[1] : { changes: "変化の一覧", pair: "似た関数", match: "片方にしかない名前", project: "このプロジェクトの観測" }[p.panel] || "";
  }

  function backButton() {
    const prev = stack[stack.length - 1];
    return h("button", { class: "link back", onclick: back }, `← ${short(titleOf(prev || { panel: ui.tab }), 16)}に戻る`);
  }

  // ---- lenses: one observer seen through its shapes ---------------------------

  // An observer asked for and not written yet: what `placeholder` in extension.ts leaves.
  const unwritten = (ob) => ob.status === "skipped" && (ob.reason || "").startsWith("作成待ち");

  function headline(ob) {
    if (unwritten(ob)) return { text: "作成待ち" };
    if (ob.held) return { text: STATUS.held };
    if (ob.status === "error") return { text: STATUS.error };
    if (ob.status === "skipped") return { text: STATUS.skipped };
    if (ob.status !== "ok") return { text: "" };
    const m = ob.observations.find((o) => o.kind === "metric");
    if (m) return { value: m.value, unit: m.unit, label: m.label };
    const l = ob.observations.find((o) => o.kind === "items" || o.kind === "table");
    if (l) return { value: (l.items || l.rows).length, unit: "件", label: l.label };
    return { text: "—" };
  }

  // The change of an observer's headline since the user last looked.
  function headlineChange(ob) {
    const c = diff && diff.observers.find((o) => o.id === ob.id && o.kind === "value");
    if (!c) return null;
    if (c.metric) return c.metric.to - c.metric.from;
    const hl = headline(ob);
    const l = c.lists.find((x) => x.label === (hl.label || "0")) || c.lists[0];
    return l && l.to !== l.from ? l.to - l.from : null;
  }

  // ---- overlays on the map ------------------------------------------------------

  function overlayFor() {
    if (!model) return null;
    if (ui.panel === "lens" && ui.lens) {
      const units = new Map();
      const largest = new Map(); // of the values that share a list and a name
      const mine = places().filter((p) => p.ob.id === ui.lens);
      const group = (p) => `${p.list.label || ""}#${p.item.key || ""}`;
      for (const p of mine) if (typeof p.item.value === "number") largest.set(group(p), Math.max(largest.get(group(p)) || 0, Math.abs(p.item.value)));
      for (const p of mine) {
        const e = units.get(p.unit) || { w: 0.3, sev: null };
        const sev = p.item.severity;
        if (sev === "error" || (sev === "warning" && e.sev !== "error") || (sev === "info" && !e.sev)) e.sev = sev;
        if (typeof p.item.value === "number") e.w = Math.max(e.w, Math.abs(p.item.value) / (largest.get(group(p)) || 1));
        units.set(p.unit, e);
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
      for (const { unit, s } of mapNeighbours(u)) units.set(unit, { w: s });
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
            units.set(M.locate(model, e.item.path, e.item.line).unit, { w: 0.8, odd: true });
          }
      return { kind: "match", units };
    }
    if (ui.panel === "pair" && ui.pair) {
      const a = unitOf(ui.pair[0]), b = unitOf(ui.pair[1]);
      if (!a || !b) return null;
      return { kind: "pair", units: new Map([[a.index, { w: 1 }], [b.index, { w: 1 }]]) };
    }
    return ui.panel === "changes" ? changedOverlay() : null;
  }

  // Where the items of all observers are: what the map lights, and what it
  // says of a star.
  let placed = { of: null, list: [] };
  function places() {
    const observers = state.report.observers;
    if (placed.of !== observers || placed.model !== model) {
      placed = { of: observers, model, list: [] };
      for (const ob of observers)
        if (ob.status === "ok" && !ob.held)
          for (const list of ob.observations)
            if (list.kind === "items") for (const item of list.items) if (item.path && model.files.has(item.path)) placed.list.push({ unit: M.unitAt(model, item.path, item.line), ob, list, item });
    }
    return placed.list;
  }

  // What changed, with the rest stepping back.
  function changedOverlay() {
    const marks = marksFor();
    return marks.size ? { kind: "changes", units: new Map([...marks.keys()].map((i) => [i, { w: 0.8, odd: true }])) } : null;
  }

  // Stars that changed carry a ring: new ones a full one, changed ones a
  // dashed one. In the present they changed since the user last looked; in
  // the past, since the commit before. What they are compared with is said next
  // to the counts (momentView), and the two are never shown together.
  function marksFor() {
    if (!diff || !diff.functions || !(isTab(ui.panel) || ui.panel === "changes" || ui.panel === "unit")) return new Map();
    if (at && !base) return new Map(); // the first commit: everything is new
    return P.marks(model, at ? diff : { functions: diff.functions });
  }

  // A site is "odd" for the column the comparison is read by: the feature is
  // not around it, or only nested where most have it directly.
  function oddSite(c, s, col) {
    if (col < 0) return s.group > 0 && c.groups[0].length > 1;
    const { direct, any } = c.columns[col];
    if (any === c.sites.length && direct < any) return s.cells[col] === "deep";
    return any >= c.sites.length / 2 ? !s.cells[col] : !!s.cells[col];
  }

  const mapNeighbours = (u) => map.near(u.index).filter((x) => x.s >= 0.2);

  // Comparisons are kept per model, so the saved views and the
  // open comparison are counted once per report, not on every render.
  let compareCache = { model: null, map: new Map() };
  function compareOf(id, all) {
    if (compareCache.model !== model) compareCache = { model, map: new Map() };
    const key = id + "|" + !!all;
    if (!compareCache.map.has(key)) compareCache.map.set(key, M.compare(model, id, { all }));
    return compareCache.map.get(key);
  }
  const comparison = () => compareOf(ui.pivot, ui.all);

  // ---- what stands out ---------------------------------------------------------------

  // Kinds of discoveries, each under its heading; the kind with the strongest
  // discovery comes first (found is ordered by score).
  const KINDS = [
    { type: "rule", title: "一部だけ違う書き方", card: (d) => ruleCard(d) },
    { type: "similar", title: "書き方が似ている関数", card: (d) => similarCard(d) },
    { type: "match", title: "片方にしかない名前", card: (d) => matchCard(d) },
  ];

  function findsView() {
    const noStructure = !model || !model.units.some((u) => u.count);
    const kinds = KINDS.map((k) => Object.assign({ list: found.filter((d) => d.type === k.type) }, k))
      .filter((k) => k.list.length)
      .sort((a, b) => found.indexOf(a.list[0]) - found.indexOf(b.list[0]));
    // With several kinds, a few of each come first, so one kind does not push
    // the others out of sight; the new ones lead.
    const FEW = kinds.length > 1 ? 3 : Infinity;
    const shown = (k) => visible("finds:" + k.type, [...k.list.filter(isNew), ...k.list.filter((d) => !isNew(d))], FEW);
    return h(
      "article",
      { class: "details" },
      h("p", { class: "desc" }, `${at ? "この時点の" : ""}コードを数えて見つけたことです。問題とは限りません。`),
      kinds.map((k) => [h("h4", { class: "sub" }, k.title), h("ul", { class: "finds" }, shown(k).map(k.card)), more("finds:" + k.type, k.list.length, FEW)]),
      counting ? h("p", { class: "empty" }, at && playing ? "再生を止めると、その時点の気になるところを数えます。" : "数えています…") : null,
      !counting && !found.length && !noStructure ? h("p", { class: "empty" }, "一部だけ違う書き方や、書き方が似ている関数は見つかりませんでした。") : null,
      noStructure ? h("p", { class: "empty" }, "TypeScript / JavaScript のファイルがないため、関数単位では見ていません。観測の結果はファイル単位で星図に表示されます。") : null,
    );
  }

  function scale(report) {
    const syn = report.syntax;
    const fns = model ? model.units.filter((u) => u.kind !== "file").length : 0;
    const parts = [`${fmt(report.fileCount)} ファイル`];
    if (syn && syn.status === "ok") parts.push(`関数 ${fmt(fns)} 個`);
    const notes = [];
    if (syn && syn.status !== "ok") notes.push(`構文を読めませんでした：${syn.error || ""}（観測の結果はファイル単位で表示しています）`);
    if (syn && syn.skipped && syn.skipped.length) notes.push(`構造を読まなかったファイル ${syn.skipped.length} 個`);
    const errors = syn && syn.status === "ok" ? syn.files.filter((f) => f.errors).length : 0;
    if (errors) notes.push(`構文エラーのあるファイル ${errors} 個`);
    const stats = map ? map.stats() : null;
    if (stats && stats.hidden) notes.push(`小さい関数 ${fmt(stats.hidden)} 個は星図で省略`);
    const title = [scopeText(report), ...(syn && syn.skipped ? syn.skipped.slice(0, 30).map((s) => `${s.path}: ${s.reason}`) : [])].join("\n");
    return h("p", { class: "facts", title }, parts.join(" · "), notes.length ? h("br") : null, notes.join(" · "));
  }

  // ---- what changed since the user last looked ------------------------------------

  function observerChange(o) {
    if (o.kind === "new" && o.to === "pending") return `このプロジェクトに観測が加わりました（未許可のため、まだ実行していません）：${o.title}`;
    if (o.kind === "new") return `観測が加わりました：${o.title}${o.to !== "ok" && STATUS[o.to] ? `（${STATUS[o.to]}）` : ""}`;
    if (o.kind === "gone") return `観測がなくなりました：${o.title}`;
    if (o.kind === "method") return `${o.title}：観測の方法が変わったため、前回とは比べていません`;
    if (o.kind === "status") return (STATUS_TO[o.to] || ((t) => `${t}：${o.to}`))(o.title);
    if (o.metric) return `${o.title}：${fmt(o.metric.from)} → ${fmt(o.metric.to)}${o.metric.unit ? " " + o.metric.unit : ""}（${signed(o.metric.to - o.metric.from)}）`;
    const l = o.lists[0];
    const label = l.label && l.label !== o.title && !/^\d+$/.test(l.label) ? `（${l.label}）` : "";
    if (l.from !== l.to) return `${o.title}${label}：${fmt(l.from)} → ${fmt(l.to)} 件`;
    return `${o.title}${label}：${fmt(l.to)} 件のまま、${l.added ? l.added.length : 0} 件が入れ替わりました`;
  }

  function viewChange(v) {
    const title = viewTitle(v.compare);
    if (v.to.n === 0) return `見方「${title}」：${fmt(v.from.n)} → 0 か所（コードに見当たりません）`;
    if (v.from.n === v.to.n) return `見方「${title}」：${fmt(v.to.n)} か所のまま、形が ${v.from.groups} → ${v.to.groups} 通りに`;
    return `見方「${title}」：${fmt(v.from.n)} → ${fmt(v.to.n)} か所${v.from.groups !== v.to.groups ? `（形 ${v.from.groups} → ${v.to.groups} 通り）` : ""}`;
  }

  const viewTitle = (compare) => {
    const v = (state.views || []).find((x) => x.compare === compare);
    return v ? v.title : compare;
  };

  function structureNote() {
    if (!diff || diff.first) return null;
    if (diff.structure === "unavailable") return h("p", { class: "note" }, "今回または前回に構文を読み取れないファイルがあったため、関数と見方の変化は比べていません。");
    if (diff.structure === "method") return h("p", { class: "note" }, "Adhuc の更新でコードの読み方が変わったため、関数と見方の変化は前回と比べていません。");
    return null;
  }

  // The counts a ring stands for, in the order and the colours of the map.
  function delta(n) {
    return [
      n.added ? h("span", { class: "added" }, h("i", { class: "ring" }), `追加 ${fmt(n.added)}`) : null,
      n.changed ? h("span", { class: "changed" }, h("i", { class: "ring" }), `変更 ${fmt(n.changed)}`) : null,
      n.removed ? h("span", { class: "removed" }, h("i", { class: "ring" }), `削除 ${fmt(n.removed)}`) : null,
    ];
  }

  // What the changes on the map are counted from.
  const sinceWord = () => (!at ? "前回見たときから" : base !== hist.before(at) ? "前に表示した時点から" : tour ? "前の依頼から" : "前のコミットから");

  // What changed in a commit, by file: names alone say little to someone who
  // did not write them. The counts are those next to the date.
  function pastChangesView() {
    const { functions: fx, files: fl, stars } = diff;
    const link = (label, title, onclick) => h("button", { class: "link", title, onclick }, label);
    const now = (f) => {
      const u = unitOf(f.id);
      return [u.path, link(M.unitLabel(u), where(u.path, u.line), () => go("unit", { unit: f.id }))];
    };
    const gone = (f) => {
      const u = diff.gone.find((x) => x.id === f.id) || nameOfId(f.id);
      return [u.path, link(u.kind ? M.unitLabel(u) : u.name, u.line ? where(u.path, u.line) : u.path, () => openFile(u.path, u.line, base))];
    };
    const section = (cls, name, n, files, functions, commit) => {
      if (!n) return null;
      const byFile = new Map(files.map((p) => [p, []]));
      for (const [path, el] of functions) (byFile.get(path) || byFile.set(path, []).get(path)).push(el);
      const list = [...byFile].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1));
      return [
        h("h4", { class: "sub " + cls }, h("i", { class: "ring" }), ` ${name} ${fmt(n)}`),
        h("ul", { class: "changed-files" }, list.slice(0, 200).map(([p, els]) => h("li", {}, link(where(p), p, () => openFile(p, undefined, commit)), els.length ? h("div", { class: "names" }, els.slice(0, 60), els.length > 60 ? `ほか ${els.length - 60} 個` : null) : null))),
      ];
    };
    return h(
      "article",
      { class: "details" },
      backButton(),
      h("header", {}, h("h2", {}, base !== hist.before(at) ? "前に表示した時点から変わったところ" : tour ? "この依頼で変わったところ" : "このコミットで変わったところ")),
      base ? null : h("p", { class: "note" }, "最初のコミットなので、すべてが「追加」です。"),
      section("added", "追加", stars.added, fl.added, fx.added.map(now)),
      section("changed", "変更", stars.changed, fl.changed, fx.changed.map(now)),
      section("removed", "削除", stars.removed, fl.removed, fx.removed.map(gone), base),
      fl.moved.length ? [h("h4", { class: "sub" }, `移動したファイル ${fl.moved.length}`), h("ul", { class: "changed-files" }, fl.moved.slice(0, 200).map((m) => h("li", {}, link(where(m.to), m.to, () => openFile(m.to)), h("div", { class: "names" }, `${m.from} から`))))] : null,
      !diff.count && !fl.moved.length ? h("p", { class: "empty" }, "コードに変わったところはありません。") : null,
      fl.others ? h("p", { class: "note" }, `ほかに、文書や画像など、コード以外のファイルが ${fl.others} 個変わっています。`) : null,
    );
  }

  function changesView() {
    if (at) return pastChangesView();
    if (!diff || diff.first) return h("article", { class: "details" }, backButton(), h("header", {}, h("h2", {}, "前回からの変化")), h("p", { class: "empty" }, "まだ比べる記録がありません。今回見た状態が基準になり、次に開いたとき、ここからの変化がまとまります。"));
    const fx = diff.functions;
    const unitLink = (id, extra) => {
      const u = unitOf(id);
      return h("li", { class: "item" }, h("div", { class: "item-main" }, u ? h("button", { class: "link item-label", onclick: () => go("unit", { unit: id }) }, M.unitLabel(u)) : h("span", { class: "item-label" }, nameOfId(id).name), h("span", { class: "item-where" }, (u ? where(u.path, u.line) : nameOfId(id).path) + (extra ? " · " + extra : ""))));
    };
    const section = (title, list, row) => (list && list.length ? [h("h4", { class: "sub" }, `${title}（${list.length}）`), h("ul", { class: "items" }, list.slice(0, 200).map(row))] : null);
    const items = [];
    for (const o of diff.observers) {
      const ob = state.report.observers.find((x) => x.id === o.id);
      const added = [];
      if (o.kind === "value" && ob)
        for (const l of o.lists) {
          if (!l.added || !l.added.length) continue;
          const ids = new Set(l.added);
          const list = ob.observations.find((x, i) => x.kind === "items" && (x.label || String(i)) === l.label);
          if (list) for (const it of list.items) if (ids.has(M.itemId(it))) added.push(it);
        }
      items.push(
        h(
          "li",
          { class: "change-observer" },
          h("button", { class: "link", onclick: () => (ob ? go("lens", { lens: o.id }) : (state.report.pending || []).some((x) => x.id === o.id) ? go("project") : null) }, observerChange(o)),
          added.length ? h("ul", { class: "items" }, added.slice(0, 8).map((it) => h("li", { class: "item" }, h("div", { class: "item-main" }, it.path ? h("button", { class: "link item-label", onclick: () => openFile(it.path, it.line) }, "新しい：" + it.label) : h("span", { class: "item-label" }, "新しい：" + it.label), it.path ? h("span", { class: "item-where" }, `${it.path}${it.line ? ":" + it.line : ""}`) : null)))) : null,
        ),
      );
    }
    return h(
      "article",
      { class: "details" },
      backButton(),
      h("header", {}, h("h2", {}, "前回からの変化"), h("span", { class: "meta" }, sinceLabel())),
      structureNote(),
      fx ? section("追加された関数", fx.added, (f) => unitLink(f.id, `${f.to} 文`)) : null,
      fx ? section("変更された関数", fx.changed, (f) => unitLink(f.id, f.from === f.to ? "書き方が変更" : `${f.from} → ${f.to} 文`)) : null,
      fx ? section("削除された関数", fx.removed, (f) => unitLink(f.id, `${f.from} 文`)) : null,
      diff.files ? section("追加されたファイル", diff.files.added, (p) => h("li", { class: "item" }, h("button", { class: "link item-label", onclick: () => openFile(p) }, p))) : null,
      diff.files ? section("削除されたファイル", diff.files.removed, (p) => h("li", { class: "item" }, h("span", { class: "item-label" }, p))) : null,
      items.length ? [h("h4", { class: "sub" }, "観測"), h("ul", { class: "finds plain" }, items)] : null,
      diff.views.length ? [h("h4", { class: "sub" }, "保存した見方"), h("ul", { class: "change-list" }, diff.views.map((v) => h("li", {}, h("button", { class: "link", onclick: () => go("compare", { pivot: v.compare, column: null }) }, viewChange(v)))))] : null,
      diff.finds.length ? h("p", { class: "note" }, `新しく見つかった気になるところ ${diff.finds.length} 件には、「気になるところ」で「新しい」の印が付いています。`) : null,
      !diff.count ? h("p", { class: "empty" }, "前回確認したときから、変化はありません。") : null,
      diff.count && !tour ? h("div", { class: "actions" }, h("button", { title: "今の状態を基準にし直し、これからの変化だけを表示します", onclick: markSeen }, "確認済みにする")) : null,
    );
  }

  const sinceLabel = () => `前回確認（${since(diff.since)}）との比較`;

  function markSeen() {
    if (snap) vscode.postMessage({ type: "seen", snapshot: Object.assign({}, snap, { at: Date.now() }) });
    seenGeneration = state.generation;
    vscode.postMessage({ type: "markSeen" });
  }

  function isNew(d) {
    return !!(diff && diff.finds.length && diff.finds.includes(M.findKey(d)));
  }

  function siteLink(st) {
    const u = model.units[st.unit];
    return h("button", { class: "link", title: `${st.file}:${st.line}\n${st.text}`, onclick: (ev) => (ev.stopPropagation(), openFile(st.file, st.line)) }, `${where(st.file, st.line)}（${M.unitLabel(u)}）`);
  }

  function sites(list) {
    return [list.slice(0, 3).map((s, i) => [i ? "、" : "", siteLink(s)]), list.length > 3 ? ` ほか ${list.length - 3} か所` : ""];
  }

  // A card shows its places on the map while the pointer is on it, so
  // where they are is seen before anything is read.
  function card(d, onclick, title, body) {
    return h(
      "li",
      { class: "find" + (isNew(d) ? " fresh" : ""), "data-type": d.type, onclick, onmouseenter: () => preview(d), onmouseleave: () => preview(null) },
      h("div", { class: "find-title" }, isNew(d) ? h("span", { class: "badge fresh", title: "前回確認したあとに見つかりました" }, "新しい") : null, title),
      h("div", { class: "find-body" }, body),
    );
  }

  function preview(d) {
    if (!map) return;
    let units = null;
    if (d && d.type === "rule") {
      const c = compareOf(d.pivot.id, false);
      const odd = new Set(d.exceptions.map((st) => st.index));
      units = new Map();
      if (c) for (const s of c.sites) units.set(s.unit.index, { w: 0.6, odd: odd.has(s.stmt.index) || (units.get(s.unit.index) || {}).odd });
    } else if (d && d.type === "similar") units = new Map([[d.a.index, { w: 1 }], [d.b.index, { w: 1 }]]);
    map.setOverlay(units ? { kind: "preview", units } : overlayFor());
  }

  // tally: n places as n dots, the ones that differ hollow (a bar when there are many).
  function tally(n, odd) {
    const title = `${n} か所中 ${n - odd} か所が同じ、${odd} か所が違う`;
    if (n > 24) {
      const bar = h("span", { class: "tally-bar" }, h("span", { class: "tally-odd" }));
      bar.firstChild.style.width = `${Math.max(4, (odd / n) * 100)}%`;
      return h("span", { class: "tally", title, "aria-hidden": "true" }, bar);
    }
    return h("span", { class: "tally", title, "aria-hidden": "true" }, Array.from({ length: n }, (_, i) => h("span", { class: i < n - odd ? "dot" : "dot odd" })));
  }

  function ruleCard(d) {
    const p = code(M.featureLabel(d.pivot)), w = code(M.featureLabel(d.with));
    return d.rule === "missing"
      ? card(d, () => go("compare", { pivot: d.pivot.id, column: d.with.id }), [p, " がある場所の多くには、", w, " もあります"], [tally(d.n, d.n - d.held), `${d.n} か所中 ${d.held} か所。ない場所：`, sites(d.exceptions)])
      : card(d, () => go("compare", { pivot: d.pivot.id, column: d.with.id }), [p, " の周りの ", w, " は、多くが if や for の外にあります"], [tally(d.n, d.exceptions.length), `${d.n} か所すべてにありますが、${d.exceptions.length} か所は if や for の中：`, sites(d.exceptions)]);
  }

  // Function names alone can repeat (run, login): the file says which.
  function similarCard(d) {
    const name = (u) => [h("button", { class: "link strong", onclick: (ev) => (ev.stopPropagation(), go("unit", { unit: u.id })) }, M.unitLabel(u)), h("span", { class: "in" }, `（${where(u.path)}）`)];
    return card(d, () => go("pair", { pair: [d.a.id, d.b.id] }), [name(d.a), " と ", name(d.b)], `共通度 ${Math.round(d.s * 100)}% · 共通：${d.shared.slice(0, 4).map((f) => M.featureLabel(f)).join("、")}`);
  }

  function matchCard(d) {
    const only = d.columns.map((c, i) => ({ c, keys: d.rows.filter((r) => r.in[i] && r.in.some((x) => !x)).map((r) => r.key) }));
    const title = d.columns.length === 2 ? `2 つの観測「${d.columns[0].title}」と「${d.columns[1].title}」で、片方にしかない名前が ${d.missing.length} 個あります` : `${d.columns.map((c) => `「${c.title}」`).join("")}で、揃っていない名前が ${d.missing.length} 個あります`;
    return card(
      d,
      () => go("match", { match: d.id }),
      title,
      [
        `共通 ${d.shared} 個`,
        only.filter((o) => o.keys.length && o.keys.length < d.rows.length).map((o) => [h("br"), `「${o.c.title}」だけ ${o.keys.length} 個：`, o.keys.slice(0, 5).join("、"), o.keys.length > 5 ? " ほか" : ""]),
      ],
    );
  }

  function matchView() {
    const d = model && M.matches(model).find((x) => x.id === ui.match);
    if (!d) return h("article", { class: "details" }, backButton(), h("p", { class: "empty" }, "この組み合わせは、今の観測結果には見当たりません。"));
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
      backButton(),
      h("header", {}, h("h2", {}, "片方にしかない名前"), h("span", { class: "meta" }, `全 ${d.rows.length} 個のうち ${d.missing.length} 個`)),
      h("p", { class: "lead" }, `${d.columns.map((c) => `「${c.title}」`).join("と")}が出した名前を並べました。共通 ${d.shared} 個、片方にしかないもの ${d.missing.length} 個。`),
      h("p", { class: "desc" }, "別々の観測が出した名前を、Adhuc が並べて比べています。片方にしかなくても、問題とは限りません。"),
      d.partial ? h("p", { class: "note" }, "件数の上限で一部が省かれた観測があるため、一部の名前だけで比べています。") : null,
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

  function compareSummary(c, col) {
    const p = code(M.featureLabel(c.pivot));
    const n = c.sites.length;
    if (col >= 0) {
      const x = c.columns[col];
      const w = code(M.featureLabel(x.feature));
      if (x.any === n && x.direct < n) return [p, ` がある ${n} か所すべてで、その行かそのあとに `, w, ` がありますが、${n - x.direct} か所は if や for の中です。`];
      return [p, ` がある ${n} か所のうち ${x.any} か所で、その行かそのあとに `, w, ` があります（ない場所 ${n - x.any} か所）。`];
    }
    if (c.groups.length <= 1) return [p, ` がある ${n} か所は、どれも同じ形です（その行とあとに続くものが同じ）。`];
    return [p, ` がある ${n} か所を、その行とあとに続くもので比べています。形は ${c.groups.length} 通りあり、いちばん多い形は ${c.groups[0].length} か所です。`];
  }

  function compareView() {
    const c = comparison();
    const kept = (state.views || []).some((v) => v.compare === ui.pivot);
    if (!c) return h("article", { class: "details" }, backButton(), h("p", { class: "empty" }, at ? "この時点のコードには見当たりません。前後のコミットに移ると、現れることがあります。" : "これは、今のコードには見当たりません。コードや観測が変わった可能性があります。"), h("div", { class: "actions" }, saveButton(kept)));
    const n = c.sites.length;
    const col = c.columns.findIndex((x) => x.feature.id === ui.column);
    const cols = c.columns.slice(0, ui.all ? 40 : 12);
    const few = cols.length <= 2; // room to write things out
    const LIMIT = 200; // rows drawn at first; the rest on request
    const head = h(
      "tr",
      {},
      h("th", { class: "sig" }),
      h("th", {}, "場所"),
      cols.map((x, i) =>
        h(
          "th",
          { class: "col" + (i === col ? " on" : ""), title: `${M.featureLabel(x.feature)}：${n} か所中 ${x.count} か所の周りにあります（クリックでこれに注目）`, onclick: () => go("compare", { column: i === col ? null : x.feature.id }, "replace") },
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
      if (c.groups.length > 1) rows.push(h("tr", { class: "group" }, h("td", { colspan: String(cols.length + 2) }, gi === 0 && g.length > 1 ? `最も多い形（${g.length} か所）` : g.length > 1 ? `別の形（${g.length} か所）` : "ここだけの形（1 か所）")));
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
            cols.map((x, i) => h("td", { class: "cell " + (s.cells[i] || "none") + (i === col ? " on" : "") }, s.cells[i] === "direct" ? "●" : s.cells[i] === "deep" ? "○" : few ? "なし" : "·")),
          ),
        );
      }
    });
    return h(
      "article",
      { class: "details compare" },
      backButton(),
      h("header", {}, h("h2", {}, M.featureLabel(c.pivot)), h("span", { class: `badge ${c.pivot.family}` }, c.pivot.family === "observer" ? c.pivot.title : FAMILY[c.pivot.family]), h("span", { class: "spacer" }), saveButton(kept)),
      h("p", { class: "lead" }, compareSummary(c, col)),
      c.partial ? h("p", { class: "note" }, "この観測は上限で打ち切られているため、一部の場所だけを比べています。") : null,
      c.unplaced ? h("p", { class: "note" }, `${c.unplaced} 件は行番号がないか文の外にあるため、表に含めていません。`) : null,
      n
        ? h(
            "details",
            { class: "evidence", open: true },
            h("summary", {}, `内訳：${n} か所`),
            h("p", { class: "desc", title: `その行のあと、同じ { } の中で次の ${M.featureLabel(c.pivot)} までに出てくるものを並べています。左の印が同じ行は、並びも同じです` }, `1 行が 1 か所で、列はそのあとに続く処理です（● そのまま、○ if や for の中${few ? "" : "、· なし"}）。黄色は、多いほうと違う場所です。列の名前を押すと、その列だけを比べます。`),
            h("div", { class: "table-wrap" }, h("table", { class: "matrix" + (few ? " few" : "") }, h("thead", {}, head), h("tbody", {}, rows))),
            c.sites.length > LIMIT ? more("compare:" + ui.pivot, c.sites.length, LIMIT) : null,
            c.columns.length > cols.length || ui.all ? h("button", { class: "more", onclick: () => ((ui.all = !ui.all), render()) }, ui.all ? "よく現れる要素だけにする" : `ほかの要素も表示（全 ${c.columns.length} 列）`) : null,
          )
        : h("p", { class: "empty" }, "文の中に現れる場所がありません。"),
    );
  }

  function saveButton(kept) {
    if (!ui.pivot || tour || at) return null;
    const f = model && model.features.get(ui.pivot);
    const v = (state.views || []).find((x) => x.compare === ui.pivot);
    return kept
      ? h("button", { class: "secondary", title: "「観測」の一覧から外します（.adhuc/views.json から消します）", onclick: () => vscode.postMessage({ type: "removeView", compare: ui.pivot }) }, "保存をやめる")
      : h("button", { title: "「観測」の一覧に残し、コードが変わるたびに数え直します（.adhuc/views.json に保存）", onclick: () => vscode.postMessage({ type: "saveView", compare: ui.pivot, title: f ? M.featureLabel(f) : v ? v.title : ui.pivot }) }, "この見方を保存");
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

  // ---- one function ----------------------------------------------------------------

  // Why a star is where it is: its file and folder hold it, look-alikes pull it.
  function reasons(u) {
    if (u.kind === "file") return [`フォルダー ${u.path.includes("/") ? u.path.slice(0, u.path.lastIndexOf("/")) : "（最上位）"} にあるファイル`];
    const out = [`${where(u.path)} の関数${u.parent >= 0 ? `（${M.unitLabel(model.units[u.parent])} の中）` : ""}`];
    const near = mapNeighbours(u);
    if (near.length) out.push(`書き方の似た関数 ${near.length} 個と線で結ばれています（並べ方を「書き方の近さ」に寄せるほど近づきます）`);
    else out.push("書き方の似た関数がないため、ファイルの近くに留まります");
    return out;
  }

  function unitChange(u) {
    if (!diff || !diff.functions) return null;
    if (diff.functions.added.some((f) => f.id === u.id)) return `${sinceWord()}：新しく追加`;
    const c = diff.functions.changed.find((f) => f.id === u.id);
    return c ? `${sinceWord()}：変更（${c.from === c.to ? "書き方" : `${c.from} → ${c.to} 文`}）` : null;
  }

  function unitView(u) {
    // While it plays, only what is known without counting through the code.
    const feats = playing ? [] : [...u.feats.keys()].map((id) => model.features.get(id));
    const said = feats.filter((f) => f.family === "observer");
    const own = feats.filter((f) => f.family !== "observer").sort((a, b) => a.sites.length - b.sites.length || (a.id < b.id ? -1 : 1));
    const near = mapNeighbours(u);
    const lines = u.kind === "file" ? null : u.end - u.line + 1;
    const ch = unitChange(u);
    return h(
      "article",
      { class: "details" },
      backButton(),
      h("header", {}, h("h2", {}, M.unitLabel(u)), h("span", { class: "badge" }, KIND[u.kind] || u.kind), h("span", { class: "spacer" }), h("button", { class: "secondary", onclick: () => openFile(u.path, u.kind === "file" ? undefined : u.line) }, at ? "当時のコードを開く" : "コードを開く")),
      h("p", { class: "desc" }, `${u.path}${u.kind === "file" ? "" : `:${u.line}`}`),
      ch ? h("p", { class: "note fresh" }, ch) : null,
      h(
        "div",
        { class: "metrics" },
        lines ? metricView({ label: "行", value: lines }) : null,
        metricView({ label: u.kind === "file" ? "最上位の文" : "文", value: u.count }),
        u.count ? metricView({ label: "入れ子の深さ", value: u.depth }) : null,
        u.count ? metricView({ label: "分岐・繰り返し", value: u.branches }) : null,
      ),
      u.kind === "file" && !model.files.get(u.path).syntax ? h("p", { class: "note" }, "このファイルは TypeScript / JavaScript ではないため、中の関数までは読んでいません。観測の結果はファイル単位です。") : null,
      h("h4", { class: "sub" }, "星図でこの位置にある理由"),
      h("ul", { class: "reasons" }, reasons(u).map((r) => h("li", {}, r))),
      said.length ? h("h4", { class: "sub" }, "この関数で見つかった観測") : null,
      said.length ? h("ul", { class: "items" }, said.map((f) => saidRow(f, u))) : null,
      near.length ? h("h4", { class: "sub" }, "書き方の似た関数") : null,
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
                h("button", { class: "link", title: "2 つを並べて比べる", onclick: () => go("pair", { pair: [u.id, v.id] }) }, `共通度 ${Math.round(s * 100)}%`),
              );
            }),
          )
        : null,
      own.length
        ? h(
            "details",
            { class: "evidence" },
            h("summary", {}, `書かれている呼び出し・代入など（${own.length} 個）`),
            h("p", { class: "note" }, "珍しいものから並べています。クリックすると、同じ要素が現れる場所を比べられます。"),
            h("div", { class: "chips" }, own.slice(0, 60).map((f) => chip(f))),
          )
        : null,
    );
  }

  function chip(f, opts) {
    return h(
      "button",
      { class: `chip ${f.family}${opts && opts.on ? " on" : ""}`, title: `${FAMILY[f.family]}：${M.featureLabel(f)}（${f.sites.length} か所）— クリックで場所を比べる`, onclick: (ev) => (ev.stopPropagation(), go("compare", { pivot: f.id, column: (opts && opts.column) || null })) },
      M.featureLabel(f),
    );
  }

  function saidRow(f, u) {
    const mine = f.sites.filter((s) => s.unit === u.index && s.item);
    const first = mine[0] && mine[0].item;
    const value = first && typeof first.value === "number" ? ` ${fmt(first.value)}${f.unit ? " " + f.unit : ""}` : "";
    return h(
      "li",
      { class: "item" + (first && first.severity ? " " + first.severity : "") },
      first && first.severity ? h("span", { class: "sev", title: "観測プログラムが付けた重要度（コードの良し悪しを Adhuc が判定したものではありません）" }, SEVERITY[first.severity] || first.severity) : null,
      h("div", { class: "item-main" }, h("span", { class: "item-label" }, first ? first.label + value : M.featureLabel(f)), h("span", { class: "item-where" }, `${f.title}${f.listLabel && f.listLabel !== f.title ? " · " + f.listLabel : ""}${mine.length > 1 ? ` · ${mine.length} 件` : ""}`)),
      chip(f),
    );
  }

  function pairView() {
    const a = unitOf(ui.pair[0]), b = unitOf(ui.pair[1]);
    if (!a || !b) return h("article", { class: "details" }, backButton(), h("p", { class: "empty" }, at ? "この時点のコードには、どちらかの関数がありません。" : "この関数は、今のコードには見当たりません。"));
    const w = M.weights(model);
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
        h("div", { class: "meta" }, `${u.count} 文 · 入れ子 ${u.depth}`),
        list.length ? h("div", { class: "chips" }, list.slice(0, 24).map((f) => chip(f))) : h("p", { class: "empty" }, "なし（使っている要素は、すべてもう片方にもあります）"),
      );
    return h(
      "article",
      { class: "details" },
      backButton(),
      h("header", {}, h("h2", {}, "書き方が似ている 2 つの関数"), h("span", { class: "meta" }, `共通度 ${Math.round(s * 100)}%`)),
      h("p", { class: "lead" }, `${M.unitLabel(a)}（${where(a.path)}）と ${M.unitLabel(b)}（${where(b.path)}）は、書き方の要素 ${shared.length} 個が共通しています。`),
      h("p", { class: "desc" }, "書き方の近さは、使っている呼び出しや代入、構文、観測の結果を数えて比べています（ほかであまり使われないものが一致するほど、近いとみなします）。同じ役割かどうかは、コードを見て判断してください。"),
      h("h4", { class: "sub" }, `共通している書き方（${shared.length} 個）`),
      h("div", { class: "chips" }, shared.slice(0, 40).map((f) => chip(f))),
      h("h4", { class: "sub" }, "片方にだけある書き方"),
      h("div", { class: "pair" }, side(a, onlyA), side(b, onlyB)),
    );
  }

  // ---- one observer -------------------------------------------------------------

  function more(key, total, limit) {
    if (total <= limit) return null;
    const open = ui.expanded.has(key);
    return h("button", { class: "more", onclick: () => (open ? ui.expanded.delete(key) : ui.expanded.add(key), render()) }, open ? "折りたたむ" : `すべて表示（${total.toLocaleString()} 件）`);
  }
  const visible = (key, list, limit) => (ui.expanded.has(key) ? list : list.slice(0, limit));

  function metricView(o, delta, key) {
    return h("div", { class: "metric" }, h("div", { class: "metric-label" }, o.label || ""), h("div", { class: "metric-value" }, followable(key, [fmt(o.value), o.unit ? h("span", { class: "unit" }, o.unit) : null]), delta ? h("span", { class: "delta", title: sinceWord() }, signed(delta)) : null));
  }

  // followable: a number the graph under the map can show through time.
  function followable(key, content) {
    if (!key || !watched || !hist.commits.length) return content;
    const on = key === watchedValue().key;
    return h("button", { class: "follow" + (on ? " on" : ""), title: on ? "下のグラフに、この数の推移を表示しています" : "下のグラフに、この数の推移を表示します", "aria-pressed": on ? "true" : "false", onclick: () => ((watched.key = key), render()) }, content);
  }

  function itemsView(ob, o, key, li) {
    const valued = o.items.some((it) => typeof it.value === "number");
    const max = valued ? Math.max(0, ...o.items.map((i) => i.value)) || 1 : 1;
    const fid = `o:${ob.id}/${o.label || li}`;
    const keyed = o.items.some((it) => it.key);
    const change = diff && diff.observers.find((x) => x.id === ob.id && x.kind === "value");
    const fresh = new Set(((change && change.lists.find((l) => l.label === (o.label || String(li)))) || {}).added || []);
    const rows = visible(key, o.items, 12).map((it) => {
      const u = model && it.path && it.line ? model.units[M.unitAt(model, it.path, it.line)] : null;
      const isFresh = fresh.size && fresh.has(M.itemId(it));
      return h(
        "li",
        { class: "item" + (it.severity ? " " + it.severity : "") },
        it.severity ? h("span", { class: "sev", title: "観測プログラムが付けた重要度（コードの良し悪しを Adhuc が判定したものではありません）" }, SEVERITY[it.severity] || it.severity) : null,
        h(
          "div",
          { class: "item-main" },
          h("span", {}, isFresh ? h("span", { class: "badge fresh", title: "前回確認したあとに加わりました" }, "新しい") : null, it.path ? h("button", { class: "link item-label", title: `${it.path}${it.line ? ":" + it.line : ""} を開く`, onclick: () => openFile(it.path, it.line) }, it.label) : h("span", { class: "item-label" }, it.label)),
          it.path ? h("span", { class: "item-where" }, `${it.path}${it.line ? ":" + it.line : ""}${u && u.kind !== "file" && M.unitLabel(u) !== it.label ? " · " + M.unitLabel(u) : ""}${it.key && it.key !== it.label ? " · " + it.key : ""}`) : null,
        ),
        valued ? h("div", { class: "item-bar" }, fill(it.value / max), h("span", { class: "item-value" }, fmt(it.value))) : null,
      );
    });
    const pivotable = model && !playing && model.features.has(fid) && model.features.get(fid).sites.some((s) => s.stmt >= 0);
    return h(
      "section",
      { class: "list" },
      h(
        "header",
        {},
        h("h3", {}, o.label || "項目"),
        h("span", { class: "meta" }, followable(`items:${o.label || ""}`, `${o.items.length.toLocaleString()} 件`), valued && o.unit ? ` · 数値の単位：${o.unit}` : ""),
        pivotable && !keyed ? h("button", { class: "chip", title: "この項目が現れる場所を、周りの書き方で比べます", onclick: () => go("compare", { pivot: fid, column: null }) }, "場所を比べる") : null,
      ),
      o.items.length ? h("ul", { class: "items" }, rows) : h("p", { class: "empty" }, "該当なし（0 件）"),
      o.truncated ? h("p", { class: "note" }, "上限を超えたため、残りは省略しています。") : null,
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
    const body = [];
    const change = diff && diff.observers.find((x) => x.id === ob.id);
    if (change) body.push(h("p", { class: "note fresh" }, "前回から：" + (change.kind === "new" ? "新しく加わった観測です" : observerChange(change).replace(`${ob.title}：`, ""))));
    if (ob.held) body.push(h("p", { class: "note" }, "前回、時間またはメモリの上限を超えたため自動実行を止めています。観測プログラムを直すか、星図の「凡例と表示」から今のコードを読み直すと、もう一度試せます。"));
    if (ob.status === "waiting") body.push(h("p", { class: "empty" }, playing ? "この時点の数は、まだ届いていません。" : "この時点のコードで数えています…"));
    if (ob.status === "stopped") body.push(h("p", { class: "note" }, `この時点の数は、まだありません（${ob.error}）。`));
    if (ob.status === "error") body.push(h("p", { class: "note" }, at ? "この時点のコードでは、数えられませんでした。ほかの時点の数には影響しません。" : "観測の実行中にエラーが起きました。"), h("pre", { class: "error" }, ob.error));
    if (unwritten(ob)) body.push(h("p", { class: "note" }, "まだ書かれていません。クリップボードの依頼文を AI エージェントに渡してください。書かれると、ここに結果が出ます。"));
    else if (ob.status === "skipped") body.push(h("p", { class: "skipped" }, at ? `この時点のコードには対象がありませんでした（理由：${ob.reason}）。0 件とは別のものです。` : `このプロジェクトには対象がないため、対象外です（理由：${ob.reason}）。`));
    if (ob.status === "ok") {
      const keys = T.valuesOf(ob.observations);
      const keyFor = (o) => (keys.find((k) => k.of === "metric" && k.label === (o.label || "") && k.value === o.value) || {}).key;
      const before = (key) => {
        const was = at && base && key ? trend.point(base, key) : null;
        return was && was.v !== undefined ? was.v : undefined;
      };
      const metrics = ob.observations
        .filter((o) => o.kind === "metric")
        .map((o) => {
          const key = keyFor(o);
          const was = before(key);
          return metricView(o, was !== undefined ? o.value - was : change && change.metric && o === ob.observations.find((x) => x.kind === "metric") ? change.metric.to - change.metric.from : null, key);
        });
      if (metrics.length) body.push(h("div", { class: "metrics" }, metrics));
      const keyedFeatures = model && !playing && ob.observations.some((o) => o.kind === "items" && o.items.some((it) => it.key)) ? [...model.features.values()].filter((f) => f.family === "observer" && f.observer === ob.id && f.key && f.sites.some((s) => s.stmt >= 0)) : [];
      ob.observations.forEach((o, i) => {
        const key = `${ob.id}/${i}`;
        if (o.kind === "items") body.push(itemsView(ob, o, key, i));
        else if (o.kind === "table") body.push(tableView(o, key));
        else if (o.kind !== "metric") body.push(rawView(o));
      });
      const met = model && !at ? M.matches(model).filter((d) => d.columns.some((c) => c.observer === ob.id)) : [];
      for (const d of met) {
        body.push(
          h("h4", { class: "sub" }, "名前で照らし合わせている観測"),
          h("p", { class: "note" }, d.columns.filter((c) => c.observer !== ob.id).map((c) => `「${c.title}」`).join("、"), `：${d.rows.length} 個の名前のうち ${d.shared} 個が共通。`, h("button", { class: "link", onclick: () => go("match", { match: d.id }) }, "並べて見る")),
        );
      }
      if (keyedFeatures.length) body.push(h("h4", { class: "sub" }, "名前ごとに場所を比べる"), h("div", { class: "chips" }, keyedFeatures.sort((a, b) => b.sites.length - a.sites.length).slice(0, 30).map((f) => chip(f))));
    }
    // The description leads with its first sentence; the rest (premises,
    // limits) and how the observer ran are there when wanted.
    const desc = ob.description || "";
    const cut = desc.indexOf("。");
    const lead = cut >= 0 && cut < desc.length - 1 ? desc.slice(0, cut + 1) : desc;
    const rest = lead.length < desc.length ? desc.slice(lead.length).trim() : "";
    const cov = ob.coverage;
    const facts = ob.durationMs === undefined ? [] : [cov ? `一覧で確認したファイル ${cov.listed.toLocaleString()} · 中身まで読んだファイル ${cov.read.toLocaleString()}` : null, `${ob.durationMs} ms`, ob.peakMemoryMB ? `${ob.peakMemoryMB} MB` : null].filter(Boolean);
    return h(
      "article",
      { class: "details" },
      backButton(),
      h("header", {}, h("h2", {}, ob.title), h("span", { class: `badge ${ob.source}` }, SOURCE[ob.source] || ob.source)),
      lead ? h("p", { class: "desc" }, lead) : null,
      at && !tour && ob.status === "ok" ? h("p", { class: "facts" }, "この時点のコードを、今の観測プログラムで数えた結果です。") : null,
      body,
      h(
        "details",
        { class: "evidence" },
        h("summary", {}, "この観測の前提と実行情報"),
        rest ? h("p", { class: "desc" }, rest) : null,
        ob.tooLarge && ob.tooLarge.length ? h("p", { class: "note", title: ob.tooLarge.join("\n") }, `${ob.tooLarge.length} 個のファイルは大きすぎて読めず、この結果に含まれていません`) : null,
        ob.unparsed && ob.unparsed.length ? h("p", { class: "note", title: ob.unparsed.join("\n") }, `${ob.unparsed.length} 個のファイルは構造を読めず、この結果に含まれていません`) : null,
        ob.logs && ob.logs.length ? h("details", { class: "logs" }, h("summary", {}, `print 出力（${ob.logs.length}）`), h("pre", {}, ob.logs.join("\n"))) : null,
        h("p", { class: "facts", title: "観測が一覧で確認したファイル数と、中身まで読んだファイル数です。対象範囲を示す情報で、成否の判定ではありません" }, facts.join(" · ")),
        ob.path ? h("p", { class: "facts" }, h("button", { class: "link", title: ob.path, onclick: () => vscode.postMessage({ type: "openObserver", path: ob.path }) }, "観測プログラムを開く")) : null,
        ob.source === "project" && !tour ? h("p", { class: "facts" }, h("button", { class: "link", onclick: () => vscode.postMessage({ type: "disallowProject" }) }, "実行の許可を取り消す")) : null,
      ),
    );
  }

  // ---- the project's own observers, until the user allows them -----------------

  function projectView(report) {
    const pending = report.pending || [];
    const p = state.project || { permission: "undecided", trusted: true };
    const post = (type) => () => vscode.postMessage({ type });
    const actions = p.trusted
      ? [h("button", { onclick: post("allowProject") }, "実行を許可する"), p.permission === "undecided" ? h("button", { class: "secondary", onclick: post("disallowProject") }, "許可しない") : null]
      : [h("button", { class: "secondary", onclick: post("manageTrust") }, "ワークスペースの信頼を管理")];
    return h(
      "article",
      { class: "details" },
      backButton(),
      h("header", {}, h("h2", {}, "このプロジェクトの観測"), h("span", { class: "badge project" }, STATUS.pending)),
      h("p", { class: "desc" }, `このリポジトリには観測プログラムが ${pending.length} 個含まれています。安全のため、許可するまで実行しません。組み込みと自分用の観測はそのまま使えます。`),
      !p.trusted ? h("p", { class: "note" }, "VS Code の制限モードで開いているため、許可の有無にかかわらず実行しません。") : null,
      p.trusted && p.permission === "denied" ? h("p", { class: "note" }, "以前は「許可しない」を選んでいます。必要であれば下から許可できます。") : null,
      h("ul", { class: "items" }, pending.map((o) => h("li", { class: "item" }, h("div", { class: "item-main" }, h("button", { class: "link item-label", title: o.path, onclick: () => vscode.postMessage({ type: "openObserver", path: o.path }) }, `${o.id}.star`))))),
      h("div", { class: "actions" }, actions),
      h("p", { class: "facts" }, "観測は、ファイルを読むことしかできない隔離された環境で、時間とメモリの上限つきで動きます。許可はこのフォルダー単位で記録され（リポジトリには書き込みません）、あとから追加・変更された観測にも適用されます。"),
    );
  }

  // ---- the observers and the saved views --------------------------------------------

  function order(observers) {
    const rank = { builtin: 0, user: 1, project: 2 };
    return [...observers].sort((a, b) => rank[a.source] - rank[b.source] || a.title.localeCompare(b.title));
  }

  const tile = (cls, onclick, title, name, value, extra) =>
    h("button", { class: "tile " + cls, title, onclick }, h("span", { class: "tile-title" }, name), h("span", { class: "tile-value" }, value), extra ? h("span", { class: "tile-delta", title: "前回見たときから" }, extra) : null);

  function observersView(report) {
    const views = (state.views || []).map((v) => {
      const c = model && !playing && model.features.has(v.compare) ? compareOf(v.compare, false) : null;
      const ch = diff && diff.views.find((x) => x.compare === v.compare);
      return tile(
        "view",
        () => go("compare", { pivot: v.compare, column: null }),
        `保存した見方：${v.title}（クリックで比較を開く）`,
        v.title,
        c ? [fmt(c.sites.length), h("span", { class: "unit" }, "か所"), h("span", { class: "tile-state" }, `・形 ${c.groups.length} 通り`)] : h("span", { class: "tile-state" }, playing ? "" : at ? "この時点にはない" : "見当たらない"),
        ch ? (ch.to.n !== ch.from.n ? signed(ch.to.n - ch.from.n) : "形が変化") : null,
      );
    });
    const kept = views.length ? [h("h4", { class: "sub" }, "保存した見方"), h("div", { class: "tiles" }, views)] : null;
    const obs = order(report.observers).map((ob) => {
      const said = at && !ob.held ? saidHere(ob) || { status: "ok", observations: [] } : ob;
      const hl = headline(said);
      const d = headlineChange(ob);
      const added = diff && diff.observers.some((x) => x.id === ob.id && x.kind === "new");
      return tile(
        `${said.status}${ob.held ? " held" : ""}${added ? " new" : ""}${watched && watched.id === ob.id ? " on" : ""}`,
        () => go("lens", { lens: ob.id }),
        ob.description || ob.title,
        ob.title,
        hl.text !== undefined ? h("span", { class: "tile-state" }, hl.text) : [fmt(hl.value), hl.unit ? h("span", { class: "unit" }, hl.unit) : null],
        d ? signed(d) : added ? "新しい" : null,
      );
    });
    const n = (report.pending || []).length;
    const trusted = !state.project || state.project.trusted;
    if (n) obs.push(tile("pending", () => (travel(null), go("project")), "このリポジトリに含まれる観測です。クリックして確認・許可できます", trusted ? "許可待ちの観測" : "実行しない観測（制限モード）", [fmt(n), h("span", { class: "unit" }, "個")]));
    return h(
      "article",
      { class: "details" },
      h("p", { class: "desc" }, at ? "押すと、この時点のコードを今の観測プログラムで数え、推移を下のグラフに出します。" : "コードが変わるたびに数え直しています。押すと、星図のどこにあるかが光り、これまでの推移が下のグラフに出ます。"),
      h("div", { class: "tiles" }, obs),
      at ? null : h("div", { class: "invite" }, h("button", { onclick: () => vscode.postMessage({ type: "newObserver" }) }, "＋ 観測を足す"), h("span", {}, "見たいことを書くと、AI エージェントへの依頼文ができます。")),
      kept,
    );
  }

  // ---- tooltip -------------------------------------------------------------------

  function showTip(u, ev, gone) {
    if (!tip) return;
    if (!u || !ev) {
      tip.style.display = "none";
      return;
    }
    const rows = [h("div", { class: "tip-title" }, M.unitLabel(u))];
    if (gone) rows.push(h("div", { class: "tip-meta" }, where(u.path, u.kind === "file" ? 0 : u.line)), h("div", { class: "tip-why removed" }, `${sinceWord()}：削除（クリックで、消える前のコードを開く）`));
    else if (u.kind === "file") {
      const parsed = model.files.get(u.path).syntax;
      rows.push(h("div", { class: "tip-meta" }, parsed ? `ファイル · ${u.path} · 関数 ${model.files.get(u.path).fns.length} 個` : `ファイル（中の関数は読んでいません）· ${u.path}`));
    } else {
      rows.push(h("div", { class: "tip-meta" }, `${KIND[u.kind] || u.kind} · ${where(u.path, u.line)} · ${u.count} 文${u.depth > 1 ? ` · 入れ子 ${u.depth}` : ""}`));
      const near = mapNeighbours(u);
      rows.push(h("div", { class: "tip-why" }, ui.place < 0.5 ? `${where(u.path)} の関数${near.length ? ` · 似た関数 ${near.length} 個` : ""}` : near.length ? `書き方の似た関数 ${near.length} 個と線で結ばれています` : `似た関数がないため ${where(u.path)} の近くに留まっています`));
      const ch = unitChange(u);
      if (ch) rows.push(h("div", { class: "tip-why fresh" }, ch));
    }
    const said = new Map(); // list -> what it has on this star
    if (!gone) for (const p of places()) if (p.unit === u.index) said.set(p.list, [...(said.get(p.list) || []), p]);
    for (const mine of [...said.values()].slice(0, 4)) {
      const { ob, list, item } = mine[0];
      const value = typeof item.value === "number" ? ` ${fmt(item.value)}${list.unit ? " " + list.unit : ""}` : "";
      rows.push(h("div", { class: "tip-row" + (ob.id === ui.lens ? " on" : "") }, h("span", { class: "tip-lens" }, list.label || ob.title), h("span", {}, mine.length > 1 ? `${mine.length} 件 — ${item.label}${value} ほか` : `${item.label}${value}`)));
    }
    tip.replaceChildren(...rows);
    tip.style.display = "block";
    const box = mapHost.getBoundingClientRect();
    tip.style.left = Math.max(4, Math.min(ev.clientX - box.left + 14, box.width - 290)) + "px";
    tip.style.top = Math.max(4, Math.min(ev.clientY - box.top + 14, box.height - 130)) + "px";
  }

  // ---- the map's key and settings ---------------------------------------------------

  // What is seldom needed is one click away instead of always on the map.
  function renderLegend() {
    const toggle = h("button", { class: "secondary", title: "記号の意味と、星の並べ方", "aria-expanded": ui.legend ? "true" : "false", onclick: () => ((ui.legend = !ui.legend), renderLegend()) }, "凡例と表示");
    const all = legendEl.dataset.moved ? h("button", { class: "secondary", title: "拡大・移動した星図を、全体が収まる位置に戻します（何もないところをダブルクリックでも）", onclick: () => map.fit() }, "全体を表示") : null;
    legendEl.replaceChildren(h("div", { class: "legend-bar" }, all, toggle));
    if (!ui.legend) return;
    const row = (sym, text) => h("li", {}, h("span", { class: "sym" }, sym), text);
    const ring = (cls) => h("span", { class: cls }, h("i", { class: "ring" }));
    const slider = h("input", { type: "range", min: "0", max: "100", value: String(Math.round(ui.place * 100)), class: "place", "aria-label": "並べ方", disabled: !!at });
    const onPlace = () => {
      ui.place = Number(slider.value) / 100;
      persist();
      map.setPlace(ui.place);
    };
    slider.addEventListener("input", onPlace);
    slider.addEventListener("change", onPlace); // assistive technology sets the value without input events
    const dust = h("input", { type: "checkbox", onchange: () => setDust(dust.checked, true) });
    dust.checked = ui.dust;
    legendEl.append(
      h(
        "div",
        { class: "legend-card" },
        h(
          "ul",
          {},
          row("●", "関数。大きいほど中身が多く、細い輪が多いほど入れ子が深い"),
          row("○", "TypeScript / JavaScript のファイル"),
          row("◇", "そのほかのファイル"),
          row("■", "色はフォルダー"),
          row("―", "書き方が似ている関数どうし"),
          row(ring("added"), "追加"),
          row(ring("changed"), "変更"),
          row(ring("removed"), "削除"),
        ),
        h("p", { class: "legend-keys" }, "星を押すと詳しく見られ、ダブルクリックでコードが開きます。ホイールで拡大、ドラッグで移動。"),
        h("div", { class: "placer" }, h("span", {}, "書かれた場所"), slider, h("span", {}, "書き方の近さ")),
        at ? h("p", { class: "caption" }, "並べ方は、今のコードに戻ると変えられます。") : null,
        h("label", { class: "check" }, dust, "過去では、後から生まれる星も薄く表示する"),
        scale(state.report),
        at || tour ? null : h("button", { class: "link", title: "ふだんはファイルの保存で自動的に読み直します", onclick: () => vscode.postMessage({ type: "refresh" }) }, "今のコードを読み直す"),
      ),
    );
  }

  function setDust(on, chosen) {
    ui.dust = on;
    if (map) map.setDust(on);
    if (chosen) vscode.postMessage({ type: "setting", dust: on });
  }

  // ---- time ------------------------------------------------------------------------
  //
  // The past is shown in the same page as the present, with the same model,
  // map and screens: the present is set aside, and put back when the user
  // returns. While it is aside nothing is told to the extension about what was
  // seen, so "since you last looked" stays about the present.

  let hist = P.create((msg) => api.postMessage(msg));
  let trend = T.create((msg) => api.postMessage(msg));
  let watched = null; // { id, key }: the observer the graph shows through time, and which of its numbers (null: the first)
  let at = null; // the commit shown; null is the present
  let base = null; // the commit it is compared with; null before the first one
  let want = null; // { id, from }: the commit on its way
  let present = null; // the present, set aside
  let playing = null; // { stride, every, timer }
  let uncommitted = null; // files not committed, when known
  let timeline = null;

  const PLAY_TOTAL_MS = 45000; // about how long the whole history takes to play,
  const PLAY_STEP_MS = [380, 1100]; // a step not being shorter or longer than this;
  const PLAY_MAX_MS = 80000; // a history that does not fit in this skips commits
  const PLAY_AHEAD = 24; // commits read ahead while playing
  const REST_MS = 60000; // back in the present for this long, the past is let go

  // The commits around i, the nearest first: where the user is likely to go.
  // They are read again only when the nearest ones run out.
  function around(i) {
    const out = [];
    for (let k = 1; k <= 8; k++) for (const j of [i + k, i - k]) if (hist.commits[j]) out.push(hist.commits[j].id);
    return out.slice(0, 4).every(hist.ready) ? [] : out;
  }
  function upcoming(i) {
    const out = [];
    for (let k = 1; k <= PLAY_AHEAD; k++) if (hist.commits[i + k * playing.stride]) out.push(hist.commits[i + k * playing.stride].id);
    return out.length < PLAY_AHEAD || out.filter((id) => !hist.ready(id)).length > PLAY_AHEAD / 2 ? out : [];
  }

  // travel shows a commit, or the present (null). opts.from is what to mark
  // the changes against, when it is not the commit before.
  function travel(id, opts) {
    const o = opts || {};
    if (!o.playing) halt();
    if (id === null) return toPresent();
    const i = hist.indexOf(id);
    if (i < 0) return;
    const from = o.from !== undefined ? o.from : hist.before(id);
    const ahead = playing ? upcoming(i) : around(i);
    if (![id, from].every((x) => x === null || hist.ready(x))) {
      want = { id, from };
      hist.ask([id, from], ahead, i);
      return syncTime();
    }
    enter(id, from);
    hist.ask([], ahead, i);
    if (playing) playing.timer = setTimeout(forward, playing.every * (diff.count ? 1 : 0.5));
  }

  function enter(id, from) {
    clearTimeout(resting);
    if (!present) present = { state, model, found, counting, diff, snap, baseline, queue: [], left: null };
    want = null;
    at = id;
    base = from;
    const report = hist.report(id);
    state = Object.assign({}, present.state, { report, error: undefined, running: false });
    model = hist.model(report);
    diff = hist.diff(from, id);
    found = [];
    counting = true;
    // What only the present has closes, and is open again on return.
    if (["project", "match"].includes(ui.panel)) {
      present.left = Object.assign(here(), { tab: ui.tab });
      ui.panel = ui.tab;
    }
    showTip(null);
    map.setModel(model, { place: ui.place, past: { gone: diff.gone, changed: diff.functions.changed.map((f) => f.id) } });
    hear();
    const i = hist.indexOf(id);
    const next = (k) => (playing ? k * playing.stride : (k % 2 ? 1 : -1) * Math.ceil(k / 2));
    trend.need(Array.from({ length: 9 }, (_, k) => hist.ids[i + next(k)]).filter(Boolean));
    render();
  }

  function toPresent() {
    want = null;
    if (!present) return syncTime();
    const p = present;
    present = at = base = null;
    ({ state, model, found, counting, diff, snap, baseline } = p);
    if (p.left && ui.panel === p.left.tab) Object.assign(ui, p.left);
    showTip(null);
    map.setModel(model, { place: ui.place });
    shownAt = Date.now();
    replay(p.queue);
    render();
    resting = setTimeout(() => hist.forget(), REST_MS);
  }
  let resting = 0;

  // ---- today's observers on the past ---------------------------------------------
  //
  // Opening an observer has it counted through the history (trend.js), and the
  // graph under the map shows its numbers from then on, whatever the user does
  // next, until they close it. Nothing is counted for anyone who opened none.

  const today = () => (present ? present.state : state).report;
  const observerOf = (id) => (state && today() ? today().observers.find((o) => o.id === id) : undefined);

  function watch(id) {
    if (!watched || watched.id !== id) watched = { id, key: null };
    syncWatch();
  }

  function unwatch() {
    watched = null;
    syncWatch();
    if (ui.panel === "lens") back();
    else render();
  }

  // syncWatch is called when the history, the observers, or the choice changed.
  function syncWatch() {
    const ob = watched && observerOf(watched.id);
    if (!ob) watched = null;
    trend.follow(ob && !ob.held && hist.commits.length ? ob : null, hist.ids, at || hist.ids[hist.ids.length - 1]);
    hear();
    if (at) trend.need([at]);
  }

  // hear puts what the observer says about the commit shown into its report,
  // when that has come: from there on it is read like one of the present.
  function hear() {
    const ob = at && watched && observerOf(watched.id);
    const said = ob && trend.result(at);
    if (said) model.say([...state.report.observers.filter((o) => o.id !== ob.id), Object.assign({}, ob, { coverage: null, tooLarge: null, unparsed: null, logs: null, reason: "", error: "", peakMemoryMB: 0 }, said, { id: ob.id, source: ob.source, path: ob.path, held: false })]);
  }

  const saidHere = (ob) => state.report.observers.find((o) => o.id === ob.id);
  function lensAt(ob) {
    if (!at || saidHere(ob)) return saidHere(ob) || ob;
    const { stopped } = trend.count();
    return { id: ob.id, source: ob.source, path: ob.path, title: ob.title, description: ob.description, held: ob.held, status: ob.held ? "held" : stopped ? "stopped" : "waiting", error: stopped, observations: [] };
  }

  // The numbers of the watched observer, those of today first, and the one shown.
  function watchedValue() {
    const ob = observerOf(watched.id);
    const all = [...(ob.status === "ok" ? T.valuesOf(ob.observations) : []), ...trend.values()];
    return all.find((v) => v.key === watched.key) || all.find((v) => v.of === "metric") || all[0] || { key: "", label: "", of: "" };
  }

  let linesGraph = { of: null };
  function graph() {
    const n = hist.commits.length;
    const ob = watched && n && observerOf(watched.id);
    if (!ob) {
      const lines = hist.lines;
      if (!lines) return null;
      if (linesGraph.of !== lines)
        linesGraph = {
          of: lines,
          name: "全体の行数",
          label: "",
          unit: "行",
          note: "その時点のテキストファイルすべての行数です（コードのほか、文書や設定も含みます。package-lock.json などのロックファイルは除きます）",
          state: "",
          points: [...lines.map((v, i) => ({ i, v })), { i: n, v: lines[n - 1], note: "　未コミットの変更は含みません" }],
        };
      return linesGraph;
    }
    const v = watchedValue();
    const c = trend.count();
    const now = ob.held ? { gap: "error", text: "上限を超えたため一時停止中" } : ob.status === "ok" ? T.valuesOf(ob.observations).find((x) => x.key === v.key) : { gap: ob.status, text: ob.reason || ob.error };
    const points = c.commits.map((id) => Object.assign({ i: hist.indexOf(id) }, trend.point(id, v.key))).filter((q) => q.i >= 0).sort((a, b) => a.i - b.i);
    points.push({ i: n, v: now && now.value, more: now && now.more, gap: now ? now.gap : "absent", text: now && now.text });
    const failed = points.filter((q) => q.gap === "error").length;
    const states = [c.running ? (c.done < c.of ? `数えています… ${fmt(c.done)} / ${fmt(c.of)} コミット` : "この時点を数えています…") : c.stopped ? `数えるのを中断しました（${c.stopped}）` : c.all ? "" : `全 ${fmt(n)} コミットのうち、等間隔の ${fmt(c.of)} 点`, failed ? `数えられなかった時点が ${fmt(failed)} 件` : ""];
    return { name: ob.title, label: v.of === "items" ? `${v.label || "項目"}の件数` : v.label === ob.title ? "" : v.label, unit: v.unit || (v.of === "items" ? "件" : ""), note: "今の観測プログラムで、それぞれの時点のコードを数えたものです。押すと観測を開きます", state: states.filter(Boolean).join(" · "), closes: true, points };
  }

  // replay takes in what arrived while the present was aside: of the
  // reports only the newest matters (and what came after it).
  function replay(queue) {
    const last = queue.map((m) => m.type === "state" && !!m.report && !m.same).lastIndexOf(true);
    queue.forEach((m, i) => (m.type === "state" && i < last ? null : receive(m)));
  }

  function step(d) {
    const n = hist.commits.length;
    const i = want ? hist.indexOf(want.id) : at ? hist.indexOf(at) : n;
    const j = Math.max(0, Math.min(n, i + d));
    if (j !== i) travel(j === n ? null : hist.commits[j].id);
  }

  // Playing goes from where the user is to the present; from the present, it
  // starts at the first commit.
  function play() {
    if (playing) return stop();
    const n = hist.commits.length;
    if (!n || !model) return;
    const every = Math.max(PLAY_STEP_MS[0], Math.min(PLAY_STEP_MS[1], PLAY_TOTAL_MS / n));
    playing = { stride: Math.max(1, Math.ceil((n * every) / PLAY_MAX_MS)), every, timer: 0 };
    forward();
  }

  // While a button is held the next step waits: a press must not lose the
  // element it started on.
  let held = false;
  window.addEventListener("pointerdown", () => (held = true), { capture: true });
  for (const type of ["pointerup", "pointercancel", "blur"]) window.addEventListener(type, () => (held = false), { capture: true });

  function forward() {
    if (!playing) return;
    if (held) return void (playing.timer = setTimeout(forward, 60));
    const n = hist.commits.length;
    const i = at ? hist.indexOf(at) : -1;
    if (i >= n - 1) return travel(null);
    travel(hist.commits[i < 0 ? 0 : Math.min(n - 1, i + playing.stride)].id, { playing: true, from: at });
  }

  function halt() {
    if (playing) clearTimeout(playing.timer);
    playing = null;
  }

  // While playing, changes are counted from the step before; a commit the
  // user stops at is shown like one they picked.
  function stop() {
    if (!playing) return;
    halt();
    want = null;
    if (at && base !== hist.before(at)) travel(at);
    else render();
  }
  document.addEventListener("visibilitychange", () => document.hidden && stop());

  // The moment shown, always in the same place: when, what, and what changed
  // since what.
  function momentView() {
    const c = at || want ? hist.commits[hist.indexOf(want ? want.id : at)] : null;
    momentEl.className = "moment" + (c ? " past" : "");
    mapHost.classList.toggle("past", !!at);
    const fx = !at && diff && !diff.first && diff.functions;
    const counts = at ? diff.stars : fx ? { added: fx.added.length, changed: fx.changed.length, removed: fx.removed.length } : null;
    const some = !!counts && counts.added + counts.changed + counts.removed > 0;
    const show = (on) => map.setOverlay((on && changedOverlay()) || overlayFor());
    const line = () => h("button", { class: "delta", title: "変わったところの一覧を開く", onclick: () => go(ui.panel === "changes" ? ui.tab : "changes"), onmouseenter: () => show(true), onmouseleave: () => show(false) }, h("span", { class: "since" }, sinceWord()), some ? delta(counts) : h("span", {}, "変化あり"));
    const note = (text, cls) => h("span", { class: "moment-note " + (cls || "") }, text);
    const error = at && !want ? hist.error(at) : "";
    const below = want ? note("読み込み中…", "wait") : error ? note(`この時点のコードは読み取れませんでした（${error}）`) : at && !base ? note("ここが始まりです") : at ? (some ? line() : note("星図に変わったところはありません")) : diff && !diff.first && diff.count ? line() : null;
    momentEl.replaceChildren(
      h("div", { class: "moment-when" }, h("span", { class: "when" }, c ? timeline.when(c) : [h("span", { class: "live" }), nowWord()]), c && !tour ? h("button", { class: "to-now", title: "今のコードに戻ります（Esc）", onclick: () => travel(null) }, "今に戻る") : null, below),
      c ? h("div", { class: "moment-what", title: c.subject }, c.subject) : h("div", { class: "moment-what tagline" }, "コードを、みせものに。"),
    );
  }

  const nowWord = () => (tour ? "サンプルの最新" : "今のコード");

  // syncTime redraws what says where the user is in time, and nothing else.
  function syncTime(history) {
    if (!timeline) return;
    const now = tour || !uncommitted ? "" : `未コミット ${fmt(uncommitted)} ファイル`;
    timeline.update({ hist, at, want: want && want.id, playing: !!playing, nowWord: nowWord(), now, graph: graph() }, history);
    momentView();
  }

  // ---- the tour ------------------------------------------------------------------
  //
  // A small Todo app growing in stages, observed by the real engine (the
  // extension runs it on media/tour.txt). The page shows the sample as it
  // shows any project (the map, its history, a comparison, an observer), and a
  // card says what to look at. Numbers and names in the card are read from what was
  // counted; a sentence that tells the sample's story is said only when the
  // count agrees with it. Leaving the tour brings back the user's project.

  let tour = null;
  let tourWanted = false; // asked for, waiting for the extension
  let tourError = "";
  let formNext = false; // the next project map is shown taking shape
  let tourTimers = [];

  const functionsOf = (m) => fmt(m.units.filter((u) => u.kind !== "file" && u.stmts.length).length);
  const tourRule = () => tour.finds[1].find((d) => d.type === "rule");
  const named = (list, name) => list.length === 1 && list[0] === name;
  // Which stage a file is opened from: the commit's, or the last one.
  const tourStage = (commit) => (commit ? hist.indexOf(commit) : tour.stages.length - 1);

  // at: the stage shown, as a commit of the sample's history (its last stage
  // is the present).
  const TOUR = [
    {
      at: 0,
      title: "コードが星図になる",
      text: () => [
        `AI に Todo アプリを作ってもらったところです。星の 1 つ 1 つが関数（ひとまとまりの処理）で、いまは ${functionsOf(tour.models[0])} 個。大きい星ほど、中身が多い関数です。`,
        "関数の名前を知らなくても大丈夫です。まずは形を眺めてみてください。",
      ],
    },
    {
      at: 0,
      play: true,
      spot: ".player",
      title: "育ってきた様子を眺める",
      text: () => [
        `機能を頼むたびに、星が生まれ、変わり、消えていきます（${functionsOf(tour.models[0])} 個から ${functionsOf(tour.models[tour.models.length - 1])} 個へ）。再生すると、増えた星に実線の輪、変わった星に点線の輪が付きます。`,
        "途中で止めることも、好きなところへ戻ることもできます。あなたのプロジェクトでは、Git のコミットを順にたどります。",
      ],
    },
    {
      at: 1,
      panel: () => {
        const r = tourRule();
        return r ? { tab: "finds", panel: "compare", pivot: r.pivot.id, column: r.with.id } : { panel: "finds" };
      },
      spot: ".side tr.site.odd .place",
      title: "いつもと違うところに気付く",
      text: () => {
        const r = tourRule();
        if (!r) return ["このコードでは、ほかと違う書き方は見つかりませんでした。"];
        const ex = r.exceptions.map((st) => M.unitLabel(tour.models[1].units[st.unit]));
        const out = [[code(M.featureLabel(r.pivot)), " のあとに ", code(M.featureLabel(r.with)), ` があるのは ${r.n} か所中 ${r.held} か所。ないのは ${ex.join("、")} だけです（黄色いところ）。`]];
        if (named(ex, "toggleTodo") && r.with.id === "call:saveTodos") out.push("チェックを付ける処理だけ、保存していませんでした。動作確認では見落としやすい違いも、数えると見えてきます。");
        out.push("Adhuc は数えるだけで、良し悪しは決めません。");
        return out;
      },
    },
    {
      at: null,
      panel: () => ({ tab: "observers", panel: "lens", lens: "saving" }),
      title: "見たいことは、観測として足せる",
      text: () => {
        const ob = tour.stages[4].report.observers.find((o) => o.id === "saving");
        const m = ob && ob.status === "ok" ? ob.observations.find((o) => o.kind === "metric") : null;
        return [
          `「保存している場所をいつでも見たい」と頼むと、AI が小さな観測プログラムを書き、「観測」に加わりました${m ? `（${m.value} ${m.unit}）` : ""}。その場所のある関数が、星図で光ります。`,
          "足した観測は残り、コードが変わるたびに数え直されます。足す前のコードもさかのぼって数えるので、下のグラフでこれまでの推移も分かります。",
        ];
      },
    },
    {
      at: null,
      final: true,
      title: "あなたのコードを眺める",
      text: () => ["準備ができました。まずは星図の下の「最初から再生」で、プロジェクトが育ってきた様子を眺めてみてください。", "この案内は、右上の「使い方」からまた見られます。"],
    },
  ];

  function requestTour() {
    if (tour || tourWanted) return;
    tourWanted = true;
    tourError = "";
    api.postMessage({ type: "tour" });
    render();
  }

  function startTour(data) {
    tourWanted = false;
    if (tour) return;
    if (data.error || !data.stages || data.stages.length < 5) {
      tourError = data.error || "サンプルを観測できませんでした";
      render();
      return;
    }
    halt();
    toPresent();
    const models = data.stages.map((s) => M.build(s.report));
    const finds = models.map((m) => M.discoveries(m, { limit: 24 }));
    const last = data.stages.length - 1;
    tour = {
      stages: data.stages,
      models,
      finds,
      step: -1,
      scrolled: -1,
      queue: [],
      real: { state, model, found, counting, diff, snap, baseline, hist, trend, watched, here: here(), tab: ui.tab, place: ui.place, stack, expanded: ui.expanded },
    };
    // The sample's present is its last stage; the ones before are its history.
    hist = P.fixed(
      data.stages.slice(0, last).map((s, i) => ({ id: "tour:" + i, time: 0, label: `依頼 ${i + 1}`, subject: s.request })),
      data.stages.map((s) => s.report),
    );
    trend = T.fixed(hist.commits, data.stages.map((s) => s.report));
    watched = null;
    state = { type: "state", running: false, generation: -1, report: data.stages[last].report, views: [], project: { permission: "allowed", trusted: true } };
    model = models[last];
    found = finds[last];
    counting = false;
    snap = baseline = diff = null;
    ui.place = 0.5;
    api.postMessage({ type: "tourShown" });
    ensureShell();
    showTip(null);
    map.reset();
    map.setModel(model, { place: ui.place });
    syncTime(true);
    showStep(0);
  }

  function showStep(k) {
    for (const t of tourTimers) clearTimeout(t);
    tourTimers = [];
    const s = TOUR[k];
    tour.step = k;
    ui.expanded = new Set();
    ui.all = false;
    watched = null;
    travel(s.at === null ? null : hist.commits[s.at].id);
    const p = s.panel ? s.panel() : { panel: "history" };
    ui.tab = p.tab || p.panel;
    go(p.panel, { lens: p.lens || null, pivot: p.pivot || null, column: p.column || null, unit: null, pair: null, match: null }, "root");
    if (s.play) tourTimers.push(setTimeout(play, 1200));
  }

  function endTour() {
    if (!tour) return;
    for (const t of tourTimers) clearTimeout(t);
    halt();
    toPresent();
    const r = tour.real;
    const queue = tour.queue;
    tour = null;
    ({ state, model, found, counting, diff, snap, baseline, hist, trend, watched, stack } = r);
    Object.assign(ui, r.here, { tab: r.tab, place: r.place, expanded: r.expanded, all: false });
    map.reset();
    // The user's own map takes shape in front of them.
    if (model) map.setModel(model, { place: ui.place, animate: true });
    else formNext = true;
    shownAt = Date.now();
    refreshChanges();
    replay(queue);
    persist();
    syncTime(true);
    render();
  }

  // The card sits at the top of the side panel, so the map stays in full view.
  function tourCard() {
    const k = tour.step;
    const s = TOUR[k];
    return h(
      "section",
      { class: "tour-card", "aria-live": "polite" },
      h("header", {}, h("span", { class: "tour-count" }, `使い方 ${k + 1} / ${TOUR.length}`), h("span", { class: "spacer" }), s.final ? null : h("button", { class: "link", title: "ツアーを終えて、自分のプロジェクトに戻ります（Esc）", onclick: endTour }, "スキップ")),
      h("h3", {}, s.title),
      h("div", { class: "tour-text" }, s.text().filter(Boolean).map((t) => h("p", {}, t))),
      h("div", { class: "tour-dots", "aria-hidden": "true" }, TOUR.map((_, i) => h("span", { class: i === k ? "on" : i < k ? "done" : "" }))),
      h(
        "div",
        { class: "actions" },
        k > 0 ? h("button", { class: "secondary", onclick: () => showStep(k - 1) }, "戻る") : null,
        s.final ? h("button", { onclick: endTour }, "自分のコードを見る") : h("button", { onclick: () => showStep(k + 1) }, "次へ"),
      ),
    );
  }

  // What the step is about glows, and is scrolled into view once.
  function renderTour() {
    for (const el of document.querySelectorAll(".tour-spot")) el.classList.remove("tour-spot");
    const s = tour && TOUR[tour.step];
    const spot = s && s.spot && document.querySelector(s.spot);
    if (!spot) return;
    spot.classList.add("tour-spot");
    if (tour.scrolled !== tour.step && spot.closest(".side")) {
      const table = spot.closest("table");
      if (table) table.scrollIntoView({ block: "start" });
      spot.scrollIntoView({ block: "nearest" });
    }
    tour.scrolled = tour.step;
  }

  // ---- page ---------------------------------------------------------------------

  // The page's frame is made once. What the user may be pressing while the
  // map plays (the player, the list of commits) is never replaced.
  function ensureShell() {
    if (!shell) {
      mapHost = h("div", { class: "map-holder" });
      const canvas = h("canvas", { class: "map", tabindex: "0", "aria-label": "コードの星図" });
      tip = h("div", { class: "tip" });
      legendEl = h("div", { class: "legend" });
      momentEl = h("div", { class: "moment" });
      mapHost.append(canvas, legendEl, tip);
      timeline = window.AdhucTimeline.create(h, { pick: (id) => travel(id), play, step, open: () => watched && go("lens", { lens: watched.id }), close: unwatch });
      const aside = h("div", { class: "top-aside" }), header = h("header", { class: "top" }, momentEl, aside), banner = h("div", {}), card = h("div", {}), tabs = h("nav", { class: "tabs", role: "tablist" }), body = h("div", { class: "side-body" });
      const main = h("main", { class: "home" }, h("section", { class: "map-area" }, mapHost, timeline.player), h("aside", { class: "side" }, card, tabs, body));
      shell = { header, aside, banner, card, tabs, body, main };
      map = window.AdhucMap.createMap(canvas, {
        hover: showTip,
        select: (u, gone) => {
          showTip(null);
          if (u && gone) openFile(u.path, u.kind === "file" ? undefined : u.line, base);
          else if (u) go("unit", { unit: u.id });
          else if (ui.panel === "unit") back();
        },
        open: (u, gone) => gone || openFile(u.path, u.kind === "file" ? undefined : u.line),
        moved: (away) => {
          if (away) legendEl.dataset.moved = "1";
          else delete legendEl.dataset.moved;
          renderLegend();
        },
      });
    }
    map.setDust(ui.dust);
    if (!shell.main.isConnected) app.replaceChildren(shell.header, shell.banner, shell.main);
  }

  function render() {
    if (!state) return;
    const report = state.report;
    const aside = [
      h("span", { class: "meta running" }, state.running && !tour ? "読み直しています…" : ""),
      tour ? "" : h("button", { class: "secondary", title: "小さな Todo アプリが育つ様子で、Adhuc の見方を紹介します（1 分ほど）", disabled: tourWanted, onclick: requestTour }, tourWanted ? "準備中…" : "使い方"),
    ];
    const error = state.error ? h("pre", { class: "error banner" }, state.error) : tourError ? h("pre", { class: "error banner" }, `使い方を準備できませんでした：${tourError}`) : "";
    if (!report) {
      app.replaceChildren(h("header", { class: "top" }, h("div", { class: "brand" }, h("h1", {}, "Adhuc"), h("span", { class: "tagline" }, "コードを、みせものに。")), h("div", { class: "top-aside" }, aside)), error, h("p", { class: "empty" }, state.running ? "コードを読んでいます…" : "まだコードを読んでいません"));
      return;
    }
    if (ui.panel === "lens" && !observerOf(ui.lens)) ui.panel = ui.tab;
    if (ui.panel === "project" && !(today().pending || []).length) ui.panel = ui.tab;
    if (ui.panel === "unit" && !unitOf(ui.unit) && !at) ui.panel = ui.tab;

    ensureShell();
    if (shell.body.dataset.key) scrolls.set(shell.body.dataset.key, shell.body.scrollTop);
    shell.aside.replaceChildren(...aside);
    shell.banner.replaceChildren(error);
    shell.card.replaceChildren(tour ? tourCard() : "");
    const counts = { finds: found.length, observers: today().observers.length };
    shell.tabs.replaceChildren(
      ...TABS.map(([id, name]) =>
        h(
          "button",
          { class: "tab" + (ui.tab === id ? " on" : ""), role: "tab", "aria-selected": ui.tab === id ? "true" : "false", onclick: () => go(id, null, "root") },
          name,
          counts[id] ? h("span", { class: "tab-count" }, fmt(counts[id])) : null,
          id === "observers" && (today().pending || []).length ? h("span", { class: "tab-dot", title: "許可を待っている観測があります" }) : null,
        ),
      ),
    );

    const key = keyOf(here());
    shell.body.dataset.key = key;
    shell.body.classList.toggle("is-history", ui.panel === "history");
    if (ui.panel === "finds") count();
    if (ui.panel !== "history") {
      shell.body.replaceChildren(sideView(report));
      shell.body.scrollTop = scrolls.get(key) || 0;
    } else if (shell.body.firstChild !== timeline.list) {
      shell.body.replaceChildren(timeline.list);
      timeline.attached();
    }
    renderLegend();
    map.resize();
    map.setOverlay(overlayFor());
    map.setMarks(marksFor());
    map.select(ui.panel === "unit" && unitOf(ui.unit) ? unitOf(ui.unit).index : null);
    syncTime();
    renderTour();
  }

  function sideView(report) {
    switch (ui.panel) {
      case "lens":
        return lensView(lensAt(observerOf(ui.lens)));
      case "compare":
        return compareView();
      case "unit":
        return unitOf(ui.unit) ? unitView(unitOf(ui.unit)) : h("article", { class: "details" }, backButton(), h("header", {}, h("h2", {}, nameOfId(ui.unit).name)), h("p", { class: "empty" }, "この時点のコードにはありません。前後のコミットに移ると、現れることがあります。"));
      case "pair":
        return pairView();
      case "match":
        return matchView();
      case "project":
        return projectView(today());
      case "changes":
        return changesView();
      case "observers":
        return observersView(today());
      default:
        return findsView();
    }
  }

  function scopeText(report) {
    return report.scope.mode === "git"
      ? "git が管理するファイル（追跡中、または未追跡で .gitignore の対象外）だけを見ています"
      : `git リポジトリではないため、隠しファイル・node_modules を除くファイルを見ています${report.scope.truncated ? "（ファイル数の上限で打ち切り）" : ""}`;
  }

  // ---- what the user looked at -----------------------------------------------------

  function refreshChanges() {
    if (present || !model || counting || !state || !state.report) return;
    snap = M.snapshot(model, state.report, { found, views: state.views, at: Date.now() });
    diff = baseline === undefined ? null : M.changes(baseline, snap);
  }

  // A report counts as looked at when the user does something in the panel
  // while it is shown. A long pause before that starts a new visit: the
  // extension then compares with what was seen before the pause.
  function touched() {
    if (tour) return;
    const now = Date.now();
    // Looking at the past is not looking at the present, nor being away.
    if (present) return void (lastTouch = now);
    if (lastTouch && now - lastTouch > VISIT_GAP_MS) vscode.postMessage({ type: "visit" });
    lastTouch = now;
    if (snap && state && state.generation !== seenGeneration && now - shownAt >= DWELL_MS) {
      seenGeneration = state.generation;
      vscode.postMessage({ type: "seen", snapshot: Object.assign({}, snap, { at: now }) });
    }
  }
  for (const type of ["pointerdown", "keydown", "wheel"]) window.addEventListener(type, touched, { passive: true, capture: true });
  let moved = 0;
  window.addEventListener("mousemove", () => (Date.now() - moved > 3000 ? ((moved = Date.now()), touched()) : null), { passive: true });

  // Left / right move through time, the space bar plays and stops, and Escape
  // goes back: out of what is open first, then to the present.
  window.addEventListener("keydown", (ev) => {
    if (!state || !state.report || !shell || ev.ctrlKey || ev.metaKey || ev.altKey || ev.target.closest("input, textarea")) return;
    if (ev.key === "Escape") {
      if (ui.legend) (ui.legend = false), renderLegend();
      else if (tour) endTour();
      else if (!isTab(ui.panel)) back();
      else if (at || want) travel(null);
      else return;
    } else if (ev.key === "ArrowLeft") step(-1);
    else if (ev.key === "ArrowRight") step(1);
    else if (ev.key === " " && !ev.target.closest("button, summary")) play();
    else return;
    ev.preventDefault();
  });

  window.addEventListener("message", (ev) => receive(ev.data));

  // Counting discoveries is the slow part on large projects: the map is drawn
  // first, and the list follows on the next turn. In the past they are counted
  // when they are looked at. (The user may go elsewhere in time, or into the
  // tour, meanwhile: the count then waits with the present until they return.)
  const counted = new WeakSet(); // models counted, or being counted
  function count() {
    if (!model || counted.has(model) || (at ? ui.panel !== "finds" || playing : tour)) return;
    const mine = model;
    counted.add(mine);
    counting = true;
    setTimeout(() => {
      const away = [present, tour && tour.real].find((x) => x && x.model === mine);
      if (!away && model !== mine) return;
      let list = [];
      try {
        list = M.discoveries(mine, { limit: 24 });
      } catch (e) {
        console.error("Adhuc: counting discoveries failed", e);
      }
      if (away) return Object.assign(away, { found: list, counting: false });
      found = list;
      counting = false;
      refreshChanges();
      render();
    }, 30);
  }

  // What the extension says about the project's history. It is the project's
  // also while the tour shows its sample.
  function receiveTime(msg) {
    const own = tour ? tour.real.hist : hist;
    if (msg.type === "observed") {
      const ids = (tour ? tour.real.trend : trend).receive(msg);
      if (tour) return;
      if (!at || !ids.includes(at)) return syncTime();
      hear();
      return render();
    }
    if (msg.type === "worktree") uncommitted = msg.uncommitted;
    if (msg.type === "history") own.list(msg.history);
    if (msg.type === "scales") own.addScales(msg.scales, msg.done, msg.lines);
    if (msg.type === "past") own.receive(msg);
    if (tour) return;
    // The history was rewritten under the user.
    if (msg.type === "history" && ((at && hist.indexOf(at) < 0) || (want && hist.indexOf(want.id) < 0))) travel(null);
    if (msg.type === "history") syncWatch();
    if (msg.type !== "past") return syncTime(msg.type !== "worktree");
    if (want && (msg.done || [want.id, want.from].every((x) => x === null || hist.ready(x)))) travel(want.id, { from: want.from, playing: !!playing });
  }

  function receive(msg) {
    if (msg.type === "startTour") return requestTour();
    if (msg.type === "tourData") return startTour(msg);
    if (msg.type === "settings") return setDust(!!msg.dust);
    if (["history", "scales", "worktree", "past", "observed"].includes(msg.type)) return receiveTime(msg);
    if (tour && (msg.type === "state" || msg.type === "baseline" || msg.type === "show")) {
      tour.queue.push(msg);
      return;
    }
    if (present && msg.type === "show") travel(null);
    if (present && (msg.type === "state" || msg.type === "baseline")) {
      present.queue.push(msg);
      return;
    }
    if (msg.type === "show") {
      ui.tab = "observers";
      go(msg.panel || "project", null, "root");
      return;
    }
    if (msg.type === "baseline") {
      baseline = msg.baseline || null;
      refreshChanges();
      render();
      return;
    }
    if (msg.type !== "state") return;
    if (msg.same) msg.report = state && state.report; // only the rest changed
    const fresh = msg.report && (!model || msg.generation !== lastGeneration);
    const viewsChanged = state && JSON.stringify(state.views) !== JSON.stringify(msg.views);
    lastGeneration = msg.generation;
    state = msg;
    if (fresh) {
      model = M.build(msg.report);
      shownAt = Date.now();
      ensureShell();
      map.setModel(model, { place: ui.place, animate: formNext });
      formNext = false;
      if (ui.panel === "lens" && observerOf(ui.lens)) watch(ui.lens);
      else syncWatch();
      count();
    } else if (viewsChanged) refreshChanges();
    render();
  }
  api.postMessage({ type: "ready" });
})();
