import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it, vi } from "vitest";
import ts from "typescript";
import { constructorMatcher } from "./helpers/constructor-matcher.js";

import { censusTimeout } from "./helpers/wait-timeout.js";
// workspaces-8or4: this census costs 11.8 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(11_800) });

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
    const edgeConstructions: string[] = [];
    const edgeSubclasses: string[] = [];
    const factoryCalls: string[] = [];
    const paths = sourceRoots.flatMap(files);
    for (const path of paths) {
      const file = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
      const construction = constructorMatcher(file, service, nodes);
      const edgeConstruction = constructorMatcher(file, "ComposedRigInstantiator", nodes);
      for (const node of nodes(file)) {
        if (construction(node)) constructions.push(relative(packagesRoot, path));
        if (service === "RigInstantiator" && edgeConstruction(node)) edgeConstructions.push(relative(packagesRoot, path));
        if (service === "RigInstantiator" && ts.isClassDeclaration(node) && node.heritageClauses?.some((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword && clause.types.some((type) => ts.isIdentifier(type.expression) && type.expression.text === service))) edgeSubclasses.push(relative(packagesRoot, path));
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === factory) factoryCalls.push(relative(packagesRoot, path));
      }
    }
    expect(paths.length).toBeGreaterThan(500);
    if (service === "RigInstantiator") {
      expect(constructions).toEqual([]);
      expect(edgeSubclasses).toEqual(["daemon/src/adapters/sqlite-running-name-composition.ts"]);
      expect(edgeConstructions).toEqual(["daemon/src/adapters/sqlite-running-name-composition.ts"]);
    } else {
      expect(constructions).toEqual(["daemon/src/adapters/sqlite-running-name-composition.ts"]);
    }
    expect(factoryCalls).toEqual(["daemon/src/startup.ts"]);
  });
});
