// workspaces-pocg.10.21: SessionSourceSpec, SessionSourceRebuildSpec, and StarterRefSpec live in domain/session-source-types.ts with zero stubs or re-exports in domain/types.ts.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../../..");
const DOMAIN = join(ROOT, "packages/daemon/src/domain");
const EXTRACTED_TYPES = [
  "SessionSourceSpec",
  "SessionSourceRebuildSpec",
  "StarterRefSpec",
] as const;
const EXTRACTED_SET: Set<string> = new Set(EXTRACTED_TYPES);

/** Collect every exported symbol name (direct declarations and re-exports, including `export *`) from a TypeScript file. */
function exportedSymbolsOf(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const exported: string[] = [];
  const hasExportModifier = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false);

  for (const stmt of sf.statements) {
    if (
      (ts.isInterfaceDeclaration(stmt)
        || ts.isTypeAliasDeclaration(stmt)
        || ts.isClassDeclaration(stmt)
        || ts.isEnumDeclaration(stmt)
        || ts.isFunctionDeclaration(stmt))
      && stmt.name
      && hasExportModifier(stmt)
    ) {
      exported.push(stmt.name.text);
    } else if (ts.isVariableStatement(stmt) && hasExportModifier(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) exported.push(decl.name.text);
      }
    } else if (ts.isExportDeclaration(stmt)) {
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          exported.push(el.name.text);
          if (el.propertyName) exported.push(el.propertyName.text);
        }
      } else if (!stmt.exportClause && stmt.moduleSpecifier && ts.isStringLiteralLike(stmt.moduleSpecifier)) {
        const spec = stmt.moduleSpecifier.text;
        if (spec.includes("session-source-types")) {
          exported.push(`export*:${spec}`);
        }
      }
    }
  }
  return exported;
}

/** Collect all import specifiers from a TypeScript file to prove zero-import purity. */
function importSpecifiersOf(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const imports: string[] = [];
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteralLike(stmt.moduleSpecifier)) {
      imports.push(stmt.moduleSpecifier.text);
    }
  }
  return imports;
}

describe("workspaces-pocg.10.21: session-source-types extraction census", () => {
  it("positive and negative controls detect planted types.ts re-exports while accepting clean type-only imports", () => {
    expect(
      exportedSymbolsOf("types.ts", 'export type { SessionSourceSpec } from "./session-source-types.js";\nexport interface StarterRefSpec { name: string; }')
        .filter((s) => EXTRACTED_SET.has(s)),
    ).toEqual(["SessionSourceSpec", "StarterRefSpec"]);
    expect(
      exportedSymbolsOf("types.ts", 'export * from "./session-source-types.js";')
        .filter((s) => s.startsWith("export*:")),
    ).toEqual(["export*:./session-source-types.js"]);
    expect(
      exportedSymbolsOf("types.ts", 'import type { SessionSourceSpec, StarterRefSpec } from "./session-source-types.js";\nexport interface RigSpecPodMember { sessionSource?: SessionSourceSpec; starterRef?: StarterRefSpec; }')
        .filter((s) => EXTRACTED_SET.has(s) || s.startsWith("export*:")),
    ).toEqual([]);
  });

  it("types.ts exports none of SessionSourceSpec, SessionSourceRebuildSpec, or StarterRefSpec and session-source-types.ts owns all 3", () => {
    const typesFile = join(DOMAIN, "types.ts");
    const typesExports = exportedSymbolsOf(typesFile, readFileSync(typesFile, "utf8"));
    expect(typesExports.length).toBeGreaterThan(20);
    const forbidden = typesExports.filter((sym) => EXTRACTED_SET.has(sym) || sym.startsWith("export*:"));
    expect(forbidden).toEqual([]);

    const ownerFile = join(DOMAIN, "session-source-types.ts");
    expect(existsSync(ownerFile), "domain/session-source-types.ts must exist").toBe(true);
    const ownerText = readFileSync(ownerFile, "utf8");
    const ownerExports = exportedSymbolsOf(ownerFile, ownerText);
    for (const sym of EXTRACTED_TYPES) {
      expect(ownerExports, sym).toContain(sym);
    }
    expect(importSpecifiersOf(ownerFile, ownerText)).toEqual([]);
  });
});
