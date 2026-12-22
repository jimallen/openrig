// workspaces-me2ri: a failing unit-check receipt names each failing test file and title (up to a cap, the rest counted),
// so a failing census run no longer has to be re-run with a JSON reporter to find the test.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { formatMarkdownReceipt, parseArgs, runUnitCheck } from "./unit-check.mjs";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();

/** @import { RunCommand } from "./unit-check.mjs" */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VITEST_ENTRY = join(REPO_ROOT, "node_modules", "vitest", "vitest.mjs");

/** Git stages are faked; each vitest stage runs the repo's real vitest on the fixture tree (globals, so the fixture
 *  files need no import).
 *  @returns {RunCommand} */
function realVitestRunner() {
  return async (spec) => {
    if (spec.stage.startsWith("git:head-")) return { exitCode: 0, stdout: "abc123\n", stderr: "" };
    if (spec.stage.startsWith("git:")) return { exitCode: 0, stdout: "", stderr: "" };
    assert.equal(spec.command, "npx");
    assert.equal(spec.args[0], "vitest");
    const run = spawnSync("node", [VITEST_ENTRY, ...spec.args.slice(1), "--globals"], { cwd: spec.cwd, env: spec.env, encoding: "utf8" });
    return { exitCode: run.status ?? 1, stdout: run.stdout, stderr: run.stderr };
  };
}

/** Writes the fixture census tree into root, a directory the caller made with mkdtemp and deletes.
 *  @param {string} root */
function writeFixtureTree(root) {
  /**
   * @param {string} pkg
   * @param {string} name
   * @param {string} body
   */
  const put = (pkg, name, body) => {
    const dir = join(root, "packages", pkg, "test");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), body);
  };
  put("daemon", "fixture-fail-census.test.ts",
    'test("the fixture passes", () => { expect(1).toBe(1); });\ntest("the fixture fails on purpose", () => { expect(1).toBe(2); });\n');
  put("daemon", "fixture-nested-census.test.ts",
    'describe("group", () => { test("nested passes", () => { expect(true).toBe(true); }); test("nested fails too", () => { expect("a").toBe("b"); }); });\n');
  put("daemon", "fixture-unloadable-census.test.ts", 'import "./does-not-exist.js";\ntest("never runs", () => {});\n');
  put("cli", "fixture-ok-census.test.ts", 'test("cli fixture passes", () => { expect(1).toBe(1); });\n');
  put("tui", "fixture-ok-census.test.ts", 'test("tui fixture passes", () => { expect(1).toBe(1); });\n');
}

test("a failing census receipt names each failing test file and title, and no passing test", async () => {
  const root = mkdtempSync(join(tmpdir(), "unit-check-failed-tests-"));
  try {
    writeFixtureTree(root);
    const receipt = await runUnitCheck(parseArgs(["--skip-build", "--skip-lint", "--censuses"]), {
      cwd: root, env: { PATH: process.env["PATH"] ?? "", NO_COLOR: "1" }, runCommand: realVitestRunner(),
    });
    assert.equal(receipt.ok, false);
    const markdown = formatMarkdownReceipt(receipt);
    const failuresSection = markdown.slice(markdown.indexOf("### Failures"));
    assert.ok(markdown.includes("### Failures"), markdown);
    for (const named of [
      "test/fixture-fail-census.test.ts > the fixture fails on purpose",
      "test/fixture-nested-census.test.ts > group > nested fails too",
      "test/fixture-unloadable-census.test.ts (the file failed to load)",
    ]) assert.ok(failuresSection.includes(named), `missing "${named}" in:\n${failuresSection}`);
    for (const passing of ["the fixture passes", "nested passes", "cli fixture passes", "tui fixture passes"]) {
      assert.ok(!markdown.includes(passing), `a passing test is named: "${passing}"`);
    }
    const daemon = receipt.stages.find((stage) => stage.name === "daemon");
    assert.deepEqual(daemon?.failedTests, {
      shown: [
        { file: "test/fixture-unloadable-census.test.ts", title: null },
        { file: "test/fixture-fail-census.test.ts", title: "the fixture fails on purpose" },
        { file: "test/fixture-nested-census.test.ts", title: "group > nested fails too" },
      ],
      omitted: 0,
    });
    const cli = receipt.stages.find((stage) => stage.name === "cli");
    assert.ok(cli);
    assert.equal(cli.failedTests, undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a passing stage names no failing test, even when a test logged a FAIL-shaped line", async () => {
  const stdout = [" FAIL  test/logged-census.test.ts > a line a test printed", "", " Test Files  1 passed (1)", "      Tests  1 passed (1)"].join("\n");
  const receipt = await runUnitCheck({ skipBuild: true, skipLint: true, daemon: ["test/logged-census.test.ts"] }, {
    cwd: REPO_ROOT, env: {},
    runCommand: async (spec) => ({ exitCode: 0, stdout: spec.stage === "daemon" ? stdout : spec.stage.startsWith("git:head-") ? "abc123\n" : "", stderr: "" }),
  });
  assert.equal(receipt.stages[0]?.status, "passed");
  assert.equal(receipt.stages[0].failedTests, undefined);
  assert.ok(!formatMarkdownReceipt(receipt).includes("failing tests"));
});

test("past the cap, the receipt names the first failures and counts the rest", async () => {
  const fails = Array.from({ length: 23 }, (_, i) => ` FAIL  test/many-census.test.ts > failing case ${String(i + 1).padStart(2, "0")}`);
  const stdout = [...fails, "", " Test Files  1 failed (1)", "      Tests  23 failed (23)"].join("\n");
  const receipt = await runUnitCheck({ skipBuild: true, skipLint: true, daemon: ["test/many-census.test.ts"] }, {
    cwd: REPO_ROOT, env: {},
    runCommand: async (spec) => spec.stage === "daemon"
      ? { exitCode: 1, stdout, stderr: "" }
      : { exitCode: 0, stdout: spec.stage.startsWith("git:head-") ? "abc123\n" : "", stderr: "" },
  });
  const markdown = formatMarkdownReceipt(receipt);
  assert.ok(markdown.includes("test/many-census.test.ts > failing case 20"), markdown);
  assert.ok(!markdown.includes("failing case 21"), markdown);
  assert.ok(markdown.includes("and 3 more failing tests"), markdown);
  assert.equal(receipt.stages[0]?.failedTests?.omitted, 3);
});
