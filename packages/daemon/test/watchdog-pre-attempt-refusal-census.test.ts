// workspaces-40fq: AST census pinning that every reason in DEFINITELY_UNSENT_REASONS is strictly pre-attempt
// at every return site in SessionTransport (never returned with sent: true, never returned after a socket write,
// paste, or Enter, and in hcRefusal only reachable from outcome.state === "not_delivered").
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { DEFINITELY_UNSENT_REASONS } from "../src/domain/watchdog-delivery-status.js";

const SESSION_TRANSPORT_URL = new URL("../src/domain/session-transport.ts", import.meta.url);

interface ReasonViolation {
  readonly reason: string;
  readonly line: number;
  readonly kind: "sent_true" | "post_socket_write" | "post_paste_or_enter" | "hc_not_delivered_violated";
  readonly detail: string;
}

function lineOf(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function propValue(obj: ts.ObjectLiteralExpression, name: string): ts.Expression | null {
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null;
    if (key === name) return prop.initializer;
  }
  return null;
}

function stringLiteralsIn(expr: ts.Expression): string[] {
  const out: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      out.push(node.text);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(expr);
  return out;
}

function findMethod(sf: ts.SourceFile, methodName: string): ts.MethodDeclaration {
  let found: ts.MethodDeclaration | null = null;
  const visit = (node: ts.Node) => {
    if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === methodName) {
      found = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!found) throw new Error(`Method ${methodName} not found in session-transport.ts`);
  return found;
}

function findFunction(sf: ts.SourceFile, fnName: string): ts.FunctionDeclaration {
  let found: ts.FunctionDeclaration | null = null;
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === fnName) {
      found = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!found) throw new Error(`Function ${fnName} not found in session-transport.ts`);
  return found;
}

function firstCallEnd(scope: ts.Node, predicate: (call: ts.CallExpression) => boolean): number {
  let pos: number | null = null;
  const visit = (node: ts.Node) => {
    if (pos !== null) return;
    if (ts.isCallExpression(node) && predicate(node)) {
      pos = node.getEnd();
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(scope);
  if (pos === null) throw new Error("Expected call boundary not found in session-transport.ts");
  return pos;
}

function propAccessName(expr: ts.Expression): string | null {
  return ts.isPropertyAccessExpression(expr) ? expr.name.text : null;
}

/**
 * Audit every return site in session-transport.ts that can produce any reason in `checkedReasons`.
 * Returns every violation where a listed reason could be returned with `sent: true`, after a socket write,
 * after a paste/Enter (outside A2's `!textResult.ok` branch for `send_failed`), or from a non-`not_delivered`
 * hc outcome.
 */
function auditDefinitelyUnsentReasons(sf: ts.SourceFile, checkedReasons: ReadonlySet<string>): {
  violations: ReasonViolation[];
  matchedSites: Map<string, number[]>;
} {
  const violations: ReasonViolation[] = [];
  const matchedSites = new Map<string, number[]>();
  const recordSite = (reason: string, line: number) => {
    const list = matchedSites.get(reason) ?? [];
    list.push(line);
    matchedSites.set(reason, list);
  };

  // 1. Scan `sendNative`: nothing in checkedReasons may appear after `inbox.deliver(...)`.
  const sendNative = findMethod(sf, "sendNative");
  const nativeWritePos = firstCallEnd(sendNative, (c) => propAccessName(c.expression) === "deliver");

  // 2. Scan `sendUnguarded`: locate submitOnly `sendKeystrokes`, `sendMessage`, and its `if (!textResult.ok)` guard.
  const sendUnguarded = findMethod(sf, "sendUnguarded");
  const submitOnlyEnterEnd = firstCallEnd(
    sendUnguarded,
    (c) => propAccessName(c.expression) === "sendKeystrokes",
  );
  // Locate the enclosing `if (opts?.submitOnly)` block so we distinguish submitOnly's post-Enter region from the main path.
  let submitOnlyEnd: number | null = null;
  let postPasteStart: number | null = null;
  let sendMessageCallPos: number | null = null;
  const locateRegions = (node: ts.Node) => {
    if (ts.isIfStatement(node)) {
      const condText = node.expression.getText(sf);
      if (condText.includes("opts?.submitOnly") && submitOnlyEnd === null) {
        submitOnlyEnd = node.thenStatement.getEnd();
      }
      if (condText === "!textResult.ok" && postPasteStart === null) {
        postPasteStart = node.thenStatement.getEnd();
      }
    }
    if (ts.isCallExpression(node) && propAccessName(node.expression) === "sendMessage" && sendMessageCallPos === null) {
      sendMessageCallPos = node.getStart(sf);
    }
    ts.forEachChild(node, locateRegions);
  };
  locateRegions(sendUnguarded);
  if (submitOnlyEnd === null || postPasteStart === null || sendMessageCallPos === null) {
    throw new Error("Expected sendUnguarded write boundaries not found");
  }
  const submitOnlyBoundary = submitOnlyEnd;
  const postPasteBoundary = postPasteStart;
  const sendMessagePos = sendMessageCallPos;

  // Map helper functions in sendUnguarded like `const changedRecipient = (sent = false) => ({ ..., reason: "target_runtime_conflict" })`
  // so calls such as `changedRecipient(true)` in the post-paste region are caught.
  const helperReasons = new Map<string, string[]>();
  const collectHelpers = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isArrowFunction(node.initializer)) {
      const reasons: string[] = [];
      const walk = (n: ts.Node) => {
        if (ts.isObjectLiteralExpression(n)) {
          const r = propValue(n, "reason");
          if (r) reasons.push(...stringLiteralsIn(r));
        }
        ts.forEachChild(n, walk);
      };
      walk(node.initializer.body);
      if (reasons.length > 0) helperReasons.set(node.name.text, reasons);
    }
    ts.forEachChild(node, collectHelpers);
  };
  collectHelpers(sendUnguarded);

  // 3. Scan `hcRefusal`: every listed reason mapped there must lie strictly after the `waiting` and `unknown` returns
  //    (i.e. inside the `outcome.state === "not_delivered"` branch).
  const hcRefusal = findFunction(sf, "hcRefusal");
  let hcUnknownReturnEnd: number | null = null;
  const locateHcUnknown = (node: ts.Node) => {
    if (ts.isIfStatement(node) && node.expression.getText(sf).includes('outcome.state === "unknown"')) {
      hcUnknownReturnEnd = node.getEnd();
    }
    ts.forEachChild(node, locateHcUnknown);
  };
  locateHcUnknown(hcRefusal);
  if (hcUnknownReturnEnd === null) throw new Error("Expected hcRefusal unknown branch not found");
  const hcUnknownBoundary = hcUnknownReturnEnd;

  // 4. Walk all SendResult-shaped object literals and helper calls across the whole file.
  const visit = (node: ts.Node) => {
    if (ts.isObjectLiteralExpression(node)) {
      const reasonExpr = propValue(node, "reason");
      if (reasonExpr) {
        const reasons = stringLiteralsIn(reasonExpr).filter((r) => checkedReasons.has(r));
        const sentExpr = propValue(node, "sent");
        const sentTrue = sentExpr?.kind === ts.SyntaxKind.TrueKeyword;
        const pos = node.getStart(sf);
        const line = lineOf(sf, pos);

        for (const reason of reasons) {
          recordSite(reason, line);
          if (sentTrue) {
            violations.push({ reason, line, kind: "sent_true", detail: "Object literal pairs reason with sent: true" });
          }
          if (pos >= sendNative.getStart(sf) && pos <= sendNative.getEnd() && pos > nativeWritePos) {
            violations.push({ reason, line, kind: "post_socket_write", detail: "Returned after inbox.deliver in sendNative" });
          }
          if (pos > submitOnlyEnterEnd && pos <= submitOnlyBoundary) {
            violations.push({ reason, line, kind: "post_paste_or_enter", detail: "Returned after sendKeystrokes in submitOnly" });
          }
          if (pos > postPasteBoundary && pos <= sendUnguarded.getEnd()) {
            violations.push({ reason, line, kind: "post_paste_or_enter", detail: "Returned after sendMessage in sendUnguarded" });
          }
          if (pos >= sendMessagePos && pos <= postPasteBoundary && reason !== "send_failed") {
            violations.push({ reason, line, kind: "post_paste_or_enter", detail: "Only send_failed is permitted inside !textResult.ok" });
          }
        }
      }
    }

    // Check helper calls inside sendUnguarded (e.g. changedRecipient(true) at post-paste line).
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const mapped = helperReasons.get(node.expression.text);
      if (mapped) {
        const pos = node.getStart(sf);
        const line = lineOf(sf, pos);
        const passedSentTrue = node.arguments.some((a) => a.kind === ts.SyntaxKind.TrueKeyword);
        for (const reason of mapped) {
          if (!checkedReasons.has(reason)) continue;
          recordSite(reason, line);
          if (passedSentTrue) {
            violations.push({ reason, line, kind: "sent_true", detail: `Helper ${node.expression.text}(true) returns reason with sent: true` });
          }
          if (pos > postPasteBoundary && pos <= sendUnguarded.getEnd()) {
            violations.push({ reason, line, kind: "post_paste_or_enter", detail: `Helper ${node.expression.text} called after sendMessage in sendUnguarded` });
          }
        }
      }
    }

    // Check hcRefusal switch cases producing listed reasons.
    if (ts.isReturnStatement(node) && node.expression && ts.isStringLiteral(node.expression)) {
      const pos = node.getStart(sf);
      if (pos >= hcRefusal.getStart(sf) && pos <= hcRefusal.getEnd() && checkedReasons.has(node.expression.text)) {
        const line = lineOf(sf, pos);
        recordSite(node.expression.text, line);
        if (pos <= hcUnknownBoundary) {
          violations.push({
            reason: node.expression.text,
            line,
            kind: "hc_not_delivered_violated",
            detail: "hcRefusal returned listed reason before excluding waiting/unknown outcomes",
          });
        }
      }
    }

    ts.forEachChild(node, visit);
  };
  visit(sf);

  return { violations, matchedSites };
}

const APPROVED_DEFINITELY_UNSENT = [
  // Original 4 (xlcs A3):
  "message_not_recorded",
  "replace_key_unsupported",
  "seat_identity_ambiguous",
  "send_failed",
  // Bucket 1: 10 verified transient pre-attempt seat/transport/guard refusals (workspaces-40fq):
  "session_missing",
  "tmux_unavailable",
  "transport_unavailable",
  "target_needs_input",
  "target_runtime_not_running",
  "target_runtime_unverified",
  "target_runner_unverified",
  "guard_target_changed",
  "guard_target_unknown",
  "guard_unavailable",
] as const;

const EXCLUDED_REASONS = [
  "empty_message",
  "message_too_large",
  "submit_failed",
  "target_runtime_conflict",
  "delivery_already_attempted",
  "delivery_in_flight",
  "delivery_identity_conflict",
  "message_already_ended",
  "waiting_on_person",
  "delivery_outcome_unknown",
] as const;

describe("workspaces-40fq census: DEFINITELY_UNSENT_REASONS are strictly pre-attempt at every return site", () => {
  const source = readFileSync(SESSION_TRANSPORT_URL, "utf8");
  const sf = ts.createSourceFile("session-transport.ts", source, ts.ScriptTarget.Latest, true);

  it("holds the exact 14 approved reasons (4 original + 10 Bucket 1) and excludes deterministic/ambiguous/post-write reasons", () => {
    expect([...DEFINITELY_UNSENT_REASONS].sort()).toEqual([...APPROVED_DEFINITELY_UNSENT].sort());
    for (const excluded of EXCLUDED_REASONS) {
      expect(DEFINITELY_UNSENT_REASONS.has(excluded), `${excluded} must stay outside DEFINITELY_UNSENT_REASONS`).toBe(false);
    }
  });

  it("never returns any DEFINITELY_UNSENT_REASONS code with sent: true, after a socket write, after paste/Enter, or on non-not_delivered hc outcome", () => {
    const { violations, matchedSites } = auditDefinitelyUnsentReasons(sf, DEFINITELY_UNSENT_REASONS);
    expect(violations).toEqual([]);
    // Non-vacuity: every reason in DEFINITELY_UNSENT_REASONS actually appears at >= 1 concrete site in session-transport.ts.
    for (const reason of DEFINITELY_UNSENT_REASONS) {
      expect(matchedSites.get(reason)?.length ?? 0, `expected >= 1 return site for ${reason}`).toBeGreaterThanOrEqual(1);
    }
  });

  it("positive control: the same AST census catches submit_failed (post-paste/post-Enter) and target_runtime_conflict (post-paste sent: true)", () => {
    const { violations } = auditDefinitelyUnsentReasons(sf, new Set(["submit_failed", "target_runtime_conflict"]));
    expect(violations.some((v) => v.reason === "submit_failed" && v.kind === "post_paste_or_enter")).toBe(true);
    expect(violations.some((v) => v.reason === "target_runtime_conflict" && v.kind === "sent_true")).toBe(true);
    expect(violations.some((v) => v.reason === "target_runtime_conflict" && v.kind === "post_paste_or_enter")).toBe(true);
  });
});
