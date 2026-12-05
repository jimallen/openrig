import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import ts from "typescript";
import { constructorMatcher } from "./helpers/constructor-matcher.js";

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
      const construction = constructorMatcher(file, service, nodes);
      for (const node of nodes(file)) {
        if (construction(node)) constructions.push(relative(packagesRoot, path));
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === factory) factoryCalls.push(relative(packagesRoot, path));
      }
    }
    expect(paths.length).toBeGreaterThan(500);
    expect(constructions).toEqual(["daemon/src/adapters/sqlite-running-name-composition.ts"]);
    expect(factoryCalls).toEqual(["daemon/src/startup.ts"]);
  });
});
