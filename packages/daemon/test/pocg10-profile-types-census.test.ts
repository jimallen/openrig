// workspaces-pocg.10.20 (Hex T3i-3): standalone AST export census for ProfileSpec,
// LifecycleDefaults, and the 6 AgentSpec resource types extracted from domain/types.ts
// into domain/profile-spec-types.ts.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../../..");
const DOMAIN = join(ROOT, "packages/daemon/src/domain");

const EXTRACTED_SYMBOLS = [
  "LifecycleDefaults",
  "SkillResource",
  "GuidanceResource",
  "SubagentResource",
  "RuntimeResource",
  "PluginSource",
  "PluginResource",
  "ProfileSpec",
] as const;
const EXTRACTED_SET: Set<string> = new Set(EXTRACTED_SYMBOLS);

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
        if (spec.includes("profile-spec-types")) {
          exported.push(`export*:${spec}`);
        }
      }
    }
  }
  return exported;
}

function forbiddenTypesExports(file: string, text: string): string[] {
  return exportedSymbolsOf(file, text).filter((symbol) => EXTRACTED_SET.has(symbol) || symbol.startsWith("export*:"));
}

describe("workspaces-pocg.10.20: ProfileSpec/LifecycleDefaults/resource types extraction census", () => {
  it("types.ts exports none of the 8 extracted ProfileSpec/LifecycleDefaults/resource symbols and profile-spec-types.ts owns all 8", () => {
    const typesPath = join(DOMAIN, "types.ts");
    const profileTypesPath = join(DOMAIN, "profile-spec-types.ts");

    const typesExports = exportedSymbolsOf(typesPath, readFileSync(typesPath, "utf8"));
    expect(typesExports.length).toBeGreaterThan(20);
    const leaked = typesExports.filter((symbol) => EXTRACTED_SET.has(symbol) || symbol.startsWith("export*:"));
    expect(leaked).toEqual([]);

    expect(existsSync(profileTypesPath)).toBe(true);
    const owned = new Set(exportedSymbolsOf(profileTypesPath, readFileSync(profileTypesPath, "utf8")));
    for (const symbol of EXTRACTED_SYMBOLS) {
      expect(owned.has(symbol), `profile-spec-types.ts must export ${symbol}`).toBe(true);
    }
  });

  it("positive control: detects planted direct exports, named re-exports, and wildcard re-exports in types.ts", () => {
    expect(
      forbiddenTypesExports(
        "types.ts",
        [
          "export interface ProfileSpec { uses: { skills: string[]; guidance: string[]; subagents: string[]; plugins: string[]; runtimeResources: string[]; }; }",
          'export type { LifecycleDefaults, PluginResource } from "./profile-spec-types.js";',
        ].join("\n"),
      ),
    ).toEqual(["ProfileSpec", "LifecycleDefaults", "PluginResource"]);

    expect(
      forbiddenTypesExports("types.ts", 'export * from "./profile-spec-types.js";'),
    ).toEqual(["export*:./profile-spec-types.js"]);
  });

  it("negative control: accepts unrelated exports and non-exported type imports in types.ts", () => {
    expect(
      forbiddenTypesExports(
        "types.ts",
        [
          'import type { ProfileSpec, LifecycleDefaults } from "./profile-spec-types.js";',
          "export interface UnrelatedSpec { profile?: ProfileSpec; lifecycle?: LifecycleDefaults; }",
        ].join("\n"),
      ),
    ).toEqual([]);
  });
});
