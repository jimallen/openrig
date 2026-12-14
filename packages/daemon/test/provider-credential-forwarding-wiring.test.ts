import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import ts from "typescript";

function nodes(root: ts.Node): ts.Node[] {
  const result: ts.Node[] = [];
  const visit = (node: ts.Node): void => { result.push(node); node.forEachChild(visit); };
  visit(root);
  return result;
}

describe("provider credential forwarding wiring", () => {
  it("uses one filtered environment for launch, restart and handover composition", () => {
    const file = fileURLToPath(new URL("../src/startup.ts", import.meta.url));
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const all = nodes(source);
    const calls = all.filter((node) => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "collectAllowlistedProviderAuthEnv");
    expect(calls).toHaveLength(1);
    const env = all.find((node) => ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "launchSessionEnv");
    if (!env || !ts.isVariableDeclaration(env) || !env.initializer || !ts.isObjectLiteralExpression(env.initializer)) throw new Error("missing launch environment");
    expect(env.initializer.properties.some((property) => ts.isSpreadAssignment(property) && property.expression.getText(source) === "providerAuthEnv")).toBe(true);
    const sessionEnv = all.filter((node) => ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === "sessionEnv" && node.initializer.getText(source) === "launchSessionEnv");
    expect(sessionEnv).toHaveLength(3);
    for (const name of ["composeNodeLauncher", "seatRestartEnv"]) {
      const call = all.find((node) => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name);
      if (!call || !ts.isCallExpression(call)) throw new Error(`missing ${name}`);
      expect(nodes(call).some((node) => ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === "sessionEnv" && node.initializer.getText(source) === "launchSessionEnv")).toBe(true);
    }
    const deps = all.find((node) => ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "deps");
    if (!deps || !ts.isVariableDeclaration(deps)) throw new Error("missing daemon dependencies");
    expect(nodes(deps).some((node) => ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === "sessionEnv" && node.initializer.getText(source) === "launchSessionEnv")).toBe(true);
    const launchPort = all.filter((node) => ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "SeatLaunchEnvironment");
    expect(launchPort).toHaveLength(1);
    const constructor = launchPort[0];
    if (!constructor || !ts.isNewExpression(constructor)) throw new Error("missing seat launch environment");
    expect(constructor.arguments?.[1]?.getText(source)).toBe("launchSessionEnv");
  });
});
