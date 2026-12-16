import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const repo = fileURLToPath(new URL("..", import.meta.url));
const projectTsconfigs = execFileSync("git", ["-C", repo, "ls-files", "*tsconfig*.json"], { encoding: "utf8" })
  .trim()
  .split("\n")
  .filter((file) => file && file !== "tsconfig.base.json")
  .sort();

/** The effective compiler options resolved for one tsconfig project (extends + local overrides). */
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
const config = ts.readConfigFile(fileURLToPath(new URL("../tsconfig.base.json", import.meta.url)), ts.sys.readFile);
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
