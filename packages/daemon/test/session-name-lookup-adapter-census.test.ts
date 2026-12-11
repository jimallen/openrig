import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const files = [
  "adapters/sqlite-outbox-entries.ts",
  "adapters/sqlite-seat-reader.ts",
  "adapters/sqlite-seat-startup-facts.ts",
  "adapters/sqlite-session-records.ts",
  "adapters/sqlite-transcript-sessions.ts",
  "startup.ts",
] as const;

/** Runtime imports of the legacy SQL-backed resolvers; type-only names remain transitional. */
function legacyImports(text: string): string[] {
  const source = ts.createSourceFile("probe.ts", text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) ||
      !/(?:latest-session-name-match|session-name-matches)\.js$/.test(statement.moduleSpecifier.text)) continue;
    const clause = statement.importClause;
    if (!clause || (clause.phaseModifier === ts.SyntaxKind.TypeKeyword)) continue;
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) { found.push("namespace import"); continue; }
    if (bindings && ts.isNamedImports(bindings)) {
      for (const item of bindings.elements) if (!item.isTypeOnly) found.push((item.propertyName ?? item.name).text);
    }
    if (clause.name) found.push("default import");
  }
  return found;
}

describe("session-name lookup slice B", () => {
  it.each(files)("%s no longer imports the legacy SQL-backed resolvers", (file) => {
    const source = readFileSync(fileURLToPath(new URL(`../src/${file}`, import.meta.url)), "utf8");
    expect(legacyImports(source)).toEqual([]);
  });

  it("the census sees aliases and namespace imports, while ignoring type-only imports and comments", () => {
    expect(legacyImports('import { findLatestSessionNameMatch as lookup } from "./latest-session-name-match.js";')).toEqual(["findLatestSessionNameMatch"]);
    expect(legacyImports('import * as old from "./session-name-matches.js";')).toEqual(["namespace import"]);
    expect(legacyImports('import type { SessionNameMatch } from "./session-name-matches.js";')).toEqual([]);
    expect(legacyImports('// import { findLatestSessionNameMatch } from "./latest-session-name-match.js";')).toEqual([]);
  });
});
