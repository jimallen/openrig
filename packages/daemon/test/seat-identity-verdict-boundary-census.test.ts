// workspaces-pocg.10.30 (Hex T3g-1): SeatReader / SqliteSeatReader is the sole production
// reader of seat_identity_verdicts; domain/seat-identity-store.ts and
// adapters/sqlite-seat-identity-verdicts.ts are retired with zero tracked references.
//
// workspaces-pocg.10.35 (Hex T3g-2): SeatIdentityVerdictKind, SeatIdentityVerdict, and
// identityVerdictConfirmsSessionMissing live solely in domain/seat/seat-identity-verdict.ts
// as a pure leaf (zero declarations or re-exports in domain/types.ts or anywhere outside
// domain/seat/).
//
// Threat line T3g-1 (exec-cos, 2026-12-08):
//   in scope: ordinary code that imports, re-creates or re-exports the retired
//             seat-identity-store or sqlite-seat-identity-verdicts, or adds a second
//             seat-identity verdict reader beside SeatReader, and any change to
//             SeatReader fail-open on a missing row or missing table;
//   out of scope: imports built from computed strings, eval, or code outside packages/.
//
// Threat line T3g-2 (exec-cos, 2026-12-08):
//   in scope: ordinary code that declares or re-exports the moved seat verdict types
//             anywhere but domain/seat/ (types.ts included), or a types.ts floor or
//             census weakened to pass;
//   out of scope: type aliases built by computed or generated code, and code outside packages/.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { censusTimeout } from "./helpers/wait-timeout.js";
// workspaces-8or4: this census costs 11.5 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(11_500) });

const ROOT = resolve(import.meta.dirname, "../../..");
const DAEMON = join(ROOT, "packages/daemon");
const SRC = join(DAEMON, "src");

const RETIRED_SPEC_RE = /(?:^|\/)(?:seat-identity-store|sqlite-seat-identity-verdicts)(?:\.(?:js|ts))?$/;
const RETIRED_IDENTIFIERS = new Set(["Seat" + "IdentityVerdicts", "Sqlite" + "SeatIdentityVerdicts"]);
const SECOND_READER_SQL_RE = /\bSELECT\b[\s\S]*?\bFROM\s+seat_identity_verdicts\b/i;
const ALLOWED_VERDICT_SQL_READERS = new Set([
  "packages/daemon/src/adapters/sqlite-seat-reader.ts",
  "packages/daemon/src/adapters/sqlite-seat-writer.ts",
]);

const MOVED_VERDICT_SYMBOLS = [
  "SeatIdentityVerdictKind",
  "SeatIdentityVerdict",
  "identityVerdictConfirmsSessionMissing",
] as const;
const MOVED_VERDICT_SYMBOL_SET: Set<string> = new Set(MOVED_VERDICT_SYMBOLS);
const VERDICT_LEAF_SPEC_RE = /(?:^|\/)seat-identity-verdict(?:\.(?:js|ts))?$/;
const ALLOWED_LEAF_IMPORTS = new Set(["../node-id.js", "../time-values.js"]);

function hasExportModifier(node: ts.Node): boolean {
  return ts.canHaveModifiers(node)
    && (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false);
}

/** Collect every exported symbol name (direct declarations and re-exports) from a TS file. */
function exportedSymbolsOf(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const exported: string[] = [];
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
      } else if (stmt.moduleSpecifier && ts.isStringLiteralLike(stmt.moduleSpecifier)) {
        const spec = stmt.moduleSpecifier.text;
        if (VERDICT_LEAF_SPEC_RE.test(spec)) {
          exported.push(`export*:${spec}`);
        }
      }
    }
  }
  return exported;
}

const MOVED_VERDICT_FAST_RE = /(?:SeatIdentityVerdict|identityVerdictConfirmsSessionMissing|seat-identity-verdict)/;

/** Scan a TS file outside domain/seat/ for any declaration or re-export of moved verdict symbols. */
function scanMovedVerdictLeaks(relPath: string, text: string): string[] {
  if (!MOVED_VERDICT_FAST_RE.test(text)) return [];
  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  const lineOf = (node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

  const visit = (node: ts.Node): void => {
    if (
      (ts.isInterfaceDeclaration(node)
        || ts.isTypeAliasDeclaration(node)
        || ts.isClassDeclaration(node)
        || ts.isEnumDeclaration(node)
        || ts.isFunctionDeclaration(node))
      && node.name
      && MOVED_VERDICT_SYMBOL_SET.has(node.name.text)
    ) {
      hits.push(`${relPath}:${String(lineOf(node))}:decl:${node.name.text}`);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && MOVED_VERDICT_SYMBOL_SET.has(node.name.text)) {
      hits.push(`${relPath}:${String(lineOf(node))}:decl:${node.name.text}`);
    } else if (ts.isExportDeclaration(node)) {
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements) {
          if (MOVED_VERDICT_SYMBOL_SET.has(el.name.text)) {
            hits.push(`${relPath}:${String(lineOf(el))}:reexport:${el.name.text}`);
          } else if (el.propertyName && MOVED_VERDICT_SYMBOL_SET.has(el.propertyName.text)) {
            hits.push(`${relPath}:${String(lineOf(el))}:reexport:${el.propertyName.text}`);
          }
        }
      } else if (node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier) && VERDICT_LEAF_SPEC_RE.test(node.moduleSpecifier.text)) {
        hits.push(`${relPath}:${String(lineOf(node))}:reexport*:${node.moduleSpecifier.text}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

/** Collect all static/type module specifiers imported or re-exported by a TS file. */
function moduleSpecifiersOf(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const specs: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      specs.push(node.moduleSpecifier.text);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
      specs.push(node.argument.literal.text);
    } else if (
      ts.isCallExpression(node)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(sf) === "require")
      && node.arguments[0]
      && ts.isStringLiteralLike(node.arguments[0])
    ) {
      specs.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return specs;
}

function scanRetiredReferences(relPath: string, text: string): string[] {
  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  const recordSpec = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) && RETIRED_SPEC_RE.test(node.text)) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      hits.push(`${relPath}:${String(line)}:spec:${node.text}`);
    }
  };
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      recordSpec(node.moduleSpecifier);
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      recordSpec(node.argument.literal);
    }
    if (
      ts.isCallExpression(node)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || node.expression.getText(sf) === "vi.mock"
        || node.expression.getText(sf) === "require")
      && node.arguments[0]
    ) {
      recordSpec(node.arguments[0]);
    }
    if (ts.isIdentifier(node) && RETIRED_IDENTIFIERS.has(node.text)) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      hits.push(`${relPath}:${String(line)}:ident:${node.text}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

function scanSecondVerdictReaders(relPath: string, text: string): string[] {
  if (ALLOWED_VERDICT_SQL_READERS.has(relPath) || relPath.startsWith("packages/daemon/src/db/migrations/")) {
    return [];
  }
  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) && SECOND_READER_SQL_RE.test(node.text)) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      hits.push(`${relPath}:${String(line)}:second-reader-sql`);
    } else if (ts.isTemplateExpression(node)) {
      const raw = node.getText(sf);
      if (SECOND_READER_SQL_RE.test(raw)) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        hits.push(`${relPath}:${String(line)}:second-reader-sql`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

describe("seat identity verdict persistence boundary", () => {
  it("retires domain/seat-identity-store.ts and adapters/sqlite-seat-identity-verdicts.ts with zero tracked imports and wires attention + startup through SeatReader", () => {
    expect(existsSync(join(SRC, "domain/seat-identity-store.ts")), "domain/seat-identity-store.ts retired").toBe(false);
    expect(existsSync(join(SRC, "adapters/sqlite-seat-identity-verdicts.ts")), "adapters/sqlite-seat-identity-verdicts.ts retired").toBe(false);

    const trackedTs = execFileSync("git", ["ls-files", "-z", "--", "packages/"], { cwd: ROOT, encoding: "utf8" })
      .split("\0")
      .filter((file) => /\.(?:ts|tsx)$/.test(file));
    expect(trackedTs.length).toBeGreaterThan(2000);

    const retiredHits: string[] = [];
    const secondReaderHits: string[] = [];
    for (const rel of trackedTs) {
      const abs = join(ROOT, rel);
      if (!existsSync(abs)) continue;
      const text = readFileSync(abs, "utf8");
      retiredHits.push(...scanRetiredReferences(rel, text));
      if (rel.startsWith("packages/daemon/src/")) {
        secondReaderHits.push(...scanSecondVerdictReaders(rel, text));
      }
    }
    console.log(
      `[T3g-1] scanned ${String(trackedTs.length)} tracked TS/TSX files in packages/; retiredHits=${String(retiredHits.length)}; secondReaderHits=${String(secondReaderHits.length)}`,
    );
    expect(retiredHits).toEqual([]);
    expect(secondReaderHits).toEqual([]);

    const seatReader = readFileSync(join(SRC, "domain/seat/seat-reader.ts"), "utf8");
    expect(seatReader).not.toMatch(/better-sqlite3|\.prepare\s*\(/);
    expect(seatReader).toContain("identityForNode(");

    const attention = readFileSync(join(SRC, "domain/seat-attention-reconciler.ts"), "utf8");
    expect(attention).not.toContain("new SeatIdentityStore");
    expect(attention).toContain("this.deps.seatReader.identityForNode");

    const startup = readFileSync(join(SRC, "startup.ts"), "utf8");
    expect(startup).toContain("seatReader: new SqliteSeatReader(db)");
    expect(startup).toContain("seatReader.identityForNode(");
    expect(startup).not.toContain("Sqlite" + "SeatIdentityVerdicts");
  });

  it("types.ts declares/exports none of SeatIdentityVerdictKind, SeatIdentityVerdict, or identityVerdictConfirmsSessionMissing and domain/seat/seat-identity-verdict.ts owns all 3 as a pure leaf", () => {
    const typesRel = "packages/daemon/src/domain/types.ts";
    const typesAbs = join(ROOT, typesRel);
    const typesText = readFileSync(typesAbs, "utf8");

    const typesExports = exportedSymbolsOf(typesRel, typesText);
    expect(typesExports.length).toBeGreaterThan(20);
    expect(scanMovedVerdictLeaks(typesRel, typesText)).toEqual([]);

    const leafRel = "packages/daemon/src/domain/seat/seat-identity-verdict.ts";
    const leafAbs = join(ROOT, leafRel);
    expect(existsSync(leafAbs), "domain/seat/seat-identity-verdict.ts must exist").toBe(true);
    const leafText = readFileSync(leafAbs, "utf8");
    const leafExports = new Set(exportedSymbolsOf(leafRel, leafText));
    for (const symbol of MOVED_VERDICT_SYMBOLS) {
      expect(leafExports.has(symbol), `domain/seat/seat-identity-verdict.ts must export ${symbol}`).toBe(true);
    }

    const leafImports = moduleSpecifiersOf(leafRel, leafText);
    expect(leafImports.length).toBeGreaterThan(0);
    for (const spec of leafImports) {
      expect(ALLOWED_LEAF_IMPORTS.has(spec), `disallowed import in ${leafRel}: ${spec}`).toBe(true);
    }

    const trackedTs = execFileSync("git", ["ls-files", "-z", "--", "packages/"], { cwd: ROOT, encoding: "utf8" })
      .split("\0")
      .filter((file) => /\.(?:ts|tsx)$/.test(file));
    expect(trackedTs.length).toBeGreaterThan(2000);

    const leakHits: string[] = [];
    let scannedOutsideSeat = 0;
    for (const rel of trackedTs) {
      if (rel.startsWith("packages/daemon/src/domain/seat/")) continue;
      const abs = join(ROOT, rel);
      if (!existsSync(abs)) continue;
      scannedOutsideSeat += 1;
      leakHits.push(...scanMovedVerdictLeaks(rel, readFileSync(abs, "utf8")));
    }
    console.log(
      `[T3g-2] scanned ${String(scannedOutsideSeat)} tracked TS/TSX files outside domain/seat/; typesExports=${String(typesExports.length)}; leafImports=${leafImports.join(",")}; leakHits=${String(leakHits.length)}`,
    );
    expect(leakHits).toEqual([]);
  });

  it("positive controls: catches planted imports, re-exports, retired identifiers, second SQL verdict readers, and moved verdict leaks", () => {
    const storeSpec = "./seat-" + "identity-store.js";
    const adapterSpec = "../adapters/sqlite-" + "seat-identity-verdicts.js";
    const portIdent = "Seat" + "IdentityVerdicts";
    const adapterIdent = "Sqlite" + "SeatIdentityVerdicts";
    const planted = [
      `import type { ${portIdent} } from "${storeSpec}";`,
      `import { ${adapterIdent} } from "${adapterSpec}";`,
      `export * from "${storeSpec}";`,
      `void import("${adapterSpec}");`,
      `export function f(x: ${portIdent}) { return new ${adapterIdent}(); }`,
    ].join("\n");
    const hits = scanRetiredReferences("packages/daemon/src/domain/planted.ts", planted);
    expect(hits.length).toBeGreaterThanOrEqual(8);

    const secondReader = 'export function rogue(db: any) { return db.prepare("SELECT * FROM seat_identity_verdicts WHERE node_id = ?").get("n1"); }';
    expect(scanSecondVerdictReaders("packages/daemon/src/adapters/rogue-verdict-reader.ts", secondReader)).toHaveLength(1);

    const plantedTypesReexport = [
      'export type { SeatIdentityVerdict, SeatIdentityVerdictKind } from "./seat/seat-identity-verdict.js";',
      'export { identityVerdictConfirmsSessionMissing } from "./seat/seat-identity-verdict.js";',
      'export * from "./seat/seat-identity-verdict.js";',
      'export * as seatVerdicts from "./seat/seat-identity-verdict.js";',
      "type SeatIdentityVerdictKind = string;",
    ].join("\n");
    expect(scanMovedVerdictLeaks("packages/daemon/src/domain/types.ts", plantedTypesReexport)).toHaveLength(6);

    const plantedOutsideDecl = [
      "export interface SeatIdentityVerdict { reason: null }",
      'export { identityVerdictConfirmsSessionMissing as confirmsMissing } from "./seat/seat-identity-verdict.js";',
    ].join("\n");
    expect(scanMovedVerdictLeaks("packages/daemon/src/domain/rogue-verdict.ts", plantedOutsideDecl)).toHaveLength(2);
  });

  it("negative controls: accepts SqliteSeatReader, SeatReader.identityForNode, sanctioned sqlite-seat-reader.ts SQL, and lawful SeatIdentityVerdict type imports", () => {
    const lawful = [
      'import { SqliteSeatReader } from "../adapters/sqlite-seat-reader.js";',
      'import type { SeatIdentityReader } from "./seat/seat-reader.js";',
      "export function read(r: SeatIdentityReader, id: any) { return r.identityForNode(id); }",
      "export function make(db: any) { return new SqliteSeatReader(db); }",
    ].join("\n");
    expect(scanRetiredReferences("packages/daemon/src/domain/lawful.ts", lawful)).toEqual([]);
    expect(scanSecondVerdictReaders("packages/daemon/src/adapters/sqlite-seat-reader.ts", 'db.prepare("SELECT * FROM seat_identity_verdicts WHERE node_id = ?")')).toEqual([]);

    const lawfulTypes = [
      'import type { SeatIdentityVerdict } from "./seat/seat-identity-verdict.js";',
      "export interface NodeInventoryEntry { identityVerdict?: SeatIdentityVerdict | null; }",
    ].join("\n");
    expect(scanMovedVerdictLeaks("packages/daemon/src/domain/types.ts", lawfulTypes)).toEqual([]);

    const lawfulConsumer = [
      'import { identityVerdictConfirmsSessionMissing, type SeatIdentityVerdict } from "./seat/seat-identity-verdict.js";',
      "export function check(v: SeatIdentityVerdict | null): boolean { return identityVerdictConfirmsSessionMissing(v); }",
    ].join("\n");
    expect(scanMovedVerdictLeaks("packages/daemon/src/domain/ps-projection.ts", lawfulConsumer)).toEqual([]);
    expect(relative(ROOT, SRC)).toBe("packages/daemon/src");
  });
});
