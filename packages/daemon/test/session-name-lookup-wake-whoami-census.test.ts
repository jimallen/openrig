import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/** A moved caller must not import either transitional SQL resolver at runtime. */
function legacyImports(text: string): string[] {
  const source = ts.createSourceFile("probe.ts", text, ts.ScriptTarget.Latest, true);
  return source.statements.flatMap((statement) => {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) ||
      !/(?:latest-session-name-match|session-name-matches)\.js$/.test(statement.moduleSpecifier.text)) return [];
    const clause = statement.importClause;
    if (!clause || (clause.phaseModifier === ts.SyntaxKind.TypeKeyword)) return [];
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) return ["namespace"];
    return [...(clause.name ? ["default"] : []), ...(bindings && ts.isNamedImports(bindings)
      ? bindings.elements.filter((item) => !item.isTypeOnly).map((item) => (item.propertyName ?? item.name).text) : [])];
  });
}

describe("session-name lookup slice D1", () => {
  it.each(["wake-resolve-service.ts", "whoami-service.ts"])("%s does not import the old SQL resolver", (file) => {
    expect(legacyImports(readFileSync(fileURLToPath(new URL(`../src/domain/${file}`, import.meta.url)), "utf8"))).toEqual([]);
  });
  it("detects aliases and namespaces but ignores type-only imports and comments", () => {
    expect(legacyImports('import { findLatestSessionNameMatch as lookup } from "./latest-session-name-match.js";')).toEqual(["findLatestSessionNameMatch"]);
    expect(legacyImports('import * as old from "./session-name-matches.js";')).toEqual(["namespace"]);
    expect(legacyImports('import type { SessionNameMatch } from "./session-name-matches.js";')).toEqual([]);
    expect(legacyImports('// import { findLatestSessionNameMatch } from "./latest-session-name-match.js";')).toEqual([]);
  });
});
