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

describe("session-name lookup slice F1", () => {
  it.each(["rig-mode/operating-posture.ts"])("%s does not import the old SQL resolver", (file) => {
    expect(legacyImports(readFileSync(fileURLToPath(new URL(`../src/domain/${file}`, import.meta.url)), "utf8"))).toEqual([]);
  });
  it("detects aliases and namespaces but ignores type-only imports and comments", () => {
    expect(legacyImports('import { findLatestSessionNameMatch as lookup } from "./latest-session-name-match.js";')).toEqual(["findLatestSessionNameMatch"]);
    expect(legacyImports('import * as old from "./session-name-matches.js";')).toEqual(["namespace"]);
    expect(legacyImports('import type { SessionNameMatch } from "./session-name-matches.js";')).toEqual([]);
    expect(legacyImports('// import { findLatestSessionNameMatch } from "./latest-session-name-match.js";')).toEqual([]);
  });
});

/** The production posture service must receive the lookup from its records on the shared connection. */
function postureLookup(text: string): string[] {
  const source = ts.createSourceFile("startup.ts", text, ts.ScriptTarget.Latest, true);
  const result: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isNewExpression(node) && node.expression.getText(source) === "OperatingPostureService") result.push(node.arguments?.[6]?.getText(source) ?? "<missing>");
    ts.forEachChild(node, visit);
  }
  visit(source);
  return result;
}

describe("operating posture lookup composition", () => {
  it("passes the records lookup to the real startup posture service", () => {
    const source = readFileSync(fileURLToPath(new URL("../src/startup.ts", import.meta.url)), "utf8");
    expect(postureLookup(source)).toEqual(["sessionRecords.sessionNameLookup"]);
  });
  it("distinguishes the intended lookup from a missing or different argument", () => {
    expect(postureLookup("new OperatingPostureService(a, b, c, d, e, f);")).toEqual(["<missing>"]);
    expect(postureLookup("new OperatingPostureService(a, b, c, d, e, f, other);")).toEqual(["other"]);
    expect(postureLookup("new OperatingPostureService(a, b, c, d, e, f, sessionRecords.sessionNameLookup);")).toEqual(["sessionRecords.sessionNameLookup"]);
  });
});
