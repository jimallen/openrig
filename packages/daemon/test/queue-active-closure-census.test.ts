import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";
import { must } from "./helpers/must.js";

const source = readFileSync(fileURLToPath(new URL("../src/domain/queue-repository.ts", import.meta.url)), "utf8");
const adapter = readFileSync(fileURLToPath(new URL("../src/adapters/sqlite-queue-items.ts", import.meta.url)), "utf8");

// Census SQL state writers by enclosing method, folding string concatenations,
// template expressions, and literal array joins so split SQL cannot bypass the census.
function census(text: string): Record<string, number> {
  const file = ts.createSourceFile("queue-repository.ts", text, ts.ScriptTarget.Latest, true);
  const found: Record<string, number> = {};
  function foldString(node: ts.Node): string | null {
    if (ts.isParenthesizedExpression(node)) return foldString(node.expression);
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isTemplateExpression(node)) {
      let out = node.head.text;
      for (const span of node.templateSpans) {
        out += (foldString(span.expression) ?? "${...}") + span.literal.text;
      }
      return out;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = foldString(node.left);
      const right = foldString(node.right);
      if (left !== null || right !== null) return `${left ?? "${...}"}${right ?? "${...}"}`;
    }
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "join"
      && ts.isArrayLiteralExpression(node.expression.expression)
    ) {
      const firstArg = node.arguments[0];
      const sep = firstArg !== undefined ? foldString(firstArg) : node.arguments.length === 0 ? "," : null;
      if (sep !== null) {
        const parts = node.expression.expression.elements.map((el) => foldString(el));
        if (parts.every((part): part is string => part !== null)) return parts.join(sep);
      }
    }
    return null;
  }
  function isSqlExpr(node: ts.Node): boolean {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) return true;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) return foldString(node) !== null;
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "join"
      && ts.isArrayLiteralExpression(node.expression.expression)
    ) {
      return foldString(node) !== null;
    }
    return false;
  }
  function walk(node: ts.Node, method = "<outside method>"): void {
    if (ts.isMethodDeclaration(node)) method = node.name.getText(file);
    if (isSqlExpr(node)) {
      const sql = foldString(node);
      if (sql !== null) {
        const update = /\bUPDATE\s+queue_items\s+SET\s+([\s\S]*?)(?:\bWHERE\b|$)/i.exec(sql);
        if (update && /\bstate\s*=/.test(must(update[1]))) {
          found[method] = (found[method] ?? 0) + 1;
          return;
        }
      }
    }
    ts.forEachChild(node, child => { walk(child, method); });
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

it("detects an active-state SQL writer split across string concatenation, template spans, or array join", () => {
  const concatMutated = source.replace(
    "class QueueRepository {",
    "class QueueRepository { probeConcat() { this.db.prepare(\"UPDATE queue_items \" + \"SET state = 'pending' WHERE qitem_id = ?\"); } probeMidSet() { this.db.prepare(\"UPDATE queue_items SET \" + \"state = 'pending'\" + \" WHERE qitem_id = ?\"); } probeTpl() { this.db.prepare(`UPDATE queue_items ${\"SET state = 'pending'\"} WHERE qitem_id = ?`); } probeJoin() { this.db.prepare([\"UPDATE queue_items\", \"SET state = 'pending'\", \"WHERE qitem_id = ?\"].join(\" \")); } probeBenign() { this.db.prepare(\"UPDATE queue_items \" + \"SET summary = ? WHERE qitem_id = ?\"); }",
  );
  expect(concatMutated).not.toBe(source);
  expect(census(concatMutated)).toEqual({
    probeConcat: 1,
    probeMidSet: 1,
    probeTpl: 1,
    probeJoin: 1,
  });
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
