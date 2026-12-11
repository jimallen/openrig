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

describe("session-name lookup slice E1", () => {
  it.each(["agent-images/resume-token-discovery.ts"])("%s does not import the old SQL resolver", (file) => {
    expect(legacyImports(readFileSync(fileURLToPath(new URL(`../src/domain/${file}`, import.meta.url)), "utf8"))).toEqual([]);
  });
  it("detects aliases and namespaces but ignores type-only imports and comments", () => {
    expect(legacyImports('import { findLatestSessionNameMatch as lookup } from "./latest-session-name-match.js";')).toEqual(["findLatestSessionNameMatch"]);
    expect(legacyImports('import * as old from "./session-name-matches.js";')).toEqual(["namespace"]);
    expect(legacyImports('import type { SessionNameMatch } from "./session-name-matches.js";')).toEqual([]);
    expect(legacyImports('// import { findLatestSessionNameMatch } from "./latest-session-name-match.js";')).toEqual([]);
  });
});

/** Production snapshot capture receives the lookup built with its SessionRecords connection. */
function snapshotLookup(text: string): string[] {
  const source = ts.createSourceFile("startup.ts", text, ts.ScriptTarget.Latest, true);
  const result: string[] = [];
  function visit(node: ts.Node): void {
    if (
      (ts.isNewExpression(node) && node.expression.getText(source) === "SnapshotCapturer") ||
      (ts.isCallExpression(node) && node.expression.getText(source) === "composeSnapshotCapturer")
    ) {
      const opts = node.arguments?.[0];
      if (opts && ts.isObjectLiteralExpression(opts)) {
        const property = opts.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText(source) === "sessionNames");
        result.push(property?.initializer.getText(source) ?? "<missing>");
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return result;
}

describe("snapshot lookup composition", () => {
  it("passes the records lookup to the real startup capturer", () => {
    const source = readFileSync(fileURLToPath(new URL("../src/startup.ts", import.meta.url)), "utf8");
    expect(snapshotLookup(source)).toEqual(["sessionRecords.sessionNameLookup"]);
  });
  it("distinguishes a missing or different lookup from the intended member", () => {
    expect(snapshotLookup("new SnapshotCapturer({ db });")).toEqual(["<missing>"]);
    expect(snapshotLookup("new SnapshotCapturer({ sessionNames: other });")).toEqual(["other"]);
    expect(snapshotLookup("new SnapshotCapturer({ sessionNames: sessionRecords.sessionNameLookup });")).toEqual(["sessionRecords.sessionNameLookup"]);
  });
});
