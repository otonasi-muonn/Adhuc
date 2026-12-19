// What one of today's observers says about the past.
//
// The engine runs the observer the user is looking at on the files of every
// commit (engine/watch.go), always the program of today, and sends what it
// says as it comes. Commits never change, so an answer stays right for as long
// as the program (its method) is the same. A number, nothing to look at, a
// failure, and not counted yet are different things here, and none of them is
// ever made into a zero. No DOM: the tests use it as is.
(function (root) {
  "use strict";

  const MAX_POINTS = 400; // of a longer history as many commits are counted, evenly spread
  const MAX_HELD = 32000000; // characters of results kept; past it, only their numbers

  // valuesOf: the numbers of a result that can be followed through time, as the
  // engine lists them for the past (valuesOf in watch.go).
  function valuesOf(observations) {
    const out = [];
    for (const o of observations || []) {
      if (o.kind === "metric" && typeof o.value === "number") out.push({ of: "metric", label: o.label || "", unit: o.unit || "", value: o.value });
      if (o.kind === "items") out.push({ of: "items", label: o.label || "", value: o.items.length, more: !!o.truncated });
    }
    return keyed(out);
  }

  // A value is the same one from commit to commit by what it is called.
  function keyed(values) {
    const seen = new Map();
    for (const v of values) {
      const name = `${v.of}:${v.label}`;
      seen.set(name, (seen.get(name) || 0) + 1);
      v.key = seen.get(name) > 1 ? `${name}#${seen.get(name)}` : name;
    }
    return values;
  }

  // create follows one observer at a time. send posts a request to the extension.
  function create(send) {
    const t = { follow, need, receive, point, values, result, count };
    const kept = new Map(); // observer and method -> its record, the latest last
    let cur = null; // { id, name, method, got: commit -> { status, text, values, raw }, plan }
    let request = 0;
    let running = false;
    let asked = new Set(); // commits asked for in this request
    let late = new Set(); // of those, the ones asked for while it ran
    let stopped = ""; // why the rest will not come
    let around = null;

    // follow counts what is missing of the observer at the commits (oldest
    // first), the one at first before the others. null stops counting.
    function follow(ob, commits, first) {
      const name = ob ? `${ob.id} ${ob.method}` : "";
      if (cur && cur.name === name && cur.commits === commits) return;
      if (!cur && !ob) return;
      if (running) send({ type: "observe", request: ++request, observer: null });
      running = false;
      stopped = "";
      asked = new Set();
      cur = ob ? kept.get(name) || { id: ob.id, name, method: ob.method, got: new Map() } : null;
      if (!cur) return;
      kept.delete(name);
      kept.set(name, cur);
      cur.commits = commits;
      const n = commits.length;
      cur.plan = n <= MAX_POINTS ? commits : Array.from({ length: MAX_POINTS }, (_, k) => commits[Math.round((k * (n - 1)) / (MAX_POINTS - 1))]);
      around = first;
      ask([first, ...cur.plan].filter((id, i, all) => id && !cur.got.has(id) && (i === 0 || id !== all[0])));
    }

    function ask(ids) {
      if (!ids.length) return;
      asked = new Set(ids);
      late = new Set();
      running = true;
      send({ type: "observe", request: ++request, observer: cur.id, commits: ids });
    }

    // need: these commits are looked at, or will be soon.
    function need(ids) {
      if (!cur || stopped) return;
      around = ids[0];
      const missing = ids.filter((id) => id && (!cur.got.has(id) || cur.got.get(id).raw === undefined));
      const first = missing.length && missing[0] === ids[0];
      if (!running) return ask(missing);
      // What is counted anyway needs a word only when the user waits for it.
      const want = missing.filter((id) => !asked.has(id) || (first && id === ids[0]));
      if (!want.length) return;
      for (const id of want) asked.add(id), late.add(id);
      send({ type: "observe", request, want });
    }

    // receive takes what the engine said, and returns the commits it was about.
    function receive(msg) {
      if (msg.request !== request || !cur) return [];
      const ids = [];
      for (const line of msg.lines || []) {
        const i = line.indexOf(',"result":'); // (a quote inside a string is escaped: this is the field)
        const x = JSON.parse(i < 0 ? line : line.slice(0, i) + "}");
        if (x.observer) {
          // The program was changed since the report the page shows: these are
          // answers to another question. The next report starts over.
          if (cur.method.startsWith("sha:") && cur.method !== x.observer.method) {
            send({ type: "observe", request: ++request, observer: null });
            kept.delete(cur.name);
            running = false;
            stopped = "観測の方法が変わりました。今のコードを見ると、新しい方法で数え直します";
            return [];
          }
          continue;
        }
        cur.got.set(x.commit, { status: x.status, text: x.reason || x.error || "", values: keyed(x.values || []), raw: i < 0 ? "" : line.slice(i + 10, -1) });
        ids.push(x.commit);
      }
      if (msg.done) {
        running = false;
        stopped = msg.error || "";
      }
      trim();
      // The engine may have been through before it heard of the last ones.
      const missed = [...late].filter((id) => !cur.got.has(id) || cur.got.get(id).raw === undefined);
      if (msg.done && !stopped) ask(missed);
      return ids;
    }

    function trim() {
      const size = (r) => [...r.got.values()].reduce((n, x) => n + (x.raw || "").length, 0);
      let total = [...kept.values()].reduce((n, r) => n + size(r), 0);
      for (const [name, r] of kept) {
        if (total <= MAX_HELD || r === cur) break;
        total -= size(r);
        kept.delete(name);
      }
      if (total <= MAX_HELD) return;
      const at = cur.commits.indexOf(around);
      const far = [...cur.got].sort((a, b) => Math.abs(cur.commits.indexOf(b[0]) - at) - Math.abs(cur.commits.indexOf(a[0]) - at));
      for (const [, x] of far) {
        if (total <= MAX_HELD / 2) break;
        total -= (x.raw || "").length;
        x.raw = undefined;
      }
    }

    // point: the number called key at a commit, or why there is none.
    function point(commit, key) {
      const x = cur && cur.got.get(commit);
      if (!x) return { gap: running && asked.has(commit) ? "waiting" : "none" };
      if (x.status !== "ok") return { gap: x.status, text: x.text };
      const v = x.values.find((y) => y.key === key);
      return v ? { v: v.value, more: v.more } : { gap: "absent" };
    }

    // values: the numbers it gave at any commit.
    function values() {
      const out = new Map();
      if (cur) for (const x of cur.got.values()) for (const v of x.values) out.set(v.key, v);
      return [...out.values()];
    }

    // result: all the observer said at a commit, or null when it is not here.
    function result(commit) {
      const x = cur && cur.got.get(commit);
      if (!x || x.raw === undefined) return null;
      return x.raw ? JSON.parse(x.raw) : { status: x.status, error: x.text, reason: x.text, observations: [] };
    }

    function count() {
      const ids = cur ? new Set([...cur.plan, ...cur.got.keys()]) : [];
      return { commits: [...ids], done: cur ? cur.plan.filter((id) => cur.got.has(id)).length : 0, of: cur ? cur.plan.length : 0, all: !!cur && cur.plan.length === cur.commits.length, running, stopped };
    }

    return t;
  }

  // fixed answers from reports made beforehand (the tour's sample).
  function fixed(commits, reports) {
    let id = null;
    const at = (commit) => {
      const r = reports[commits.findIndex((c) => c.id === commit)];
      return r && [...r.observers, ...(r.later || [])].find((o) => o.id === id);
    };
    const ids = commits.map((c) => c.id);
    return {
      follow: (ob) => (id = ob && ob.id),
      need: () => {},
      receive: () => [],
      values: () => ids.flatMap((c) => (at(c) ? valuesOf(at(c).observations) : [])),
      result: (commit) => at(commit) || null,
      point(commit, key) {
        const o = at(commit);
        if (!o) return { gap: "none" };
        if (o.status !== "ok") return { gap: o.status, text: o.reason || o.error || "" };
        const v = valuesOf(o.observations).find((x) => x.key === key);
        return v ? { v: v.value, more: v.more } : { gap: "absent" };
      },
      count: () => ({ commits: ids, done: ids.length, of: ids.length, all: true, running: false, stopped: "" }),
    };
  }

  const api = { create, fixed, valuesOf, MAX_POINTS, MAX_HELD };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.AdhucTrend = api;
})(this);
