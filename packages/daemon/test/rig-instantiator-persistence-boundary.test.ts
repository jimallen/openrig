import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";
import { must } from "./helpers/must.js";

it("the legacy rig instantiator does not access a database handle", () => {
  const path = fileURLToPath(new URL("../src/domain/rigspec-instantiator.ts", import.meta.url));
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  const classes = source.statements.filter((node): node is ts.ClassDeclaration => ts.isClassDeclaration(node) && node.name?.text === "RigInstantiator");
  expect(classes, "the production class is found").toHaveLength(1);
  const uses: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && node.expression.kind === ts.SyntaxKind.ThisKeyword && node.name.text === "db") {
      uses.push(`${String(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1)}: ${node.getText(source)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(must(classes[0]));
  expect(uses, `database-handle accesses in RigInstantiator: ${String(uses.length)}`).toEqual([]);
});

it("the legacy rig instantiator does not prepare literal SQL", () => {
  const path = fileURLToPath(new URL("../src/domain/rigspec-instantiator.ts", import.meta.url));
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  const classes = source.statements.filter((node): node is ts.ClassDeclaration => ts.isClassDeclaration(node) && node.name?.text === "RigInstantiator");
  expect(classes, "the production class is found").toHaveLength(1);
  const sql: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "prepare"
        && node.arguments[0] && ts.isStringLiteral(node.arguments[0])
        && /^\s*(?:select|insert|update|delete|replace|create|alter|drop|with|pragma|vacuum)\b/i.test(node.arguments[0].text)) {
      sql.push(`${String(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1)}: ${node.getText(source)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(must(classes[0]));
  expect(sql, `literal SQL prepare calls in RigInstantiator: ${String(sql.length)}`).toEqual([]);
});

it("rig specification instantiation does not prepare SQL", () => {
  const path = fileURLToPath(new URL("../src/domain/rigspec-instantiator.ts", import.meta.url));
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  const sites: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "prepare") {
      sites.push(`${String(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1)}: ${node.getText(source)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  expect(sites, `SQL prepare calls in rig specification instantiation: ${String(sites.length)}`).toEqual([]);
});
