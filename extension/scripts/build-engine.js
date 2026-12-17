// Builds the Go engine into extension/bin so the extension can spawn it.
const { execFileSync } = require("child_process");
const path = require("path");

const exe = process.platform === "win32" ? "adhuc.exe" : "adhuc";
const out = path.join(__dirname, "..", "bin", exe);
execFileSync("go", ["build", "-o", out, "."], {
  cwd: path.join(__dirname, "..", "..", "engine"),
  stdio: "inherit",
});
console.log(`built ${out}`);
