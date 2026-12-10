// workspaces-81xl: AST-parsed censuses required by build-arch ruling (Y1 + Y5):
// - Y1 (verify-sec 4a): no workflow route reads identity headers directly; all identity header parsing
//   lives in routes/require-sender-identity.ts (except the documented non-workflow allowlist).
// - Y5 (verify-sec 4c): every actor-session comparison across workflow-runtime, workflow-projector,
//   workflow-reconciliation, and routes/workflow is explicitly accounted for (replay equality or
//   route label-mode header-match provenance check; no accidental step-seat authority check).
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const DAEMON_SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src");

const IDENTITY_HEADER_LITERALS = new Set([
  "x-openrig-session",
  "x-openrig-relay",
  "x-openrig-provenance",
  "x-openrig-origin-unknown",
]);

const IDENTITY_HEADER_CONSTANTS = new Set([
  "SENDER_IDENTITY_HEADER",
  "RELAY_HEADER",
  "IDENTITY_PROVENANCE_HEADER",
  "ORIGIN_UNKNOWN_HEADER",
]);

function findHeaderReadsInFile(filePath: string): Array<{ file: string; line: number; text: string }> {
  const source = readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const hits: Array<{ file: string; line: number; text: string }> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "header") {
      const arg = node.arguments[0];
      if (arg) {
        const isLiteralHit = ts.isStringLiteralLike(arg) && IDENTITY_HEADER_LITERALS.has(arg.text.toLowerCase());
        const isConstHit = ts.isIdentifier(arg) && IDENTITY_HEADER_CONSTANTS.has(arg.text);
        if (isLiteralHit || isConstHit) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          hits.push({ file: filePath, line, text: node.getText(sf) });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

function findActorComparisonsInFile(filePath: string): Array<{ file: string; line: number; text: string }> {
  const source = readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const hits: Array<{ file: string; line: number; text: string }> = [];
  const namesActor = (node: ts.Node): boolean => {
    const text = node.getText(sf);
    return /\b(actorSession|actor_session|createdBySession|created_by_session)\b/.test(text);
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
        node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken)
    ) {
      if (namesActor(node.left) || namesActor(node.right)) {
        const text = node.getText(sf);
        // Ignore pure type/presence guards (typeof x !== "string", x === undefined, etc.)
        if (!/typeof\s+/.test(text) && !/\b(undefined|null)\b/.test(text)) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          hits.push({ file: filePath, line, text });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

describe("workspaces-81xl AST census (Y1 route header boundary + Y5 actor comparisons)", () => {
  it("Y1: no workflow route parses identity headers directly; only require-sender-identity + documented non-workflow allowlist read them", () => {
    const routesDir = join(DAEMON_SRC, "routes");
    const routeFiles = readdirSync(routesDir)
      .filter((name) => name.endsWith(".ts"))
      .sort();
    expect(routeFiles.length).toBeGreaterThan(20);
    expect(routeFiles).toContain("workflow.ts");

    const byFile = new Map<string, Array<{ line: number; text: string }>>();
    for (const name of routeFiles) {
      const hits = findHeaderReadsInFile(join(routesDir, name));
      if (hits.length > 0) {
        byFile.set(name, hits.map(({ line, text }) => ({ line, text })));
      }
    }

    // workflow.ts must have ZERO direct identity-header reads.
    expect(byFile.get("workflow.ts") ?? []).toEqual([]);

    // Outside the chokepoint (require-sender-identity.ts), only the three documented non-workflow sites may exist:
    // mission-control.ts (RELAY_HEADER forward guard), projects.ts (x-openrig-session presence check), queue.ts (ORIGIN_UNKNOWN_HEADER).
    const outsideChokepoint = [...byFile.keys()].filter((name) => name !== "require-sender-identity.ts").sort();
    expect(outsideChokepoint).toEqual(["mission-control.ts", "projects.ts", "queue.ts"]);
  });

  it("Y5: actor comparisons across workflow core + route are replay equality only (no step-seat authority check)", () => {
    const files = [
      join(DAEMON_SRC, "domain", "workflow", "workflow-runtime.ts"),
      join(DAEMON_SRC, "domain", "workflow", "workflow-projector.ts"),
      join(DAEMON_SRC, "domain", "workflow", "workflow-reconciliation.ts"),
      join(DAEMON_SRC, "routes", "workflow.ts"),
    ];
    const comparisons = files.flatMap((file) => findActorComparisonsInFile(file));
    // Every comparison in workflow-projector and workflow-reconciliation is replay equality.
    const texts = comparisons.map((c) => c.text);
    expect(texts.some((t) => /stored(?:\.actorSession|\["actorSession"\]) !== input\.actorSession/.test(t))).toBe(true);
    expect(texts.some((t) => /prior\.receipt(?:\.actorSession|\["actorSession"\]) !== input\.actorSession/.test(t))).toBe(true);
    // No comparison checks actor against a step's owner/seat.
    for (const hit of comparisons) {
      expect(hit.text).not.toMatch(/owner|destination|assigned|preferred_targets/i);
    }
  });
});
