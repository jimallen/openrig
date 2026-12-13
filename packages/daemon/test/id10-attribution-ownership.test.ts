import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("../src/adapters/sqlite-outbox-entries.ts", import.meta.url), "utf8");
const file = ts.createSourceFile("sqlite-outbox-entries.ts", source, ts.ScriptTarget.Latest, true);
const globalWeakMaps = file.statements.flatMap(statement => ts.isVariableStatement(statement)
  ? statement.declarationList.declarations.filter(declaration => declaration.initializer && ts.isNewExpression(declaration.initializer)
    && declaration.initializer.expression.getText(file) === "WeakMap").map(declaration => declaration.name.getText(file)) : []);

describe("delivery proof ownership", () => {
  it("does not hide connection-keyed proof in a module-level WeakMap", () => {
    expect(globalWeakMaps).toEqual([]);
  });
  it("keeps pump first-write evidence on the MessageStore instance", () => {
    const cls = file.statements.find((node): node is ts.ClassDeclaration => ts.isClassDeclaration(node) && node.name?.text === "MessageStore");
    const evidence = cls?.members.find((member): member is ts.PropertyDeclaration => ts.isPropertyDeclaration(member) && member.name.getText(file) === "firstWrites");
    expect(evidence?.initializer && ts.isNewExpression(evidence.initializer) && evidence.initializer.expression.getText(file)).toBe("Map");
    for (const name of ["OutboxHandler", "MessageStore"]) {
      const adapter = file.statements.find((node): node is ts.ClassDeclaration => ts.isClassDeclaration(node) && node.name?.text === name);
      expect(adapter?.members.find(ts.isConstructorDeclaration)?.parameters).toHaveLength(1);
    }
  });
  it("wires both adapters to the daemon database and keeps the server fallback on the outbox database", () => {
    const startup = ts.createSourceFile("startup.ts", readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
    const constructions: Map<string, string[][]> = new Map();
    const visit = (node: ts.Node): void => {
      if (ts.isNewExpression(node)) {
        const name = node.expression.getText(startup);
        const rows = constructions.get(name) ?? [];
        rows.push((node.arguments ?? []).map((arg) => arg.getText(startup)));
        constructions.set(name, rows);
      }
      ts.forEachChild(node, visit);
    };
    visit(startup);
    expect(constructions.get("OutboxHandler")).toContainEqual(["db"]);
    expect(constructions.get("MessageStore")).toContainEqual(["db"]);
    const server = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
    expect(server).toContain("new MessageStore(deps.outboxHandler.db)");
  });
});
