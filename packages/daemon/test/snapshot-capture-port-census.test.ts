import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

/** A snapshot domain must not hold or address a raw SQLite handle. */
function rawSqliteSites(text: string): string[] {
  const source = ts.createSourceFile("snapshot-capture.ts", text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === "better-sqlite3") found.push("sqlite-import");
    if (ts.isPropertyAccessExpression(node) && node.name.text === "db") found.push("db-member");
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ["prepare", "transaction"].includes(node.expression.name.text)) found.push(node.expression.name.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

it("snapshot capture owns decisions and uses a port for reads and the atomic write", () => {
  expect(rawSqliteSites('import type Database from "better-sqlite3"; this.db.prepare("x"); db.transaction(f);')).toEqual(["sqlite-import", "prepare", "db-member", "transaction"]);
  expect(rawSqliteSites('// db.prepare("x")\nconst text = "db.transaction(f)";')).toEqual([]);
  const text = readFileSync(fileURLToPath(new URL("../src/domain/snapshot-capture.ts", import.meta.url)), "utf8");
  expect(rawSqliteSites(text)).toEqual([]);
});
