import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { formatMarkdownReceipt, parseArgs, runUnitCheck, scrubEnv } from "./unit-check.mjs";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();

/** @import { CommandSpec, RunCommand } from "./unit-check.mjs" */

/**
 * @param {CommandSpec[]} calls
 * @returns {RunCommand}
 */
function runner(calls) {
  return async (spec) => {
    calls.push(spec);
    if (spec.stage.startsWith("git:head-")) return { exitCode: 0, stdout: "abc123\n", stderr: "" };
    return { exitCode: 0, stdout: "", stderr: "" };
  };
}

test("censuses are discovered from the requested tree at execution time", async () => {
  const root = mkdtempSync(join(tmpdir(), "unit-check-census-"));
  try {
    const dir = join(root, "packages", "daemon", "test");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "existing-census.test.ts"), "");
    for (const pkg of ["cli", "tui"]) {
      const packageDir = join(root, "packages", pkg, "test");
      mkdirSync(packageDir, { recursive: true });
      writeFileSync(join(packageDir, "existing-census.test.ts"), "");
    }
    const opts = parseArgs(["--skip-build", "--skip-lint", "--censuses"]);
    writeFileSync(join(dir, "added-census.test.ts"), "");
    writeFileSync(join(dir, "not-census.test.js"), "");
    mkdirSync(join(dir, "nested"));
    writeFileSync(join(dir, "nested", "nested-census.test.ts"), "");
    symlinkSync(join(dir, "existing-census.test.ts"), join(dir, "link-census.test.ts"));
    /** @type {CommandSpec[]} */
    const calls = [];
    const receipt = await runUnitCheck(opts, { cwd: root, env: {}, runCommand: runner(calls) });
    const stage = receipt.stages.find((s) => s.name === "daemon");
    assert.ok(stage);
    assert.deepEqual(stage.files, ["test/added-census.test.ts", "test/existing-census.test.ts", "test/link-census.test.ts"]);
    assert.deepEqual(calls.find((c) => c.stage === "daemon")?.args.slice(-3), stage.files);
    for (const pkg of ["cli", "tui"]) {
      const packageStage = receipt.stages.find((s) => s.name === pkg);
      assert.ok(packageStage);
      assert.deepEqual(packageStage.files, ["test/existing-census.test.ts"]);
      assert.deepEqual(calls.find((c) => c.stage === pkg)?.args.slice(-1), packageStage.files);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("markdown identifies each stage command and selected files", async () => {
  const receipt = await runUnitCheck({ skipBuild: true, skipLint: true, node: ["scripts/probe.test.mjs"] },
    { cwd: "/fake/repo", env: {}, runCommand: runner([]) });
  const stage = receipt.stages[0];
  assert.ok(stage);
  const markdown = formatMarkdownReceipt(receipt);
  assert.ok(markdown.includes(`command: \`${stage.command}\``));
  assert.ok(markdown.includes(`files: \`${stage.files[0]}\``));
  assert.ok(markdown.includes(`cwd: \`${stage.cwd}\``));
});

test("environment prefix matching is case sensitive", () => {
  assert.deepEqual(scrubEnv({ OPENRIG_A: "drop", RIGGED_B: "drop", openrig_a: "keep", Rigged_b: "keep" }),
    { openrig_a: "keep", Rigged_b: "keep" });
});


test("a census discovery error fails the receipt", async () => {
  const root = mkdtempSync(join(tmpdir(), "unit-check-no-census-"));
  try {
    const receipt = await runUnitCheck({ skipBuild: true, skipLint: true, censuses: true },
      { cwd: root, env: {}, runCommand: runner([]) });
    assert.equal(receipt.ok, false);
    assert.equal(receipt.exitCode, 1);
    assert.match(receipt.failures.join("\n"), /census discovery failed/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test("an empty census population fails the receipt", async () => {
  const root = mkdtempSync(join(tmpdir(), "unit-check-empty-census-"));
  try {
    mkdirSync(join(root, "packages", "daemon", "test"), { recursive: true });
    const receipt = await runUnitCheck({ skipBuild: true, skipLint: true, censuses: true },
      { cwd: root, env: {}, runCommand: runner([]) });
    assert.equal(receipt.ok, false);
    assert.match(receipt.failures.join("\n"), /no daemon census tests found/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
