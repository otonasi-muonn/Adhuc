// Builds the Go engine for the extension.
//   node scripts/build-engine.js        this machine only: bin/adhuc(.exe)   (development)
//   node scripts/build-engine.js --all  every target: bin/<platform>-<arch>/  (packaging)
// The extension uses bin/<platform>-<arch>/ when it exists, else bin/.
// --all also writes THIRD_PARTY_NOTICES.txt for what the binaries contain.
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

// The tree-sitter grammars engine/syntax.go imports.
const GRAMMARS = ["javascript", "typescript", "tsx"];

const go = (args, env = {}) => execFileSync("go", args, { cwd: engine, encoding: "utf8", env: { ...process.env, ...env } });

function build(out, env) {
  // -trimpath and -s -w: no local paths or debug tables in what is shipped.
  execFileSync("go", ["build", "-trimpath", "-ldflags=-s -w", "-o", out, "."], {
    cwd: engine,
    stdio: "inherit",
    env: { ...process.env, CGO_ENABLED: "0", ...env },
  });
  console.log(`built ${path.relative(process.cwd(), out)}`);
}

// The licenses of everything linked into the binaries, read from the
// binaries themselves (go version -m) and the module cache: the Go runtime
// and the dependencies are BSD-3-Clause / MIT, which ask for their notices to
// travel with binary copies.
function writeNotices(binaries) {
  const modules = new Map();
  let goVersion = "";
  for (const b of binaries) {
    const lines = go(["version", "-m", b]).split("\n");
    goVersion = lines[0].split(": ").pop().trim(); // "<file>: go1.25.6"
    for (const line of lines) {
      const f = line.trim().split(/\s+/);
      if (f[0] === "dep") modules.set(`${f[1]}@${f[2]}`, { path: f[1], version: f[2] });
    }
  }
  const cache = go(["env", "GOMODCACHE"]).trim();
  const goroot = go(["env", "GOROOT"]).trim();
  const escape = (p) => p.replace(/[A-Z]/g, (c) => "!" + c.toLowerCase());
  const licenseIn = (dir) => {
    const name = ["LICENSE", "LICENSE.md", "LICENSE.txt", "COPYING"].find((n) => fs.existsSync(path.join(dir, n)));
    if (!name) throw new Error(`no license file in ${dir}`);
    return fs.readFileSync(path.join(dir, name), "utf8").trim();
  };
  const sections = [
    ["Go standard library and runtime", goVersion, "https://go.dev/", licenseIn(goroot)],
    ...[...modules.values()]
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((m) => [m.path, m.version, `https://pkg.go.dev/${m.path}`, licenseIn(path.join(cache, `${escape(m.path)}@${m.version}`))]),
  ];
  // gotreesitter carries tree-sitter grammar tables; the engine links only
  // the grammars it imports (engine/syntax.go). Their licenses come from
  // gotreesitter's own audit file, and a copyleft one stops the build.
  const gts = [...modules.values()].find((m) => m.path === "github.com/odvcencio/gotreesitter");
  if (gts) {
    const dir = path.join(cache, `${escape(gts.path)}@${gts.version}`);
    const audit = JSON.parse(fs.readFileSync(path.join(dir, "licenses", "grammars.json"), "utf8")).entries;
    for (const name of GRAMMARS) {
      const g = audit.find((e) => e.name === name);
      if (!g || g.copyleft || g.spdx !== "MIT") throw new Error(`grammar ${name}: unexpected license ${g && g.spdx}`);
      const text = fs.readFileSync(path.join(dir, "licenses", "texts", "MIT.txt"), "utf8").trim();
      sections.push([`tree-sitter grammar "${name}" (in gotreesitter)`, g.ref.slice(0, 12), g.repo, `${g.copyright_holders.join("\n")}\n\n${text}`]);
    }
  }
  const text = [
    "Adhuc's engine binaries (bin/*) include the following third-party software.",
    "",
    ...sections.map(([name, version, url, license]) => [`${"-".repeat(72)}`, `${name} ${version}`, url, "", license, ""].join("\n")),
  ].join("\n");
  const out = path.join(__dirname, "..", "THIRD_PARTY_NOTICES.txt");
  fs.writeFileSync(out, text);
  console.log(`wrote ${path.relative(process.cwd(), out)} (${sections.length} components)`);
}

if (process.argv.includes("--all")) {
  const built = [];
  for (const [target, goos, goarch] of TARGETS) {
    const dir = path.join(bin, target);
    fs.rmSync(dir, { recursive: true, force: true });
    const out = path.join(dir, goos === "windows" ? "adhuc.exe" : "adhuc");
    build(out, { GOOS: goos, GOARCH: goarch });
    built.push(out);
  }
  writeNotices(built);
} else {
  // The extension prefers bin/<platform>-<arch>/ when it exists; engines left
  // there by an earlier packaging would shadow this build.
  for (const [target] of TARGETS) fs.rmSync(path.join(bin, target), { recursive: true, force: true });
  build(path.join(bin, process.platform === "win32" ? "adhuc.exe" : "adhuc"), {});
}
