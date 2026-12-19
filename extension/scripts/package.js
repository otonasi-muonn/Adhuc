// Packages the extension as adhuc-<version>.vsix: the engine for every
// platform, third-party notices, and the repository's README / CHANGELOG /
// LICENSE. What goes in is checked against an allowlist, and no file may
// contain this machine's paths.
//
//   ADHUC_GIT_REF  the tag or branch README links and images point to (default: main)
//
// Versions with an odd minor number (0.1.x, 0.3.x) are packaged as
// pre-releases and even ones (0.2.x) as releases, as the VS Code docs
// recommend: the Marketplace takes only major.minor.patch.
const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ext = path.join(__dirname, "..");
const root = path.join(ext, "..");
const REPO = "https://github.com/otonasi-muonn/Adhuc";
const node = (script, args) => execFileSync(process.execPath, [script, ...args], { cwd: ext, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
const vsce = path.join(path.dirname(require.resolve("@vscode/vsce/package.json")), "vsce");
const tsc = path.join(path.dirname(require.resolve("typescript/package.json")), "bin", "tsc");

const ALLOWED = [
  /^package\.json$/,
  /^README\.md$/,
  /^CHANGELOG\.md$/,
  /^LICENSE$/,
  /^THIRD_PARTY_NOTICES\.txt$/,
  /^images\/icon\.png$/,
  /^media\/(main|model|sim|map|past|trend|timeline)\.js$/,
  /^media\/main\.css$/,
  /^media\/tour\.txt$/,
  /^out\/(extension|tour)\.js$/,
  /^bin\/(win32|darwin|linux)-(x64|arm64)\/adhuc(\.exe)?$/,
];

process.stdout.write(node(path.join(__dirname, "build-engine.js"), ["--all"]));
// vsce takes these from the extension folder; the repository root has the originals.
for (const f of ["LICENSE", "README.md", "CHANGELOG.md"]) {
  fs.copyFileSync(path.join(root, f), path.join(ext, f));
}
node(tsc, ["-p", "."]);

const { version } = JSON.parse(fs.readFileSync(path.join(ext, "package.json"), "utf8"));
const preRelease = Number(version.split(".")[1]) % 2 === 1;
const ref = process.env.ADHUC_GIT_REF || "main";

// 1. Only the files the extension needs.
const files = node(vsce, ["ls", "--no-dependencies"]).split(/\r?\n/).filter(Boolean).map((f) => f.replace(/\\/g, "/"));
const unexpected = files.filter((f) => !ALLOWED.some((re) => re.test(f)));
const binaries = files.filter((f) => f.startsWith("bin/"));
if (unexpected.length || binaries.length !== 6) {
  throw new Error(`unexpected package contents:\n  extra: ${unexpected.join(", ") || "-"}\n  engines: ${binaries.length} of 6`);
}

// 2. Nothing that reveals where or by whom it was built.
const local = [ext, root, os.homedir()].flatMap((p) => [p, p.replace(/\\/g, "/"), p.replace(/\\/g, "\\\\")]);
for (const f of files) {
  const data = fs.readFileSync(path.join(ext, f)).toString("latin1");
  const hit = local.find((p) => p.length > 3 && data.includes(p));
  if (hit) {
    throw new Error(`${f} contains a local path (${hit})`);
  }
}

// 3. Package.
const out = `adhuc-${version}.vsix`;
process.stdout.write(
  node(vsce, [
    "package",
    "--no-dependencies",
    "--baseContentUrl", `${REPO}/blob/${ref}/`,
    "--baseImagesUrl", `${REPO}/raw/${ref}/`,
    ...(preRelease ? ["--pre-release"] : []),
    "-o", out,
  ]),
);
console.log(`${out}: ${files.length} files, ${preRelease ? "pre-release" : "release"}, links to ${ref}`);
