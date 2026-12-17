// Builds the Go engine for the extension.
//   node scripts/build-engine.js        this machine only: bin/adhuc(.exe)   (development)
//   node scripts/build-engine.js --all  every target: bin/<platform>-<arch>/  (packaging)
// The extension uses bin/<platform>-<arch>/ when it exists, else bin/.
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const engine = path.join(__dirname, "..", "..", "engine");
const bin = path.join(__dirname, "..", "bin");

// [Node's process.platform-process.arch, GOOS, GOARCH]
const TARGETS = [
  ["win32-x64", "windows", "amd64"],
  ["win32-arm64", "windows", "arm64"],
  ["darwin-x64", "darwin", "amd64"],
  ["darwin-arm64", "darwin", "arm64"],
  ["linux-x64", "linux", "amd64"],
  ["linux-arm64", "linux", "arm64"],
];

function build(out, env) {
  // -trimpath and -s -w: no local paths or debug tables in what is shipped.
  execFileSync("go", ["build", "-trimpath", "-ldflags=-s -w", "-o", out, "."], {
    cwd: engine,
    stdio: "inherit",
    env: { ...process.env, CGO_ENABLED: "0", ...env },
  });
  console.log(`built ${path.relative(process.cwd(), out)}`);
}

if (process.argv.includes("--all")) {
  for (const [target, goos, goarch] of TARGETS) {
    const dir = path.join(bin, target);
    fs.rmSync(dir, { recursive: true, force: true });
    build(path.join(dir, goos === "windows" ? "adhuc.exe" : "adhuc"), { GOOS: goos, GOARCH: goarch });
  }
} else {
  build(path.join(bin, process.platform === "win32" ? "adhuc.exe" : "adhuc"), {});
}
