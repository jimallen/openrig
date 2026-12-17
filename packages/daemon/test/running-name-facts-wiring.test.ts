import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import ts from "typescript";
import { constructorMatcher } from "./helpers/constructor-matcher.js";
import { must } from "./helpers/must.js";

const src = join(process.cwd(), "src");
function parse(path: string) { return ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true); }
function allNodes(source: ts.SourceFile): ts.Node[] {
  const nodes: ts.Node[] = [];
  const visit = (n: ts.Node) => { nodes.push(n); ts.forEachChild(n, visit); };
  visit(source); return nodes;
}
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sources(path) : entry.isFile() && path.endsWith(".ts") ? [path] : [];
  });
}
describe("running-name facts stay on the owning connection at composition", () => {
  it.each([
    { name: "named import alias", source: 'import { SqliteRunningNameFacts as Facts } from "./facts.js"; new Facts(db, db);', expected: 1 },
    { name: "namespace import", source: 'import * as facts from "./facts.js"; new facts.SqliteRunningNameFacts(db, db);', expected: 1 },
    { name: "local alias", source: 'import { SqliteRunningNameFacts } from "./facts.js"; const Facts = SqliteRunningNameFacts; new Facts(db, db);', expected: 1 },
    { name: "unrelated constructor", source: 'import { DifferentFacts as Facts } from "./facts.js"; new Facts(db, db);', expected: 0 },
  ])("counts $name without counting unrelated constructions", ({ source, expected }) => {
    const file = ts.createSourceFile("fixture.ts", source, ts.ScriptTarget.Latest, true);
    expect(allNodes(file).filter(constructorMatcher(file, "SqliteRunningNameFacts", allNodes))).toHaveLength(expected);
  });
  it("the bundle facts adapter constructs its reader from its own db", () => {
    const file = parse(join(src, "adapters/sqlite-bundle-install-facts.ts"));
    const calls = allNodes(file).filter(constructorMatcher(file, "SqliteRunningNameFacts", allNodes));
    expect(calls).toHaveLength(1);
    expect(must(calls[0]).arguments?.map((value) => value.getText(file))).toEqual(["this.db", "this.db"]);
  });

  it("counts every production construction of the SQLite facts adapter", () => {
    const paths = sources(src); const found: string[] = [];
    for (const path of paths) {
      const file = parse(path);
      const construction = constructorMatcher(file, "SqliteRunningNameFacts", allNodes);
      for (const node of allNodes(file)) if (construction(node)) found.push(relative(src, path));
    }
    expect(paths.length).toBeGreaterThan(500);
    expect(found.sort()).toEqual(["adapters/sqlite-bundle-install-facts.ts", "adapters/sqlite-running-name-composition.ts", "adapters/sqlite-running-name-composition.ts", "adapters/sqlite-running-name-composition.ts"]);
  });

  it("the domain facts port does not expose a connection-identity question", () => {
    const file = parse(join(src, "domain/running-name-guard.ts"));
    const ports = allNodes(file).filter((node): node is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(node) && node.name.text === "RunningNameFacts");
    expect(ports).toHaveLength(1);
    expect(must(ports[0]).members.map((member) => member.name?.getText(file))).toEqual(["countStoredRunningSessions", "runningSessions", "sessionNames"]);
  });
});
