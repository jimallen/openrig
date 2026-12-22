import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import * as unitCheck from "./unit-check.mjs";
import {
  discoverCensuses,
  formatMarkdownReceipt,
  parseArgs,
  parseLintCounts,
  parseNodeTestSummary,
  parseVitestSummary,
  runUnitCheck,
  scrubEnv,
} from "./unit-check.mjs";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();

/** @import { CommandResult, CommandSpec, RunCommand, StageName, UnitCheckReceipt } from "./unit-check.mjs" */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const UNIT_CHECK_SCRIPT = join(REPO_ROOT, "scripts", "unit-check.mjs");

/**
 * @param {object} [answers]
 * @param {string} [answers.headBefore]
 * @param {string} [answers.headAfter]
 * @param {string} [answers.statusBefore]
 * @param {string} [answers.statusAfter]
 * @param {number} [answers.diffCheckExit]
 * @param {string} [answers.diffCheckOutput]
 * @param {Partial<Record<string, Partial<CommandResult>>>} [answers.stageHandlers]
 */
function makeFakeRunner({
  headBefore = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  headAfter = headBefore,
  statusBefore = "",
  statusAfter = statusBefore,
  diffCheckExit = 0,
  diffCheckOutput = "",
  stageHandlers = {},
} = {}) {
  /** @type {CommandSpec[]} */
  const calls = [];
  /** @type {RunCommand} */
  const runCommand = async (spec) => {
    calls.push(spec);
    if (spec.stage === "git:head-before") {
      return { exitCode: 0, stdout: `${headBefore}\n`, stderr: "", error: null };
    }
    if (spec.stage === "git:head-after") {
      return { exitCode: 0, stdout: `${headAfter}\n`, stderr: "", error: null };
    }
    if (spec.stage === "git:status-before") {
      return { exitCode: 0, stdout: statusBefore, stderr: "", error: null };
    }
    if (spec.stage === "git:status-after") {
      return { exitCode: 0, stdout: statusAfter, stderr: "", error: null };
    }
    if (spec.stage === "git:diff-check") {
      return { exitCode: diffCheckExit, stdout: diffCheckOutput, stderr: "", error: null };
    }
    const handler = stageHandlers[spec.stage];
    if (handler) return { exitCode: 0, stdout: "", stderr: "", error: null, ...handler };
    return { exitCode: 0, stdout: "", stderr: "", error: null };
  };
  return { calls, runCommand };
}

/**
 * @param {UnitCheckReceipt} receipt
 * @param {StageName} name
 */
function stageOf(receipt, name) {
  const stage = receipt.stages.find((candidate) => candidate.name === name);
  assert.ok(stage, "the receipt has no stage " + name);
  return stage;
}

// The checkJs project compares the types of the exports with unit-check.d.mts, but not the names: a value that only the
// .d.mts declares type-checks in an importer and fails when it runs.
test("unit-check.d.mts declares exactly the values the module exports", () => {
  const file = "unit-check.d.mts";
  const source = ts.createSourceFile(file, readFileSync(join(REPO_ROOT, "scripts", file), "utf8"), ts.ScriptTarget.Latest, true);
  /** @type {Set<string>} */
  const declared = new Set();
  for (const statement of source.statements) {
    if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) continue;
    if (ts.isFunctionDeclaration(statement) && statement.name) declared.add(statement.name.text);
    else if (ts.isVariableStatement(statement)) for (const { name } of statement.declarationList.declarations) declared.add(name.getText(source));
    else assert.fail("this test cannot read the statement: " + statement.getText(source));
  }
  assert.deepEqual([...declared].sort(), Object.keys(unitCheck).sort());
});

test("parseArgs supports repeatable, comma-separated, multi-value, prefix-normalized, and --censuses flags", () => {
  const opts = parseArgs([
    "--skip-build",
    "--daemon",
    "test/a.test.ts,packages/daemon/test/b.test.ts",
    "--daemon",
    "test/scoped-delete-census.test.ts",
    "--cli=test/c1.test.ts,packages/cli/test/c2.test.ts",
    "--tui",
    "test/t1.test.ts",
    "test/t2.test.ts",
    "--node",
    "scripts/a.test.mjs",
    "--censuses",
    "--json",
  ]);

  assert.equal(opts.skipBuild, true);
  assert.equal(opts.skipLint, false);
  assert.equal(opts.censuses, true);
  assert.equal(opts.json, true);
  assert.deepEqual(opts.daemon, [
    "test/a.test.ts",
    "test/b.test.ts",
    "test/scoped-delete-census.test.ts",
  ]);
  assert.deepEqual(opts.cli, ["test/c1.test.ts", "test/c2.test.ts"]);
  assert.deepEqual(opts.tui, ["test/t1.test.ts", "test/t2.test.ts"]);
  assert.deepEqual(opts.node, ["scripts/a.test.mjs"]);

  assert.throws(() => parseArgs(["--unknown"]), /Unknown argument/);
  assert.throws(() => parseArgs(["--daemon"]), /requires at least one file/);
  assert.throws(() => parseArgs(["--daemon", "--json"]), /requires at least one file/);
  assert.throws(() => parseArgs(["--daemon", "test/a.test.ts,"]), /empty file path/);
});

test("parseLintCounts extracts daemon test type-check and lint:eslint debt counts", () => {
  const esc = String.fromCharCode(0x1b);
  const sample = [
    "> openrig@0.6.10 typecheck:daemon-tests",
    `${esc}[32mdaemon test type-check: 283 errors, none above baseline (141 files allowlisted); 2209 cast escapes, none above baseline${esc}[0m`,
    "lint:eslint: 712 files git sees",
    "lint:eslint: recorded debt 418 findings in 97 files, per rule:",
    "     120  @typescript-eslint/no-explicit-any",
    "lint:eslint: PASS in 14.2 s",
  ].join("\n");

  const parsed = parseLintCounts(sample);
  assert.equal(parsed.daemonTestErrors, 283);
  assert.equal(parsed.daemonTestAllowlistedFiles, 141);
  assert.equal(parsed.daemonTestCastEscapes, 2209);
  assert.equal(parsed.eslintDebtFindings, 418);
  assert.equal(parsed.eslintDebtFiles, 97);
  assert.equal(
    parsed.summary,
    "daemon-tests: 283 errors (141 allowlisted), 2209 casts; eslint debt: 418 findings in 97 files",
  );

  const partial = parseLintCounts("lint:eslint: recorded debt 12 findings in 3 files, per rule:\n");
  assert.equal(partial.daemonTestErrors, null);
  assert.equal(partial.eslintDebtFindings, 12);
  assert.equal(partial.eslintDebtFiles, 3);
  assert.equal(partial.summary, "eslint debt: 12 findings in 3 files");
});

test("parseVitestSummary extracts passing, mixed, ANSI, and no-tests summaries", () => {
  const esc = String.fromCharCode(0x1b);
  const mixed = [
    " RUN  v4.1.12 /repo/packages/daemon",
    ` ${esc}[2mTest Files${esc}[22m  ${esc}[1;31m1 failed${esc}[39;22m | ${esc}[1;32m2 passed${esc}[39;22m (3)`,
    `      ${esc}[2mTests${esc}[22m  ${esc}[1;31m2 failed${esc}[39;22m | ${esc}[1;32m18 passed${esc}[39;22m | ${esc}[33m1 skipped${esc}[39m (21)`,
  ].join("\n");

  const parsed = parseVitestSummary(mixed);
  assert.equal(parsed.testFilesLine, "1 failed | 2 passed (3)");
  assert.equal(parsed.testsLine, "2 failed | 18 passed | 1 skipped (21)");
  assert.deepEqual(parsed.testFiles, {
    passed: 2,
    failed: 1,
    skipped: 0,
    todo: 0,
    total: 3,
    raw: "1 failed | 2 passed (3)",
  });
  assert.deepEqual(parsed.tests, {
    passed: 18,
    failed: 2,
    skipped: 1,
    todo: 0,
    total: 21,
    raw: "2 failed | 18 passed | 1 skipped (21)",
  });
  assert.equal(parsed.summary, "Test Files: 1 failed | 2 passed (3); Tests: 2 failed | 18 passed | 1 skipped (21)");

  const noTests = parseVitestSummary(" Test Files  1 failed (1)\n      Tests  no tests\n");
  assert.equal(noTests.tests?.total, 0);
  assert.equal(noTests.tests?.raw, "no tests");
});

test("JSON receipt retains failing census and lint diagnostics alongside aggregate counts", async () => {
  const failingTest = "QA3_RECEIPT_FAILING_CENSUS_TEST_ID";
  const failingFile = "test/qa3-receipt-a-census.test.ts";
  const diagnostic = "251:1  error  Unexpected 'debugger' statement  no-debugger";
  const { runCommand } = makeFakeRunner({
    stageHandlers: {
      lint: {
        exitCode: 2,
        stdout: "daemon test type-check: 0 errors, none above baseline (0 files allowlisted); 0 cast escapes, none above baseline\n",
        stderr: `/repo/packages/daemon/src/domain/post-restart-notifier.ts\n  ${diagnostic}\n`,
      },
      daemon: {
        exitCode: 1,
        stdout: ` ❯ ${failingFile} (1 test | 1 failed)\n FAIL  ${failingFile} > census > ${failingTest}\n Test Files  1 failed | 1 passed (2)\n      Tests  1 failed | 1 passed (2)\n`,
      },
    },
  });
  const receipt = await runUnitCheck(
    { skipBuild: true, censuses: true, json: true },
    {
      cwd: "/fake/repo",
      env: { PATH: "/usr/bin" },
      discoverCensuses: () => ({
        daemon: [failingFile, "test/qa3-receipt-b-census.test.ts"],
        cli: ["test/cli-census.test.ts"],
        tui: ["test/tui-census.test.ts"],
      }),
      runCommand,
    },
  );

  assert.equal(receipt.exitCode, 1);
  assert.equal(stageOf(receipt, "daemon").summary,
    "Test Files: 1 failed | 1 passed (2); Tests: 1 failed | 1 passed (2)");
  assert.match(stageOf(receipt, "daemon").failureOutput ?? "", new RegExp(failingTest));
  assert.match(stageOf(receipt, "lint").failureOutput ?? "", /251:1.*no-debugger/);
  assert.equal("failureOutput" in stageOf(receipt, "cli"), false);
  const json = JSON.stringify(receipt);
  assert.match(json, new RegExp(failingFile));
  assert.match(json, new RegExp(failingTest));
  assert.match(json, /post-restart-notifier\.ts/);
  assert.match(json, /251:1.*no-debugger/);
});

test("parseNodeTestSummary extracts both spec and TAP reporter summaries", () => {
  const specOutput = [
    "✔ alpha (1.0ms)",
    "ℹ tests 5",
    "ℹ suites 1",
    "ℹ pass 4",
    "ℹ fail 1",
    "ℹ cancelled 0",
    "ℹ skipped 0",
    "ℹ todo 0",
    "ℹ duration_ms 42.1",
  ].join("\n");

  const specParsed = parseNodeTestSummary(specOutput);
  assert.equal(specParsed.tests, 5);
  assert.equal(specParsed.suites, 1);
  assert.equal(specParsed.pass, 4);
  assert.equal(specParsed.fail, 1);
  assert.equal(specParsed.summary, "tests 5, pass 4, fail 1");

  const tapOutput = [
    "TAP version 13",
    "# tests 3",
    "# suites 0",
    "# pass 2",
    "# fail 0",
    "# skipped 1",
  ].join("\n");
  const tapParsed = parseNodeTestSummary(tapOutput);
  assert.equal(tapParsed.tests, 3);
  assert.equal(tapParsed.pass, 2);
  assert.equal(tapParsed.fail, 0);
  assert.equal(tapParsed.skipped, 1);
  assert.equal(tapParsed.summary, "tests 3, pass 2, fail 0, skipped 1");
});

test("scrubEnv removes exact-prefix OPENRIG_* and RIGGED_* vars including non-identifier names", () => {
  const scrubbed = scrubEnv({
    PATH: "/usr/bin:/bin",
    HOME: "/tmp/home",
    MY_OPENRIG_KEEP: "keep",
    OPENRIG_SESSION_NAME: "seat@rig",
    OPENRIG_mixed: "mixed-suffix",
    OpenRig_MixedPrefix: "mixed-prefix",
    "OPENRIG_bad.name": "dot-leak",
    RIGGED_SOCKET: "/tmp/sock",
    RIGGED_Port: "9999",
    rigged_lower: "lower-prefix",
    "RIGGED_bad-name": "dash-leak",
    UNDEF_KEY: undefined,
  });

  assert.deepEqual(scrubbed, {
    PATH: "/usr/bin:/bin",
    HOME: "/tmp/home",
    MY_OPENRIG_KEEP: "keep",
    OpenRig_MixedPrefix: "mixed-prefix",
    rigged_lower: "lower-prefix",
  });
});

test("runUnitCheck executes stages in order, scrubs env on child calls, and renders a clean receipt", async () => {
  let tick = 1000;
  const now = () => {
    tick += 500;
    return tick;
  };
  const { calls, runCommand } = makeFakeRunner({
    stageHandlers: {
      build: { exitCode: 0, stdout: "built ok\n" },
      lint: {
        exitCode: 0,
        stdout: [
          "daemon test type-check: 10 errors, none above baseline (4 files allowlisted); 5 cast escapes, none above baseline",
          "lint:eslint: recorded debt 20 findings in 6 files, per rule:",
        ].join("\n"),
      },
      node: {
        exitCode: 0,
        stdout: "ℹ tests 2\nℹ pass 2\nℹ fail 0\n",
      },
      daemon: {
        exitCode: 0,
        stdout: " Test Files  4 passed (4)\n      Tests  19 passed (19)\n",
      },
      cli: {
        exitCode: 0,
        stdout: " Test Files  1 passed (1)\n      Tests  3 passed (3)\n",
      },
      tui: {
        exitCode: 0,
        stdout: " Test Files  1 passed (1)\n      Tests  7 passed (7)\n",
      },
    },
  });

  const receipt = await runUnitCheck(
    {
      node: ["scripts/unit-check.test.mjs"],
      censuses: true,
      cli: ["test/foo.test.ts"],
      tui: ["test/bar.test.ts"],
    },
    {
      cwd: "/fake/repo",
      discoverCensuses: () => ({
        daemon: ["test/scoped-delete-census.test.ts", "test/fork-hexagonal-boundary.test.ts", "test/seat-restart-advice-census.test.ts", "test/wait-timeout-census.test.ts"],
        cli: ["test/runtime-alias-census.test.ts"],
        tui: ["test/opho-refusal-census.test.ts"],
      }),
      env: {
        PATH: "/usr/bin",
        OPENRIG_SESSION_NAME: "leak",
        "OPENRIG_bad.name": "dot",
        "RIGGED_bad-name": "dash",
        RIGGED_Port: "1234",
      },
      runCommand,
      now,
    },
  );

  assert.equal(receipt.ok, true);
  assert.equal(receipt.exitCode, 0);
  assert.equal(receipt.headPinned, true);
  assert.equal(receipt.headDrift, false);
  assert.equal(receipt.cleanBefore, true);
  assert.equal(receipt.cleanAfter, true);
  assert.deepEqual(
    receipt.stages.map((s) => s.name),
    ["build", "lint", "node", "daemon", "cli", "tui"],
  );
  assert.deepEqual(
    stageOf(receipt, "daemon").files,
    ["test/scoped-delete-census.test.ts", "test/fork-hexagonal-boundary.test.ts", "test/seat-restart-advice-census.test.ts", "test/wait-timeout-census.test.ts"],
  );
  // workspaces-xyps6: the cli and tui census members join each package's own run, after the files asked for.
  assert.deepEqual(stageOf(receipt, "cli").files, ["test/foo.test.ts", "test/runtime-alias-census.test.ts"]);
  assert.deepEqual(stageOf(receipt, "tui").files, ["test/bar.test.ts", "test/opho-refusal-census.test.ts"]);

  for (const call of calls) {
    assert.deepEqual(Object.keys(call.env), ["PATH"]);
  }

  const md = formatMarkdownReceipt(receipt);
  assert.match(md, /Unit Check Receipt — PASS/);
  assert.match(md, /\| build \| PASS \| 0 \| 0\.5 \| ok \|/);
  assert.match(md, /daemon-tests: 10 errors \(4 allowlisted\), 5 casts; eslint debt: 20 findings in 6 files/);
  assert.match(md, /Test Files: 4 passed \(4\); Tests: 19 passed \(19\)/);
});

test("runUnitCheck fails closed when HEAD changes mid-run even if all stages pass", async () => {
  const { runCommand } = makeFakeRunner({
    headBefore: "1111111111111111111111111111111111111111",
    headAfter: "2222222222222222222222222222222222222222",
    stageHandlers: {
      node: { exitCode: 0, stdout: "ℹ tests 1\nℹ pass 1\nℹ fail 0\n" },
    },
  });

  const receipt = await runUnitCheck(
    { skipBuild: true, skipLint: true, node: ["scripts/a.test.mjs"] },
    { cwd: "/fake/repo", env: { PATH: "/usr/bin" }, runCommand },
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.exitCode, 1);
  assert.equal(receipt.headPinned, false);
  assert.equal(receipt.headDrift, true);
  assert.equal(receipt.stages[0]?.status, "passed");
  assert.ok(receipt.failures.some((f) => /HEAD drifted during run/.test(f)));

  const md = formatMarkdownReceipt(receipt);
  assert.match(md, /Unit Check Receipt — FAIL/);
  assert.match(md, /DRIFT DETECTED/);
});

test("runUnitCheck fails closed when git diff --check fails", async () => {
  const { runCommand } = makeFakeRunner({
    diffCheckExit: 2,
    diffCheckOutput: "scripts/unit-check.mjs:10: trailing whitespace.\n",
  });

  const receipt = await runUnitCheck(
    { skipBuild: true, skipLint: true },
    { cwd: "/fake/repo", env: { PATH: "/usr/bin" }, runCommand },
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.exitCode, 1);
  assert.equal(receipt.diffCheck.ok, false);
  assert.match(receipt.diffCheck.summary, /trailing whitespace/);
});

test("runUnitCheck fails fast on build failure and skips lint and all test stages", async () => {
  const { calls, runCommand } = makeFakeRunner({
    stageHandlers: {
      build: { exitCode: 2, stderr: "tsc: error TS2304: Cannot find name 'Boom'\n" },
    },
  });

  const receipt = await runUnitCheck(
    {
      node: ["scripts/unit-check.test.mjs"],
      daemon: ["test/a.test.ts"],
      cli: ["test/b.test.ts"],
      tui: ["test/c.test.ts"],
    },
    { cwd: "/fake/repo", env: { PATH: "/usr/bin" }, runCommand },
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.exitCode, 1);
  const executedStages = calls.filter((c) => !c.stage.startsWith("git:")).map((c) => c.stage);
  assert.deepEqual(executedStages, ["build"]);
  assert.deepEqual(
    receipt.stages.map((s) => [s.name, s.status]),
    [
      ["build", "failed"],
      ["lint", "skipped"],
      ["node", "skipped"],
      ["daemon", "skipped"],
      ["cli", "skipped"],
      ["tui", "skipped"],
    ],
  );
});

test("runUnitCheck continues running remaining test suites when daemon tests fail", async () => {
  const { calls, runCommand } = makeFakeRunner({
    statusBefore: " M scripts/unit-check.mjs\n",
    statusAfter: " M scripts/unit-check.mjs\n",
    stageHandlers: {
      node: { exitCode: 0, stdout: "ℹ tests 1\nℹ pass 1\nℹ fail 0\n" },
      daemon: { exitCode: 1, stdout: " Test Files  1 failed (1)\n      Tests  1 failed | 2 passed (3)\n" },
      cli: { exitCode: 0, stdout: " Test Files  1 passed (1)\n      Tests  4 passed (4)\n" },
      tui: { exitCode: 1, stdout: " Test Files  1 failed (1)\n      Tests  1 failed (1)\n" },
    },
  });

  const receipt = await runUnitCheck(
    {
      skipBuild: true,
      skipLint: true,
      node: ["scripts/a.test.mjs"],
      daemon: ["test/d.test.ts"],
      cli: ["test/c.test.ts"],
      tui: ["test/t.test.ts"],
    },
    { cwd: "/fake/repo", env: { PATH: "/usr/bin" }, runCommand },
  );

  assert.equal(receipt.ok, false);
  assert.equal(receipt.exitCode, 1);
  assert.equal(receipt.cleanBefore, false);
  assert.equal(receipt.cleanAfter, false);
  const executedStages = calls.filter((c) => !c.stage.startsWith("git:")).map((c) => c.stage);
  assert.deepEqual(executedStages, ["node", "daemon", "cli", "tui"]);
  assert.deepEqual(
    receipt.stages.map((s) => [s.name, s.status]),
    [
      ["node", "passed"],
      ["daemon", "failed"],
      ["cli", "passed"],
      ["tui", "failed"],
    ],
  );
});

test("live CLI smoke test emits valid JSON receipt pinned to real worktree HEAD", () => {
  const expectedHead = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  }).trim();

  const run = spawnSync(
    process.execPath,
    [
      UNIT_CHECK_SCRIPT,
      "--skip-build",
      "--skip-lint",
      "--node",
      "scripts/vitest-lpt-sequencer.test.mjs",
      "--json",
    ],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        OPENRIG_SMOKE_LEAK: "should-be-scrubbed",
        "OPENRIG_bad.name": "dot",
        "RIGGED_bad-name": "dash",
      },
    },
  );

  assert.equal(run.status, 0, `expected exit 0, got ${run.status}\nstdout: ${run.stdout}\nstderr: ${run.stderr}`);
  const receipt = JSON.parse(run.stdout);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.exitCode, 0);
  assert.equal(receipt.headBefore, expectedHead);
  assert.equal(receipt.headAfter, expectedHead);
  assert.equal(receipt.headPinned, true);
  assert.equal(receipt.headDrift, false);
  assert.equal(receipt.diffCheck.ok, true);
  assert.equal(receipt.stages.length, 1);
  assert.equal(receipt.stages[0].name, "node");
  assert.equal(receipt.stages[0].status, "passed");
  assert.equal(receipt.stages[0].metrics.tests, 3);
  assert.equal(receipt.stages[0].metrics.pass, 3);
  assert.equal(receipt.stages[0].metrics.fail, 0);

  const badArgs = spawnSync(process.execPath, [UNIT_CHECK_SCRIPT, "--not-a-flag"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(badArgs.status, 2);
});

test("discoverCensuses takes every *census*, every *-wiring and fork-hexagonal-boundary test, and nothing else (workspaces-d0dsu)", () => {
  const root = mkdtempSync(join(tmpdir(), "unit-check-censuses-"));
  try {
    for (const pkg of ["daemon", "cli", "tui", "ui"]) {
      const dir = join(root, "packages", pkg, "test");
      mkdirSync(dir, { recursive: true });
      for (const name of [`${pkg}-census.test.ts`, "b-wiring.test.ts", "plain.test.ts", "c-census.ts", "wiring-notes.test.ts"]) writeFileSync(join(dir, name), "");
    }
    writeFileSync(join(root, "packages", "daemon", "test", "fork-hexagonal-boundary.test.ts"), "");
    // workspaces-xyps6: daemon, cli and tui each give their members; ui is not in the set.
    assert.deepEqual(discoverCensuses(root), {
      daemon: ["test/b-wiring.test.ts", "test/daemon-census.test.ts", "test/fork-hexagonal-boundary.test.ts"],
      cli: ["test/b-wiring.test.ts", "test/cli-census.test.ts"],
      tui: ["test/b-wiring.test.ts", "test/tui-census.test.ts"],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("discoverCensuses on this tree includes the -wiring files and the renamed tree-wide censuses (workspaces-d0dsu)", () => {
  const found = discoverCensuses(REPO_ROOT);
  assert.ok(found.daemon.length > 250, `daemon population ${String(found.daemon.length)}`);
  for (const name of ["test/hc-test-isolation-census.test.ts", "test/hc-private-core-start-budget-census.test.ts", "test/test-port-claims-census.test.ts", "test/host-memory-watch-wiring.test.ts", "test/fork-hexagonal-boundary.test.ts"]) {
    assert.ok(found.daemon.includes(name), name);
  }
  // workspaces-xyps6: the cli and tui tree-wide censuses are in the set.
  for (const name of ["test/runtime-alias-census.test.ts", "test/damaged-columns-conformance-census.test.ts", "test/up-request-body-census.test.ts"]) assert.ok(found.cli.includes(name), name);
  for (const name of ["test/opho-refusal-census.test.ts", "test/startup-is-not-ready-census.test.ts"]) assert.ok(found.tui.includes(name), name);
});
