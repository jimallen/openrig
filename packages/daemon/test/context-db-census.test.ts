// No raw database handle may cross the HTTP context boundary.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "src");
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : path.endsWith(".ts") ? [path] : [];
  });
}
function sites(name: string, text: string): string[] {
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const keys: Set<string> = new Set();
  const unwrap = (node: ts.Expression): ts.Expression => {
    while (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
    return node;
  };
  function collect(node: ts.Node): void {
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && ts.isIdentifier(node.name)) {
      const init = node.initializer && unwrap(node.initializer);
      if ((init && (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) && init.text === "db") ||
          (node.type && ts.isLiteralTypeNode(node.type) && ts.isStringLiteral(node.type.literal) && node.type.literal.text === "db")) keys.add(node.name.text);
    }
    ts.forEachChild(node, collect);
  }
  collect(source);
  const hits: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const call = unwrap(node.expression);
      const method = ts.isPropertyAccessExpression(call) ? call.name.text :
        ts.isElementAccessExpression(call) && (ts.isStringLiteral(call.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(call.argumentExpression)) ? call.argumentExpression.text : "";
      const key = unwrap(node.arguments[0]!);
      if ((method === "get" || method === "set") &&
          (((ts.isStringLiteral(key) || ts.isNoSubstitutionTemplateLiteral(key)) && key.text === "db") || (ts.isIdentifier(key) && keys.has(key.text)))) {
        hits.push(`${name}:${String(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1)}:${method}`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return hits;
}

describe("context database boundary", () => {
  it("detects quoted, cast, bracketed and typed database keys but ignores lookalikes", () => {
    const source = [
      "c.get('db'); c.set(\"db\", x); c.get(`db`);",
      "c['get'](('db' " + "as " + "never)); const KEY: 'db' = 'db'; c.set(KEY, x);",
      "function f(key: 'db') { return c.get(key); }",
      "c[`get`]('db'); c['set']('db' satisfies string, x);",
      "const text = \"c.get('db')\"; c.get('database'); // c.get('db')",
    ].join("\n");
    expect(sites("fixture.ts", source)).toHaveLength(8);
  });
  it("no source reads or writes a context database key", () => {
    const files = walk(SRC);
    expect(files.length).toBeGreaterThan(100);
    const hits = files.flatMap((file) => sites(relative(SRC, file), readFileSync(file, "utf8")));
    expect(hits).toEqual([]);
  });
});
