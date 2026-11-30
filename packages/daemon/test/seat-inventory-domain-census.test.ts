import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";

function columnFields(source: string): string[] {
  const file = ts.createSourceFile("facts.ts", source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  for (const declaration of file.statements) {
    if ((!ts.isInterfaceDeclaration(declaration) && !ts.isTypeAliasDeclaration(declaration)) ||
      !declaration.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
    function visit(node: ts.Node): void {
      if (ts.isPropertySignature(node) && node.name) {
        const name = node.name.getText(file).replace(/^["']|["']$/g, "");
        if (/^[a-z][a-z0-9]*_[a-z0-9_]+$/.test(name)) found.push(name);
      }
      ts.forEachChild(node, visit);
    }
    visit(declaration);
  }
  return found;
}

it("detects a database-shaped exported fact and accepts a seat value", () => {
  expect(columnFields("export interface Fact { node_id: string }")).toEqual(["node_id"]);
  expect(columnFields("export type Fact = { node_id: string }")).toEqual(["node_id"]);
  expect(columnFields("export interface Fact { nodeId: string }")).toEqual([]);
});

it("seat inventory fact exports contain no database-column-named fields", () => {
  const source = readFileSync("src/domain/seat/seat-inventory-facts.ts", "utf8");
  expect(source).toContain("interface SeatInventoryFacts");
  expect(columnFields(source)).toEqual([]);
});
