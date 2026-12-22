import { strict as assert } from "node:assert";
import { test } from "node:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";

scrubInheritedGitEnv();


const repo = fileURLToPath(new URL("..", import.meta.url));
const projects = [
  "packages/tui/tsconfig.json",
  "packages/tui/test/tsconfig.json",
  "packages/ui/tsconfig.json",
  "packages/ui/test/tsconfig.json",
  "packages/ui/tsconfig.twin.json",
  "packages/ui/twin/tsconfig.json",
];

for (const project of projects) {
  test(`${project} enables the index-signature property check through its resolved config`, () => {
    const config = ts.getParsedCommandLineOfConfigFile(join(repo, project), {}, {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => { throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")); },
    });
    assert.ok(config);
    assert.deepEqual(config.errors, []);
    assert.equal(config.options.noPropertyAccessFromIndexSignature, true);
  });
}

test("the flag rejects an undeclared dictionary property, but accepts a declared one", () => {
  const file = join(repo, "index-signature-probe.ts");
  const options = { strict: true, noEmit: true, noPropertyAccessFromIndexSignature: true, skipLibCheck: true };
  /** @param {string} source */
  const codes = (source) => {
    const host = ts.createCompilerHost(options);
    const { fileExists, readFile, getSourceFile } = host;
    host.fileExists = (path) => path === file || fileExists.call(host, path);
    host.readFile = (path) => path === file ? source : readFile.call(host, path);
    host.getSourceFile = (path, languageVersion, onError, create) => path === file
      ? ts.createSourceFile(path, source, languageVersion, true)
      : getSourceFile.call(host, path, languageVersion, onError, create);
    const program = ts.createProgram({ rootNames: [file], options, host });
    return ts.getPreEmitDiagnostics(program, program.getSourceFile(file)).map((diagnostic) => diagnostic.code);
  };
  assert.deepEqual(codes("declare const x: Record<string, unknown>; x.known;"), [4111]);
  assert.deepEqual(codes("declare const x: Record<string, unknown> & { known?: unknown }; x.known;"), []);
});
