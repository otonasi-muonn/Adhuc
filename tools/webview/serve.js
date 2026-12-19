// Serves the repository for the browser harness (index.html), and answers what
// the page asks about a project's past with the real engine:
//   node tools/webview/serve.js <project>   then open http://127.0.0.1:8765/tools/webview/
// /report, /history, /past?at=<ids> and /observed?observe=<id> are the engine's own output. (/report also
// runs the observers that came with <project>: use it on your own projects.)
const { spawn } = require("child_process");
const fs = require("fs");
const http = require("http");
const path = require("path");

const root = path.join(__dirname, "..", "..");
const project = path.resolve(process.argv[2] || root);
const exe = path.join(root, "extension", "bin", process.platform === "win32" ? "adhuc.exe" : "adhuc");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json" };

http
  .createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const args = {
      "/report": ["run", "--files", "--syntax", "--project"],
      "/history": ["history"],
      "/worktree": ["history", "--status"],
      "/past": ["history", "--at", url.searchParams.get("at") || "", "--have", "-"],
      "/observed": ["history", "--at", "-", "--observe", url.searchParams.get("observe") || "", "--project"],
    }[url.pathname];
    if (args) {
      const child = spawn(exe, [args[0], "--root", project, ...args.slice(1)], { stdio: ["pipe", "pipe", "inherit"] });
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      child.stdin.on("error", () => {});
      req.pipe(child.stdin);
      child.stdout.pipe(res);
      res.on("close", () => child.kill());
      return;
    }
    const file = path.join(root, decodeURIComponent(url.pathname), url.pathname.endsWith("/") ? "index.html" : "");
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) return res.writeHead(404).end();
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream", "cache-control": "no-store" });
    fs.createReadStream(file).pipe(res);
  })
  .listen(Number(process.env.PORT || 8765), "127.0.0.1");
