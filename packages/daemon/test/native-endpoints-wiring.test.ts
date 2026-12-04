import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

it("startup gives the native inbox the endpoint adapter on its daemon database", () => {
  const text = readFileSync(fileURLToPath(new URL("../src/startup.ts", import.meta.url)), "utf8");
  const source = ts.createSourceFile("startup.ts", text, ts.ScriptTarget.Latest, true);
  const calls: ts.NewExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && node.expression.getText(source) === "ClaudeNativeInbox") calls.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  expect(calls).toHaveLength(1);
  const options = calls[0]?.arguments?.[0];
  expect(options && ts.isObjectLiteralExpression(options)).toBe(true);
  if (!options || !ts.isObjectLiteralExpression(options)) throw new Error("native inbox options were not found");
  const endpoint = options.properties.filter((property) => ts.isPropertyAssignment(property) && property.name.getText(source) === "endpoints");
  expect(endpoint).toHaveLength(1);
  const property = endpoint[0];
  if (!property || !ts.isPropertyAssignment(property)) throw new Error("endpoint adapter wiring was not found");
  expect(property.initializer.getText(source)).toBe("new SqliteNativeEndpoints(db)");
});
