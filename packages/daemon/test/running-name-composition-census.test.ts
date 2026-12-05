import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import ts from "typescript";

const packagesRoot = join(process.cwd(), "..");
const sourceRoots = ["daemon", "cli", "tui", "ui"].map((name) => join(packagesRoot, name, "src"));
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(path) : entry.isFile() && /\.tsx?$/.test(path) ? [path] : [];
  });
}
function nodes(file: ts.SourceFile): ts.Node[] {
  const found: ts.Node[] = [];
  const visit = (node: ts.Node) => { found.push(node); ts.forEachChild(node, visit); };
  visit(file); return found;
}
const compositions = [
  ["RigInstantiator", "composeRigInstantiator"],
  ["PodRigInstantiator", "composePodRigInstantiator"],
  ["BootstrapOrchestrator", "composeBootstrapOrchestrator"],
] as const;

describe("running-name service construction stays at the SQLite edge", () => {
  it.each(compositions)("%s is built only by its composition function", (service, factory) => {
    const constructions: string[] = [];
    const factoryCalls: string[] = [];
    const paths = sourceRoots.flatMap(files);
    for (const path of paths) {
      const file = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
      const aliases = new Set<string>([service]);
      const namespaces = new Set<string>();
      for (const statement of file.statements) {
        if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
        const bindings = statement.importClause?.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
        if (bindings && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) if ((element.propertyName ?? element.name).text === service) aliases.add(element.name.text);
        }
      }
      for (const node of nodes(file)) {
        if (!ts.isVariableDeclaration(node) || !node.initializer || !ts.isAwaitExpression(node.initializer)) continue;
        const call = node.initializer.expression;
        if (!ts.isCallExpression(call) || call.expression.kind !== ts.SyntaxKind.ImportKeyword || !call.arguments[0] || !ts.isStringLiteral(call.arguments[0])) continue;
        if (ts.isIdentifier(node.name)) namespaces.add(node.name.text);
        if (ts.isObjectBindingPattern(node.name)) for (const element of node.name.elements) if (ts.isIdentifier(element.name) && (element.propertyName ?? element.name).getText(file) === service) aliases.add(element.name.text);
      }
      let grew = true;
      while (grew) {
        grew = false;
        for (const node of nodes(file)) {
          if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !node.initializer) continue;
          const value = node.initializer;
          const isAlias = (ts.isIdentifier(value) && aliases.has(value.text)) ||
            (ts.isPropertyAccessExpression(value) && ts.isIdentifier(value.expression) && namespaces.has(value.expression.text) && value.name.text === service);
          if (isAlias && !aliases.has(node.name.text)) { aliases.add(node.name.text); grew = true; }
        }
      }
      for (const node of nodes(file)) {
        if (ts.isNewExpression(node) && ((ts.isIdentifier(node.expression) && aliases.has(node.expression.text)) ||
          (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && namespaces.has(node.expression.expression.text) && node.expression.name.text === service))) constructions.push(relative(packagesRoot, path));
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === factory) factoryCalls.push(relative(packagesRoot, path));
      }
    }
    expect(paths.length).toBeGreaterThan(500);
    expect(constructions).toEqual(["daemon/src/adapters/sqlite-running-name-composition.ts"]);
    expect(factoryCalls).toEqual(["daemon/src/startup.ts"]);
  });
});
