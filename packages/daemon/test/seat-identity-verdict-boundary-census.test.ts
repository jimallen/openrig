// workspaces-pocg.10.30 (Hex T3g-1): SeatReader / SqliteSeatReader is the sole production
// reader of seat_identity_verdicts; domain/seat-identity-store.ts and
// adapters/sqlite-seat-identity-verdicts.ts are retired with zero tracked references.
//
// Threat line (exec-cos, 2026-12-08):
//   in scope: ordinary code that imports, re-creates or re-exports the retired
//             seat-identity-store or sqlite-seat-identity-verdicts, or adds a second
//             seat-identity verdict reader beside SeatReader, and any change to
//             SeatReader fail-open on a missing row or missing table;
//   out of scope: imports built from computed strings, eval, or code outside packages/.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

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

function scanRetiredReferences(relPath: string, text: string): string[] {
  const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  const recordSpec = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) && RETIRED_SPEC_RE.test(node.text)) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      hits.push(`${relPath}:${line}:spec:${node.text}`);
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
      hits.push(`${relPath}:${line}:ident:${node.text}`);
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
      hits.push(`${relPath}:${line}:second-reader-sql`);
    } else if (ts.isTemplateExpression(node)) {
      const raw = node.getText(sf);
      if (SECOND_READER_SQL_RE.test(raw)) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        hits.push(`${relPath}:${line}:second-reader-sql`);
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
      `[T3g-1] scanned ${trackedTs.length} tracked TS/TSX files in packages/; retiredHits=${retiredHits.length}; secondReaderHits=${secondReaderHits.length}`,
    );
    expect(retiredHits).toEqual([]);
    expect(secondReaderHits).toEqual([]);

    const seatReader = readFileSync(join(SRC, "domain/seat/seat-reader.ts"), "utf8");
    expect(seatReader).not.toMatch(/better-sqlite3|\.prepare\s*\(/);
    expect(seatReader).toContain("identityForNode(");

    const types = readFileSync(join(SRC, "domain/types.ts"), "utf8");
    expect(types).toContain("SeatIdentityVerdict");

    const attention = readFileSync(join(SRC, "domain/seat-attention-reconciler.ts"), "utf8");
    expect(attention).not.toContain("new SeatIdentityStore");
    expect(attention).toContain("this.deps.seatReader.identityForNode");

    const startup = readFileSync(join(SRC, "startup.ts"), "utf8");
    expect(startup).toContain("seatReader: new SqliteSeatReader(db)");
    expect(startup).toContain("seatReader.identityForNode(");
    expect(startup).not.toContain("Sqlite" + "SeatIdentityVerdicts");
  });

  it("positive controls: catches planted imports, re-exports, retired identifiers, and second SQL verdict readers", () => {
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
  });

  it("negative controls: accepts SqliteSeatReader, SeatReader.identityForNode, and sanctioned sqlite-seat-reader.ts SQL", () => {
    const lawful = [
      'import { SqliteSeatReader } from "../adapters/sqlite-seat-reader.js";',
      'import type { SeatIdentityReader } from "./seat/seat-reader.js";',
      "export function read(r: SeatIdentityReader, id: any) { return r.identityForNode(id); }",
      "export function make(db: any) { return new SqliteSeatReader(db); }",
    ].join("\n");
    expect(scanRetiredReferences("packages/daemon/src/domain/lawful.ts", lawful)).toEqual([]);
    expect(scanSecondVerdictReaders("packages/daemon/src/adapters/sqlite-seat-reader.ts", 'db.prepare("SELECT * FROM seat_identity_verdicts WHERE node_id = ?")')).toEqual([]);
    expect(relative(ROOT, SRC)).toBe("packages/daemon/src");
  });
});
