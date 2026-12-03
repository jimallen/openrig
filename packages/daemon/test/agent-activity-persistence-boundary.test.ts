import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

function persistenceSites(source: string): string[] {
  const file = ts.createSourceFile("agent-activity-store.ts", source, ts.ScriptTarget.Latest, true);
  const sites: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)
      && node.moduleSpecifier.text === "better-sqlite3") sites.push("sqlite import");
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && ["prepare", "transaction"].includes(node.expression.name.text)) sites.push(node.expression.name.text);
    ts.forEachChild(node, visit);
  }
  visit(file);
  return sites;
}

describe("agent activity persistence boundary", () => {
  it("detects a driver import and SQLite operations", () => {
    expect(persistenceSites('import type DB from "better-sqlite3"; db.prepare("x"); db.transaction(fn);'))
      .toEqual(["sqlite import", "prepare", "transaction"]);
  });
  it("keeps SQLite imports and operations out of the activity domain store", () => {
    const source = readFileSync(new URL("../src/domain/agent-activity-store.ts", import.meta.url), "utf8");
    expect(persistenceSites(source)).toEqual([]);
  });
});
