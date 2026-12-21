// workspaces-vf4pb.2 (review-262b battery): the deployed daemon wires the Code Mode telemetry it reports.
// The behaviour is pinned elsewhere against the domain and routes; these pins hold the composition in
// startup.ts and server.ts, which no behavioural test reaches.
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

function newExpressionsOf(source: ts.SourceFile, className: string): ts.NewExpression[] {
  return descendants(source).filter((node): node is ts.NewExpression => ts.isNewExpression(node)
    && ts.isIdentifier(node.expression) && node.expression.text === className);
}

function propertyText(source: ts.SourceFile, literal: ts.ObjectLiteralExpression, name: string): string | null {
  for (const property of literal.properties) {
    if (ts.isShorthandPropertyAssignment(property) && property.name.text === name) return property.name.text;
    if (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === name) return property.initializer.getText(source);
  }
  return null;
}

describe("vf4pb.2 Code Mode telemetry wiring", () => {
  it("rig health evaluates the Code Mode vacuity source, fed by the stored calls and the native Codex reader", () => {
    const source = parse("../src/startup.ts");
    const projections = newExpressionsOf(source, "HealthProjectionService");
    expect(projections).toHaveLength(1);
    const sources = projections[0]?.arguments?.[0];
    if (!sources || !ts.isArrayLiteralExpression(sources)) throw new Error("HealthProjectionService has no source list");
    expect(sources.elements.filter((el) => ts.isIdentifier(el) && el.text === "codeModeVacuityHealth")).toHaveLength(1);

    const vacuity = newExpressionsOf(source, "CodeModeVacuityHealthSource");
    expect(vacuity).toHaveLength(1);
    const deps = vacuity[0]?.arguments?.[0];
    if (!deps || !ts.isObjectLiteralExpression(deps)) throw new Error("CodeModeVacuityHealthSource has no dependencies");
    expect(propertyText(source, deps, "codeExecStore")).toBe("codeModeExecStore");
    expect(propertyText(source, deps, "codexNativeExecReader")).toBe("codexNativeExecReader");
  });

  it("the daemon hands the same store and native Codex reader to the HTTP app", () => {
    const source = parse("../src/startup.ts");
    const assigned = descendants(source).filter((node): node is ts.BinaryExpression => ts.isBinaryExpression(node)
      && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isPropertyAccessExpression(node.left) && ts.isIdentifier(node.left.expression) && node.left.expression.text === "deps")
      .map((node) => `${node.left.getText(source)} = ${node.right.getText(source)}`);
    expect(assigned).toContain("deps.codeModeExecStore = codeModeExecStore");
    expect(assigned).toContain("deps.codexNativeExecReader = codexNativeExecReader");
  });

  it("GET /api/graphs/summary reads the injected store and native Codex reader", () => {
    const source = parse("../src/server.ts");
    const calls = descendants(source).filter((node): node is ts.CallExpression => ts.isCallExpression(node)
      && ts.isIdentifier(node.expression) && node.expression.text === "graphRoutes");
    expect(calls).toHaveLength(1);
    const opts = calls[0]?.arguments[1];
    if (!opts || !ts.isObjectLiteralExpression(opts)) throw new Error("graphRoutes has no options");
    expect(propertyText(source, opts, "codeExecStore")).toBe("deps.codeModeExecStore ?? new SqliteCodeModeExecStore(rigDb)");
    expect(propertyText(source, opts, "codexNativeExecReader")).toBe("deps.codexNativeExecReader");
    expect(propertyText(source, opts, "resolveSeatRuntime")).toBe("(nodeId) => resolveNodeRuntimeForCodeExec(rigDb, nodeId)");
    // review-282b F2: the summary learns each graph owner's runtime from the seat records.
    expect(propertyText(source, opts, "resolveSessionRuntime")).toBe("(ownerSession) => resolveSessionRuntimeForEdg(rigDb, ownerSession)");
  });
  it("review-282 F3: the native Codex reader's targets come from codexRolloutTargetsOf over the live inventory", () => {
    const source = parse("../src/startup.ts");
    const readers = newExpressionsOf(source, "CodexRolloutExecCellsReader");
    expect(readers).toHaveLength(1);
    const deps = readers[0]?.arguments?.[0];
    if (!deps || !ts.isObjectLiteralExpression(deps)) throw new Error("CodexRolloutExecCellsReader has no dependencies");
    const targets = propertyText(source, deps, "targets") ?? "";
    expect(targets.startsWith("() => codexRolloutTargetsOf(inventoryOfLiveRigs(archivedRigFacts, seatInventory),")).toBe(true);
  });
});
