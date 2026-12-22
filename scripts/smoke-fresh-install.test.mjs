// workspaces-ny5: scripts/smoke-fresh-install.sh's cleanup removes its own scratch folder and the one tarball this run packed,
// by the exact name npm pack printed, and never another *.tgz in the CLI package folder. Its cleanup() function is run alone
// under bash, against a temporary package folder (the script itself builds, packs and starts a daemon).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();


const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "smoke-fresh-install.sh");

/** The script's cleanup() function, as written there. */
function cleanupFunction() {
  const text = readFileSync(SCRIPT, "utf8");
  const start = text.indexOf("cleanup() {");
  const end = text.indexOf("\n}\n", start);
  assert.ok(start >= 0 && end > start, "smoke-fresh-install.sh defines cleanup()");
  return text.slice(start, end + 2);
}

/** @param {Readonly<Record<string, string>>} vars */
function runCleanup(vars) {
  const script = `set -euo pipefail\n${Object.entries(vars).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join("\n")}\n${cleanupFunction()}\ncleanup\n`;
  execFileSync("bash", ["-c", script], { stdio: "pipe" });
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ny5-smoke-cleanup-"));
  const cli = join(root, "cli");
  const work = join(root, "work");
  mkdirSync(cli);
  mkdirSync(join(work, "install"), { recursive: true });
  writeFileSync(join(cli, "openrig-cli-1.0.0.tgz"), "this run's\n");
  writeFileSync(join(cli, "openrig-cli-0.9.0.tgz"), "an earlier pack, not this run's\n");
  return { root, cli, work };
}

test("cleanup removes its scratch folder and only the tarball this run packed, by its exact name", () => {
  const f = fixture();
  try {
    runCleanup({ WORK: f.work, CLI_DIR: f.cli, TARBALL: "openrig-cli-1.0.0.tgz", DAEMON_PID: "" });
    assert.equal(existsSync(f.work), false);
    assert.equal(existsSync(join(f.cli, "openrig-cli-1.0.0.tgz")), false);
    assert.equal(readFileSync(join(f.cli, "openrig-cli-0.9.0.tgz"), "utf8"), "an earlier pack, not this run's\n");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("cleanup before npm pack ran (no tarball name) removes no tarball", () => {
  const f = fixture();
  try {
    runCleanup({ WORK: f.work, CLI_DIR: f.cli, TARBALL: "", DAEMON_PID: "" });
    assert.equal(existsSync(join(f.cli, "openrig-cli-1.0.0.tgz")), true);
    assert.equal(existsSync(join(f.cli, "openrig-cli-0.9.0.tgz")), true);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("cleanup leaves a tarball name that is a link, or that names a path, alone", () => {
  const f = fixture();
  try {
    const outside = join(f.root, "outside.tgz");
    writeFileSync(outside, "outside\n");
    symlinkSync(outside, join(f.cli, "linked.tgz"));
    runCleanup({ WORK: f.work, CLI_DIR: f.cli, TARBALL: "linked.tgz", DAEMON_PID: "" });
    assert.equal(existsSync(join(f.cli, "linked.tgz")), true);
    runCleanup({ WORK: join(f.root, "work2"), CLI_DIR: f.cli, TARBALL: "../outside.tgz", DAEMON_PID: "" });
    assert.equal(readFileSync(outside, "utf8"), "outside\n");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
