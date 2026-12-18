import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const files = [
  "session-transport.ts", "inbox-handler.ts", "claude-native-inbox.ts", "claude-compaction-enforcer.ts",
  "request-phase-observer.ts", "seat-messaging/gate-unconfirmed-health.ts", "seat-messaging/message-health.ts",
  "seat-messaging/queued-messages.ts", "seat-messaging/seat-gate-state.ts", "policies/delivery-deferral.ts",
  "policies/workflow-keepalive.ts",
];

function ambientReads(file: string): string[] {
  const path = fileURLToPath(new URL(`../src/domain/${file}`, import.meta.url));
  const source = ts.createSourceFile(file, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  const reads: string[] = [];
  function visit(node: ts.Node): void {
    const emptyDate = ts.isNewExpression(node) && ts.isIdentifier(node.expression)
      && node.expression.text === "Date" && (node.arguments?.length ?? 0) === 0;
    const wallNow = ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "Date"
      && node.expression.name.text === "now";
    const pid = ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)
      && node.expression.text === "process" && node.name.text === "pid";
    const stdio = ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && ts.isPropertyAccessExpression(node.expression.expression)
      && ts.isIdentifier(node.expression.expression.expression)
      && node.expression.expression.expression.text === "process"
      && ["stdout", "stderr"].includes(node.expression.expression.name.text)
      && node.expression.name.text === "write";
    if (emptyDate || wallNow || pid || stdio) {
      reads.push(`${file}:${String(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1)} ${node.getText(source)}`);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return reads;
}

describe("session and messaging domain clock census", () => {
  for (const file of files) {
    it(`${file} receives clock and process values through ports`, () => {
      expect(ambientReads(file)).toEqual([]);
    });
  }
});
