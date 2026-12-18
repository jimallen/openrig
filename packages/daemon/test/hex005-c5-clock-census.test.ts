import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const files = [
  "transcript-rotation.ts", "transcript-store.ts", "context-monitor.ts", "slow-op-recorder.ts",
  "finite-telemetry.ts", "stream-classification-worker.ts", "classification-attempts.ts",
  "classification-sources.ts", "classifier-lease-manager.ts", "project-classifier.ts",
  "agent-activity-store.ts",
] as const;

function ambientClockSites(source: string): number {
  const tree = ts.createSourceFile("c5.ts", source, ts.ScriptTarget.Latest, true);
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.arguments.length === 0 && ts.isPropertyAccessExpression(node.expression)
      && ts.isIdentifier(node.expression.expression)
      && (node.expression.expression.text === "Date" || node.expression.expression.text === "performance")
      && node.expression.name.text === "now") count++;
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "Date"
      && (node.arguments?.length ?? 0) === 0) count++;
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return count;
}

it("detects ambient clock calls and excludes conversions from explicit values", () => {
  expect(ambientClockSites("Date.now(); new Date(); new Date(value); new Date(0); someDate.now();")).toBe(2);
  expect(ambientClockSites("performance.now(); other.performance.now();")).toBe(1);
});

it("C5's 11 domain files hold zero ambient clock sites", () => {
  const rows = files.map((file) => ({ file, count: ambientClockSites(readFileSync(join(import.meta.dirname, "../src/domain", file), "utf8")) }));
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  console.log(`C5 AST clock census files=${String(files.length)} remaining=${String(total)}`);
  expect(rows.filter((row) => row.count !== 0)).toEqual([]);
});

function portTypes(source: string): Map<string, string[]> {
  const tree = ts.createSourceFile("c5-ports.ts", source, ts.ScriptTarget.Latest, true);
  const types: Map<string, string[]> = new Map();
  const visit = (node: ts.Node): void => {
    if (ts.isPropertySignature(node) && ts.isIdentifier(node.name) && node.type) {
      const previous = types.get(node.name.text) ?? [];
      types.set(node.name.text, [...previous, node.type.getText(tree)]);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return types;
}

it("C5's former callback seams require the shared clock ports", () => {
  const paths = [
    "domain/classification-attempts.ts", "domain/classifier-lease-manager.ts",
    "domain/project-classifier.ts", "domain/stream-classification-worker.ts",
    "domain/agent-activity-store.ts", "routes/telemetry.ts",
  ] as const;
  for (const path of paths) {
    const types = portTypes(readFileSync(join(import.meta.dirname, "../src", path), "utf8"));
    expect(types.get("clock"), path).toContain("Clock");
    expect(types.get("now")?.some(type => type.includes("=>")) ?? false, path).toBe(false);
    expect(types.get("nowIso")?.some(type => type.includes("=>")) ?? false, path).toBe(false);
    if (path === "domain/stream-classification-worker.ts") {
      expect(types.get("monotonicClock"), path).toContain("MonotonicClock");
    }
  }
});
