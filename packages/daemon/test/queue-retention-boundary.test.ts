import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/** Count persistence imports and direct SQLite operations, ignoring comments and strings. */
function persistenceSites(source: string): string[] {
  const file = ts.createSourceFile("queue-retention.ts", source, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)
      && node.moduleSpecifier.text === "better-sqlite3") hits.push("sqlite import");
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && ["prepare", "transaction"].includes(node.expression.name.text)) hits.push(node.expression.name.text);
    ts.forEachChild(node, visit);
  }
  visit(file);
  return hits;
}

describe("queue retention persistence boundary", () => {
  it("detects both imports and direct SQL operations", () => {
    expect(persistenceSites('import type DB from "better-sqlite3"; db.prepare("x"); db.transaction(fn);'))
      .toEqual(["sqlite import", "prepare", "transaction"]);
  });
  it("keeps SQLite imports and operations out of the domain module", () => {
    const source = readFileSync(new URL("../src/domain/queue-retention.ts", import.meta.url), "utf8");
    expect(persistenceSites(source)).toEqual([]);
  });
});
