// workspaces-pocg.10.26: LegacyRigSpec*, WorkspaceSpec*/NodeWorkspaceInfo, and ContextUsage* live in their 3 dedicated pure domain modules with zero stubs or re-exports in domain/types.ts.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../../..");
const DOMAIN = join(ROOT, "packages/daemon/src/domain");

const LEGACY_EXPORTS = ["LegacyRigSpec", "LegacyRigSpecNode", "LegacyRigSpecEdge"] as const;
const WORKSPACE_EXPORTS = [
  "WORKSPACE_KINDS",
  "WorkspaceKind",
  "WorkspaceRepoSpec",
  "WorkspaceSpec",
  "NodeWorkspaceInfo",
] as const;
const CONTEXT_EXPORTS = ["ContextUnknownReason", "ContextUsage"] as const;
const EXTRACTED_TYPES = [...LEGACY_EXPORTS, ...WORKSPACE_EXPORTS, ...CONTEXT_EXPORTS] as const;
const EXTRACTED_SET: Set<string> = new Set(EXTRACTED_TYPES);
const OWNER_MODULES = [
  { rel: "legacy-rigspec-types.ts", stem: "legacy-rigspec-types", exports: LEGACY_EXPORTS },
  { rel: "workspace/workspace-spec-types.ts", stem: "workspace-spec-types", exports: WORKSPACE_EXPORTS },
  { rel: "context-usage-types.ts", stem: "context-usage-types", exports: CONTEXT_EXPORTS },
] as const;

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
        if (OWNER_MODULES.some((owner) => spec.includes(owner.stem))) {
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

describe("workspaces-pocg.10.26: legacy/workspace/context types extraction census", () => {
  it("positive and negative controls detect planted types.ts re-exports while accepting clean type-only imports", () => {
    expect(
      exportedSymbolsOf(
        "types.ts",
        'export type { LegacyRigSpec } from "./legacy-rigspec-types.js";\nexport { WORKSPACE_KINDS } from "./workspace/workspace-spec-types.js";\nexport interface ContextUsage { fresh: boolean; }',
      ).filter((s) => EXTRACTED_SET.has(s)),
    ).toEqual(["LegacyRigSpec", "WORKSPACE_KINDS", "ContextUsage"]);
    expect(
      exportedSymbolsOf(
        "types.ts",
        'export * from "./legacy-rigspec-types.js";\nexport * from "./workspace/workspace-spec-types.js";\nexport * from "./context-usage-types.js";',
      ).filter((s) => s.startsWith("export*:")),
    ).toEqual([
      "export*:./legacy-rigspec-types.js",
      "export*:./workspace/workspace-spec-types.js",
      "export*:./context-usage-types.js",
    ]);
    expect(
      exportedSymbolsOf(
        "types.ts",
        'import type { NodeWorkspaceInfo, WorkspaceSpec } from "./workspace/workspace-spec-types.js";\nimport type { ContextUsage } from "./context-usage-types.js";\nexport interface RigSpec { workspace?: WorkspaceSpec; }',
      ).filter((s) => EXTRACTED_SET.has(s) || s.startsWith("export*:")),
    ).toEqual([]);
  });

  it("types.ts exports none of LegacyRigSpec*, WorkspaceSpec*/NodeWorkspaceInfo, or ContextUsage* and the 3 owner modules export all 10", () => {
    const typesFile = join(DOMAIN, "types.ts");
    const typesExports = exportedSymbolsOf(typesFile, readFileSync(typesFile, "utf8"));
    expect(typesExports.length).toBeGreaterThan(20);
    const forbidden = typesExports.filter((sym) => EXTRACTED_SET.has(sym) || sym.startsWith("export*:"));
    expect(forbidden).toEqual([]);

    for (const owner of OWNER_MODULES) {
      const ownerFile = join(DOMAIN, owner.rel);
      expect(existsSync(ownerFile), `domain/${owner.rel} must exist`).toBe(true);
      const ownerText = readFileSync(ownerFile, "utf8");
      const ownerExports = exportedSymbolsOf(ownerFile, ownerText);
      expect(ownerExports, owner.rel).toEqual([...owner.exports]);
      expect(importSpecifiersOf(ownerFile, ownerText), owner.rel).toEqual([]);
    }
  });
});
