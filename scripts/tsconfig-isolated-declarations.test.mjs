import { strict as assert } from "node:assert";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();


// isolatedDeclarations (oi4t.11): every package's src project emits declarations a reader can build file by file, so an export names
// its type instead of leaving it to inference. Each package that has a tsconfig is either on, or listed here with who exempted it.
const repo = fileURLToPath(new URL("..", import.meta.url));
const EXEMPT = new Map([
  // Jim, 2026-12-10 (oi4t.11 option A): the router in routes.tsx and its routeTree keep their inferred types.
  ["ui", "Jim, 2026-12-10, oi4t.11 option A"],
]);
const packages = readdirSync(join(repo, "packages"))
  .filter((name) => existsSync(join(repo, "packages", name, "tsconfig.json")))
  .sort();

/** The options the package's own build resolves, extends and all, as the compiler reads them. */
function optionsOf(name) {
  const parsed = ts.getParsedCommandLineOfConfigFile(join(repo, "packages", name, "tsconfig.json"), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => { throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")); },
  });
  assert.ok(parsed, `packages/${name}/tsconfig.json could not be read`);
  assert.deepEqual(parsed.errors, []);
  return parsed.options;
}

/** The diagnostic codes the compiler reports for one in-memory source file compiled under the given options. */
function codesFor(name, options, source) {
  const file = join(repo, "packages", name, "src", "isolated-declarations-probe.ts");
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (path) => path === file || fileExists.call(host, path);
  host.readFile = (path) => (path === file ? source : readFile.call(host, path));
  host.getSourceFile = (path, languageVersion, onError, create) => (path === file
    ? ts.createSourceFile(path, source, languageVersion, true)
    : getSourceFile.call(host, path, languageVersion, onError, create));
  const program = ts.createProgram({ rootNames: [file], options, host });
  return ts.getPreEmitDiagnostics(program, program.getSourceFile(file)).map((diagnostic) => diagnostic.code);
}

test("the census reads every package tsconfig: daemon, cli, tui and ui among them", () => {
  for (const name of ["cli", "daemon", "tui", "ui"]) assert.ok(packages.includes(name), `packages/${name}/tsconfig.json not found`);
  for (const name of EXEMPT.keys()) assert.ok(packages.includes(name), `exemption for a package with no tsconfig: ${name}`);
});

for (const name of packages) {
  if (EXEMPT.has(name)) {
    test(`packages/${name} is exempt from isolatedDeclarations (${EXEMPT.get(name)})`, () => {
      assert.notEqual(optionsOf(name).isolatedDeclarations, true);
    });
    continue;
  }
  test(`packages/${name} turns isolatedDeclarations on, and its compiler refuses an export whose type is left to inference`, () => {
    const options = optionsOf(name);
    assert.equal(options.isolatedDeclarations, true);
    // A call's result type is known only to the checker, so the flag asks for it written (TS9010); written, it is accepted.
    // (A literal return such as `return 1` is not a probe: TypeScript 5.9 declares it without an annotation.)
    assert.deepEqual(codesFor(name, options, "declare function measured(): number;\nexport const probe = measured();\n"), [9010]);
    assert.deepEqual(codesFor(name, options, "declare function measured(): number;\nexport const probe: number = measured();\n"), []);
  });
}
