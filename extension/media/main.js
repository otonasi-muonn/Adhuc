// Renders an Adhuc report. Every observer is drawn by the same few renderers,
// chosen by observation kind; nothing here knows about specific observers.
// Observer output is untrusted, so the DOM is built with textContent only.
(function () {
  const vscode = acquireVsCodeApi();
  const app = document.getElementById("app");

  let previous = null; // the report before the current one, for deltas
  let seen = null; // observer IDs in the previous report, to mark new ones
  let fresh = false; // true only for the first render of a new report
  const expanded = new Set(); // "observerId/index" of lists the user expanded

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? "" : v);
    }
    for (const c of children.flat()) {
      if (c === undefined || c === null || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  const fmt = (v) => (typeof v === "number" ? v.toLocaleString(undefined, { maximumFractionDigits: 2 }) : String(v));
  const openFile = (path, line) => vscode.postMessage({ type: "openFile", path, line });

  function location(path, line) {
    if (!path) return null;
    return h("button", { class: "link", title: "開く", onclick: () => openFile(path, line) }, line ? `${path}:${line}` : path);
  }

  function moreToggle(key, total, limit) {
    if (total <= limit) return null;
    const open = expanded.has(key);
    return h(
      "button",
      {
        class: "more",
        onclick: () => {
          open ? expanded.delete(key) : expanded.add(key);
          fresh = false;
          render(lastState);
        },
      },
      open ? "折りたたむ" : `すべて表示（${total.toLocaleString()} 件）`,
    );
  }

  function visible(key, list, limit) {
    return expanded.has(key) ? list : list.slice(0, limit);
  }

  // ---- renderers by kind -------------------------------------------------

  function metric(o, prev) {
    let delta = null;
    if (prev && prev.kind === "metric" && prev.label === o.label && typeof prev.value === "number" && typeof o.value === "number" && prev.value !== o.value) {
      const d = o.value - prev.value;
      delta = h("span", { class: "delta " + (d > 0 ? "up" : "down") }, (d > 0 ? "+" : "") + fmt(d));
    }
    return h(
      "div",
      { class: "metric" },
      h("div", { class: "metric-label" }, o.label || ""),
      h("div", { class: "metric-value" }, fmt(o.value), o.unit ? h("span", { class: "unit" }, o.unit) : null, delta),
    );
  }

  function bars(o, key) {
    const max = Math.max(0, ...o.items.map((i) => i.value)) || 1;
    const rows = visible(key, o.items, 12).map((i) =>
      h(
        "div",
        { class: "bar-row" },
        i.path
          ? h("button", { class: "link bar-label", title: i.label, onclick: () => openFile(i.path, i.line) }, i.label)
          : h("span", { class: "bar-label", title: i.label }, i.label),
        h("div", { class: "bar-track" }, barFill(i.value / max)),
        h("span", { class: "bar-value" }, fmt(i.value)),
      ),
    );
    return h("div", { class: "bars" }, rows, o.items.length ? null : h("p", { class: "empty" }, "項目なし"), moreToggle(key, o.items.length, 12));
  }

  function barFill(ratio) {
    const el = h("div", { class: "bar-fill" });
    el.style.width = `${Math.max(0, Math.min(1, ratio)) * 100}%`;
    return el;
  }

  function table(o, key) {
    const rows = visible(key, o.rows, 15);
    return h(
      "div",
      { class: "table-wrap" },
      h(
        "table",
        {},
        h("thead", {}, h("tr", {}, o.columns.map((c) => h("th", {}, c)))),
        h("tbody", {}, rows.map((r) => h("tr", {}, r.map((c) => h("td", { class: typeof c === "number" ? "num" : null }, c === null ? "" : fmt(c)))))),
      ),
      o.rows.length ? null : h("p", { class: "empty" }, "行なし"),
      moreToggle(key, o.rows.length, 15),
    );
  }

  function findings(o, key) {
    const items = visible(key, o.items, 10).map((f) =>
      h("li", { class: "finding " + f.severity }, h("span", { class: "sev" }, f.severity), h("span", { class: "msg" }, f.message), location(f.path, f.line)),
    );
    return h("div", {}, o.items.length ? h("ul", { class: "findings" }, items) : h("p", { class: "empty" }, "指摘なし"), moreToggle(key, o.items.length, 10));
  }

  // Unknown kinds come from a newer engine; show the data rather than nothing.
  function raw(o) {
    return h("pre", { class: "raw" }, JSON.stringify(o, null, 2));
  }

  function observation(o, key, prev) {
    switch (o.kind) {
      case "metric":
        return metric(o, prev);
      case "bars":
        return bars(o, key);
      case "table":
        return table(o, key);
      case "findings":
        return findings(o, key);
      default:
        return raw(o);
    }
  }

  // ---- layout -------------------------------------------------------------

  function card(ob) {
    const prevOb = previous && previous.observers.find((p) => p.id === ob.id);
    const body = [];
    let metrics = [];
    const flush = () => {
      if (metrics.length) body.push(h("div", { class: "metrics" }, metrics));
      metrics = [];
    };
    ob.observations.forEach((o, i) => {
      const key = `${ob.id}/${i}`;
      const prev = prevOb && prevOb.observations[i];
      if (o.kind === "metric") {
        metrics.push(observation(o, key, prev));
        return;
      }
      flush();
      body.push(h("div", { class: "observation" }, o.label ? h("h3", {}, o.label) : null, observation(o, key, prev), o.truncated ? h("p", { class: "note" }, "件数が多いため一部のみ表示しています") : null));
    });
    flush();

    const isNew = fresh && seen && !seen.has(ob.id);
    // Measured by the engine: an observer that looked at no file has said nothing
    // about this project, which is not the same as finding zero.
    const cov = ob.coverage;
    const blind = ob.status === "ok" && cov && cov.listed === 0 && cov.read === 0;
    const looked = cov ? Math.max(cov.listed, cov.read) : 0;
    return h(
      "section",
      { class: `card ${ob.status}${blind ? " blind" : ""}${isNew ? " new" : ""}` },
      h(
        "header",
        {},
        h("h2", {}, ob.title),
        h("span", { class: `badge ${ob.source}` }, { builtin: "組み込み", user: "ユーザー", project: "プロジェクト" }[ob.source] || ob.source),
        h("span", { class: "spacer" }),
        h("span", { class: "meta", title: cov ? `files() で ${cov.listed} 個、read() で ${cov.read} 個のファイルを参照` : "" }, cov && !blind ? `${looked.toLocaleString()} files · ${ob.durationMs} ms` : `${ob.durationMs} ms`),
        ob.path ? h("button", { class: "link", title: ob.path, onclick: () => vscode.postMessage({ type: "openObserver", path: ob.path }) }, "ソース") : null,
      ),
      ob.description ? h("p", { class: "desc" }, ob.description) : null,
      ob.status === "error" ? h("pre", { class: "error" }, ob.error) : blind ? h("p", { class: "note" }, "対象のファイルがないため、このプロジェクトについては何も観測していません") : body,
      ob.tooLarge && ob.tooLarge.length
        ? h("p", { class: "note", title: ob.tooLarge.join("\n") }, `${ob.tooLarge.length} 個のファイルは大きすぎて読めず、この結果に含まれていません`)
        : null,
      ob.logs && ob.logs.length ? h("details", { class: "logs" }, h("summary", {}, `print 出力（${ob.logs.length}）`), h("pre", {}, ob.logs.join("\n"))) : null,
    );
  }

  // What "files" means, so that an empty result can be told apart from an unobserved file.
  function scopeText(report) {
    return report.scope.mode === "git"
      ? "git が管理するファイル（追跡中、または未追跡で .gitignore の対象外）だけを観測しています"
      : `git リポジトリではないため、隠しファイル・node_modules を除くファイルを観測しています${report.scope.truncated ? "（ファイル数の上限で打ち切り）" : ""}`;
  }

  let lastState = null;

  function render(state) {
    lastState = state;
    const report = state.report;
    const header = h(
      "header",
      { class: "top" },
      h("div", { class: "brand" }, h("h1", {}, "Adhuc"), h("span", { class: "tagline" }, "Code into Magic, Logic into Art.")),
      h("span", { class: "spacer" }),
      report ? h("span", { class: "meta", title: scopeText(report) }, `${report.observers.length} 個の観測 · ${report.fileCount.toLocaleString()} files${report.scope.mode === "git" ? "" : "（git 管理外）"}${report.scope.truncated ? "・上限で打ち切り" : ""}`) : null,
      h("span", { class: "meta running" }, state.running ? "観測中…" : ""),
      h("button", { onclick: () => vscode.postMessage({ type: "newObserver" }) }, "＋ 観測方法を追加"),
      h("button", { class: "secondary", onclick: () => vscode.postMessage({ type: "refresh" }) }, "再観測"),
    );
    const error = state.error ? h("pre", { class: "error banner" }, state.error) : null;
    const cards = report ? h("main", { class: "cards" }, report.observers.map(card)) : h("p", { class: "empty" }, state.running ? "観測中…" : "まだ観測していません");
    app.replaceChildren(header, error || "", cards);
  }

  window.addEventListener("message", (event) => {
    const state = event.data;
    if (state.type !== "state") return;
    // The extension bumps generation for each new report; deltas and "new"
    // marks always describe the change from the report before it.
    fresh = !!lastState && state.generation !== lastState.generation;
    if (fresh && lastState.report) {
      previous = lastState.report;
      seen = new Set(previous.observers.map((o) => o.id));
    }
    render(state);
  });

  vscode.postMessage({ type: "ready" });
})();
