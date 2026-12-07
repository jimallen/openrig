import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const SCRIPT = join(REPO_ROOT, "scripts", "run-merge-gate.sh");

function makeFixtureRepo(root, censusNames = ["sample-census.test.ts"]) {
  const wt = join(root, "wt");
  const logs = join(root, "logs");
  mkdirSync(join(wt, "packages", "daemon", "test"), { recursive: true });
  mkdirSync(join(wt, "packages", "cli"), { recursive: true });
  mkdirSync(join(wt, "packages", "tui"), { recursive: true });
  writeFileSync(
    join(wt, "package.json"),
    JSON.stringify({ scripts: { "test:repo": "echo repo-ok" } }),
  );
  for (const name of censusNames) {
    writeFileSync(join(wt, "packages", "daemon", "test", name), "// census\n");
  }
  execFileSync("git", ["init", "-q"], { cwd: wt });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: wt });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: wt });
  execFileSync("git", ["add", "-A"], { cwd: wt });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: wt });
  return { wt, logs };
}

function runGate(wt, logs, envExtra = {}, workers = "6") {
  return spawnSync("bash", [SCRIPT, "--worktree", wt, "--log-dir", logs, "--workers", workers], {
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
      MERGE_GATE_TEST_REPO_CMD: "echo repo-should-not-run",
      MERGE_GATE_DAEMON_CMD: "echo daemon-should-not-run",
    });
    assert.equal(rBuild.status, 2);
    assert.match(rBuild.stdout, /build exit=2/);
    assert.match(rBuild.stdout, /HEAD after:/);
    assert.equal(existsSync(join(logs, "lint.log")), false);
    assert.equal(existsSync(join(logs, "test-repo.log")), false);
    assert.equal(existsSync(join(logs, "suite-daemon.log")), false);

    const logs2 = join(root, "logs2");
    const rLint = runGate(wt, logs2, {
      MERGE_GATE_BUILD_CMD: "echo build-ok",
      MERGE_GATE_LINT_CMD: "echo lint-boom; exit 3",
      MERGE_GATE_TEST_REPO_CMD: "echo repo-should-not-run",
      MERGE_GATE_DAEMON_CMD: "echo daemon-should-not-run",
    });
    assert.equal(rLint.status, 3);
    assert.match(rLint.stdout, /build exit=0/);
    assert.match(rLint.stdout, /lint exit=3/);
    assert.equal(existsSync(join(logs2, "test-repo.log")), false);
    assert.equal(existsSync(join(logs2, "suite-daemon.log")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("run-merge-gate runs test-repo serially before parallel cli+tui, finishes all suites on daemon failure, and scrubs ALL OPENRIG_*/RIGGED_* prefixes (F1/F5)", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-bnxp-par-"));
  try {
    const { wt, logs } = makeFixtureRepo(root);
    const marker = join(root, "repo-finished.flag");
    const res = runGate(wt, logs, {
      OPENRIG_SESSION_NAME: "leak@test",
      OPENRIG_mixed: "mixed-leak",
      "OPENRIG_bad.name": "dot-leak",
      "RIGGED_bad-name": "dash-leak",
      RIGGED_Port: "9999",
      MERGE_GATE_BUILD_CMD: "echo build-ok",
      MERGE_GATE_LINT_CMD: "echo lint-ok",
      MERGE_GATE_TEST_REPO_CMD: `sleep 0.15; touch "${marker}"; echo repo-done`,
      MERGE_GATE_DAEMON_CMD:
        'echo "✓ test/sample-census.test.ts (1 test) 5ms"; echo " FAIL  test/x.test.ts > boom"; node -e \'console.log("LEAKED=" + JSON.stringify(Object.keys(process.env).filter(k => k.startsWith("OPENRIG_") || k.startsWith("RIGGED_"))))\'; exit 1',
      MERGE_GATE_CLI_CMD: `test -f "${marker}" || exit 44; sleep 0.35; echo ' Test Files  1 passed (1)'; echo '      Tests  2 passed (2)'`,
      MERGE_GATE_TUI_CMD: `test -f "${marker}" || exit 45; sleep 0.35; echo ' Test Files  1 passed (1)'; echo '      Tests  3 passed (3)'`,
    });

    assert.equal(res.status, 1);
    assert.match(res.stdout, /test-repo exit=0/);
    assert.match(res.stdout, /suite-daemon exit=1/);
    assert.match(res.stdout, /suite-cli exit=0/);
    assert.match(res.stdout, /suite-tui exit=0/);
    assert.match(res.stdout, /census files in the daemon run: 1 {2}of 1 on disk/);
    const daemonLog = readFileSync(join(logs, "suite-daemon.log"), "utf8");
    assert.match(daemonLog, /LEAKED=\[\]/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("run-merge-gate rejects whitespace-only overrides, checks distinct census SETS, and enforces worker bounds 1..6 (F2/F3/F4)", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-bnxp-f234-"));
  try {
    const { wt, logs } = makeFixtureRepo(root, ["alpha-census.test.ts", "beta-census.test.ts"]);

    // F2: whitespace-only overrides on repo, CLI, or TUI MUST fail closed (exit 2), never exit 0!
    for (const varName of ["MERGE_GATE_TEST_REPO_CMD", "MERGE_GATE_CLI_CMD", "MERGE_GATE_TUI_CMD"]) {
      const rWs = runGate(wt, join(root, `logs-${varName}`), {
        MERGE_GATE_BUILD_CMD: "true",
        MERGE_GATE_LINT_CMD: "true",
        [varName]: "   \t  ",
      });
      assert.equal(rWs.status, 2, `${varName} whitespace-only must exit 2`);
      assert.match(rWs.stderr, new RegExp(varName));
    }

    // F3: 2 duplicate lines for alpha-census.test.ts with beta-census.test.ts missing MUST fail closed!
    const rDupCensus = runGate(wt, logs, {
      MERGE_GATE_BUILD_CMD: "true",
      MERGE_GATE_LINT_CMD: "true",
      MERGE_GATE_TEST_REPO_CMD: "true",
      MERGE_GATE_DAEMON_CMD:
        'echo "✓ test/alpha-census.test.ts (1 test) 5ms"; echo "✓ test/alpha-census.test.ts (1 test) 5ms"',
      MERGE_GATE_CLI_CMD: "true",
      MERGE_GATE_TUI_CMD: "true",
    });
    assert.equal(rDupCensus.status, 1);
    assert.match(rDupCensus.stdout, /census files in the daemon run: 1 {2}of 2 on disk/);
    assert.match(rDupCensus.stdout, /census check FAIL/);

    // F4: --workers 7 exceeds 6-worker slot -> refused exit 2
    const rTooMany = runGate(wt, join(root, "logs7"), {}, "7");
    assert.equal(rTooMany.status, 2);
    assert.match(rTooMany.stderr, /1\.\.6/);

    // F4: --workers 1 runs cli and tui serially and succeeds when both distinct census files ran!
    const cliDone = join(root, "cli-done.flag");
    const rOne = runGate(
      wt,
      join(root, "logs1"),
      {
        MERGE_GATE_BUILD_CMD: "true",
        MERGE_GATE_LINT_CMD: "true",
        MERGE_GATE_TEST_REPO_CMD: "true",
        MERGE_GATE_DAEMON_CMD:
          'echo "✓ test/alpha-census.test.ts (1 test) 5ms"; echo "✓ test/beta-census.test.ts (1 test) 5ms"',
        MERGE_GATE_CLI_CMD: `sleep 0.1; touch "${cliDone}"; echo "CLI_W=$VITEST_MAX_WORKERS"`,
        MERGE_GATE_TUI_CMD: `test -f "${cliDone}" || exit 55; echo "TUI_W=$VITEST_MAX_WORKERS"`,
      },
      "1",
    );
    assert.equal(rOne.status, 0);
    assert.match(readFileSync(join(root, "logs1", "suite-cli.log"), "utf8"), /CLI_W=1/);
    assert.match(readFileSync(join(root, "logs1", "suite-tui.log"), "utf8"), /TUI_W=1/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("run-merge-gate defaults skip duplicate daemon builds in lint and test-repo stages (workspaces-uhju)", () => {
  const src = readFileSync(SCRIPT, "utf8");
  assert.match(src, /MERGE_GATE_LINT_CMD\s+"node scripts\/run-typechecks\.mjs --concurrency \$WORKERS && npm run lint:eslint"/);
  assert.match(src, /MERGE_GATE_TEST_REPO_CMD\s+"node scripts\/run-test-repo\.mjs --skip-daemon-build --concurrency \$WORKERS"/);
  assert.doesNotMatch(src, /MERGE_GATE_LINT_CMD\s+"npm run lint"/);
  assert.doesNotMatch(src, /MERGE_GATE_TEST_REPO_CMD\s+"npm run test:repo"/);
});

test("run-merge-gate strips ANSI color codes when matching census lines and forces NO_COLOR=1", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-uhju-ansi-"));
  try {
    const { wt, logs } = makeFixtureRepo(root, ["alpha-census.test.ts"]);
    const res = runGate(wt, logs, {
      FORCE_COLOR: "1",
      MERGE_GATE_BUILD_CMD: "true",
      MERGE_GATE_LINT_CMD: "true",
      MERGE_GATE_TEST_REPO_CMD: "true",
      MERGE_GATE_DAEMON_CMD:
        'printf "\\033[32m✓\\033[39m test/alpha-census.test.ts (1 test) 5ms\\nNO_COLOR=%s FORCE_COLOR=%s\\n" "$NO_COLOR" "${FORCE_COLOR:-unset}"',
      MERGE_GATE_CLI_CMD: "true",
      MERGE_GATE_TUI_CMD: "true",
    }, "1");
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /census files in the daemon run: 1 {2}of 1 on disk/);
    const daemonLog = readFileSync(join(logs, "suite-daemon.log"), "utf8");
    assert.match(daemonLog, /NO_COLOR=1 FORCE_COLOR=unset/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("run-merge-gate census set comparison uses LC_ALL=C so UTF-8 locale collation never disagrees on hyphenated names", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-uhju-locale-"));
  try {
    // Under en_US.UTF-8, `sort -u` ignores `-` so `hosts-registry` sorts before `host-wiring`,
    // whereas JS `.sort()` (UTF-16/ASCII) sorts `-` (45) before `s` (115).
    const { wt, logs } = makeFixtureRepo(root, [
      "host-wiring-census.test.ts",
      "hosts-registry-path-census.test.ts",
    ]);
    const res = runGate(wt, logs, {
      LC_ALL: "en_US.UTF-8",
      LANG: "en_US.UTF-8",
      MERGE_GATE_BUILD_CMD: "true",
      MERGE_GATE_LINT_CMD: "true",
      MERGE_GATE_TEST_REPO_CMD: "true",
      MERGE_GATE_DAEMON_CMD:
        'echo "✓ test/hosts-registry-path-census.test.ts (1 test) 5ms"; echo "✓ test/host-wiring-census.test.ts (1 test) 5ms"',
      MERGE_GATE_CLI_CMD: "true",
      MERGE_GATE_TUI_CMD: "true",
    }, "1");
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /census files in the daemon run: 2 {2}of 2 on disk/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
