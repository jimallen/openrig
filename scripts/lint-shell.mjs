import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { ensureShellcheck } from "./shellcheck-tool.mjs";

// Discover from git, not executable bits: a tracked script must not evade the gate.
const tracked = spawnSync("git", ["ls-files", "--cached", "-z"], { encoding: "utf8" });
if (tracked.error || tracked.status !== 0) {
  console.error("lint:shell: cannot enumerate tracked files", tracked.error ?? tracked.stderr);
  process.exit(tracked.status || 1);
}
const scripts = tracked.stdout.split("\0").filter(Boolean).filter((file) => {
  if (file.endsWith(".sh")) return true;
  const fd = openSync(file, "r");
  const buffer = Buffer.alloc(1024);
  let length;
  try { length = readSync(fd, buffer, 0, buffer.length, 0); } finally { closeSync(fd); }
  const firstLine = buffer.toString("utf8", 0, length).split("\n", 1)[0] ?? "";
  return /^#!.*(?:^|[\s/])(?:ba|da|k|z|a)?sh(?:\s|$)/.test(firstLine);
});
if (scripts.length === 0) {
  console.error("lint:shell: no tracked shell scripts found");
  process.exit(1);
}
for (const file of scripts) {
  if (/#[ \t]*shellcheck[ \t]+[^\s=]+[ \t]*=/.test(readFileSync(file, "utf8"))) {
    console.error(`lint:shell: ShellCheck directive in ${file}`);
    process.exit(1);
  }
}
const checkerEnv = { ...process.env };
delete checkerEnv["SHELLCHECK_OPTS"];
/** @type {string} */
let checker;
try { checker = await ensureShellcheck(); }
catch (error) { console.error(`lint:shell: cannot provision ShellCheck: ${error instanceof Error ? error.message : String(error)}`); process.exit(1); }
const version = spawnSync(checker, ["--version"], { encoding: "utf8", env: checkerEnv });
if (version.error || version.status !== 0 || !/^version: 0\.11\.0$/m.test(version.stdout)) {
  console.error("lint:shell: ShellCheck 0.11.0 is required", version.error ?? version.stderr);
  process.exit(1);
}
console.log(`lint:shell: checking ${scripts.length} tracked shell scripts with ShellCheck 0.11.0`);
const check = spawnSync(checker, ["--norc", "-o", "all", "--", ...scripts], { stdio: "inherit", env: checkerEnv });
if (check.error) console.error(`lint:shell: cannot run shellcheck: ${check.error.message}`);
process.exit(check.status ?? 1);
