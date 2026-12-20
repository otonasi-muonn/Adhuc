// What the history costs on the screen, in a real VS Code with an empty cache.
// Prints one JSON object per run (see docs/measurements.md).
//
//   node tools/measure/playback.js <VS Code executable> <repository> [runs] [observer title]
//
// Needs a built extension (npm run build). VS Code runs with a profile and an
// Adhuc folder of its own, in the temporary folder, and is closed at the end.
// Do not minimise its window: a hidden page stops playing, as it should.
const { spawn, execFileSync } = require("child_process");
const fs = require("fs"), os = require("os"), path = require("path");
const { pathToFileURL } = require("url");
const [code, repo, runs = "1", lens] = process.argv.slice(2);
const extension = path.join(__dirname, "..", "..", "extension");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (l) => [...l].sort((a, b) => a - b)[l.length >> 1];
const say = (...a) => process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${path.basename(repo)} ${a.join(" ")}\n`);

async function measure(port) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "adhuc-playback-"));
  fs.mkdirSync(path.join(home, "user", "User"), { recursive: true });
  fs.writeFileSync(path.join(home, "user", "User", "settings.json"), JSON.stringify({ "chat.disableAIFeatures": true, "telemetry.telemetryLevel": "off", "update.mode": "none", "workbench.startupEditor": "none" }));
  const t0 = Date.now();
  const args = [`--remote-debugging-port=${port}`, `--extensionDevelopmentPath=${extension}`, `--user-data-dir=${path.join(home, "user")}`, `--extensions-dir=${path.join(home, "ext")}`, "--disable-extensions", "--disable-workspace-trust", "--skip-welcome", "--skip-release-notes", "--disable-updates", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", `--folder-uri=${pathToFileURL(path.resolve(repo)).href}`];
  const vscode = spawn(code, args, { env: { ...process.env, ADHUC_HOME: path.join(home, "home"), ADHUC_CACHE: path.join(home, "cache") }, stdio: "ignore" });
  try {
    let page;
    while (!page) {
      if (Date.now() - t0 > 120000) throw new Error("the panel did not open");
      try {
        page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((x) => x.type === "iframe" && x.url.includes("otonasi-muonn.adhuc"));
      } catch {}
      if (!page) await sleep(100);
    }
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r) => (ws.onopen = r));
    const wait = new Map();
    let id = 0;
    ws.onmessage = (e) => ((m) => wait.has(m.id) && (wait.get(m.id)(m), wait.delete(m.id)))(JSON.parse(e.data));
    const send = (method, params = {}) => new Promise((r) => (wait.set(++id, r), ws.send(JSON.stringify({ id, method, params }))));
    // page runs code in the panel: w and d are its window and document.
    const run = async (js) => {
      const r = await send("Runtime.evaluate", { expression: `(async () => { const f = document.querySelector("#active-frame"); if (!f || !f.contentWindow) return null; const w = f.contentWindow, d = f.contentDocument, $ = (q) => d.querySelector(q); const until = async (c, ms = 120000) => { const t = performance.now(); while (!c()) { if (performance.now() - t > ms) throw new Error("waited too long for " + c); await new Promise((r) => setTimeout(r, 4)); } }; ${js} })()`, awaitPromise: true, returnByValue: true });
      if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception.description);
      return r.result.result.value;
    };
    const heapMB = async (collect) => {
      if (collect) for (const m of ["enable", "collectGarbage", "disable"]) await send(`HeapProfiler.${m}`);
      return Math.round((await send("Runtime.getHeapUsage")).result.usedSize / 1048576);
    };

    while (!(await run(`return !!$(".tab-count") || !!$(".tour-card")`).catch(() => 0))) if (Date.now() - t0 > 300000) throw new Error("no map"); else await sleep(50);
    const out = { repository: path.basename(repo), head: execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), measured: new Date().toISOString(), openMs: Date.now() - t0 };
    out.commits = await run(`await until(() => ![...d.querySelectorAll(".top button")].some((b) => b.disabled)); const b = $(".tour-card header button"); if (b) b.click(); await until(() => !$(".tour-card") && $("canvas.track") && Number($("canvas.track").getAttribute("aria-valuemax")) > 1); w.longs = []; new w.PerformanceObserver((l) => l.getEntries().forEach((e) => w.longs.push(Math.round(e.duration)))).observe({ entryTypes: ["longtask"] }); return Number($("canvas.track").getAttribute("aria-valuemax"))`);
    const n = out.commits;
    await sleep(4000);
    out.heapStartMB = await heapMB(true);
    const longs = async () => ((l) => ({ n: l.length, median: median(l) || 0, max: Math.max(0, ...l) }))(await run(`const l = w.longs; w.longs = []; return l`));

    // Far apart, so that nothing was read ahead.
    say("jumps");
    const far = Array.from({ length: 10 }, (_, k) => Math.round(((k * 0.381966) % 1) * (n - 2)));
    out.jumpMs = await run(`const c = $("canvas.track"), o = []; c.setPointerCapture = () => {}; for (const i of ${JSON.stringify(far)}) { const r = c.getBoundingClientRect(), t = performance.now(); for (const type of ["pointerdown", "pointerup"]) c.dispatchEvent(new w.PointerEvent(type, { clientX: r.left + 8 + (i / ${n}) * (r.width - 16), clientY: r.top + 5, pointerId: 1, bubbles: true })); await until(() => $(".map-holder.past") && !$(".moment-note.wait") && Math.abs(Number(c.getAttribute("aria-valuenow")) - i) <= Math.ceil(${n} / r.width) + 1); o.push(Math.round(performance.now() - t)); await new Promise((r) => setTimeout(r, 1200)); } return o`);
    out.jumpMedianMs = median(out.jumpMs);
    out.jumpLongTasks = await longs();

    // One commit at a time, half a second apart, near the present.
    say("steps");
    out.stepMs = await run(`const c = $("canvas.track"), o = []; const key = (k) => w.document.body.dispatchEvent(new w.KeyboardEvent("keydown", { key: k, bubbles: true })); $(".moment .to-now").click(); await until(() => !$(".map-holder.past")); await new Promise((r) => setTimeout(r, 1000)); for (let k = 0; k < 20; k++) { const v = c.getAttribute("aria-valuenow"), t = performance.now(); key("ArrowLeft"); await until(() => c.getAttribute("aria-valuenow") !== v && !$(".moment-note.wait")); o.push(Math.round(performance.now() - t)); await new Promise((r) => setTimeout(r, 500)); } return o`);
    out.stepMedianMs = median(out.stepMs);
    out.stepLongTasks = await longs();

    // The whole history, from the first commit to the present.
    const play = async (label) => {
      say(label);
      await run(`if ($(".moment .to-now")) $(".moment .to-now").click(); await until(() => !$(".map-holder.past")); await new Promise((r) => setTimeout(r, 500)); w.longs = []; const p = (w.played = { frames: [], waited: 0, places: new Set(), from: performance.now() }); let last = 0; const frame = (t) => { if (last) { p.frames.push(t - last); if ($(".moment-note.wait")) p.waited += t - last; } last = t; p.places.add($("canvas.track").getAttribute("aria-valuenow")); if ($(".play").innerText === "止める" || performance.now() - p.from < 1000) w.requestAnimationFrame(frame); else p.ms = performance.now() - p.from; }; $(".play").click(); w.requestAnimationFrame(frame)`);
      let peak = 0, ended = false;
      for (const t = Date.now(); !ended && Date.now() - t < 900000; ) await sleep(1000), (peak = Math.max(peak, await heapMB(false))), (ended = await run(`return !!w.played.ms`));
      const r = await run(`const p = w.played, s = p.frames.sort((a, b) => a - b); return { ms: Math.round(p.ms || 0), places: p.places.size, waitedMs: Math.round(p.waited), frames: s.length, frameMedianMs: Math.round(s[s.length >> 1]), frameP99Ms: Math.round(s[Math.floor(s.length * 0.99)]), frameMaxMs: Math.round(s[s.length - 1]) }`);
      return { ended, ...r, heapPeakMB: peak, longTasks: await longs() };
    };
    out.play = await play("playback");
    out.playAgain = await play("playback again, read before");
    if (lens) {
      say("observer", lens);
      out.observer = await run(`[...d.querySelectorAll(".tab")].pop().click(); const t = performance.now(), o = {}; [...d.querySelectorAll(".tile")].find((t) => t.innerText.startsWith(${JSON.stringify(lens)})).click(); const state = () => $(".graph-state").textContent; const counting = () => / \\/ /.test(state()); await until(counting); o.firstMs = Math.round(performance.now() - t); await until(() => !counting(), 1800000); o.allMs = Math.round(performance.now() - t); o.text = $(".graph-head").innerText.split("\\n").join(" "); return o`);
      out.observerLongTasks = await longs();
    }
    await run(`if ($(".moment .to-now")) $(".moment .to-now").click()`);
    await sleep(62000); // back in the present for a minute, the past is let go
    out.heapRestMB = await heapMB(true);
    ws.close();
    return out;
  } finally {
    if (process.platform === "win32") try { execFileSync("taskkill", ["/pid", String(vscode.pid), "/t", "/f"], { stdio: "ignore" }); } catch {}
    else vscode.kill();
    await sleep(2000);
    try { fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch {}
  }
}

(async () => {
  for (let i = 0; i < +runs; i++) console.log(JSON.stringify(await measure(9500 + i + (process.pid % 400))));
})().catch((e) => (console.error(e), process.exit(1)));
