import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const SCRIPT = join(REPO_ROOT, "scripts", "run-merge-gate.sh");

function makeFixtureRepo(root) {
  const wt = join(root, "wt");
  const logs = join(root, "logs");
  mkdirSync(join(wt, "packages", "daemon", "test"), { recursive: true });
  mkdirSync(join(wt, "packages", "cli"), { recursive: true });
  mkdirSync(join(wt, "packages", "tui"), { recursive: true });
  writeFileSync(
    join(wt, "package.json"),
    JSON.stringify({ scripts: { "test:repo": "npm run build -w packages/daemon && echo repo-ok" } }),
  );
  writeFileSync(join(wt, "packages", "daemon", "test", "sample-census.test.ts"), "// census\n");
  execFileSync("git", ["init", "-q"], { cwd: wt });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: wt });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: wt });
  execFileSync("git", ["add", "-A"], { cwd: wt });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: wt });
  return { wt, logs };
}

function runGate(wt, logs, envExtra = {}) {
  return spawnSync("bash", [SCRIPT, "--worktree", wt, "--log-dir", logs, "--workers", "6"], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      ...envExtra,
    },
  });
}

test("run-merge-gate fails fast on build or lint failure without starting test suites", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-bnxp-ff-"));
  try {
    const { wt, logs } = makeFixtureRepo(root);
    const rBuild = runGate(wt, logs, {
      MERGE_GATE_BUILD_CMD: "echo build-boom; exit 2",
      MERGE_GATE_LINT_CMD: "echo lint-should-not-run",
      MERGE_GATE_DAEMON_CMD: "echo daemon-should-not-run",
    });
    assert.equal(rBuild.status, 2);
    assert.match(rBuild.stdout, /build exit=2/);
    assert.match(rBuild.stdout, /HEAD after:/);
    assert.equal(existsSync(join(logs, "lint.log")), false);
    assert.equal(existsSync(join(logs, "suite-daemon.log")), false);

    const logs2 = join(root, "logs2");
    const rLint = runGate(wt, logs2, {
      MERGE_GATE_BUILD_CMD: "echo build-ok",
      MERGE_GATE_LINT_CMD: "echo lint-boom; exit 3",
      MERGE_GATE_DAEMON_CMD: "echo daemon-should-not-run",
    });
    assert.equal(rLint.status, 3);
    assert.match(rLint.stdout, /build exit=0/);
    assert.match(rLint.stdout, /lint exit=3/);
    assert.equal(existsSync(join(logs2, "suite-daemon.log")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("run-merge-gate runs ALL test suites to completion even when suite-daemon fails, scrubs env, and runs tail in parallel", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-bnxp-par-"));
  try {
    const { wt, logs } = makeFixtureRepo(root);
    const t0 = Date.now();
    const res = runGate(wt, logs, {
      OPENRIG_SESSION_NAME: "leak@test",
      RIGGED_PORT: "9999",
      MERGE_GATE_BUILD_CMD: "echo build-ok",
      MERGE_GATE_LINT_CMD: "echo lint-ok",
      MERGE_GATE_DAEMON_CMD:
        'echo "✓ test/sample-census.test.ts (1 test) 5ms"; echo " FAIL  test/x.test.ts > boom"; echo " OPENRIG=${OPENRIG_SESSION_NAME:-clean} RIGGED=${RIGGED_PORT:-clean}"; exit 1',
      MERGE_GATE_TEST_REPO_CMD: "sleep 0.35; echo repo-done",
      MERGE_GATE_CLI_CMD: "sleep 0.35; echo ' Test Files  1 passed (1)'; echo '      Tests  2 passed (2)'",
      MERGE_GATE_TUI_CMD: "sleep 0.35; echo ' Test Files  1 passed (1)'; echo '      Tests  3 passed (3)'",
    });
    const elapsedMs = Date.now() - t0;

    // Non-zero exit because daemon failed, YET all three tail stages still ran to completion!
    assert.equal(res.status, 1);
    assert.match(res.stdout, /suite-daemon exit=1/);
    assert.match(res.stdout, /test-repo exit=0/);
    assert.match(res.stdout, /suite-cli exit=0/);
    assert.match(res.stdout, /suite-tui exit=0/);
    assert.match(res.stdout, /census files in the daemon run: 1 {2}of 1 on disk/);
    assert.match(res.stdout, /HEAD before:/);
    assert.match(res.stdout, /HEAD after:/);
    // Env scrubbed inside gate stages
    const daemonLog = readFileSync(join(logs, "suite-daemon.log"), "utf8");
    assert.match(daemonLog, /OPENRIG=clean RIGGED=clean/);
    // 3 x 0.35s serial would take >= 1.05s; parallel finishes well under 0.95s
    assert.ok(elapsedMs < 950, `expected parallel tail < 950ms, took ${elapsedMs}ms`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
