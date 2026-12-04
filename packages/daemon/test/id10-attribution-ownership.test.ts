import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("../src/adapters/sqlite-outbox-entries.ts", import.meta.url), "utf8");
const file = ts.createSourceFile("sqlite-outbox-entries.ts", source, ts.ScriptTarget.Latest, true);
const globalWeakMaps = file.statements.flatMap(statement => ts.isVariableStatement(statement)
  ? statement.declarationList.declarations.filter(declaration => declaration.initializer && ts.isNewExpression(declaration.initializer)
    && declaration.initializer.expression.getText(file) === "WeakMap").map(declaration => declaration.name.getText(file)) : []);

describe("first-claim proof ownership", () => {
  it("does not hide connection-keyed proof in a module-level WeakMap", () => {
    expect(globalWeakMaps).toEqual([]);
  });
  it("requires a ledger in both adapter constructors", () => {
    for (const name of ["OutboxHandler", "MessageStore"]) {
      const cls = file.statements.find((node): node is ts.ClassDeclaration => ts.isClassDeclaration(node) && node.name?.text === name);
      expect(cls, name).toBeDefined();
      const ctor = cls?.members.find(ts.isConstructorDeclaration);
      expect(ctor?.parameters).toHaveLength(2);
      const ledger = ctor?.parameters[1];
      expect(ledger?.name.getText(file)).toBe("deliveryAttribution");
      expect(ledger?.questionToken).toBeUndefined();
      expect(ledger?.initializer).toBeUndefined();
      expect(ledger?.type?.getText(file)).toBe("DeliveryAttributionLedger");
    }
  });
  it("wires one named ledger into both adapters at startup and the server fallback", () => {
    const startup = ts.createSourceFile("startup.ts", readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
    const constructions = new Map<string, string[][]>();
    let ledgerDeclared = false;
    const visit = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && node.name.getText(startup) === "deliveryAttribution" && node.initializer && ts.isNewExpression(node.initializer)) {
        ledgerDeclared = node.initializer.expression.getText(startup) === "DeliveryAttributionLedger";
      }
      if (ts.isNewExpression(node)) {
        const name = node.expression.getText(startup);
        const rows = constructions.get(name) ?? [];
        rows.push((node.arguments ?? []).map((arg) => arg.getText(startup)));
        constructions.set(name, rows);
      }
      ts.forEachChild(node, visit);
    };
    visit(startup);
    expect(ledgerDeclared).toBe(true);
    expect(constructions.get("OutboxHandler")).toContainEqual(["db", "deliveryAttribution"]);
    expect(constructions.get("MessageStore")).toContainEqual(["db", "deliveryAttribution"]);
    const server = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
    expect(server).toContain("new MessageStore(deps.outboxHandler.db, deps.outboxHandler.deliveryAttribution)");
  });
});
