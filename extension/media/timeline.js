// The time axis: the list of commits at the side, and the player under the
// map. Both show the same thing (the project's history and where the user is
// in it) and only report what is picked; main.js does the travelling.
// The list holds thousands of rows by drawing only those in sight, and the
// elements stay the same while the user moves through time.
(function (root) {
  "use strict";

  const ROW = 46; // height of a row, as in main.css

  // Why a graph has no number at a commit. None of these is a zero.
  const GAP = { none: "まだ数えていません", waiting: "数えています…", skipped: "対象がありません", error: "数えられませんでした", absent: "結果にこの数がありません" };

  // h: the page's element builder. hooks: pick(id or null), play(), step(±1),
  // and for what the graph shows, open() and close().
  function create(h, hooks) {
    const s = { hist: null, at: null, want: null, playing: false, now: "", graph: null };
    const commits = () => (s.hist ? s.hist.commits : []);
    const pos = () => {
      const id = s.want || s.at;
      return id === null ? commits().length : s.hist.indexOf(id);
    };

    // ---- the list ------------------------------------------------------------

    const nowRow = h("button", { class: "moment-row now", onclick: () => hooks.pick(null) });
    const rows = h("div", { class: "rows" });
    const scroller = h("div", { class: "commits", role: "listbox", "aria-label": "コミットの履歴", tabindex: "-1" }, rows);
    const empty = h("p", { class: "empty" });
    const list = h("div", { class: "timeline" }, nowRow, scroller, empty);
    let top = 0;
    scroller.addEventListener("scroll", () => ((top = scroller.scrollTop), drawRows()), { passive: true });

    const pad = (n) => String(n).padStart(2, "0");
    const time = (t) => `${pad(t.getHours())}:${pad(t.getMinutes())}`;
    const dayOf = (t) => new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime();
    function day(t) {
      const days = Math.round((dayOf(new Date()) - dayOf(t)) / 86400000);
      if (days === 0) return "今日";
      if (days === 1) return "昨日";
      return `${t.getFullYear() === new Date().getFullYear() ? "" : t.getFullYear() + "/"}${t.getMonth() + 1}/${t.getDate()}`;
    }
    // when: a commit's date in words. (The tour's sample has labels instead.)
    const when = (c) => c.label || `${day(new Date(c.time * 1000))} ${time(new Date(c.time * 1000))}`;

    // A commit is a star on the line of time: the more it changed, the larger.
    const size = (c) => {
      const x = s.hist.scales.get(c.id);
      return x ? 3 + Math.min(9, Math.log2(1 + x.added + x.removed) * 0.8) : 4;
    };

    function row(i, p) {
      const n = commits().length;
      const c = commits()[i];
      const older = i > 0 ? commits()[i - 1] : null;
      const newer = i < n - 1 ? commits()[i + 1] : null;
      const t = new Date((c.time || 0) * 1000);
      const first = c.label ? true : !newer || dayOf(new Date(newer.time * 1000)) !== dayOf(t);
      const x = s.hist.scales.get(c.id);
      const star = h("span", { class: "star" });
      const d = size(c);
      star.style.width = star.style.height = d + "px";
      const el = h(
        "button",
        {
          class: "moment-row" + (i === p ? " on" : i > p ? " later" : "") + (older ? "" : " oldest"),
          role: "option",
          "aria-selected": i === p ? "true" : "false",
          title: `${c.subject}\n${when(c)}${x ? `\n${x.files.toLocaleString()} ファイル（+${x.added.toLocaleString()} −${x.removed.toLocaleString()} 行）` : ""}`,
          onclick: () => hooks.pick(c.id),
        },
        h("span", { class: "day" }, first ? c.label || day(t) : ""),
        h("span", { class: "rail" }, star),
        h("span", { class: "what" }, c.subject || "（メッセージなし）"),
        h("span", { class: "meta" }, c.label ? "" : time(t), x && (x.added || x.removed) ? [h("span", { class: "plus" }, ` +${x.added.toLocaleString()}`), h("span", { class: "minus" }, ` −${x.removed.toLocaleString()}`)] : null),
      );
      el.style.top = (n - 1 - i) * ROW + "px";
      return el;
    }

    let drawn = "";
    function drawRows(force) {
      const n = commits().length;
      const a = Math.max(0, Math.floor(top / ROW) - 6);
      const b = Math.min(n, Math.ceil((top + (scroller.clientHeight || 600)) / ROW) + 6);
      const key = `${a}-${b}`;
      if (!force && key === drawn) return;
      drawn = key;
      const p = s.hist ? pos() : 0;
      rows.replaceChildren(...Array.from({ length: Math.max(0, b - a) }, (_, k) => row(n - 1 - (a + k), p)));
    }

    // The row the user is at stays in sight, away from the edges while playing.
    function follow() {
      const p = pos();
      const n = commits().length;
      if (p >= n) return;
      const y = (n - 1 - p) * ROW, height = scroller.clientHeight;
      if (!height) return;
      const margin = s.playing ? ROW * 3 : ROW;
      if (y >= top + margin && y + ROW <= top + height - margin) return;
      scroller.scrollTop = y - height / 2 + ROW / 2;
      top = scroller.scrollTop; // (as far as the list goes)
    }

    // attached is called when the list is (back) on the page.
    function attached() {
      scroller.scrollTop = top;
      drawRows(true);
    }

    // ---- the player ------------------------------------------------------------

    const icon = (d) => {
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("viewBox", "0 0 16 16");
      svg.setAttribute("aria-hidden", "true");
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
      path.setAttribute("d", d);
      svg.append(path);
      return svg;
    };
    const PLAY = "M4 2.5v11l9-5.5z", PAUSE = "M4 3h3v10H4zM9 3h3v10H9z", PREV = "M10.5 2.6 12 4.1 8.1 8l3.9 3.9-1.5 1.5L5 8z", NEXT = "M5.5 2.6 4 4.1 7.9 8 4 11.9l1.5 1.5L11 8z";
    const prev = h("button", { class: "icon", title: "ひとつ前のコミット（←）", "aria-label": "ひとつ前のコミット", onclick: () => hooks.step(-1) }, icon(PREV));
    const next = h("button", { class: "icon", title: "ひとつ後のコミット（→）", "aria-label": "ひとつ後のコミット", onclick: () => hooks.step(1) }, icon(NEXT));
    const play = h("button", { class: "play", onclick: () => hooks.play() });
    const canvas = h("canvas", { class: "track", role: "slider", tabindex: "0", "aria-label": "履歴のどの時点を見るか", "aria-valuemin": "0" });
    const bubble = h("div", { class: "bubble" }), cursor = h("div", { class: "cursor" });
    // What the graph is of, and how much that is at the moment shown.
    const title = h("button", { class: "link graph-title", onclick: () => hooks.open() });
    const value = h("span", { class: "graph-value" }), state = h("span", { class: "graph-state" });
    const close = h("button", { class: "link graph-close", title: "観測の推移を閉じて、全体の行数に戻します", "aria-label": "観測の推移を閉じる", onclick: () => hooks.close() }, "×");
    const head = h("div", { class: "graph-head" }, title, close, value, state);
    const player = h("div", { class: "player" }, prev, play, next, h("div", { class: "track-holder" }, head, canvas, cursor, bubble));

    const at = (ev) => {
      const r = canvas.getBoundingClientRect();
      const n = commits().length;
      return Math.max(0, Math.min(n, Math.round(((ev.clientX - r.left - 8) / Math.max(1, r.width - 16)) * n)));
    };
    const pickAt = (i) => {
      if (i !== pos()) hooks.pick(i >= commits().length ? null : commits()[i].id);
    };
    let dragging = false;
    canvas.addEventListener("pointerdown", (ev) => {
      dragging = true;
      canvas.setPointerCapture(ev.pointerId);
      pickAt(at(ev));
    });
    canvas.addEventListener("pointermove", (ev) => {
      const i = at(ev);
      if (dragging) pickAt(i);
      const c = commits()[i];
      const q = known.get(i);
      const was = q && q.v !== undefined && known.get(i - 1);
      const step = was && was.v !== undefined && q.v !== was.v ? `（ひとつ前から ${q.v > was.v ? "+" : "−"}${number(Math.abs(q.v - was.v))}${unit()}）` : "";
      bubble.replaceChildren(h("div", {}, c ? `${when(c)}　${c.subject}` : s.nowWord), s.graph ? h("div", { class: "bubble-value" }, h("b", {}, said(q)), step, (q && q.note) || "") : "");
      const r = canvas.getBoundingClientRect();
      cursor.style.display = bubble.style.display = "block";
      cursor.style.left = 8 + (i / Math.max(1, commits().length)) * (r.width - 16) + "px";
      const x = Math.max(0, Math.min(ev.clientX - r.left - bubble.offsetWidth / 2, r.width - bubble.offsetWidth));
      bubble.style.left = x + "px";
    });
    canvas.addEventListener("pointerup", () => (dragging = false));
    canvas.addEventListener("pointercancel", () => (dragging = false));
    canvas.addEventListener("pointerleave", () => (cursor.style.display = bubble.style.display = "none"));
    new ResizeObserver(() => drawTrack()).observe(canvas.parentElement || player);
    new ResizeObserver(() => drawRows(true)).observe(scroller);

    // ---- the graph ---------------------------------------------------------------
    //
    // graph: { name, label, unit, note, state, closes, points }. A point is
    // { i, v } (the number v at commit i; the present is the last i) or
    // { i, gap, text } (why there is none). One height is one number: it starts
    // at 0, and where there is no number nothing is drawn.

    let known = new Map(); // commit index -> point
    let drawnGraph = null;
    const number = (v) => v.toLocaleString(undefined, { maximumFractionDigits: 2 });
    const unit = () => (s.graph.unit ? " " + s.graph.unit : "");
    const said = (q) => (!q ? GAP.none : q.v === undefined ? GAP[q.gap] + (q.text ? `：${q.text.split("\n").pop()}` : "") : `${number(q.v)}${unit()}${q.more ? "以上" : ""}`);

    function drawHead() {
      const g = s.graph;
      head.style.visibility = g ? "" : "hidden";
      if (!g) return;
      const q = known.get(pos());
      title.replaceChildren(g.name, g.label ? h("span", { class: "graph-label" }, ` › ${g.label}`) : "");
      title.title = g.note;
      title.disabled = !g.closes;
      value.textContent = q ? (q.v === undefined ? GAP[q.gap] : said(q)) : GAP.none;
      value.title = q && q.text ? q.text : "";
      value.classList.toggle("is-gap", !q || q.v === undefined);
      state.textContent = g.state;
      close.style.display = g.closes ? "" : "none";
    }

    function drawTrack() {
      const box = canvas.getBoundingClientRect();
      if (!box.width || !s.hist) return;
      const dpr = window.devicePixelRatio || 1;
      const w = box.width, hgt = box.height;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(hgt * dpr);
      const ctx = canvas.getContext("2d");
      ctx.scale(dpr, dpr);
      const css = getComputedStyle(player);
      const colour = (name, other) => css.getPropertyValue(name).trim() || other;
      const glow = colour("--glow", "#e2c08d");
      const n = commits().length;
      const p = pos();
      const points = s.graph ? s.graph.points : [];
      let lo = 0, hi = 0;
      for (const q of points) if (q.v !== undefined) (lo = Math.min(lo, q.v)), (hi = Math.max(hi, q.v));
      const base = hgt - 6;
      const x = (i) => 8 + (i / Math.max(1, n)) * (w - 16);
      const y = (v) => base - ((v - lo) / (hi - lo || 1)) * (hgt - 12);
      // Stretches without a gap, each a line over an area. Twice: up to the
      // moment shown, and what comes after it.
      const stretches = [];
      let cur = null;
      for (const q of points) {
        if (q.v === undefined) cur = null;
        else if (cur) cur.push(q);
        else stretches.push((cur = [q]));
      }
      const trace = (list) => {
        if (list.length === 1) return void (ctx.moveTo(x(list[0].i) - 1, y(list[0].v)), ctx.lineTo(x(list[0].i) + 1, y(list[0].v)));
        // At most a point per half pixel, however long the history is.
        let last = -1;
        list.forEach((q, k) => {
          if (k && k < list.length - 1 && x(q.i) - last < 0.5) return;
          last = x(q.i);
          if (k) ctx.lineTo(last, y(q.v));
          else ctx.moveTo(last, y(q.v));
        });
      };
      ctx.fillStyle = ctx.strokeStyle = glow;
      ctx.lineWidth = 1.25;
      for (const [from, to, area, line] of [[0, x(p), 0.36, 0.95], [x(p), w, 0.11, 0.35]]) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(from, 0, to - from, hgt);
        ctx.clip();
        for (const list of stretches) {
          const a = x(list[0].i) - (list.length === 1 ? 1 : 0), b = x(list[list.length - 1].i) + (list.length === 1 ? 1 : 0);
          ctx.beginPath();
          trace(list);
          ctx.globalAlpha = line;
          ctx.stroke();
          ctx.lineTo(b, y(0));
          ctx.lineTo(a, y(0));
          ctx.globalAlpha = area;
          ctx.fill();
        }
        ctx.restore();
      }
      ctx.fillStyle = colour("--removed", "#c74e39");
      for (const q of points) if (q.gap === "error") ctx.fillRect(x(q.i) - 1, base - 4, 2, 4);
      ctx.globalAlpha = 0.3;
      ctx.fillStyle = css.color;
      ctx.fillRect(8, base + 1, w - 16, 1);
      // Where the user is, on the line when there is a number.
      const q = known.get(p);
      const here = p >= n ? colour("--added", glow) : glow;
      const top = q && q.v !== undefined ? y(q.v) : base;
      ctx.globalAlpha = 1;
      ctx.fillStyle = ctx.strokeStyle = here;
      ctx.fillRect(x(p) - 0.75, 2, 1.5, base - 1);
      ctx.beginPath();
      ctx.arc(x(p), Math.max(4, top), 3.5, 0, Math.PI * 2);
      if (q && q.v !== undefined) ctx.fill();
      else {
        ctx.fillStyle = colour("--vscode-editor-background", "#1e1e1e");
        ctx.fill();
        ctx.stroke();
      }
      canvas.setAttribute("aria-valuemax", String(n));
      canvas.setAttribute("aria-valuenow", String(p));
      canvas.setAttribute("aria-valuetext", (p >= n ? s.nowWord : `${when(commits()[p])} ${commits()[p].subject}`) + (s.graph ? `、${s.graph.name} ${said(q)}` : ""));
    }

    // ---- both ------------------------------------------------------------------

    // update shows where the user is. list: the commits or their scales changed.
    function update(next_, list) {
      const moved = next_.at !== s.at || next_.want !== s.want || next_.hist !== s.hist;
      Object.assign(s, next_);
      const n = commits().length;
      const none = !s.hist || !s.hist.loaded ? "履歴を読んでいます…" : s.hist.none === "no-git" ? "このフォルダーは Git で管理されていないため、履歴はありません。" : s.hist.none === "no-commits" ? "まだコミットがありません。コミットすると、ここから育っていく様子を見返せます。" : s.hist.none ? `履歴を読み取れませんでした：${s.hist.none}` : "";
      empty.textContent = none || (s.hist.truncated ? "これより古い履歴は、手元にないか多すぎるため表示していません。" : "");
      empty.style.display = empty.textContent ? "" : "none";
      scroller.style.display = n ? "" : "none";
      player.style.display = n ? "" : "none";
      const present = pos() >= n;
      nowRow.className = "moment-row now" + (present ? " on" : " later");
      nowRow.replaceChildren(h("span", { class: "day" }, "今"), h("span", { class: "rail" }, h("span", { class: "star" })), h("span", { class: "what" }, s.nowWord), h("span", { class: "meta" }, s.now));
      const label = s.playing ? "止める" : present ? "最初から再生" : "再生";
      play.replaceChildren(icon(s.playing ? PAUSE : PLAY), label);
      play.title = s.playing ? "止める（スペース）" : "コミットを順にたどって、今のコードまで進めます（スペース）";
      play.classList.toggle("on", s.playing);
      prev.disabled = !n || pos() <= 0;
      next.disabled = present;
      if (s.graph !== drawnGraph) known = new Map(((drawnGraph = s.graph) ? s.graph.points : []).map((q) => [q.i, q]));
      rows.style.height = n * ROW + "px";
      if (moved && !present) follow();
      if (moved && present && s.at === null) scroller.scrollTop = top = 0;
      if (moved || list) drawRows(true);
      drawHead();
      drawTrack();
    }

    return { list, player, update, attached, when };
  }

  root.AdhucTimeline = { create };
})(this);
