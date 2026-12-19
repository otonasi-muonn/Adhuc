// The Adhuc home: the star map in the middle, an overview (what changed since
// the user last looked, what stands out) or the details of what they picked at
// the side, and a shelf of saved views and observers below.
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
      if (!tour) return api.postMessage(msg);
      if (msg.type === "openFile" || msg.type === "openObserver") api.postMessage({ type: "openTourFile", stage: TOUR[tour.step].stage, path: msg.path, line: msg.line });
      else if (["refresh", "newObserver", "tour", "tourShown"].includes(msg.type)) api.postMessage(msg);
    },
  };
  const M = window.AdhucModel;
  const app = document.getElementById("app");
  const saved = api.getState() || {};

  const ui = {
    panel: saved.panel || "home", // home | changes | lens | compare | unit | pair | match | project
    lens: saved.lens || null, // observer id
    pivot: saved.pivot || null, // feature id being compared
    column: saved.column || null, // feature id the comparison is read by
    unit: saved.unit || null, // selected unit id
    pair: saved.pair || null, // [unit id, unit id]
    match: saved.match || null, // id of a name match
    place: saved.place === undefined ? 0.5 : saved.place,
    legend: saved.legend, // the map's key is open (undefined: open until first closed)
    all: false,
    expanded: new Set(),
  };
  // Where the user came from, for "back", and where each screen was scrolled
  // to: picking something never throws away the place they were reading.
  let stack = Array.isArray(saved.stack) ? saved.stack : [];
  const scrolls = new Map();
  let shelfScroll = 0;

  let state = null;
  let lastGeneration = 0;
  let model = null;
  let found = []; // discoveries
  let counting = false; // discoveries are being counted for the current model
  let map = null;
  let mapHost = null;
  let tip = null;
  let legendEl = null;
  let captionEl = null;

  // What the user last looked at (from the extension) and what changed since.
  let baseline; // undefined until the extension says; null when nothing was seen yet
  let snap = null;
  let diff = null;
  let shownAt = 0;
  let seenGeneration = -1;
  let lastTouch = 0;
  const VISIT_GAP_MS = 10 * 60 * 1000; // a pause this long starts a new visit
  const DWELL_MS = 1500; // a report counts as seen once shown this long and touched

  const persist = () => !tour && api.setState({ panel: ui.panel, lens: ui.lens, pivot: ui.pivot, column: ui.column, unit: ui.unit, pair: ui.pair, match: ui.match, place: ui.place, legend: ui.legend, stack });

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
  const PLACE_CAPTION = [
    [0.35, "同じフォルダー・ファイルの関数が近くに集まっています"],
    [0.65, "書かれた場所と書き方の近さを合わせて並べています"],
    [1.01, "書き方の近い関数が、フォルダーを越えて近づいています（線で結んだ組）"],
  ];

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
  const openFile = (path, line) => vscode.postMessage({ type: "openFile", path, line });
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
  const keyOf = (p) => [p.panel, p.lens, p.pivot, p.unit, (p.pair || []).join(), p.match].join("|");
  const FRAMED = new Set(["compare", "pair", "match", "changes"]);

  // go opens a screen. "push" remembers where the user was (back returns
  // there), "root" starts over from the shelf or the overview.
  function go(panel, patch, how) {
    how = how || "push";
    const before = here();
    const next = Object.assign({}, before, patch || {}, { panel });
    if (panel === "home" || how === "root") stack = [];
    else if (how === "push" && keyOf(next) !== keyOf(before)) stack = [...stack, before].slice(-30);
    const ovBefore = overlayFor();
    Object.assign(ui, patch || {}, { panel });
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
    if (!prev) go("home", null, "root");
    else go(prev.panel, prev, "back");
  }

  function titleOf(p) {
    if (p.panel === "lens") {
      const ob = state && state.report && state.report.observers.find((o) => o.id === p.lens);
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
    return { home: "概要", changes: "前回からの変化", pair: "似た関数", match: "片方にしかない名前", project: "このプロジェクトの観測" }[p.panel] || "概要";
  }

  function backButton() {
    const prev = stack[stack.length - 1];
    return h("button", { class: "link back", onclick: back }, `← ${short(prev ? titleOf(prev) : "概要", 16)}に戻る`);
  }

  // ---- lenses: one observer seen through its shapes ---------------------------

  function headline(ob) {
    if (ob.held) return { text: STATUS.held };
    if (ob.status === "error") return { text: STATUS.error };
    if (ob.status === "skipped") return { text: STATUS.skipped };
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
    if (tour && TOUR[tour.step].overlay && ui.panel === "home") return TOUR[tour.step].overlay();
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
    if (ui.panel === "changes" && diff && diff.functions) {
      const units = new Map();
      for (const f of [...diff.functions.added, ...diff.functions.changed]) {
        const u = unitOf(f.id);
        if (u) units.set(u.index, { w: 0.8, odd: true });
      }
      return { kind: "changes", units };
    }
    return null;
  }

  // Stars that changed since the user last looked carry a quiet ring on the
  // overview: new ones a full ring, changed ones a dashed one.
  function marksFor() {
    const marks = new Map();
    if (!diff || !diff.functions || (ui.panel !== "home" && ui.panel !== "changes")) return marks;
    for (const f of diff.functions.added) if (unitOf(f.id)) marks.set(unitOf(f.id).index, "new");
    for (const f of diff.functions.changed) if (unitOf(f.id)) marks.set(unitOf(f.id).index, "changed");
    return marks;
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

  // ---- the overview ------------------------------------------------------------

  // Kinds of discoveries, each under its heading; the kind with the strongest
  // discovery comes first (found is ordered by score).
  const KINDS = [
    { type: "rule", title: "一部だけ違う書き方", card: (d) => ruleCard(d) },
    { type: "similar", title: "書き方が似ている関数", card: (d) => similarCard(d) },
    { type: "match", title: "片方にしかない名前", card: (d) => matchCard(d) },
  ];

  function homeView(report) {
    const noStructure = !model || !model.stmts.length;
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
      h("header", {}, h("h2", {}, "概要")),
      changesSummary(),
      h("h3", { class: "section" }, "気になるところ"),
      h("p", { class: "desc" }, "コードから数えた事実です。違いが問題とは限りません。気になったら開いて確かめてください。"),
      kinds.map((k) => [h("h4", { class: "sub" }, k.title), h("ul", { class: "finds" }, shown(k).map(k.card)), more("finds:" + k.type, k.list.length, FEW)]),
      counting ? h("p", { class: "empty" }, "数えています…") : null,
      !counting && !found.length && !noStructure ? h("p", { class: "empty" }, "一部だけ違う書き方や、書き方が似ている関数は見つかりませんでした。") : null,
      noStructure ? h("p", { class: "empty" }, "TypeScript / JavaScript のファイルがないため、関数単位では見ていません。観測の結果はファイル単位で星図に表示されます。") : null,
      h("p", { class: "invite" }, "見たいことが見当たらないときは、観測を足せます。", h("button", { class: "secondary", onclick: () => vscode.postMessage({ type: "newObserver" }) }, "観測を足す")),
      scale(report),
    );
  }

  function scale(report) {
    const syn = report.syntax;
    const fns = model ? model.units.filter((u) => u.kind !== "file").length : 0;
    const parts = [`${fmt(report.fileCount)} ファイル`];
    if (syn && syn.status === "ok") parts.push(`関数 ${fmt(fns)} 個`, `文 ${fmt(syn.statements)} 個`);
    const notes = [];
    if (syn && syn.status !== "ok") notes.push(`構文を読めませんでした：${syn.error || ""}（観測の結果はファイル単位で表示しています）`);
    if (syn && syn.skipped && syn.skipped.length) notes.push(`構造を読まなかったファイル ${syn.skipped.length} 個`);
    const errors = syn && syn.status === "ok" ? syn.files.filter((f) => f.errors).length : 0;
    if (errors) notes.push(`構文エラーのあるファイル ${errors} 個`);
    const stats = map ? map.stats() : null;
    if (stats && stats.hidden) notes.push(`小さい関数 ${fmt(stats.hidden)} 個は星図で省略`);
    const title = [scopeText(report), ...(syn && syn.skipped ? syn.skipped.slice(0, 30).map((s) => `${s.path}: ${s.reason}`) : [])].join("\n");
    return h("p", { class: "facts", title }, `対象：${parts.join(" · ")}`, notes.length ? h("br") : null, notes.join(" · "));
  }

  // ---- what changed since the user last looked ------------------------------------

  // The overview shows a few lines; the full list is a screen of its own.
  function changeLines(limit) {
    const lines = [];
    if (!diff) return lines;
    const fx = diff.functions;
    if (fx && (fx.added.length || fx.removed.length || fx.changed.length)) {
      const parts = [fx.added.length ? `追加 ${fx.added.length}` : "", fx.changed.length ? `変更 ${fx.changed.length}` : "", fx.removed.length ? `削除 ${fx.removed.length}` : ""].filter(Boolean);
      lines.push({ text: `関数：${parts.join(" · ")}`, go: () => go("changes") });
    }
    const fl = diff.files;
    if (fl && (fl.added.length || fl.removed.length)) lines.push({ text: `ファイル：${[fl.added.length ? `追加 ${fl.added.length}` : "", fl.removed.length ? `削除 ${fl.removed.length}` : ""].filter(Boolean).join(" · ")}`, go: () => go("changes") });
    for (const o of diff.observers) lines.push({ text: observerChange(o), go: () => (state.report.observers.some((x) => x.id === o.id) ? go("lens", { lens: o.id }) : (state.report.pending || []).some((x) => x.id === o.id) ? go("project") : go("changes")) });
    for (const v of diff.views) lines.push({ text: viewChange(v), go: () => go("compare", { pivot: v.compare, column: null }) });
    if (diff.finds.length) lines.push({ text: `新しく見つかった気になるところ：${diff.finds.length} 件`, go: null });
    return limit ? lines.slice(0, limit) : lines;
  }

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

  function changesSummary() {
    const head = (extra) => h("h3", { class: "section" }, "前回から", extra);
    if (baseline === undefined || !snap) return null;
    if (!diff || diff.first) return h("section", { class: "changes" }, head(), h("p", { class: "empty" }, "今回見た状態が基準になります。次に開いたとき、ここからの変化がまとまります。"));
    const lines = changeLines();
    const sinceText = h("span", { class: "meta" }, " " + sinceLabel());
    if (!lines.length) return h("section", { class: "changes" }, head(sinceText), structureNote(), h("p", { class: "empty" }, "前回確認したときから、変化はありません。"));
    const shown = lines.slice(0, 5);
    return h(
      "section",
      { class: "changes" },
      head(sinceText),
      structureNote(),
      h("ul", { class: "change-list" }, shown.map((l) => h("li", {}, l.go ? h("button", { class: "link", onclick: l.go }, l.text) : l.text))),
      h(
        "div",
        { class: "actions" },
        h("button", { class: "secondary", onclick: () => go("changes") }, "内訳を見る"),
        tour ? null : h("button", { class: "secondary", title: "今の状態を基準にし直し、これからの変化だけを表示します", onclick: markSeen }, "確認済みにする"),
      ),
    );
  }

  function changesView() {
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
      h("p", { class: "desc" }, "前回 Adhuc で確認した状態と、今のコードを比べています。星図では、追加された関数を実線、変更された関数を点線の輪で示しています。"),
      structureNote(),
      fx ? section("追加された関数", fx.added, (f) => unitLink(f.id, `${f.to} 文`)) : null,
      fx ? section("変更された関数", fx.changed, (f) => unitLink(f.id, f.from === f.to ? "書き方が変更" : `${f.from} → ${f.to} 文`)) : null,
      fx ? section("削除された関数", fx.removed, (f) => unitLink(f.id, `${f.from} 文`)) : null,
      diff.files ? section("追加されたファイル", diff.files.added, (p) => h("li", { class: "item" }, h("button", { class: "link item-label", onclick: () => openFile(p) }, p))) : null,
      diff.files ? section("削除されたファイル", diff.files.removed, (p) => h("li", { class: "item" }, h("span", { class: "item-label" }, p))) : null,
      items.length ? [h("h4", { class: "sub" }, "観測"), h("ul", { class: "finds plain" }, items)] : null,
      diff.views.length ? [h("h4", { class: "sub" }, "保存した見方"), h("ul", { class: "change-list" }, diff.views.map((v) => h("li", {}, h("button", { class: "link", onclick: () => go("compare", { pivot: v.compare, column: null }) }, viewChange(v)))))] : null,
      diff.finds.length ? h("p", { class: "note" }, `新しく見つかった気になるところ ${diff.finds.length} 件には、概要で「新しい」の印が付いています。`) : null,
      !diff.count ? h("p", { class: "empty" }, "前回確認したときから、変化はありません。") : null,
      diff.count && !tour ? h("div", { class: "actions" }, h("button", { title: "今の状態を基準にし直し、これからの変化だけを表示します", onclick: markSeen }, "確認済みにする")) : null,
    );
  }

  function sinceLabel() {
    if (!tour) return `前回確認（${since(diff.since)}）との比較`;
    const s = TOUR[tour.step];
    return s.since === s.stage - 1 ? "ひとつ前の段階との比較" : "最初の Todo アプリとの比較";
  }

  function markSeen() {
    if (snap) vscode.postMessage({ type: "seen", snapshot: Object.assign({}, snap, { at: Date.now() }) });
    seenGeneration = state.generation;
    vscode.postMessage({ type: "markSeen" });
  }

  // ---- what stands out ---------------------------------------------------------------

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
    const title = d.columns.length === 2 ? `「${d.columns[0].title}」と「${d.columns[1].title}」で、片方にしかない名前が ${d.missing.length} 個あります` : `${d.columns.map((c) => `「${c.title}」`).join("")}で、揃っていない名前が ${d.missing.length} 個あります`;
    return card(
      d,
      () => go("match", { match: d.id }),
      title,
      [
        `共通 ${d.shared} 個`,
        only.filter((o) => o.keys.length && o.keys.length < d.rows.length).map((o) => [h("br"), `${o.c.title}だけ ${o.keys.length} 個：`, o.keys.slice(0, 5).join("、"), o.keys.length > 5 ? " ほか" : ""]),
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
      h("header", {}, h("h2", {}, "片方にしかない名前"), h("span", { class: "meta" }, `${d.rows.length} 個の名前`)),
      h("p", { class: "lead" }, `${d.columns.map((c) => `「${c.title}」`).join("と")}が出した名前を並べました。共通 ${d.shared} 個、片方にしかないもの ${d.missing.length} 個。`),
      h("p", { class: "desc" }, "各観測はそれぞれ独立して動いており、同じ名前が出たものを Adhuc が並べています。片方にしかないのは事実で、問題とは限りません。"),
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
    if (!c) return h("article", { class: "details" }, backButton(), h("p", { class: "empty" }, "これは、今のコードには見当たりません。コードや観測が変わった可能性があります。"), h("div", { class: "actions" }, saveButton(kept)));
    const n = c.sites.length;
    const col = c.columns.findIndex((x) => x.feature.id === ui.column);
    const cols = c.columns.slice(0, ui.all ? 40 : 12);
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
            cols.map((x, i) => h("td", { class: "cell " + (s.cells[i] || "none") + (i === col ? " on" : "") }, s.cells[i] === "direct" ? "●" : s.cells[i] === "deep" ? "○" : "·")),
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
            h("p", { class: "desc" }, `1 行が 1 か所です。列は、その行と、同じ { } の中でそのあと（次の ${M.featureLabel(c.pivot)} まで）に出てくるもの。● そのまま、○ if や for の中、· なし。左の印が同じ行は同じ形です。黄色は、いちばん多い形と違う場所です（列を選ぶと、その列で多い側と違う場所）。列の名前を押すと、その列に注目します。`),
            h("div", { class: "table-wrap" }, h("table", { class: "matrix" }, h("thead", {}, head), h("tbody", {}, rows))),
            c.sites.length > LIMIT ? more("compare:" + ui.pivot, c.sites.length, LIMIT) : null,
            c.columns.length > cols.length || ui.all ? h("button", { class: "more", onclick: () => ((ui.all = !ui.all), render()) }, ui.all ? "よく現れる要素だけにする" : `ほかの要素も表示（全 ${c.columns.length} 列）`) : null,
          )
        : h("p", { class: "empty" }, "文の中に現れる場所がありません。"),
    );
  }

  function saveButton(kept) {
    if (!ui.pivot || tour) return null;
    const f = model && model.features.get(ui.pivot);
    const v = (state.views || []).find((x) => x.compare === ui.pivot);
    return kept
      ? h("button", { class: "secondary", title: "保存済みです。棚から外します（.adhuc/views.json から消します）", onclick: () => vscode.postMessage({ type: "removeView", compare: ui.pivot }) }, "棚から外す")
      : h("button", { title: "棚に残し、コードが変わるたびに数え直します（.adhuc/views.json に保存）", onclick: () => vscode.postMessage({ type: "saveView", compare: ui.pivot, title: f ? M.featureLabel(f) : v ? v.title : ui.pivot }) }, "棚に保存");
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
    if (diff.functions.added.some((f) => f.id === u.id)) return "前回から：新しく追加";
    const c = diff.functions.changed.find((f) => f.id === u.id);
    return c ? `前回から：変更（${c.from === c.to ? "書き方" : `${c.from} → ${c.to} 文`}）` : null;
  }

  function unitView(u) {
    const feats = [...u.feats.keys()].map((id) => model.features.get(id));
    const said = feats.filter((f) => f.family === "observer");
    const own = feats.filter((f) => f.family !== "observer").sort((a, b) => a.sites.length - b.sites.length || (a.id < b.id ? -1 : 1));
    const near = mapNeighbours(u);
    const lines = u.kind === "file" ? null : u.end - u.line + 1;
    const ch = unitChange(u);
    return h(
      "article",
      { class: "details" },
      backButton(),
      h("header", {}, h("h2", {}, M.unitLabel(u)), h("span", { class: "badge" }, KIND[u.kind] || u.kind), h("span", { class: "spacer" }), h("button", { class: "secondary", onclick: () => openFile(u.path, u.kind === "file" ? undefined : u.line) }, "コードを開く")),
      h("p", { class: "desc" }, `${u.path}${u.kind === "file" ? "" : `:${u.line}`}`),
      ch ? h("p", { class: "note fresh" }, ch) : null,
      h(
        "div",
        { class: "metrics" },
        lines ? metricView({ label: "行", value: lines }) : null,
        metricView({ label: u.kind === "file" ? "最上位の文" : "文", value: u.stmts.length }),
        u.stmts.length ? metricView({ label: "入れ子の深さ", value: u.depth }) : null,
        u.stmts.length ? metricView({ label: "分岐・繰り返し", value: u.branches }) : null,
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
    if (!a || !b) return h("article", { class: "details" }, backButton(), h("p", { class: "empty" }, "この関数は、今のコードには見当たりません。"));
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

  function metricView(o, delta) {
    return h("div", { class: "metric" }, h("div", { class: "metric-label" }, o.label || ""), h("div", { class: "metric-value" }, fmt(o.value), o.unit ? h("span", { class: "unit" }, o.unit) : null, delta ? h("span", { class: "delta", title: "前回から" }, signed(delta)) : null));
  }

  function itemsView(ob, o, key, li) {
    const valued = o.items.some((it) => typeof it.value === "number");
    const max = valued ? Math.max(0, ...o.items.map((i) => i.value)) || 1 : 1;
    const fid = `o:${ob.id}/${o.label || li}`;
    const keyed = o.items.some((it) => it.key);
    const change = diff && diff.observers.find((x) => x.id === ob.id && x.kind === "value");
    const fresh = new Set(((change && change.lists.find((l) => l.label === (o.label || String(li)))) || {}).added || []);
    const rows = visible(key, o.items, 12).map((it) => {
      const place = model && it.path && it.line ? M.locate(model, it.path, it.line) : null;
      const u = place && model.units[place.unit];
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
    const pivotable = model && model.features.has(fid) && model.features.get(fid).sites.some((s) => s.stmt >= 0);
    return h(
      "section",
      { class: "list" },
      h(
        "header",
        {},
        h("h3", {}, o.label || "項目"),
        h("span", { class: "meta" }, `${o.items.length.toLocaleString()} 件${valued && o.unit ? ` · 数値の単位：${o.unit}` : ""}`),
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
    if (ob.held) body.push(h("p", { class: "note" }, "前回、時間またはメモリの上限を超えたため自動実行を止めています。観測プログラムを直すか、「再観測」でもう一度試せます。"));
    if (ob.status === "error") body.push(h("p", { class: "note" }, "観測の実行中にエラーが起きました。"), h("pre", { class: "error" }, ob.error));
    if (ob.status === "skipped") body.push(h("p", { class: "skipped" }, `このプロジェクトには対象がないため、対象外です（理由：${ob.reason}）。`));
    if (ob.status === "ok") {
      const metrics = ob.observations.filter((o) => o.kind === "metric").map((o) => metricView(o, change && change.metric && o === ob.observations.find((x) => x.kind === "metric") ? change.metric.to - change.metric.from : null));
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
    const facts = [cov ? `一覧で確認したファイル ${cov.listed.toLocaleString()} · 中身まで読んだファイル ${cov.read.toLocaleString()}` : null, `${ob.durationMs} ms`, ob.peakMemoryMB ? `${ob.peakMemoryMB} MB` : null].filter(Boolean);
    return h(
      "article",
      { class: "details" },
      backButton(),
      h("header", {}, h("h2", {}, ob.title), h("span", { class: `badge ${ob.source}` }, SOURCE[ob.source] || ob.source)),
      lead ? h("p", { class: "desc" }, lead) : null,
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

  // ---- shelf ------------------------------------------------------------------

  function order(observers) {
    const rank = { builtin: 0, user: 1, project: 2 };
    return [...observers].sort((a, b) => rank[a.source] - rank[b.source] || a.title.localeCompare(b.title));
  }

  function shelf(report) {
    const groups = [];
    const changes = diff && !diff.first ? diff.count : 0;
    groups.push([
      h(
        "button",
        { class: "tile home" + (ui.panel === "home" || ui.panel === "changes" ? " on" : ""), title: "前回からの変化と、気になるところの一覧", onclick: () => go("home", null, "root") },
        h("span", { class: "tile-title" }, "概要"),
        h("span", { class: "tile-value" }, fmt(found.length), h("span", { class: "unit" }, "件"), h("span", { class: "tile-state" }, " 気になる")),
        changes ? h("span", { class: "tile-delta", title: `前回から ${changes} 件の変化` }, "変化あり") : null,
      ),
    ]);
    const views = (state.views || []).map((v) => {
      const f = model && model.features.get(v.compare);
      const c = f ? compareOf(v.compare, false) : null;
      const ch = diff && diff.views.find((x) => x.compare === v.compare);
      return h(
        "button",
        { class: "tile view" + (ui.panel === "compare" && ui.pivot === v.compare ? " on" : ""), title: `保存した見方：${v.title}（クリックで比較を開く）`, onclick: () => go("compare", { pivot: v.compare, column: null }, "root") },
        h("span", { class: "tile-title" }, h("span", { class: "tile-kind" }, "見方"), v.title),
        c ? h("span", { class: "tile-value" }, fmt(c.sites.length), h("span", { class: "unit" }, "か所"), h("span", { class: "tile-state" }, `・形 ${c.groups.length} 通り`)) : h("span", { class: "tile-value" }, h("span", { class: "tile-state" }, "見当たらない")),
        ch && ch.to.n !== ch.from.n ? h("span", { class: "tile-delta", title: "前回から" }, signed(ch.to.n - ch.from.n)) : ch ? h("span", { class: "tile-delta", title: "前回から" }, "形が変化") : null,
      );
    });
    if (views.length) groups.push(views);
    const obs = order(report.observers).map((ob) => {
      const hl = headline(ob);
      const d = headlineChange(ob);
      const st = diff && diff.observers.find((x) => x.id === ob.id && x.kind !== "value");
      const cls = ["tile", ob.status, ob.held ? "held" : "", ui.panel === "lens" && ob.id === ui.lens ? "on" : "", st && st.kind === "new" ? "new" : ""].join(" ");
      return h(
        "button",
        { class: cls, title: ob.description || ob.title, onclick: () => go("lens", { lens: ob.id }, "root") },
        h("span", { class: "tile-title" }, ob.title),
        h("span", { class: "tile-value" }, hl.text !== undefined ? h("span", { class: "tile-state" }, hl.text) : [fmt(hl.value), hl.unit ? h("span", { class: "unit" }, hl.unit) : null]),
        d ? h("span", { class: "tile-delta", title: "前回から" }, signed(d)) : st && st.kind === "new" ? h("span", { class: "tile-delta" }, "新しい") : null,
      );
    });
    const n = (report.pending || []).length;
    if (n) {
      const trusted = !state.project || state.project.trusted;
      obs.push(
        h(
          "button",
          { class: `tile pending ${ui.panel === "project" ? "on" : ""}`, title: "このリポジトリに含まれる観測です。クリックして確認・許可できます", onclick: () => go("project", null, "root") },
          h("span", { class: "tile-title" }, trusted ? "許可待ちの観測" : "実行しない観測（制限モード）"),
          h("span", { class: "tile-value" }, fmt(n), h("span", { class: "unit" }, "個")),
        ),
      );
    }
    obs.push(h("button", { class: "tile add", title: "見たいことを新しく観測として追加します（AI エージェントへの依頼文を作ります）", onclick: () => vscode.postMessage({ type: "newObserver" }) }, h("span", { class: "add-plus" }, "＋"), h("span", { class: "add-label" }, "観測を足す")));
    groups.push(obs);
    const nav = h("nav", { class: "shelf", "aria-label": "棚：概要・保存した見方・観測" }, groups.map((g, i) => [i ? h("span", { class: "shelf-gap", "aria-hidden": "true" }) : null, g]));
    nav.addEventListener("scroll", () => (shelfScroll = nav.scrollLeft), { passive: true });
    return nav;
  }

  // ---- tooltip -------------------------------------------------------------------

  function showTip(u, ev) {
    if (!tip) return;
    if (!u || !ev) {
      tip.style.display = "none";
      return;
    }
    const rows = [h("div", { class: "tip-title" }, M.unitLabel(u))];
    if (u.kind === "file") {
      const parsed = model.files.get(u.path).syntax;
      rows.push(h("div", { class: "tip-meta" }, parsed ? `ファイル · ${u.path} · 関数 ${model.files.get(u.path).fns.length} 個` : `ファイル（中の関数は読んでいません）· ${u.path}`));
    } else {
      rows.push(h("div", { class: "tip-meta" }, `${KIND[u.kind] || u.kind} · ${where(u.path, u.line)} · ${u.stmts.length} 文${u.depth > 1 ? ` · 入れ子 ${u.depth}` : ""}`));
      const near = mapNeighbours(u);
      rows.push(h("div", { class: "tip-why" }, ui.place < 0.5 ? `${where(u.path)} の関数${near.length ? ` · 似た関数 ${near.length} 個` : ""}` : near.length ? `書き方の似た関数 ${near.length} 個と線で結ばれています` : `似た関数がないため ${where(u.path)} の近くに留まっています`));
      const ch = unitChange(u);
      if (ch) rows.push(h("div", { class: "tip-why fresh" }, ch));
    }
    const said = [...u.feats.keys()].map((id) => model.features.get(id)).filter((f) => f.family === "observer");
    for (const f of said.slice(0, 4)) {
      const mine = f.sites.filter((s) => s.unit === u.index && s.item);
      const first = mine[0] && mine[0].item;
      const value = first && typeof first.value === "number" ? ` ${fmt(first.value)}${f.unit ? " " + f.unit : ""}` : "";
      rows.push(h("div", { class: "tip-row" + (f.observer === ui.lens ? " on" : "") }, h("span", { class: "tip-lens" }, f.listLabel || f.title), h("span", {}, first ? (mine.length > 1 ? `${mine.length} 件 — ${first.label}${value} ほか` : `${first.label}${value}`) : M.featureLabel(f))));
    }
    tip.replaceChildren(...rows);
    tip.style.display = "block";
    const box = mapHost.getBoundingClientRect();
    tip.style.left = Math.max(4, Math.min(ev.clientX - box.left + 14, box.width - 290)) + "px";
    tip.style.top = Math.max(4, Math.min(ev.clientY - box.top + 14, box.height - 130)) + "px";
  }

  // ---- the map's key -------------------------------------------------------------

  function legendOpen() {
    return ui.legend === undefined ? !!(state && state.guide) : ui.legend;
  }

  function renderLegend() {
    if (!legendEl) return;
    if (tour) {
      legendEl.className = "legend closed";
      legendEl.replaceChildren();
      return;
    }
    const close = () => {
      ui.legend = false;
      persist();
      vscode.postMessage({ type: "guideSeen" });
      renderLegend();
    };
    if (!legendOpen()) {
      legendEl.className = "legend closed";
      legendEl.replaceChildren(h("button", { class: "secondary legend-open", title: "星図の凡例を開く", onclick: () => ((ui.legend = true), persist(), renderLegend()) }, "凡例"));
      return;
    }
    const row = (sym, text) => h("li", {}, h("span", { class: "sym" }, sym), text);
    legendEl.className = "legend";
    legendEl.replaceChildren(
      h("header", {}, h("strong", {}, "星図の凡例"), h("span", { class: "spacer" }), h("button", { class: "link", title: "閉じる（左上の「凡例」でまた開けます）", onclick: close }, "×")),
      h(
        "ul",
        {},
        row("●", "星：関数。大きいほど文が多く、周りの細い輪が多いほど入れ子（if や for の重なり）が深い"),
        row("○", "小さな円：TypeScript / JavaScript のファイル"),
        row("◇", "ひし形：そのほかのファイル（中の関数は読まず、ファイル単位）"),
        row("■", "色：フォルダー。同じフォルダーは同じ色"),
        row("―", "線：書き方が似ている関数どうし"),
        row("⇄", "位置：上の「並べ方」で、書かれた場所 ⇄ 書き方の近さを切り替え"),
        diff && !diff.first ? row("◌", "外側の色付きの輪：前回から追加（実線）・変更（点線）した関数") : null,
      ),
      h("p", {}, "クリック：詳しく見る ／ ダブルクリック：コードを開く ／ ドラッグ・ホイール：移動・拡大"),
    );
  }

  function renderCaption() {
    if (!captionEl) return;
    captionEl.textContent = PLACE_CAPTION.find(([t]) => ui.place < t)[1];
  }

  // ---- the tour ------------------------------------------------------------------
  //
  // A small Todo app growing in stages, observed by the real engine (the
  // extension runs it on media/tour.txt). The page shows the sample as it
  // shows any project — map, overview, comparison, shelf — and a card says
  // what to look at. Numbers and names in the card are read from what was
  // counted; a sentence that tells the sample's story is said only when the
  // count agrees with it. Leaving the tour brings back the user's project.

  let tour = null;
  let tourWanted = false; // asked for, waiting for the extension
  let tourError = "";
  let formNext = false; // the next project map is shown taking shape
  let tourTimers = [];

  const tourUnits = (i) => tour.models[i].units.filter((u) => u.kind !== "file" && u.stmts.length);
  const tourRule = (i) => tour.finds[i].find((d) => d.type === "rule");
  const tourPair = (i) => tour.finds[i].find((d) => d.type === "similar");
  const tourDiff = (from, to) => M.changes(tour.snaps[from], tour.snaps[to]);
  const named = (list, name) => list.length === 1 && list[0] === name;

  const TOUR = [
    {
      stage: 0,
      place: 0.5,
      title: "コードが星図になる",
      text: () => [
        `AI に Todo アプリを作ってもらったところです。星の 1 つ 1 つが関数（ひとまとまりの処理）で、いまは ${tourUnits(0).length} 個。中身が多い関数ほど大きく、同じファイルの関数は寄り集まります。`,
        "小さな円は JavaScript のファイル、ひし形はそのほかのファイル（ここでは HTML）です。",
      ],
    },
    {
      stage: 1,
      since: 0,
      place: 0.5,
      spot: ".side .changes",
      title: "変わったところに輪が付く",
      text: () => {
        const f = tourDiff(0, 1).functions;
        return [`保存と編集を頼んだあとです。新しくできた関数 ${f.added.length} 個に実線、書き換わった関数 ${f.changed.length} 個に点線の輪が付きました。右には、前に見たときからの変化がまとまります。`];
      },
    },
    {
      stage: 1,
      since: 0,
      panel: () => {
        const r = tourRule(1);
        return r ? { panel: "compare", pivot: r.pivot.id, column: r.with.id } : { panel: "home" };
      },
      spot: ".side tr.site.odd .place",
      title: "いつもと違うところに気付く",
      text: () => {
        const r = tourRule(1);
        if (!r) return ["このコードでは、ほかと違う書き方は見つかりませんでした。"];
        const ex = r.exceptions.map((st) => M.unitLabel(tour.models[1].units[st.unit]));
        const out = [[code(M.featureLabel(r.pivot)), " のあとに ", code(M.featureLabel(r.with)), ` があるのは ${r.n} か所中 ${r.held} か所。ないのは ${ex.join("、")} だけです（星図と表で黄色いところ）。`]];
        if (named(ex, "toggleTodo") && r.with.id === "call:saveTodos") out.push("コードを開くと、チェックを付ける処理だけ保存していませんでした（リロードすると元に戻ります）。動作確認では見落としやすい違いも、数えると見えてきます。");
        out.push("Adhuc は数えるだけで、良し悪しは決めません。");
        return out;
      },
    },
    {
      stage: 2,
      since: 1,
      place: 1,
      glide: true,
      spot: '.side .find[data-type="similar"]',
      overlay: () => {
        const d = tourPair(2);
        return d ? { kind: "pair", units: new Map([[d.a.index, { w: 1 }], [d.b.index, { w: 1 }]]) } : null;
      },
      title: "似た書き方は引き寄せ合う",
      text: () => {
        const d = tourPair(2);
        if (!d) return ["上の「並べ方」を「書き方の近さ」に寄せると、書き方の似た関数どうしが近づきます。"];
        const other = d.a.path.includes("/") ? d.a : d.b, base = other === d.a ? d.b : d.a;
        return [`アーカイブ機能を頼むと、別のフォルダー（別の色）に ${M.unitLabel(base)} とよく似た ${M.unitLabel(other)} ができました（共通度 ${Math.round(d.s * 100)}%）。上の「並べ方」を「書き方の近さ」に寄せると、似た関数はフォルダーを越えて近づき、線で結ばれます。`];
      },
    },
    {
      stage: 3,
      since: 0,
      place: 0.5,
      glide: true,
      spot: ".side .changes",
      title: "最初と比べる",
      text: () => {
        const f = tourDiff(0, 3).functions;
        const rest = tour.finds[3].length;
        const fixed = !tourRule(3) && tourDiff(2, 3).functions.changed.some((x) => x.id === "app.js::toggleTodo") && !tourPair(3);
        return [
          `直してもらったあとを、最初の Todo アプリと比べています。関数の追加 ${f.added.length}・変更 ${f.changed.length}・削除 ${f.removed.length}。`,
          fixed && tour.models[3].unitById.has("view.js::renderList") ? "チェックを付ける処理にも保存が入り、よく似ていた 2 つの処理は、共通の renderList を使う形にまとまりました。" : "",
          rest ? `数えて気になるところは ${rest} 件です。` : "数えて気になるところは、なくなりました。",
        ];
      },
    },
    {
      stage: 4,
      since: 3,
      place: 0.5,
      panel: () => ({ panel: "lens", lens: "saving" }),
      spot: ".shelf .tile.on",
      title: "見たいことは、観測として足せる",
      text: () => {
        const ob = tour.stages[4].report.observers.find((o) => o.id === "saving");
        const m = ob && ob.status === "ok" ? ob.observations.find((o) => o.kind === "metric") : null;
        return [
          `「保存している場所をいつでも見たい」と頼むと、AI が小さな観測プログラムを書き、下の棚に加わりました${m ? `（${m.value} ${m.unit}）` : ""}。星図では、その場所のある関数が光ります。`,
          "観測には見つけたいことを書くだけで、星図での見せ方は Adhuc が受け持ちます。棚の「＋」から、AI への依頼文を作れます。",
        ];
      },
    },
    {
      stage: 4,
      place: 0.5,
      final: true,
      title: "あなたのコードを眺める",
      text: () => [
        "あなたのプロジェクトも、同じように数えています。右の「気になるところ」や、大きな星から眺めてみてください。",
        "星を押すと詳しく見られ、ダブルクリックでコードが開きます。ホイールで拡大、下の棚の観測を押すと星図に重なります。",
        "コードを変えてから開くと、変わった星に輪が付きます。このツアーは、閉じたあとも上の「使い方」からまた見られます。",
      ],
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
    const models = data.stages.map((s) => M.build(s.report));
    const finds = models.map((m) => M.discoveries(m, { limit: 24 }));
    tour = {
      stages: data.stages,
      models,
      finds,
      snaps: models.map((m, i) => M.snapshot(m, data.stages[i].report, { found: finds[i], views: [], at: 0 })),
      step: -1,
      shown: -1,
      queue: [],
      real: { state, model, found, counting, diff, snap, baseline, here: here(), place: ui.place, legend: ui.legend, stack, expanded: ui.expanded },
    };
    api.postMessage({ type: "tourShown" });
    showTip(null);
    ensureMap();
    map.reset();
    showStep(0);
  }

  function showStep(k) {
    for (const t of tourTimers) clearTimeout(t);
    tourTimers = [];
    const s = TOUR[k];
    const i = s.stage;
    tour.step = k;
    state = { type: "state", running: false, generation: -1 - i, report: tour.stages[i].report, views: [], project: { permission: "allowed", trusted: true } };
    model = tour.models[i];
    found = tour.finds[i];
    counting = false;
    snap = tour.snaps[i];
    baseline = s.since === undefined ? null : tour.snaps[s.since];
    diff = M.changes(baseline, snap);
    ui.expanded = new Set();
    ui.all = false;
    if (!s.glide) ui.place = s.place === undefined ? ui.place : s.place;
    if (tour.shown !== i) {
      tour.shown = i;
      map.setModel(model, { place: ui.place, animate: true });
    } else if (!s.glide) map.setPlace(ui.place);
    const p = s.panel ? s.panel() : { panel: "home" };
    go(p.panel, Object.assign({ lens: null, pivot: null, column: null, unit: null, pair: null, match: null }, p), "root");
    // Moving the slider is shown, once the new stars are in place.
    if (s.glide && s.place !== ui.place) tourTimers.push(setTimeout(() => glidePlace(s.place), 1200));
  }

  function glidePlace(target) {
    const from = ui.place;
    const start = performance.now();
    const stepAt = tour.step;
    const frame = (now) => {
      if (!tour || tour.step !== stepAt) return;
      const p = Math.min(1, (now - start) / 1800);
      ui.place = from + (target - from) * (p < 0.5 ? 2 * p * p : 1 - Math.pow(2 - 2 * p, 2) / 2);
      const slider = document.querySelector(".placer input.place");
      if (slider) slider.value = String(Math.round(ui.place * 100));
      renderCaption();
      map.setPlace(ui.place, { animate: true });
      if (p < 1) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }

  function endTour() {
    if (!tour) return;
    for (const t of tourTimers) clearTimeout(t);
    const r = tour.real;
    const queue = tour.queue;
    tour = null;
    ({ state, model, found, counting, diff, snap, baseline, stack } = r);
    Object.assign(ui, r.here, { place: r.place, legend: r.legend === undefined ? false : r.legend, expanded: r.expanded, all: false });
    map.reset();
    // The user's own map takes shape in front of them.
    if (model) map.setModel(model, { place: ui.place, animate: true });
    else formNext = true;
    shownAt = Date.now();
    refreshChanges();
    // Only the newest report waiting in the queue matters (and what came after it).
    const last = queue.map((m) => m.type === "state" && !!m.report && !m.same).lastIndexOf(true);
    queue.forEach((m, i) => (m.type === "state" && i < last ? null : receive(m)));
    persist();
    render();
  }

  // The card sits at the top of the side panel, so the map stays in full view.
  function tourCard() {
    const k = tour.step;
    const s = TOUR[k];
    const request = tour.stages[s.stage].request;
    return h(
      "section",
      { class: "tour-card", "aria-live": "polite" },
      h("header", {}, h("span", { class: "tour-count" }, `使い方 ${k + 1} / ${TOUR.length}`), h("span", { class: "spacer" }), h("button", { class: "link", title: "ツアーを終えて、自分のプロジェクトに戻ります（Esc）", onclick: endTour }, "スキップ")),
      h("h3", {}, s.title),
      s.final ? null : h("p", { class: "tour-request" }, h("span", { class: "tour-request-label" }, "AI への依頼"), `「${request}」`),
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

  // What the step is about glows, and is scrolled into view below the card.
  function renderTour() {
    const s = tour && TOUR[tour.step];
    const spot = s && s.spot && document.querySelector(s.spot);
    if (!spot) return;
    spot.classList.add("tour-spot");
    const side = spot.closest(".side");
    const card = side && side.querySelector(".tour-card");
    if (!card) return spot.scrollIntoView({ block: "nearest" });
    const top = spot.getBoundingClientRect().top - card.getBoundingClientRect().bottom - 12;
    const bottom = spot.getBoundingClientRect().bottom - side.getBoundingClientRect().bottom + 12;
    if (top < 0) side.scrollTop += top;
    else if (bottom > 0) side.scrollTop += Math.min(bottom, top);
  }

  // ---- page ---------------------------------------------------------------------

  function ensureMap() {
    if (map) return;
    mapHost = h("div", { class: "map-holder" });
    const canvas = h("canvas", { class: "map", tabindex: "0", "aria-label": "コードの星図" });
    tip = h("div", { class: "tip" });
    legendEl = h("div", { class: "legend" });
    captionEl = h("div", { class: "caption" });
    mapHost.append(canvas, tip, legendEl, captionEl);
    map = window.AdhucMap.createMap(canvas, {
      hover: (u, ev) => showTip(u, ev),
      select: (u) => {
        showTip(null);
        if (u) go("unit", { unit: u.id });
        else if (ui.panel === "unit") back();
      },
      open: (u) => openFile(u.path, u.kind === "file" ? undefined : u.line),
    });
  }

  function render() {
    if (!state) return;
    const report = state.report;
    const oldSide = document.querySelector(".side");
    if (oldSide && oldSide.dataset.key) scrolls.set(oldSide.dataset.key, oldSide.scrollTop);
    const oldShelf = document.querySelector(".shelf");
    if (oldShelf) shelfScroll = oldShelf.scrollLeft;

    const slider = h("input", { type: "range", min: "0", max: "100", value: String(Math.round(ui.place * 100)), class: "place", "aria-label": "並べ方", title: "星の並べ方を切り替えます。左は同じフォルダー・ファイルごとに集まり、右は書き方の近い関数どうしが引き寄せ合います" });
    const onPlace = () => {
      ui.place = Number(slider.value) / 100;
      persist();
      renderCaption();
      if (map) map.setPlace(ui.place);
    };
    slider.addEventListener("input", onPlace);
    slider.addEventListener("change", onPlace); // assistive technology sets the value without input events
    const header = h(
      "header",
      { class: "top" },
      h("div", { class: "brand", title: "概要へ", onclick: () => go("home", null, "root") }, h("h1", {}, "Adhuc"), h("span", { class: "tagline" }, "コードを、みせものに。")),
      h("span", { class: "spacer" }),
      report ? h("label", { class: "placer" }, h("span", { class: "placer-name" }, "並べ方"), h("span", {}, "書かれた場所"), slider, h("span", {}, "書き方の近さ")) : null,
      h("span", { class: "meta running" }, state.running && !tour ? "観測中…" : ""),
      tour ? null : h("button", { class: "secondary", title: "小さな Todo アプリが育つ様子で、Adhuc の見方を紹介します（1 分ほど）", disabled: tourWanted, onclick: requestTour }, tourWanted ? "準備中…" : "使い方"),
      h("button", { class: "secondary", title: "拡大・移動した星図を、全体が収まる位置に戻します", onclick: () => map && map.fit() }, "全体表示"),
      tour ? null : h("button", { class: "secondary", title: "今のコードを読み直して、星図と結果を最新にします（ふだんはファイルの保存で自動）", onclick: () => vscode.postMessage({ type: "refresh" }) }, "再観測"),
    );
    const error = state.error ? h("pre", { class: "error banner" }, state.error) : tourError ? h("pre", { class: "error banner" }, `使い方のツアーを準備できませんでした：${tourError}`) : null;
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
    else if (ui.panel === "changes") side = changesView();
    else side = homeView(report);

    ensureMap();
    const key = keyOf(here());
    const aside = h("aside", { class: "side", "data-key": key }, tour ? tourCard() : null, side);
    const stage = h("div", { class: "stage" }, h("main", { class: "home" + (tour ? " touring" : "") }, h("section", { class: "map-area" }, mapHost), aside));
    const bar = shelf(report);
    app.replaceChildren(header, error || "", stage, bar);
    aside.scrollTop = scrolls.get(key) || 0;
    bar.scrollLeft = shelfScroll;
    // The tile in use stays in sight without jumping the shelf around.
    const on = bar.querySelector(".tile.on");
    if (on) {
      const a = on.getBoundingClientRect(), b = bar.getBoundingClientRect();
      if (a.left < b.left || a.right > b.right) on.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    renderLegend();
    renderCaption();
    map.resize();
    map.setOverlay(overlayFor());
    map.setMarks(marksFor());
    map.select(ui.panel === "unit" && unitOf(ui.unit) ? unitOf(ui.unit).index : null);
    renderTour();
  }

  function scopeText(report) {
    return report.scope.mode === "git"
      ? "git が管理するファイル（追跡中、または未追跡で .gitignore の対象外）だけを見ています"
      : `git リポジトリではないため、隠しファイル・node_modules を除くファイルを見ています${report.scope.truncated ? "（ファイル数の上限で打ち切り）" : ""}`;
  }

  // ---- what the user looked at -----------------------------------------------------

  function refreshChanges() {
    if (!model || counting || !state || !state.report) return;
    snap = M.snapshot(model, state.report, { found, views: state.views, at: Date.now() });
    diff = baseline === undefined ? null : M.changes(baseline, snap);
  }

  // A report counts as looked at when the user does something in the panel
  // while it is shown. A long pause before that starts a new visit: the
  // extension then compares with what was seen before the pause.
  function touched() {
    if (tour) return;
    const now = Date.now();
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

  // Left / right walk the shelf, like a home screen; Escape goes back.
  window.addEventListener("keydown", (ev) => {
    if (tour && !ev.target.closest("input, textarea")) {
      if (ev.key === "Escape") endTour();
      else if (ev.key === "ArrowRight" && tour.step < TOUR.length - 1) showStep(tour.step + 1);
      else if (ev.key === "ArrowLeft" && tour.step > 0) showStep(tour.step - 1);
      else return;
      ev.preventDefault();
      return;
    }
    if (!state || !state.report || ev.target.closest("input, textarea")) return;
    if (ev.key === "Escape") return back();
    if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
    const stops = [{ panel: "home" }, ...(state.views || []).map((v) => ({ panel: "compare", pivot: v.compare, column: null })), ...order(state.report.observers).map((o) => ({ panel: "lens", lens: o.id }))];
    const i = stops.findIndex((s) => s.panel === ui.panel && (s.panel !== "compare" || s.pivot === ui.pivot) && (s.panel !== "lens" || s.lens === ui.lens));
    const next = stops[(Math.max(0, i) + (ev.key === "ArrowRight" ? 1 : stops.length - 1)) % stops.length];
    go(next.panel, next, "root");
    ev.preventDefault();
  });

  window.addEventListener("message", (ev) => receive(ev.data));

  function receive(msg) {
    if (msg.type === "startTour") return requestTour();
    if (msg.type === "tourData") return startTour(msg);
    if (tour && (msg.type === "state" || msg.type === "baseline" || msg.type === "show")) {
      tour.queue.push(msg);
      return;
    }
    if (msg.type === "show") {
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
      ensureMap();
      map.setModel(model, { place: ui.place, animate: formNext });
      formNext = false;
      // Counting discoveries is the slow part on large projects: the map is
      // drawn first, and the list follows on the next turn.
      // (The tour may have started meanwhile: the count then waits with the
      // rest of the project until the tour ends.)
      const mine = model;
      counting = true;
      setTimeout(() => {
        const away = tour && tour.real;
        if ((away ? away.model : model) !== mine) return;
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
    } else if (viewsChanged) refreshChanges();
    render();
  }
  api.postMessage({ type: "ready" });
})();
