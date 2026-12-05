import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import ts from "typescript";
import Database from "better-sqlite3";
import { SqliteRunningNameFacts } from "../src/adapters/sqlite-running-name-facts.js";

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
function construction(n: ts.Node, name: string): n is ts.NewExpression {
  return ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === name;
}
function property(object: ts.ObjectLiteralExpression, name: string): ts.ObjectLiteralElementLike | undefined {
  return object.properties.find((member) => member.name?.getText() === name);
}

describe("running-name facts stay on the owning connection at composition", () => {
  it.each(["RigInstantiator", "PodRigInstantiator", "BootstrapOrchestrator"])("%s receives facts made from the same db", (name) => {
    const file = parse(join(src, "startup.ts"));
    const calls = allNodes(file).filter((node) => construction(node, name));
    expect(calls).toHaveLength(1);
    const argument = calls[0]!.arguments?.[0];
    expect(argument && ts.isObjectLiteralExpression(argument)).toBe(true);
    if (!argument || !ts.isObjectLiteralExpression(argument)) throw new Error("composition is not an object");
    const db = property(argument, "db");
    expect(db && ts.isShorthandPropertyAssignment(db) && db.name.text === "db").toBe(true);
    const facts = property(argument, "runningNameFacts");
    expect(facts && ts.isPropertyAssignment(facts) && construction(facts.initializer, "SqliteRunningNameFacts")).toBe(true);
    if (!facts || !ts.isPropertyAssignment(facts) || !construction(facts.initializer, "SqliteRunningNameFacts")) throw new Error("facts adapter is not constructed");
    expect(facts.initializer.arguments?.map((value) => value.getText(file))).toEqual(["db", "db"]);
    const owner = new Database(":memory:");
    const foreign = new Database(":memory:");
    try {
      expect(() => new SqliteRunningNameFacts(foreign, owner)).toThrow("running-name facts must share the owning database connection");
    } finally {
      foreign.close();
      owner.close();
    }
  });

  it("the bundle facts adapter constructs its reader from its own db", () => {
    const file = parse(join(src, "adapters/sqlite-bundle-install-facts.ts"));
    const calls = allNodes(file).filter((node) => construction(node, "SqliteRunningNameFacts"));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.arguments?.map((value) => value.getText(file))).toEqual(["this.db", "this.db"]);
  });

  it("counts every production construction of the SQLite facts adapter", () => {
    const paths = sources(src); const found: string[] = [];
    for (const path of paths) {
      const file = parse(path);
      for (const node of allNodes(file)) if (construction(node, "SqliteRunningNameFacts")) found.push(relative(src, path));
    }
    expect(paths.length).toBeGreaterThan(500);
    expect(found.sort()).toEqual(["adapters/sqlite-bundle-install-facts.ts", "startup.ts", "startup.ts", "startup.ts"]);
  });

  it("the domain facts port does not expose a connection-identity question", () => {
    const file = parse(join(src, "domain/running-name-guard.ts"));
    const ports = allNodes(file).filter((node): node is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(node) && node.name.text === "RunningNameFacts");
    expect(ports).toHaveLength(1);
    expect(ports[0]!.members.map((member) => member.name?.getText(file))).toEqual(["countStoredRunningSessions", "runningSessions", "sessionNames"]);
  });
});
