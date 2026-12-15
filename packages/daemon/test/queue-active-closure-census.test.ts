import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

const source = readFileSync(fileURLToPath(new URL("../src/domain/queue-repository.ts", import.meta.url)), "utf8");
const adapter = readFileSync(fileURLToPath(new URL("../src/adapters/sqlite-queue-items.ts", import.meta.url)), "utf8");

// Census SQL state writers by enclosing method. A new writer, even in an existing
// method, changes the counts and requires classification and invariant coverage.
function census(text: string): Record<string, number> {
  const file = ts.createSourceFile("queue-repository.ts", text, ts.ScriptTarget.Latest, true);
  const found: Record<string, number> = {};
  function walk(node: ts.Node, method = "<outside method>"): void {
    if (ts.isMethodDeclaration(node)) method = node.name.getText(file);
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
      const sql = node.getText(file);
      const update = /\bUPDATE\s+queue_items\s+SET\s+([\s\S]*?)(?:\bWHERE\b|[`'"]$)/i.exec(sql);
      if (update && /\bstate\s*=/.test(update[1]!)) found[method] = (found[method] ?? 0) + 1;
      if (ts.isTemplateExpression(node)) return;
    }
    ts.forEachChild(node, child => walk(child, method));
  }
  walk(file);
  return found;
}

it("classifies every queue state SQL writer and requires the active closure invariant", () => {
  const expected = {};
  expect(census(source)).toEqual(expected);
  expect(census(adapter)).toEqual({ recordHandoff: 1, recordClaim: 2, recordUnclaim: 1, recordFallbackRoute: 1, releaseGenerationClaim: 1, updateStateAndClosure: 1, resumeBlockedItem: 1 });
  for (const name of ["executeHandoffInTransaction", "closeCrossHostHandoffSource"]) {
    const method = ts.createSourceFile("queue-repository.ts", source, ts.ScriptTarget.Latest, true).statements.flatMap(node => ts.isClassDeclaration(node) ? [...node.members] : []).find(node => ts.isMethodDeclaration(node) && node.name.getText() === name);
    expect(method?.getText()).toContain("this.items.recordHandoff(");
  }
  for (const [name, target] of [["handoff", "this.handoffWithinTransaction("], ["handoffAndComplete", "this.handoffAndCompleteWithinTransaction("]] as const) {
    const method = ts.createSourceFile("queue-repository.ts", source, ts.ScriptTarget.Latest, true).statements.flatMap(node => ts.isClassDeclaration(node) ? [...node.members] : []).find(node => ts.isMethodDeclaration(node) && node.name.getText() === name);
    expect(method?.getText()).toContain(target);
  }
  const file = ts.createSourceFile("queue-repository.ts", source, ts.ScriptTarget.Latest, true);
  const activeWriters = new Set(["claim", "unclaim", "routeToFallback", "updateInTransactionalContext", "propagateBlockerCompletion", "releaseClaimsByGeneration"]);
  const covered: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isMethodDeclaration(node) && activeWriters.has(node.name.getText(file))) {
      const calls: ts.CallExpression[] = [];
      function collect(child: ts.Node): void {
        if (ts.isCallExpression(child) && ts.isPropertyAccessExpression(child.expression) && child.expression.expression.kind === ts.SyntaxKind.ThisKeyword && child.expression.name.text === "clearActiveClosure") calls.push(child);
        ts.forEachChild(child, collect);
      }
      collect(node);
      expect(calls, node.name.getText(file)).toHaveLength(1);
      if (node.name.getText(file) === "updateInTransactionalContext") {
        expect(node.getText(file)).toContain("this.items.updateStateAndClosure(");
      }
      if (node.name.getText(file) === "claim") expect(node.getText(file)).toContain("this.items.recordClaim(");
      if (node.name.getText(file) === "unclaim") expect(node.getText(file)).toContain("this.items.recordUnclaim(");
      if (node.name.getText(file) === "routeToFallback") expect(node.getText(file)).toContain("this.items.recordFallbackRoute(");
      if (node.name.getText(file) === "releaseClaimsByGeneration") expect(node.getText(file)).toContain("this.items.releaseGenerationClaim(");
      if (node.name.getText(file) === "propagateBlockerCompletion") {
        const writes: ts.CallExpression[] = [];
        function findWrite(child: ts.Node): void {
          if (ts.isCallExpression(child) && child.expression.getText(file) === "this.items.resumeBlockedItem") writes.push(child);
          ts.forEachChild(child, findWrite);
        }
        findWrite(node);
        expect(writes).toHaveLength(1);
      }
      covered.push(node.name.getText(file));
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  expect(new Set(covered)).toEqual(activeWriters);
});

it("detects a new direct active-state SQL writer", () => {
  const mutated = source.replace("class QueueRepository {", "class QueueRepository { probe() { this.db.prepare(\"UPDATE queue_items SET state = 'pending' WHERE qitem_id = ?\"); }");
  expect(mutated).not.toBe(source);
  expect(census(mutated)["probe"]).toBe(1);
});

it("finds direct queue state writers across all daemon source files", () => {
  const root = fileURLToPath(new URL("../src", import.meta.url));
  const writers: string[] = [];
  let scanned = 0;
  function walk(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
        scanned++;
        if (Object.keys(census(readFileSync(path, "utf8"))).length) writers.push(relative(root, path));
      }
    }
  }
  walk(root);
  expect(scanned).toBeGreaterThan(100);
  expect(writers).toEqual(["adapters/sqlite-queue-items.ts"]);
});
