import { hermeticGitEnv, scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

scrubInheritedGitEnv();

const REPO_ROOT = resolve(import.meta.dirname, "..");
const SCRIPT = join(REPO_ROOT, "scripts", "run-merge-gate.sh");

/**
 * @param {string} root
 * @param {string[]} [censusNames]
 */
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
  execFileSync("git", ["init", "-q"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["config", "user.email", "test@example.com"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["config", "user.name", "Test"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["add", "-A"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["commit", "-q", "-m", "init"], { env: hermeticGitEnv(), cwd: wt });
  return { wt, logs };
}

/**
 * @param {string} wt
 * @param {string} logs
 * @param {NodeJS.ProcessEnv} [envExtra]
 * @param {string} [workers]
 */
function runGate(wt, logs, envExtra = {}, workers = "6") {
  return spawnSync("bash", [SCRIPT, "--worktree", wt, "--log-dir", logs, "--workers", workers], {
    encoding: "utf8",
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: process.env["HOME"] ?? "",
      ...envExtra,
    },
  });
}

test("run-merge-gate runs Python wheel setup before lint and stops on setup failure", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-python-setup-stage-"));
  try {
    const { wt, logs } = makeFixtureRepo(root);
    const result = runGate(wt, logs, {
      MERGE_GATE_BUILD_CMD: "echo build-ok",
      MERGE_GATE_PYTHON_SETUP_CMD: "echo setup-failed; exit 7",
      MERGE_GATE_LINT_CMD: "echo lint-should-not-run",
      MERGE_GATE_TEST_REPO_CMD: "true",
      MERGE_GATE_DAEMON_CMD: 'echo "✓ test/sample-census.test.ts (1 test) 5ms"',
      MERGE_GATE_CLI_CMD: "true",
      MERGE_GATE_TUI_CMD: "true",
    });
    assert.equal(result.status, 7, result.stdout + result.stderr);
    assert.match(result.stdout, /python-setup exit=7/);
    assert.match(readFileSync(join(logs, "python-setup.log"), "utf8"), /setup-failed/);
    assert.equal(existsSync(join(logs, "lint.log")), false);
    assert.equal(existsSync(join(logs, "test-repo.log")), false);
    const marker = join(root, "setup-complete");
    const success = runGate(wt, join(root, "success"), {
      MERGE_GATE_BUILD_CMD: "true",
      MERGE_GATE_PYTHON_SETUP_CMD: `touch "${marker}"`,
      MERGE_GATE_LINT_CMD: `test -f "${marker}"`,
      MERGE_GATE_TEST_REPO_CMD: "true",
      MERGE_GATE_DAEMON_CMD: 'echo "✓ test/sample-census.test.ts (1 test) 5ms"',
      MERGE_GATE_CLI_CMD: "true",
      MERGE_GATE_TUI_CMD: "true",
    });
    assert.equal(success.status, 0, success.stdout + success.stderr);
    assert.match(success.stdout, /python-setup exit=0/);
    assert.match(success.stdout, /lint exit=0/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("run-merge-gate fails fast on build or lint failure without starting test suites", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-bnxp-ff-"));
  try {
    const { wt, logs } = makeFixtureRepo(root);
    const rBuild = runGate(wt, logs, {
      MERGE_GATE_PYTHON_SETUP_CMD: "true",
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
      MERGE_GATE_PYTHON_SETUP_CMD: "true",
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
      MERGE_GATE_PYTHON_SETUP_CMD: "true",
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
    for (const varName of ["MERGE_GATE_PYTHON_SETUP_CMD", "MERGE_GATE_TEST_REPO_CMD", "MERGE_GATE_CLI_CMD", "MERGE_GATE_TUI_CMD"]) {
      const rWs = runGate(wt, join(root, `logs-${varName}`), {
        MERGE_GATE_PYTHON_SETUP_CMD: "true",
        MERGE_GATE_BUILD_CMD: "true",
        MERGE_GATE_LINT_CMD: "true",
        [varName]: "   \t  ",
      });
      assert.equal(rWs.status, 2, `${varName} whitespace-only must exit 2`);
      assert.match(rWs.stderr, new RegExp(varName));
    }

    // F3: 2 duplicate lines for alpha-census.test.ts with beta-census.test.ts missing MUST fail closed!
    const rDupCensus = runGate(wt, logs, {
      MERGE_GATE_PYTHON_SETUP_CMD: "true",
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
        MERGE_GATE_PYTHON_SETUP_CMD: "true",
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
  assert.match(src, /MERGE_GATE_LINT_CMD\s+"node scripts\/run-typechecks\.mjs --concurrency \$\{WORKERS\} && npm run lint:eslint && npm run lint:shell && npm run lint:python"/);
  assert.match(src, /MERGE_GATE_TEST_REPO_CMD\s+"node scripts\/run-test-repo\.mjs --skip-daemon-build --concurrency \$\{WORKERS\}"/);
  assert.doesNotMatch(src, /MERGE_GATE_LINT_CMD\s+"npm run lint"/);
  assert.doesNotMatch(src, /MERGE_GATE_TEST_REPO_CMD\s+"npm run test:repo"/);
});

test("run-merge-gate strips ANSI color codes when matching census lines and forces NO_COLOR=1", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-uhju-ansi-"));
  try {
    const { wt, logs } = makeFixtureRepo(root, ["alpha-census.test.ts"]);
    const res = runGate(wt, logs, {
      FORCE_COLOR: "1",
      MERGE_GATE_PYTHON_SETUP_CMD: "true",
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
      MERGE_GATE_PYTHON_SETUP_CMD: "true",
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

/**
 * @param {string} root
 * @param {string} argvLogPath
 */
function makeStubNpxBin(root, argvLogPath) {
  const binDir = join(root, "stub-bin");
  mkdirSync(binDir, { recursive: true });
  const npxPath = join(binDir, "npx");
  // Stub npx records cwd + argv as JSON lines and prints a census pass line when invoked inside packages/daemon.
  writeFileSync(
    npxPath,
    [
      "#!/usr/bin/env node",
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      `fs.appendFileSync(${JSON.stringify(argvLogPath)}, JSON.stringify({ cwd: path.basename(process.cwd()), args: process.argv.slice(2) }) + "\\n");`,
      'if (path.basename(process.cwd()) === "daemon") {',
      '  const files = fs.readdirSync(path.join(process.cwd(), "test")).filter(f => f.includes("census") && f.endsWith(".test.ts")).sort();',
      '  for (const f of files) console.log(`✓ test/${f} (1 test) 1ms`);',
      "}",
      'console.log(" Test Files  1 passed (1)");',
      'console.log("      Tests  1 passed (1)");',
    ].join("\n"),
    { mode: 0o755 },
  );
  return binDir;
}

/** @param {string} root */
function makeQlw7FixtureRepo(root) {
  const wt = join(root, "wt");
  const nightlyDir = join(root, "nightly");
  mkdirSync(join(wt, "packages", "daemon", "src", "domain"), { recursive: true });
  mkdirSync(join(wt, "packages", "daemon", "test"), { recursive: true });
  mkdirSync(join(wt, "packages", "cli", "test"), { recursive: true });
  mkdirSync(join(wt, "packages", "tui", "test"), { recursive: true });
  mkdirSync(nightlyDir, { recursive: true });

  writeFileSync(join(wt, "package.json"), JSON.stringify({ name: "fixture" }));
  writeFileSync(join(wt, "packages", "daemon", "src", "domain", "leaf.ts"), "export function leafWork() { return 1; }\n");
  writeFileSync(join(wt, "packages", "daemon", "src", "domain", "event-bus.ts"), "export class EventBus {}\n");
  writeFileSync(join(wt, "packages", "daemon", "test", "alpha-census.test.ts"), "// census\n");
  writeFileSync(join(wt, "packages", "daemon", "test", "message-pump-census.real.test.ts"), "// census + real\n");
  writeFileSync(join(wt, "packages", "daemon", "test", "leaf-reach.real.test.ts"), 'import { leafWork } from "../src/domain/leaf.js";\nconsole.log(leafWork);\n');
  writeFileSync(join(wt, "packages", "daemon", "test", "unrelated.real.test.ts"), "// unrelated slow daemon test\n");
  writeFileSync(join(wt, "packages", "daemon", "test", "fast.test.ts"), "// fast unit test\n");
  writeFileSync(join(wt, "packages", "cli", "test", "cli-unrelated.real.test.ts"), "// unrelated slow cli test\n");
  writeFileSync(join(wt, "packages", "tui", "test", "tui-unrelated.real.test.ts"), "// unrelated slow tui test\n");

  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  writeFileSync(
    join(nightlyDir, "2026-12-08.md"),
    [
      "# Nightly full gate, 2026-12-08",
      "",
      "- **Verdict: GREEN**",
      "- release-7: `9c06ff3edda51ec5bcd3c02d6b3e630eea5f21d6`",
      `- Started ${nowIso}, ended ${nowIso}, wall 10s (0 min)`,
      "",
    ].join("\n"),
  );

  execFileSync("git", ["init", "-q"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["config", "user.email", "test@example.com"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["config", "user.name", "Test"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["add", "-A"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["commit", "-q", "-m", "base"], { env: hermeticGitEnv(), cwd: wt });
  const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { env: hermeticGitEnv(), cwd: wt, encoding: "utf8" }).trim();

  writeFileSync(join(wt, "packages", "daemon", "src", "domain", "leaf.ts"), "export function leafWork() { return 2; }\n");
  execFileSync("git", ["add", "-A"], { env: hermeticGitEnv(), cwd: wt });
  execFileSync("git", ["commit", "-q", "-m", "leaf edit"], { env: hermeticGitEnv(), cwd: wt });
  return { wt, nightlyDir, baseSha };
}

test("workspaces-qlw7 + w0jx7: selector is ON by default (narrowing only slow non-census files) and --full / MERGE_GATE_REACH_ONLY=0 runs the full suite unchanged", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-qlw7-gate-"));
  try {
    const { wt, nightlyDir, baseSha } = makeQlw7FixtureRepo(root);
    const fullLog = join(root, "npx-full.jsonl");
    const fullBin = makeStubNpxBin(join(root, "bin-full"), fullLog);

    // 1. Explicit full override (--full): exact full vitest args, zero --exclude
    const rFull = spawnSync(
      "bash",
      [SCRIPT, "--worktree", wt, "--log-dir", join(root, "logs-full"), "--workers", "2", "--full"],
      {
        encoding: "utf8",
        env: {
          PATH: `${fullBin}:${process.env["PATH"] ?? ""}`,
          HOME: process.env["HOME"] ?? "",
          MERGE_GATE_PYTHON_SETUP_CMD: "true",
          MERGE_GATE_BUILD_CMD: "true",
          MERGE_GATE_LINT_CMD: "true",
          MERGE_GATE_TEST_REPO_CMD: "true",
          MERGE_GATE_BASE: baseSha,
          MERGE_GATE_NIGHTLY_DIR: nightlyDir,
        },
      },
    );
    assert.equal(rFull.status, 0, rFull.stdout + rFull.stderr);
    const fullInvocations = readFileSync(fullLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      fullInvocations.sort((a, b) => a.cwd.localeCompare(b.cwd)),
      [
        { cwd: "cli", args: ["vitest", "run", "--maxWorkers=1"] },
        { cwd: "daemon", args: ["vitest", "run", "--maxWorkers=2"] },
        { cwd: "tui", args: ["vitest", "run", "--maxWorkers=1"] },
      ],
    );
    assert.match(rFull.stdout, /gate-selector: mode=full/);

    // 2. Default (reach-only, no --reach-only flag needed): narrows only non-reaching slow files, keeps census + fast + reaching slow
    const optInLog = join(root, "npx-optin.jsonl");
    const optInBin = makeStubNpxBin(join(root, "bin-optin"), optInLog);
    const optInLogsDir = join(root, "logs-optin");
    const rOptIn = spawnSync(
      "bash",
      [
        SCRIPT,
        "--worktree", wt,
        "--log-dir", optInLogsDir,
        "--workers", "2",
        "--base", baseSha,
        "--nightly-dir", nightlyDir,
      ],
      {
        encoding: "utf8",
        env: {
          PATH: `${optInBin}:${process.env["PATH"] ?? ""}`,
          HOME: process.env["HOME"] ?? "",
          MERGE_GATE_PYTHON_SETUP_CMD: "true",
          MERGE_GATE_BUILD_CMD: "true",
          MERGE_GATE_LINT_CMD: "true",
          MERGE_GATE_TEST_REPO_CMD: "true",
        },
      },
    );
    assert.equal(rOptIn.status, 0, rOptIn.stdout + rOptIn.stderr);
    assert.match(rOptIn.stdout, /gate-selector: mode=reach-only/);
    assert.match(rOptIn.stdout, /NOT RUN/);
    assert.match(rOptIn.stdout, /test\/unrelated\.real\.test\.ts/);
    assert.match(rOptIn.stdout, /census files in the daemon run: 2 {2}of 2 on disk/);

    const optInInvocations = readFileSync(optInLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .sort((a, b) => a.cwd.localeCompare(b.cwd));
    assert.deepEqual(optInInvocations, [
      { cwd: "cli", args: ["vitest", "run", "--maxWorkers=1", "--exclude", "test/cli-unrelated.real.test.ts"] },
      { cwd: "daemon", args: ["vitest", "run", "--maxWorkers=2", "--exclude", "test/unrelated.real.test.ts"] },
      { cwd: "tui", args: ["vitest", "run", "--maxWorkers=1", "--exclude", "test/tui-unrelated.real.test.ts"] },
    ]);
    assert.equal(existsSync(join(optInLogsDir, "gate-selection.json")), true);

    // 3. Shared artery edit falls back to full suite even under MERGE_GATE_REACH_ONLY=1
    writeFileSync(join(wt, "packages", "daemon", "src", "domain", "event-bus.ts"), "export class EventBus { v = 2; }\n");
    execFileSync("git", ["add", "-A"], { env: hermeticGitEnv(), cwd: wt });
    execFileSync("git", ["commit", "-q", "-m", "touch event-bus"], { env: hermeticGitEnv(), cwd: wt });

    const arteryLog = join(root, "npx-artery.jsonl");
    const arteryBin = makeStubNpxBin(join(root, "bin-artery"), arteryLog);
    const rArtery = spawnSync(
      "bash",
      [SCRIPT, "--worktree", wt, "--log-dir", join(root, "logs-artery"), "--workers", "2", "--base", baseSha, "--nightly-dir", nightlyDir],
      {
        encoding: "utf8",
        env: {
          PATH: `${arteryBin}:${process.env["PATH"] ?? ""}`,
          HOME: process.env["HOME"] ?? "",
          MERGE_GATE_REACH_ONLY: "1",
          MERGE_GATE_PYTHON_SETUP_CMD: "true",
          MERGE_GATE_BUILD_CMD: "true",
          MERGE_GATE_LINT_CMD: "true",
          MERGE_GATE_TEST_REPO_CMD: "true",
        },
      },
    );
    assert.equal(rArtery.status, 0, rArtery.stdout + rArtery.stderr);
    assert.match(rArtery.stdout, /gate-selector: mode=full/);
    assert.match(rArtery.stdout, /event-bus/);
    const arteryInvocations = readFileSync(arteryLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .sort((a, b) => a.cwd.localeCompare(b.cwd));
    assert.deepEqual(arteryInvocations, [
      { cwd: "cli", args: ["vitest", "run", "--maxWorkers=1"] },
      { cwd: "daemon", args: ["vitest", "run", "--maxWorkers=2"] },
      { cwd: "tui", args: ["vitest", "run", "--maxWorkers=1"] },
    ]);

    // 4. RED nightly and STALE (>26 h) nightly each force fallback to full suite under --reach-only
    const redDir = join(root, "nightly-red");
    mkdirSync(redDir, { recursive: true });
    const freshIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    writeFileSync(
      join(redDir, "2026-12-08.md"),
      `# Nightly full gate, 2026-12-08\n\n- **Verdict: RED (gate exit 1)**\n- Started ${freshIso}, ended ${freshIso}, wall 10s (0 min)\n`,
    );
    const staleDir = join(root, "nightly-stale");
    mkdirSync(staleDir, { recursive: true });
    const oldIso = new Date(Date.now() - 27 * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
    writeFileSync(
      join(staleDir, "2026-12-06.md"),
      `# Nightly full gate, 2026-12-06\n\n- **Verdict: GREEN**\n- Started ${oldIso}, ended ${oldIso}, wall 10s (0 min)\n`,
    );

    // Reset repo to leaf-only commit (no artery touched) so nightly is the SOLE fallback trigger.
    execFileSync("git", ["reset", "--hard", "HEAD~1"], { env: hermeticGitEnv(), cwd: wt });
    /** @type {[label: string, dir: string, expectedPat: RegExp][]} */
    const nightlyCases = [
      ["red", redDir, /nightly RED/],
      ["stale", staleDir, /nightly STALE/],
    ];
    for (const [label, dir, expectedPat] of nightlyCases) {
      const nLog = join(root, `npx-${label}.jsonl`);
      const nBin = makeStubNpxBin(join(root, `bin-${label}`), nLog);
      const rNightly = spawnSync(
        "bash",
        [SCRIPT, "--worktree", wt, "--log-dir", join(root, `logs-${label}`), "--workers", "2", "--reach-only", "--base", baseSha, "--nightly-dir", dir],
        {
          encoding: "utf8",
          env: {
            PATH: `${nBin}:${process.env["PATH"] ?? ""}`,
            HOME: process.env["HOME"] ?? "",
            MERGE_GATE_PYTHON_SETUP_CMD: "true",
            MERGE_GATE_BUILD_CMD: "true",
            MERGE_GATE_LINT_CMD: "true",
            MERGE_GATE_TEST_REPO_CMD: "true",
          },
        },
      );
      assert.equal(rNightly.status, 0, rNightly.stdout + rNightly.stderr);
      assert.match(rNightly.stdout, /gate-selector: mode=full/);
      assert.match(rNightly.stdout, expectedPat);
      const nInvocations = readFileSync(nLog, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .sort((a, b) => a.cwd.localeCompare(b.cwd));
      assert.deepEqual(nInvocations, [
        { cwd: "cli", args: ["vitest", "run", "--maxWorkers=1"] },
        { cwd: "daemon", args: ["vitest", "run", "--maxWorkers=2"] },
        { cwd: "tui", args: ["vitest", "run", "--maxWorkers=1"] },
      ]);
    }

    // 5. Invalid MERGE_GATE_REACH_ONLY fails closed (exit 2)
    const rBadEnv = runGate(wt, join(root, "logs-bad-env"), { MERGE_GATE_REACH_ONLY: "yes" }, "1");
    assert.equal(rBadEnv.status, 2);
    assert.match(rBadEnv.stderr, /MERGE_GATE_REACH_ONLY/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workspaces-qlw7 F1: selector non-zero exit or corrupt gate-selection.json falls back to full unnarrowed suite (never aborts or narrows)", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-qlw7-err-"));
  try {
    // Case A: real run-merge-gate.sh + real gate-selector.mjs on a non-git worktree (selector exits 2)
    // with a pre-seeded stale narrow gate-selection.json in the log dir.
    // Must NOT exit 2 and must NOT narrow using the stale JSON (kills verify-qa M6).
    const nonGitWt = join(root, "non-git-wt");
    mkdirSync(join(nonGitWt, "packages", "daemon", "test"), { recursive: true });
    mkdirSync(join(nonGitWt, "packages", "cli"), { recursive: true });
    mkdirSync(join(nonGitWt, "packages", "tui"), { recursive: true });
    writeFileSync(join(nonGitWt, "packages", "daemon", "test", "sample-census.test.ts"), "// census\n");

    const logsA = join(root, "logs-selector-fail");
    mkdirSync(logsA, { recursive: true });
    writeFileSync(
      join(logsA, "gate-selection.json"),
      JSON.stringify({
        mode: "reach-only",
        packages: {
          daemon: { excludedSlow: [{ pkgRel: "test/unrelated.real.test.ts" }] },
          cli: { excludedSlow: [{ pkgRel: "test/cli-unrelated.real.test.ts" }] },
          tui: { excludedSlow: [{ pkgRel: "test/tui-unrelated.real.test.ts" }] },
        },
      }),
    );

    const logA = join(root, "npx-fail.jsonl");
    const binA = makeStubNpxBin(join(root, "bin-fail"), logA);
    const rFail = spawnSync(
      "bash",
      [SCRIPT, "--worktree", nonGitWt, "--log-dir", logsA, "--workers", "2", "--reach-only"],
      {
        encoding: "utf8",
        env: {
          PATH: `${binA}:${process.env["PATH"] ?? ""}`,
          HOME: process.env["HOME"] ?? "",
          MERGE_GATE_PYTHON_SETUP_CMD: "true",
          MERGE_GATE_BUILD_CMD: "true",
          MERGE_GATE_LINT_CMD: "true",
          MERGE_GATE_TEST_REPO_CMD: "true",
        },
      },
    );
    assert.equal(rFail.status, 0, rFail.stdout + rFail.stderr);
    assert.match(rFail.stderr, /gate-selector: fallback: selector error \(exit 2\); running full suite/);
    const invA = readFileSync(logA, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .sort((a, b) => a.cwd.localeCompare(b.cwd));
    assert.deepEqual(invA, [
      { cwd: "cli", args: ["vitest", "run", "--maxWorkers=1"] },
      { cwd: "daemon", args: ["vitest", "run", "--maxWorkers=2"] },
      { cwd: "tui", args: ["vitest", "run", "--maxWorkers=1"] },
    ]);

    // Case B: selector exits 0 but writes corrupt JSON or partially invalid package schema.
    // Copy run-merge-gate.sh alongside a stub gate-selector.mjs so we exercise the exact shell parsing path.
    const { wt, baseSha, nightlyDir } = makeQlw7FixtureRepo(root);
    const fakeScriptsDir = join(root, "scripts-copy");
    mkdirSync(fakeScriptsDir, { recursive: true });
    const copiedGate = join(fakeScriptsDir, "run-merge-gate.sh");
    writeFileSync(copiedGate, readFileSync(SCRIPT, "utf8"));
    for (const helper of ["gate-selection-plan.mjs", "gate-selector-core.mjs"]) {
      writeFileSync(join(fakeScriptsDir, helper), readFileSync(join(import.meta.dirname, helper), "utf8"));
    }

    const corruptPayloads = [
      ["syntax-error", "{not valid json"],
      [
        "partial-schema-error",
        JSON.stringify({
          mode: "reach-only",
          packages: {
            daemon: { excludedSlow: [{ pkgRel: "test/unrelated.real.test.ts" }] },
            cli: { excludedSlow: [] },
            tui: null,
          },
        }),
      ],
    ];

    for (const [label, payload] of corruptPayloads) {
      writeFileSync(
        join(fakeScriptsDir, "gate-selector.mjs"),
        [
          'import { writeFileSync } from "node:fs";',
          'const idx = process.argv.indexOf("--json-out");',
          `if (idx !== -1) writeFileSync(process.argv[idx + 1], ${JSON.stringify(payload)}, "utf8");`,
          'console.log("gate-selector: stub-wrote-corrupt-json");',
        ].join("\n"),
      );
      const logB = join(root, `npx-${label}.jsonl`);
      const binB = makeStubNpxBin(join(root, `bin-${label}`), logB);
      const rCorrupt = spawnSync(
        "bash",
        [copiedGate, "--worktree", wt, "--log-dir", join(root, `logs-${label}`), "--workers", "2", "--reach-only", "--base", baseSha, "--nightly-dir", nightlyDir],
        {
          encoding: "utf8",
          env: {
            PATH: `${binB}:${process.env["PATH"] ?? ""}`,
            HOME: process.env["HOME"] ?? "",
            MERGE_GATE_PYTHON_SETUP_CMD: "true",
            MERGE_GATE_BUILD_CMD: "true",
            MERGE_GATE_LINT_CMD: "true",
            MERGE_GATE_TEST_REPO_CMD: "true",
          },
        },
      );
      assert.equal(rCorrupt.status, 0, `${label}: ${rCorrupt.stdout}${rCorrupt.stderr}`);
      assert.match(
        rCorrupt.stderr,
        /gate-selector: fallback: selector error \(invalid gate-selection\.json\); running full suite/,
      );
      const invB = readFileSync(logB, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .sort((a, b) => a.cwd.localeCompare(b.cwd));
      assert.deepEqual(
        invB,
        [
          { cwd: "cli", args: ["vitest", "run", "--maxWorkers=1"] },
          { cwd: "daemon", args: ["vitest", "run", "--maxWorkers=2"] },
          { cwd: "tui", args: ["vitest", "run", "--maxWorkers=1"] },
        ],
        `${label}: every package must stay unnarrowed when JSON parse fails`,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// workspaces-r5ix2: --stage runs exactly one stage, so an Executable Decision Graph can run the gate a stage per node.
/**
 * @param {string} wt
 * @param {string} logs
 * @param {string} stage
 * @param {NodeJS.ProcessEnv} [envExtra]
 * @param {string[]} [extraArgs]
 * @param {string} [workers]
 */
function runStage(wt, logs, stage, envExtra = {}, extraArgs = [], workers = "6") {
  return spawnSync("bash", [SCRIPT, "--worktree", wt, "--log-dir", logs, "--workers", workers, "--stage", stage, ...extraArgs], {
    encoding: "utf8",
    env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", ...envExtra },
  });
}

/** @param {string} root */
function markerCmds(root) {
  /** @type {Record<string, string>} */
  const cmds = {};
  /** @type {[stage: string, variable: string][]} */
  const stageCommands = [["build", "MERGE_GATE_BUILD_CMD"], ["python-setup", "MERGE_GATE_PYTHON_SETUP_CMD"], ["lint", "MERGE_GATE_LINT_CMD"],
    ["test-repo", "MERGE_GATE_TEST_REPO_CMD"], ["suite-daemon", "MERGE_GATE_DAEMON_CMD"], ["suite-cli", "MERGE_GATE_CLI_CMD"], ["suite-tui", "MERGE_GATE_TUI_CMD"]];
  for (const [name, key] of stageCommands) {
    cmds[key] = `touch "${join(root, `ran-${name}`)}"; echo "${name}-output"`;
  }
  return cmds;
}

test("workspaces-r5ix2: --stage runs exactly that stage, logs it as the full gate does, and records its exit code", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-r5ix2-stage-"));
  try {
    const { wt } = makeFixtureRepo(root);
    const all = ["build", "python-setup", "lint", "test-repo", "suite-daemon", "suite-cli", "suite-tui"];
    for (const stage of all) {
      const logs = join(root, `logs-${stage}`);
      const result = runStage(wt, logs, stage, markerCmds(root));
      assert.equal(result.status, 0, `${stage}: ${result.stdout}${result.stderr}`);
      assert.match(result.stdout, new RegExp(`^${stage} exit=0  `, "m"));
      assert.match(readFileSync(join(logs, `${stage}.log`), "utf8"), new RegExp(`${stage}-output`));
      assert.equal(readFileSync(join(logs, `${stage}.exit`), "utf8"), "0\n");
      assert.equal(readFileSync(join(logs, `${stage}.out`), "utf8"), result.stdout);
      for (const other of all) assert.equal(existsSync(join(root, `ran-${other}`)), other === stage, `${stage} ran ${other}`);
      rmSync(join(root, `ran-${stage}`));
    }
    const failing = runStage(wt, join(root, "logs-fail"), "lint", { ...markerCmds(root), MERGE_GATE_LINT_CMD: "echo lint-broke; exit 5" });
    assert.equal(failing.status, 5, failing.stdout + failing.stderr);
    assert.match(failing.stdout, /^lint exit=5 {2}/m);
    assert.equal(readFileSync(join(root, "logs-fail", "lint.exit"), "utf8"), "5\n");
    const suite = runStage(wt, join(root, "logs-suite"), "suite-daemon", { ...markerCmds(root), MERGE_GATE_DAEMON_CMD: "echo ' FAIL  test/x.test.ts > broke'; echo '      Tests  1 failed (1)'; exit 1" });
    assert.equal(suite.status, 1, suite.stdout + suite.stderr);
    assert.match(suite.stdout, /^suite-daemon exit=1 {2}/m);
    assert.match(suite.stdout, /^ +Tests {2}1 failed \(1\)$/m);
    assert.match(suite.stdout, /^FAIL {2}test\/x\.test\.ts > broke$/m);
    assert.equal(readFileSync(join(root, "logs-suite", "suite-daemon.out"), "utf8"), suite.stdout);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workspaces-r5ix2: --stage suite-cli and suite-tui each take their half of --workers, as the full gate's parallel block", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-r5ix2-workers-"));
  try {
    const { wt } = makeFixtureRepo(root);
    const env = { MERGE_GATE_CLI_CMD: 'echo "w=$VITEST_MAX_WORKERS f=$VITEST_MAX_FORKS"', MERGE_GATE_TUI_CMD: 'echo "w=$VITEST_MAX_WORKERS f=$VITEST_MAX_FORKS"' };
    for (const [workers, cli, tui] of [["6", "3", "3"], ["5", "2", "3"], ["1", "1", "1"]]) {
      const c = runStage(wt, join(root, `c${workers}`), "suite-cli", env, [], workers);
      const t = runStage(wt, join(root, `t${workers}`), "suite-tui", env, [], workers);
      assert.equal(c.status, 0, c.stdout + c.stderr);
      assert.equal(t.status, 0, t.stdout + t.stderr);
      assert.match(readFileSync(join(root, `c${workers}`, "suite-cli.log"), "utf8"), new RegExp(`w=${cli} f=${cli}`));
      assert.match(readFileSync(join(root, `t${workers}`, "suite-tui.log"), "utf8"), new RegExp(`w=${tui} f=${tui}`));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Run a daemon stage for real, its command printing `text` (vitest-style file lines) and exiting `code`, so the
// stage writes its log and its <stage>.exit exactly as a gate run does.
/**
 * @param {string} wt
 * @param {string} logs
 * @param {string} stage
 * @param {string} text
 * @param {number} [code]
 */
function daemonStage(wt, logs, stage, text, code = 0) {
  const r = runStage(wt, logs, stage, { MERGE_GATE_DAEMON_CMD: `printf '%s' '${text}'; exit ${String(code)}` });
  assert.equal(r.status, code, r.stdout + r.stderr);
  return r;
}

test("workspaces-r5ix2: --stage census checks the census set from the log dir's suite-daemon.log", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-r5ix2-census-"));
  try {
    const { wt } = makeFixtureRepo(root, ["a-census.test.ts", "b-census.test.ts"]);
    const logs = join(root, "logs");
    mkdirSync(logs);
    daemonStage(wt, logs, "suite-daemon", " ✓ test/a-census.test.ts (1 test) 5ms\n ✓ test/b-census.test.ts (1 test) 5ms\n");
    const ok = runStage(wt, logs, "census");
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /census files in the daemon run: 2 {2}of 2 on disk/);
    daemonStage(wt, logs, "suite-daemon", " ✓ test/a-census.test.ts (1 test) 5ms\n");
    const short = runStage(wt, logs, "census");
    assert.equal(short.status, 1, short.stdout + short.stderr);
    assert.match(short.stdout, /census check FAIL: observed distinct set \(1\) does not match disk set \(2\)/);
    assert.equal(readFileSync(join(logs, "census.exit"), "utf8"), "1\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A fake npx first on PATH that prints its arguments, so a row can read the stage's real default command.
/** @param {string} root */
function fakeNpx(root) {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "npx"), '#!/bin/sh\necho "npx $* shard-env=${MERGE_GATE_DAEMON_SHARD:-unset}"\n');
  chmodSync(join(bin, "npx"), 0o755);
  return `${bin}:${process.env["PATH"] ?? ""}`;
}

test("workspaces-r5ix2: suite-daemon-1 and suite-daemon-2 run vitest shards 1/2 and 2/2 with the full worker budget", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-r5ix2-shard-"));
  try {
    const { wt } = makeFixtureRepo(root);
    const path = fakeNpx(root);
    /** @type {[stage: string, shard: string][]} */
    const shardStages = [["suite-daemon-1", "1/2"], ["suite-daemon-2", "2/2"]];
    for (const [stage, shard] of shardStages) {
      const logs = join(root, `logs-${stage}`);
      const r = runStage(wt, logs, stage, { PATH: path });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, new RegExp(`^${stage} exit=0 {2}`, "m"));
      assert.equal(readFileSync(join(logs, `${stage}.log`), "utf8"), `npx vitest run --maxWorkers=6 --shard=${shard} shard-env=${shard}\n`);
      assert.equal(readFileSync(join(logs, `${stage}.exit`), "utf8"), "0\n");
      assert.equal(existsSync(join(logs, "suite-daemon.log")), false);
    }
    const whole = runStage(wt, join(root, "logs-whole"), "suite-daemon", { PATH: path });
    assert.equal(whole.status, 0, whole.stdout + whole.stderr);
    assert.equal(readFileSync(join(root, "logs-whole", "suite-daemon.log"), "utf8"), "npx vitest run --maxWorkers=6 shard-env=unset\n");
    const override = runStage(wt, join(root, "logs-override"), "suite-daemon-2", { PATH: path, MERGE_GATE_DAEMON_CMD: 'echo "own shard=$MERGE_GATE_DAEMON_SHARD"; exit 4' });
    assert.equal(override.status, 4, override.stdout + override.stderr);
    assert.equal(readFileSync(join(root, "logs-override", "suite-daemon-2.log"), "utf8"), "own shard=2/2\n");
    assert.equal(readFileSync(join(root, "logs-override", "suite-daemon-2.exit"), "utf8"), "4\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workspaces-r5ix2: --stage census reads both shard logs and fails unless every census file ran in one of them", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-r5ix2-census-shards-"));
  try {
    const { wt } = makeFixtureRepo(root, ["a-census.test.ts", "b-census.test.ts", "c-census.test.ts"]);
    const logs = join(root, "logs");
    mkdirSync(logs);
    const none = runStage(wt, logs, "census");
    assert.equal(none.status, 1, none.stdout + none.stderr);
    assert.match(none.stdout, /^census reads: no daemon log$/m);
    assert.match(none.stdout, /census files in the daemon run: 0 {2}of 3 on disk/);
    daemonStage(wt, logs, "suite-daemon-1", " ✓ test/a-census.test.ts (1 test) 5ms\n ✓ test/c-census.test.ts (1 test) 5ms\n");
    const half = runStage(wt, logs, "census");
    assert.equal(half.status, 1, half.stdout + half.stderr);
    assert.match(half.stdout, /census check FAIL: observed distinct set \(2\) does not match disk set \(3\)/);
    daemonStage(wt, logs, "suite-daemon-2", " ✓ test/b-census.test.ts (1 test) 5ms\n");
    const both = runStage(wt, logs, "census");
    assert.equal(both.status, 0, both.stdout + both.stderr);
    assert.match(both.stdout, new RegExp(`^census reads: ${join(logs, "suite-daemon-1.log")} ${join(logs, "suite-daemon-2.log")}$`, "m"));
    assert.match(both.stdout, /census files in the daemon run: 3 {2}of 3 on disk/);
    assert.equal(readFileSync(join(logs, "census.out"), "utf8"), both.stdout); // the line stays in the log dir, not only in a receipt
    rmSync(join(logs, "suite-daemon-1.log"));
    const second = runStage(wt, logs, "census");
    assert.equal(second.status, 1, second.stdout + second.stderr);
    assert.match(second.stdout, /census files in the daemon run: 1 {2}of 3 on disk/);
    assert.match(second.stdout, /census check FAIL: no whole daemon run to read/);
    // shard 2 alone holding every census file is still not a whole daemon run: shard 1 never ran
    daemonStage(wt, logs, "suite-daemon-2", " ✓ test/a-census.test.ts (1 test) 5ms\n ✓ test/b-census.test.ts (1 test) 5ms\n ✓ test/c-census.test.ts (1 test) 5ms\n");
    const alone = runStage(wt, logs, "census");
    assert.equal(alone.status, 1, alone.stdout + alone.stderr);
    assert.match(alone.stdout, /census files in the daemon run: 3 {2}of 3 on disk/);
    assert.match(alone.stdout, /census check FAIL: no whole daemon run to read/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workspaces-r5ix2 review F1: census fails while a shard is red, even when every census file is in its log, until that shard runs green again", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-r5ix2-census-red-"));
  try {
    const { wt } = makeFixtureRepo(root, ["a-census.test.ts", "b-census.test.ts"]);
    const logs = join(root, "logs");
    // shard 1 ran its census file, then failed another test: daemon-1 halts
    daemonStage(wt, logs, "suite-daemon-1", " ✓ test/a-census.test.ts (1 test) 5ms\n × test/other.test.ts (1 test | 1 failed) 5ms\n", 1);
    daemonStage(wt, logs, "suite-daemon-2", " ✓ test/b-census.test.ts (1 test) 5ms\n");
    const red = runStage(wt, logs, "census");
    assert.equal(red.status, 1, red.stdout + red.stderr);
    assert.match(red.stdout, /census files in the daemon run: 2 {2}of 2 on disk/); // the set alone would pass
    assert.match(red.stdout, /^census check FAIL: suite-daemon-1 did not finish green in this attempt \(exit marker: 1\)$/m);
    assert.doesNotMatch(red.stdout, /suite-daemon-2 did not finish/);
    // after the fix, daemon-1 resumes from its shard, then daemon-2 from census
    daemonStage(wt, logs, "suite-daemon-1", " ✓ test/a-census.test.ts (1 test) 5ms\n ✓ test/other.test.ts (1 test) 5ms\n");
    const green = runStage(wt, logs, "census");
    assert.equal(green.status, 0, green.stdout + green.stderr);
    // an exit marker older than its log (a shard re-run that has not recorded its exit yet) does not count
    writeFileSync(join(logs, "suite-daemon-2.exit"), "0\n");
    const past = new Date(Date.now() - 60_000);
    utimesSync(join(logs, "suite-daemon-2.exit"), past, past);
    const older = runStage(wt, logs, "census");
    assert.equal(older.status, 1, older.stdout + older.stderr);
    assert.match(older.stdout, /^census check FAIL: suite-daemon-2 did not finish green in this attempt \(exit marker: absent or older than its log\)$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * Spawn a stage, wait until the new attempt clears any prior exit marker and writes `expectedLine`
 * to its log, then SIGKILL its process group and return the exit signal.
 * @param {string} wt
 * @param {string} logs
 * @param {string} stage
 * @param {string} expectedLine
 * @param {NodeJS.ProcessEnv} envExtra
 * @returns {Promise<NodeJS.Signals | null>}
 */
async function killStageAfterLog(wt, logs, stage, expectedLine, envExtra) {
  const exitFile = join(logs, `${stage}.exit`);
  const logFile = join(logs, `${stage}.log`);
  const child = spawn("bash", [SCRIPT, "--stage", stage, "--worktree", wt, "--log-dir", logs, "--workers", "6"], {
    detached: true,
    stdio: "ignore",
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: process.env["HOME"] ?? "",
      ...envExtra,
    },
  });
  /** @type {{ done: boolean; code: number | null; signal: NodeJS.Signals | null }} */
  const state = { done: false, code: null, signal: null };
  /** @type {Promise<NodeJS.Signals | null>} */
  const exitPromise = new Promise((resolveExit, rejectExit) => {
    child.once("error", rejectExit);
    child.once("exit", (code, signal) => {
      state.done = true;
      state.code = code;
      state.signal = signal;
      resolveExit(signal);
    });
  });
  const killGroup = () => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // already exited
    }
  };
  const deadline = Date.now() + 30_000;
  try {
    for (;;) {
      if (state.done) {
        assert.fail(`stage ${stage} exited before logging ${JSON.stringify(expectedLine)} (code=${String(state.code)}, signal=${String(state.signal)})`);
      }
      if (!existsSync(exitFile) && existsSync(logFile) && readFileSync(logFile, "utf8").includes(expectedLine)) {
        break;
      }
      if (Date.now() >= deadline) {
        assert.fail(`timed out waiting for ${stage}.log to contain ${JSON.stringify(expectedLine)}`);
      }
      await new Promise((resolveWait) => { setTimeout(resolveWait, 20); });
    }
    killGroup();
    return await exitPromise;
  } finally {
    killGroup();
  }
}

test("workspaces-r5ix2 review F1: a stage killed before it records its exit leaves no exit marker, never an earlier attempt's 0", async () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-r5ix2-killed-"));
  try {
    const { wt } = makeFixtureRepo(root, ["a-census.test.ts", "b-census.test.ts"]);
    const logs = join(root, "logs");
    daemonStage(wt, logs, "suite-daemon-1", " ✓ test/a-census.test.ts (1 test) 5ms\n");
    daemonStage(wt, logs, "suite-daemon-2", " ✓ test/b-census.test.ts (1 test) 5ms\n");
    assert.equal(runStage(wt, logs, "census").status, 0);
    assert.equal(readFileSync(join(logs, "suite-daemon-1.exit"), "utf8"), "0\n");
    // the resumed shard is killed as an EDG step timeout kills it: SIGKILL, only after this attempt has logged its census file
    const attemptLine = " ✓ test/a-census.test.ts (1 test) 6ms";
    const killedSignal = await killStageAfterLog(wt, logs, "suite-daemon-1", attemptLine, {
      // it has already logged its census file, so only the missing exit marker can fail the census
      MERGE_GATE_DAEMON_CMD: `printf '${attemptLine}\\n'; exec sleep 60`,
    });
    assert.equal(killedSignal, "SIGKILL");
    assert.equal(existsSync(join(logs, "suite-daemon-1.exit")), false);
    assert.match(readFileSync(join(logs, "suite-daemon-1.log"), "utf8"), /test\/a-census\.test\.ts/);
    const census = runStage(wt, logs, "census");
    assert.equal(census.status, 1, census.stdout + census.stderr);
    assert.match(census.stdout, /^census check FAIL: suite-daemon-1 did not finish green in this attempt \(exit marker: absent or older than its log\)$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workspaces-r5ix2: --stage verify-head passes only at the expected sha with no status lines", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-r5ix2-head-"));
  try {
    const { wt } = makeFixtureRepo(root);
    const logs = join(root, "logs");
    const head = execFileSync("git", ["rev-parse", "HEAD"], { env: hermeticGitEnv(), cwd: wt, encoding: "utf8" }).trim();
    const ok = runStage(wt, logs, "verify-head", {}, ["--expect-head", head]);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, new RegExp(`verify-head ok: ${head}, clean`));
    const other = "0".repeat(40);
    const wrong = runStage(wt, logs, "verify-head", {}, ["--expect-head", other]);
    assert.equal(wrong.status, 1, wrong.stdout + wrong.stderr);
    assert.match(wrong.stdout, new RegExp(`verify-head FAIL: HEAD ${head} is not the expected ${other}`));
    writeFileSync(join(wt, "stray.txt"), "x\n");
    const dirty = runStage(wt, logs, "verify-head", {}, ["--expect-head", head]);
    assert.equal(dirty.status, 1, dirty.stdout + dirty.stderr);
    assert.match(dirty.stdout, /verify-head FAIL: the worktree has status lines/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workspaces-r5ix2 + w0jx7: --stage refuses an unknown stage, a verify-head without a full sha, a stray --expect-head, and conflicting --full + --reach-only", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-r5ix2-args-"));
  try {
    const { wt, logs } = makeFixtureRepo(root);
    /** @type {[args: string[], message: RegExp][]} */
    const cases = [
      [["--stage", "deploy"], /unknown --stage: deploy/],
      [["--stage", "verify-head"], /--stage verify-head needs --expect-head/],
      [["--stage", "verify-head", "--expect-head", "abc123"], /--stage verify-head needs --expect-head/],
      [["--stage", "lint", "--expect-head", "0".repeat(40)], /--expect-head is only for --stage verify-head/],
      [["--stage", "select", "--reach-only", "--full"], /cannot pass both --reach-only and --full/],
    ];
    for (const [args, message] of cases) {
      const r = spawnSync("bash", [SCRIPT, "--worktree", wt, "--log-dir", logs, ...args], {
        encoding: "utf8", env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"] ?? "", MERGE_GATE_LINT_CMD: `touch "${join(root, "ran")}"` },
      });
      assert.equal(r.status, 2, `${args.join(" ")}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, message);
      assert.equal(existsSync(join(root, "ran")), false, args.join(" "));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workspaces-r5ix2: without --stage the gate writes no <stage>.exit files and keeps its full-gate output", () => {
  const root = mkdtempSync(join(tmpdir(), "openrig-r5ix2-full-"));
  try {
    const { wt, logs } = makeFixtureRepo(root);
    const result = runGate(wt, logs, {
      MERGE_GATE_BUILD_CMD: "true", MERGE_GATE_PYTHON_SETUP_CMD: "true", MERGE_GATE_LINT_CMD: "true", MERGE_GATE_TEST_REPO_CMD: "true",
      MERGE_GATE_DAEMON_CMD: 'echo "✓ test/sample-census.test.ts (1 test) 5ms"', MERGE_GATE_CLI_CMD: "true", MERGE_GATE_TUI_CMD: "true",
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const order = ["HEAD before:", "build exit=0", "python-setup exit=0", "lint exit=0", "test-repo exit=0", "suite-daemon exit=0",
      "suite-cli exit=0", "suite-tui exit=0", "census files in the daemon run: 1  of 1 on disk", "HEAD after:"];
    let at = -1;
    for (const line of order) {
      const next = result.stdout.indexOf(line);
      assert.ok(next > at, `${line} out of order in:\n${result.stdout}`);
      at = next;
    }
    assert.deepEqual(readdirSync(logs).filter((f) => f.endsWith(".exit")), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
