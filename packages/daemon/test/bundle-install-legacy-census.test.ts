// workspaces-a8va removes the final legacy raw bundleInstallContext call and this pin.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const src = join(import.meta.dirname, "..", "src");
const EXPORT = "bundleInstallContext";
const DEFINING = /(^|\/)bundle-install-context(\.js)?$/;
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(path) : entry.isFile() && path.endsWith(".ts") ? [path] : [];
  });
}
/** Calls of the legacy export through whatever binding the file gives it: its own name, an alias, or a namespace. */
function calls(text: string, definingFile = false): number {
  const file = ts.createSourceFile("source.ts", text, ts.ScriptTarget.Latest, true);
  const names = new Set<string>(definingFile ? [EXPORT] : []);
  const namespaces = new Set<string>();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !DEFINING.test(statement.moduleSpecifier.text)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) if ((element.propertyName ?? element.name).text === EXPORT) names.add(element.name.text);
    }
  }
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee) && names.has(callee.text)) count++;
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && namespaces.has(callee.expression.text) && callee.name.text === EXPORT) count++;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return count;
}
it("workspaces-a8va: only the bootstrap orchestrator calls the legacy reader, under any binding", () => {
  const from = `from "./bundle/bundle-install-context.js";`;
  expect(calls(`import { bundleInstallContext } ${from} bundleInstallContext(db); other(); // bundleInstallContext(db)`)).toBe(1);
  expect(calls(`import { bundleInstallContext as legacy } ${from} legacy(db);`)).toBe(1);
  expect(calls(`import * as ctx ${from} ctx.bundleInstallContext(db);`)).toBe(1);
  expect(calls(`import { bundleInstallContextLines as lines } ${from} lines(c);`)).toBe(0);
  expect(calls(`import { bundleInstallContext } from "./elsewhere.js"; bundleInstallContext(db);`)).toBe(0);
  expect(calls(`other(); // bundleInstallContext(db)`)).toBe(0);
  const population = files(src);
  expect(population.length).toBeGreaterThan(1);
  const found = population.flatMap(path => {
    const rel = relative(src, path);
    return Array.from({ length: calls(readFileSync(path, "utf8"), DEFINING.test(rel.replace(/\.ts$/, ""))) }, () => rel);
  });
  expect(found).toEqual(["domain/bootstrap-orchestrator.ts"]);
});
