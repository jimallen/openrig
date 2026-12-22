import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();

// isolatedDeclarations (oi4t.11, oi4t.23.518): in every TypeScript project, tests included, an export names its type instead of leaving it to
// inference (Jim, 2026-12-22: all of them). Every tracked tsconfig is either on, or listed here with the compiler's own reason it cannot be.
const repo = fileURLToPath(new URL("..", import.meta.url));
const ALLOW_JS_REFUSES_IT = 5053; // "Option 'allowJs' cannot be specified with option 'isolatedDeclarations'."
const NOT_APPLICABLE = new Map([
  ["packages/cli/test/tsconfig.json", ALLOW_JS_REFUSES_IT],
  ["tsconfig.checkjs-skill-scripts.json", ALLOW_JS_REFUSES_IT],
]);
const configs = execFileSync("git", ["-C", repo, "ls-files", "*tsconfig*.json"], { encoding: "utf8" })
  .split("\n")
  .filter((file) => file !== "" && file !== "tsconfig.base.json")
  .sort();

/** @import { CompilerOptions } from "typescript" */

/**
 * The options one project resolves, extends and all, as the compiler reads them.
 * @param {string} config
 * @returns {CompilerOptions}
 */
function optionsOf(config) {
  const parsed = ts.getParsedCommandLineOfConfigFile(join(repo, config), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => { throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")); },
  });
  assert.ok(parsed, `${config} could not be read`);
  assert.deepEqual(parsed.errors, []);
  return parsed.options;
}

/**
 * The diagnostic codes the compiler reports for one in-memory source file in the project (its rootDir, else its folder), compiled under the given options.
 * @param {string} config
 * @param {CompilerOptions} options
 * @param {string} source
 * @returns {number[]}
 */
function codesFor(config, options, source) {
  const file = join(options.rootDir ?? join(repo, dirname(config)), "isolated-declarations-probe.ts");
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (path) => path === file || fileExists.call(host, path);
  host.readFile = (path) => (path === file ? source : readFile.call(host, path));
  host.getSourceFile = (path, languageVersion, onError, create) => (path === file
    ? ts.createSourceFile(path, source, languageVersion, true)
    : getSourceFile.call(host, path, languageVersion, onError, create));
  const program = ts.createProgram({ rootNames: [file], options, host });
  return [...program.getOptionsDiagnostics(), ...ts.getPreEmitDiagnostics(program, program.getSourceFile(file))].map((diagnostic) => diagnostic.code);
}

test("the census reads every tracked tsconfig, and names no exemption for one that is gone", () => {
  for (const known of ["packages/cli/tsconfig.json", "packages/daemon/tsconfig.json", "packages/daemon/tsconfig.test.json", "packages/tui/test/tsconfig.json", "packages/ui/tsconfig.json", "scripts/tsconfig.json"]) {
    assert.ok(configs.includes(known), `${known} missing from the tsconfig census`);
  }
  for (const config of NOT_APPLICABLE.keys()) assert.ok(configs.includes(config), `exemption for a tsconfig that does not exist: ${config}`);
});

test("tsconfig.base.json turns isolatedDeclarations on, so a new project starts with it", () => {
  const { config, error } = ts.readConfigFile(join(repo, "tsconfig.base.json"), ts.sys.readFile);
  assert.equal(error, undefined);
  assert.equal(config.compilerOptions.isolatedDeclarations, true);
});

for (const config of configs) {
  const refusal = NOT_APPLICABLE.get(config);
  if (refusal !== undefined) {
    test(`${config} cannot take isolatedDeclarations: its compiler refuses the option (TS${refusal})`, () => {
      const options = optionsOf(config);
      assert.notEqual(options.isolatedDeclarations, true);
      // The exemption lasts only as long as the refusal does: a project that drops allowJs must turn the option on.
      assert.ok(codesFor(config, { ...options, declaration: true, isolatedDeclarations: true }, "export {};\n").includes(refusal), `${config}: the compiler accepts isolatedDeclarations now; turn it on`);
    });
    continue;
  }
  test(`${config} turns isolatedDeclarations on, and its compiler refuses an export whose type is left to inference`, () => {
    const options = optionsOf(config);
    assert.equal(options.isolatedDeclarations, true);
    // A call's result type is known only to the checker, so the flag asks for it written (TS9010); written, it is accepted.
    // (A literal return such as `return 1` is not a probe: TypeScript 5.9 declares it without an annotation.)
    assert.deepEqual(codesFor(config, options, "declare function measured(): number;\nexport const probe = measured();\n"), [9010]);
    assert.deepEqual(codesFor(config, options, "declare function measured(): number;\nexport const probe: number = measured();\n"), []);
  });
}
