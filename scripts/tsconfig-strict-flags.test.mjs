import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();


const repo = fileURLToPath(new URL("..", import.meta.url));
const baseConfigPath = fileURLToPath(new URL("../tsconfig.base.json", import.meta.url));
const tscBin = fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url));
const projectTsconfigs = execFileSync("git", ["-C", repo, "ls-files", "*tsconfig*.json"], { encoding: "utf8" })
  .trim()
  .split("\n")
  .filter((file) => file && file !== "tsconfig.base.json")
  .sort();

/** @import { CompilerOptions } from "typescript" */

/**
 * The effective compiler options resolved for one tsconfig project (extends + local overrides).
 * @param {string} project
 * @returns {CompilerOptions}
 */
function resolvedOptionsOf(project) {
  const parsed = ts.getParsedCommandLineOfConfigFile(join(repo, project), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => { throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")); },
  });
  assert.ok(parsed, `${project} could not be parsed`);
  assert.deepEqual(parsed.errors, [], `${project} reported config diagnostics`);
  return parsed.options;
}

// The shared options reach every extending project; the compiler tests their effects.
const config = ts.readConfigFile(baseConfigPath, ts.sys.readFile);
assert.equal(config.error, undefined);
const expected = {
  noUnusedLocals: true,
  noUnusedParameters: true,
  noImplicitReturns: true,
  noImplicitOverride: true,
  noFallthroughCasesInSwitch: true,
  allowUnusedLabels: false,
  allowUnreachableCode: false,
  erasableSyntaxOnly: true,
  noEmitOnError: true,
};
for (const [option, value] of Object.entries(expected)) {
  test(`shared TypeScript config enables ${option}`, () => {
    assert.equal(config.config.compilerOptions[option], value);
  });
}

// workspaces-39r49 (L434, jy6w): no project tsconfig may override verbatimModuleSyntax back off.
test("every project tsconfig resolves verbatimModuleSyntax: true (no package override)", () => {
  for (const required of ["packages/daemon/tsconfig.json", "packages/cli/tsconfig.json", "packages/tui/tsconfig.json", "packages/ui/tsconfig.json"]) {
    assert.ok(projectTsconfigs.includes(required), `${required} missing from project tsconfig census`);
  }
  for (const project of projectTsconfigs) {
    assert.equal(resolvedOptionsOf(project).verbatimModuleSyntax, true, `${project} must resolve verbatimModuleSyntax: true`);
  }
});

// workspaces-39r49 (L436, ce4d M3): no project tsconfig may override any of the shared strict flags back off.
test("every project tsconfig resolves all shared strict compiler flags (no package override)", () => {
  for (const project of projectTsconfigs) {
    const resolved = resolvedOptionsOf(project);
    for (const [option, value] of Object.entries(expected)) {
      assert.equal(resolved[option], value, `${project} must resolve ${option}: ${String(value)}`);
    }
  }
});

test("emitted projects inherit noEmitOnError and noEmit projects stay non-emitting", () => {
  for (const rel of ["packages/daemon/tsconfig.json", "packages/cli/tsconfig.json", "packages/tui/tsconfig.json"]) {
    const options = resolvedOptionsOf(rel);
    assert.equal(options.noEmitOnError, true, `${rel} must resolve noEmitOnError=true`);
    assert.notEqual(options.noEmit, true, `${rel} must remain an emitted project`);
  }
  for (const rel of [
    "packages/ui/tsconfig.json",
    "packages/ui/tsconfig.twin.json",
    "packages/daemon/tsconfig.test.json",
    "packages/cli/test/tsconfig.json",
    "packages/tui/test/tsconfig.json",
    "packages/ui/test/tsconfig.json",
    "scripts/tsconfig.json",
    "packages/cli/scripts/tsconfig.json",
    "tsconfig.checkjs-skill-scripts.json",
  ]) {
    const options = resolvedOptionsOf(rel);
    assert.equal(options.noEmit, true, `${rel} must preserve noEmit=true`);
    assert.equal(options.noEmitOnError, true, `${rel} must inherit noEmitOnError=true`);
  }
});

test("noEmitOnError control: erroneous TypeScript emits when false and emits nothing under tsconfig.base.json", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "openrig-no-emit-on-error-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "broken.ts"), 'export const broken: number = "not-a-number";\n');
  writeFileSync(join(dir, "valid.ts"), "export const ok: number = 1;\n");

  /**
   * @param {string} name
   * @param {{ compilerOptions: Record<string, unknown>, files: string[] }} cfg
   */
  const runCompile = (name, cfg) => {
    const cfgPath = join(dir, `tsconfig.${name}.json`);
    const outDir = join(dir, `out-${name}`);
    writeFileSync(cfgPath, JSON.stringify({
      extends: baseConfigPath,
      compilerOptions: { outDir, rootDir: dir, types: [], ...cfg.compilerOptions },
      files: cfg.files,
    }, null, 2));
    const result = spawnSync(process.execPath, [tscBin, "-p", cfgPath], { cwd: dir, encoding: "utf8" });
    /** @type {string[]} */
    let emitted;
    try { emitted = readdirSync(outDir).sort(); } catch { emitted = []; }
    return { result, emitted };
  };

  // Old behavior control (noEmitOnError: false): fails with TS2322 but still emits broken.js and broken.d.ts.
  const oldSetting = runCompile("old", { compilerOptions: { noEmitOnError: false }, files: ["broken.ts"] });
  assert.notEqual(oldSetting.result.status, 0);
  assert.match(oldSetting.result.stdout + oldSetting.result.stderr, /TS2322/);
  assert.ok(oldSetting.emitted.includes("broken.js"), `expected broken.js under noEmitOnError=false, got ${oldSetting.emitted.join(",")}`);

  // New behavior (inheriting tsconfig.base.json with noEmitOnError: true): fails with TS2322 and emits nothing.
  const newSetting = runCompile("new", { compilerOptions: {}, files: ["broken.ts"] });
  assert.notEqual(newSetting.result.status, 0);
  assert.match(newSetting.result.stdout + newSetting.result.stderr, /TS2322/);
  assert.deepEqual(newSetting.emitted, [], `expected zero emitted files under tsconfig.base.json, got ${newSetting.emitted.join(",")}`);

  // Positive clean control: valid input emits under tsconfig.base.json.
  const valid = runCompile("valid", { compilerOptions: {}, files: ["valid.ts"] });
  assert.equal(valid.result.status, 0, valid.result.stdout + valid.result.stderr);
  assert.ok(valid.emitted.includes("valid.js"), `expected valid.js, got ${valid.emitted.join(",")}`);
});
