// workspaces-a8va removes the final legacy raw bundleInstallContext call and this pin.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const src = join(import.meta.dirname, "..", "src");
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(path) : entry.isFile() && path.endsWith(".ts") ? [path] : [];
  });
}
function calls(text: string): number {
  const file = ts.createSourceFile("source.ts", text, ts.ScriptTarget.Latest, true);
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "bundleInstallContext") count++;
    ts.forEachChild(node, visit);
  };
  visit(file);
  return count;
}
it("workspaces-a8va: only the bootstrap orchestrator calls the legacy reader", () => {
  expect(calls("bundleInstallContext(db); other(); // bundleInstallContext(db)")).toBe(1);
  expect(calls("other(); // bundleInstallContext(db)")).toBe(0);
  const population = files(src);
  expect(population.length).toBeGreaterThan(1);
  const found = population.flatMap(path => Array.from({ length: calls(readFileSync(path, "utf8")) }, () => relative(src, path)));
  expect(found).toEqual(["domain/bootstrap-orchestrator.ts"]);
});
