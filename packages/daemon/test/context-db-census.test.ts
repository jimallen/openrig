// No raw database handle may cross the HTTP context boundary.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { must } from "./helpers/must.js";

const SRC = join(import.meta.dirname, "..", "src");
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : path.endsWith(".ts") ? [path] : [];
  });
}
function sites(name: string, text: string): string[] {
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const stringBindings: Map<string, string> = new Map();
  const aliasRefs: { target: string; expr: ts.Expression }[] = [];
  const destructuredMethods: Map<string, "get" | "set"> = new Map();
  const unwrap = (node: ts.Expression): ts.Expression => {
    while (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
    return node;
  };
  const evalString = (raw: ts.Expression): string | null => {
    const node = unwrap(raw);
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isIdentifier(node)) return stringBindings.get(node.text) ?? null;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = evalString(node.left);
      const right = evalString(node.right);
      return left !== null && right !== null ? left + right : null;
    }
    if (ts.isTemplateExpression(node)) {
      let out = node.head.text;
      for (const span of node.templateSpans) {
        const part = evalString(span.expression);
        if (part === null) return null;
        out += part + span.literal.text;
      }
      return out;
    }
    return null;
  };
  function collect(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) || ts.isParameter(node)) {
      if (ts.isIdentifier(node.name)) {
        if (node.initializer) aliasRefs.push({ target: node.name.text, expr: node.initializer });
        if (node.type && ts.isLiteralTypeNode(node.type) && ts.isStringLiteral(node.type.literal)) {
          stringBindings.set(node.name.text, node.type.literal.text);
        }
      } else if (ts.isObjectBindingPattern(node.name)) {
        for (const el of node.name.elements) {
          if (!ts.isIdentifier(el.name)) continue;
          const prop = el.propertyName
            ? (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName) ? el.propertyName.text : null)
            : el.name.text;
          if (prop === "get" || prop === "set") destructuredMethods.set(el.name.text, prop);
        }
      }
    }
    ts.forEachChild(node, collect);
  }
  collect(source);
  for (let changed = true; changed;) {
    changed = false;
    for (const { target, expr } of aliasRefs) {
      if (stringBindings.has(target)) continue;
      const resolved = evalString(expr);
      if (resolved !== null) {
        stringBindings.set(target, resolved);
        changed = true;
      }
    }
  }
  const hits: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const call = unwrap(node.expression);
      const method = ts.isPropertyAccessExpression(call) ? call.name.text :
        ts.isElementAccessExpression(call) ? (evalString(call.argumentExpression) ?? "") :
        ts.isIdentifier(call) ? (destructuredMethods.get(call.text) ?? "") : "";
      const key = evalString(must(node.arguments[0]));
      if ((method === "get" || method === "set") && key === "db") {
        hits.push(`${name}:${String(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1)}:${method}`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return hits;
}

describe("context database boundary", () => {
  it("detects quoted, cast, bracketed, concatenated, indirectly aliased, destructured and typed database keys but ignores lookalikes", () => {
    const source = [
      "c.get('db'); c.set(\"db\", x); c.get(`db`);",
      "c['get'](('db' " + "as " + "never)); const KEY: 'db' = 'db'; c.set(KEY, x);",
      "function f(key: 'db') { return c.get(key); }",
      "c[`get`]('db'); c['set']('db' satisfies string, x);",
      "c.get('d' + 'b'); c['g' + 'et'](`d${'b'}`);",
      "const k1 = 'd' + 'b'; const k2 = k1; c.get(k2);",
      "const { get, set: writeCtx } = c; get('db'); writeCtx(k2, x);",
      "const text = \"c.get('db')\"; c.get('database'); // c.get('db')",
    ].join("\n");
    expect(sites("fixture.ts", source)).toHaveLength(13);
  });
  it("no source reads or writes a context database key", () => {
    const files = walk(SRC);
    expect(files.length).toBeGreaterThan(100);
    const hits = files.flatMap((file) => sites(relative(SRC, file), readFileSync(file, "utf8")));
    expect(hits).toEqual([]);
  });
});
