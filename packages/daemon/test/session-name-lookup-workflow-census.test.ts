import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

function legacyImports(text: string): string[] {
  const source = ts.createSourceFile("probe.ts", text, ts.ScriptTarget.Latest, true);
  return source.statements.flatMap((statement) => {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) ||
      !/(?:latest-session-name-match|session-name-matches)\.js$/.test(statement.moduleSpecifier.text)) return [];
    const clause = statement.importClause;
    if (!clause || (clause.phaseModifier === ts.SyntaxKind.TypeKeyword)) return [];
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) return ["namespace"];
    return [...(clause.name ? ["default"] : []), ...(bindings && ts.isNamedImports(bindings)
      ? bindings.elements.filter((item) => !item.isTypeOnly).map((item) => (item.propertyName ?? item.name).text) : [])];
  });
}

describe("session-name lookup slice F2", () => {
  it.each(["workflow/workflow-projector.ts", "workflow/workflow-runtime.ts"])("%s does not import the old SQL resolver", (file) => {
    expect(legacyImports(readFileSync(fileURLToPath(new URL(`../src/domain/${file}`, import.meta.url)), "utf8"))).toEqual([]);
  });
  it("detects aliases and namespaces but ignores type-only imports and comments", () => {
    expect(legacyImports('import { findLatestSessionNameMatch as lookup } from "./latest-session-name-match.js";')).toEqual(["findLatestSessionNameMatch"]);
    expect(legacyImports('import * as old from "./session-name-matches.js";')).toEqual(["namespace"]);
    expect(legacyImports('import type { SessionNameMatch } from "./session-name-matches.js";')).toEqual([]);
    expect(legacyImports('// import { findLatestSessionNameMatch } from "./latest-session-name-match.js";')).toEqual([]);
  });
});

function runtimeLookups(text: string): string[] {
  const source = ts.createSourceFile("startup.ts", text, ts.ScriptTarget.Latest, true);
  const result: string[] = [];
  function visit(node: ts.Node): void {
    // The runtime is built by `new WorkflowRuntime(...)` or, since workspaces-pocg.9.52, by `composeWorkflowRuntime(...)` at the composition edge.
    if ((ts.isNewExpression(node) && node.expression.getText(source) === "WorkflowRuntime") ||
      (ts.isCallExpression(node) && node.expression.getText(source) === "composeWorkflowRuntime")) {
      const argument = node.arguments?.[0];
      const property = argument && ts.isObjectLiteralExpression(argument)
        ? argument.properties.find((item) => ts.isPropertyAssignment(item) && item.name.getText(source) === "sessionNames")
        : undefined;
      result.push(property && ts.isPropertyAssignment(property) ? property.initializer.getText(source) : "<missing>");
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return result;
}

describe("workflow lookup composition", () => {
  it("passes the records lookup to startup's runtime", () => {
    const source = readFileSync(fileURLToPath(new URL("../src/startup.ts", import.meta.url)), "utf8");
    expect(runtimeLookups(source)).toEqual(["sessionRecords.sessionNameLookup"]);
  });
  it("detects missing or wrong lookup wiring", () => {
    expect(runtimeLookups("new WorkflowRuntime({ db });")).toEqual(["<missing>"]);
    expect(runtimeLookups("new WorkflowRuntime({ sessionNames: other });")).toEqual(["other"]);
    expect(runtimeLookups("new WorkflowRuntime({ sessionNames: sessionRecords.sessionNameLookup });")).toEqual(["sessionRecords.sessionNameLookup"]);
    expect(runtimeLookups("composeWorkflowRuntime({ db });")).toEqual(["<missing>"]);
    expect(runtimeLookups("composeWorkflowRuntime({ sessionNames: other });")).toEqual(["other"]);
    expect(runtimeLookups("composeWorkflowRuntime({ sessionNames: sessionRecords.sessionNameLookup });")).toEqual(["sessionRecords.sessionNameLookup"]);
    expect(runtimeLookups("otherFactory({ sessionNames: other });")).toEqual([]);
  });
});
