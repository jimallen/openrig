import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import ts from "typescript";

function parse(relative: string): ts.SourceFile {
  const path = fileURLToPath(new URL(relative, import.meta.url));
  return ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function descendants(root: ts.Node): ts.Node[] {
  const found: ts.Node[] = [];
  const visit = (node: ts.Node): void => { found.push(node); node.forEachChild(visit); };
  visit(root);
  return found;
}

describe("digest membership boundary wiring", () => {
  it("installs the domain-owned digest schedule through the watchdog job port", () => {
    const source = parse("../src/startup.ts");
    const calls = descendants(source).filter((node) => ts.isCallExpression(node)
      && ts.isIdentifier(node.expression) && node.expression.text === "ensureDeliveryDigestSchedule");
    expect(calls).toHaveLength(1);
    const call = calls[0];
    if (!call || !ts.isCallExpression(call)) throw new Error("missing digest schedule installation");
    expect(call.arguments.map((arg) => arg.getText(source))).toEqual(["watchdogJobsRepoInstance"]);
  });

  it("wires the policy to Gateway's reader over the same home and buffer files", () => {
    const source = parse("../src/startup.ts");
    const calls = descendants(source).filter((node) => ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "makeDeliveryDigestFlushPolicy");
    expect(calls).toHaveLength(1);
    const call = calls[0];
    if (!call || !ts.isCallExpression(call)) throw new Error("missing digest policy construction");
    const argument = call.arguments[0];
    if (!argument || !ts.isObjectLiteralExpression(argument)) throw new Error("missing digest policy dependencies");
    const port = argument.properties.find((property) => ts.isPropertyAssignment(property)
      && ts.isIdentifier(property.name) && property.name.text === "digestMemberships");
    if (!port || !ts.isPropertyAssignment(port) || !ts.isCallExpression(port.initializer)) throw new Error("missing Gateway membership reader");
    const reader = port.initializer;
    expect(ts.isPropertyAccessExpression(reader.expression) && reader.expression.name.text).toBe("makePendingDigestMemberships");
    expect(reader.arguments.map((arg) => arg.getText(source))).toEqual(["OPENRIG_HOME", "nodeDispatchBufferFiles"]);
  });

  it("keeps raw dispatch-buffer access and assertions out of the policy", () => {
    const source = parse("../src/domain/policies/delivery-digest-flush.ts");
    const nodes = descendants(source);
    const imports = nodes.filter((node) => ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)
      && node.moduleSpecifier.text.includes("dispatch-buffer"));
    expect(imports).toHaveLength(0);
    expect(nodes.filter((node) => ts.isAsExpression(node) || ts.isTypeAssertionExpression(node))).toHaveLength(0);
  });
});
