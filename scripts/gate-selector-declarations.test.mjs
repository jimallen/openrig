// The checkJs project compares the types of the gate-selector exports with their .d.mts. It does not compare the names: a
// value that only the .d.mts declares type-checks in an importer and fails when it runs, and an export that only the .mjs
// has is hidden from importers.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import { scrubInheritedGitEnv } from "./hermetic-fixture-git-env.mjs";
import * as core from "./gate-selector-core.mjs";
import * as selector from "./gate-selector.mjs";

scrubInheritedGitEnv();

/**
 * Names of the values, not the types, that a declaration file exports.
 * @param {string} declarationFile
 * @returns {string[]}
 */
function declaredValueExports(declarationFile) {
  const text = readFileSync(new URL(declarationFile, import.meta.url), "utf8");
  const source = ts.createSourceFile(declarationFile, text, ts.ScriptTarget.Latest, true);
  /** @type {Set<string>} */
  const names = new Set();
  for (const statement of source.statements) {
    if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) || ts.isImportDeclaration(statement)) continue;
    if (ts.isFunctionDeclaration(statement) && statement.name) names.add(statement.name.text);
    else if (ts.isVariableStatement(statement)) for (const { name } of statement.declarationList.declarations) names.add(name.getText(source));
    else assert.fail(declarationFile + ": this test cannot read the statement: " + statement.getText(source));
  }
  return [...names].sort();
}

test("gate-selector-core.d.mts declares exactly the values the module exports", () => {
  assert.deepEqual(declaredValueExports("./gate-selector-core.d.mts"), Object.keys(core).sort());
});

test("gate-selector.d.mts declares exactly the values the module exports", () => {
  assert.deepEqual(declaredValueExports("./gate-selector.d.mts"), Object.keys(selector).sort());
});
