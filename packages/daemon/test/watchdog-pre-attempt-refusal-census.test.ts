// workspaces-40fq: AST census pinning:
// 1. Every send-path refusal reason emitted by SessionTransport belongs to the explicit disjoint partition
//    DEFINITELY_UNSENT_REASONS ∪ UNCONFIRMED_SEND_REFUSAL_REASONS (no unclassified refusal reason, no stale entries).
// 2. Every reason in DEFINITELY_UNSENT_REASONS is strictly pre-attempt at every send-path return site (never paired
//    with sent: true, never returned after inbox.deliver in sendNative, never returned after hcDelivery.deliver before
//    sendMessage, never returned after submitInput in submitOnly or sendMessage in sendUnguarded outside A2's
//    !textResult.ok send_failed branch, and in hcRefusal only reachable from outcome.state === "not_delivered").
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { DEFINITELY_UNSENT_REASONS } from "../src/domain/watchdog-delivery-status.js";
import { must } from "./helpers/must.js";

const SESSION_TRANSPORT_URL = new URL("../src/domain/session-transport.ts", import.meta.url);
const TARGET_NODE_URL = new URL("../src/domain/seat-messaging/target-node.ts", import.meta.url);
const DELIVERY_GUARD_URL = new URL("../src/domain/seat-delivery-guard.ts", import.meta.url);

type ViolationKind =
  | "sent_true"
  | "post_socket_write"
  | "post_hc_deliver"
  | "post_paste_or_enter"
  | "hc_not_delivered_violated";

interface ReasonViolation {
  readonly reason: string;
  readonly line: number;
  readonly kind: ViolationKind;
  readonly detail: string;
}

const SEND_PATH_METHODS = new Set([
  "send",
  "handToPump",
  "attempt",
  "preWaitForIdle",
  "sendNative",
  "sendUnguarded",
  "waitForIdle",
  "replaceKeyRefusal",
]);

const SEND_PATH_FUNCTIONS = new Set([
  "hcRefusal",
  "pasteTerminatorRefusal",
]);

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

function collectTopLevelStringConsts(sf: ts.SourceFile): Map<string, string> {
  const map: Map<string, string> = new Map();
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.initializer && (ts.isStringLiteral(decl.initializer) || ts.isNoSubstitutionTemplateLiteral(decl.initializer))) {
        map.set(decl.name.text, decl.initializer.text);
      }
    }
  }
  return map;
}

/** Extract string values that `expr` can evaluate to (skipping ternary condition predicates). */
function stringValuesOf(expr: ts.Expression, constMap: ReadonlyMap<string, string>): string[] {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return [expr.text];
  }
  if (ts.isIdentifier(expr)) {
    const resolved = constMap.get(expr.text);
    return resolved !== undefined ? [resolved] : [];
  }
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) {
    return stringValuesOf(expr.expression, constMap);
  }
  if (ts.isConditionalExpression(expr)) {
    return [...stringValuesOf(expr.whenTrue, constMap), ...stringValuesOf(expr.whenFalse, constMap)];
  }
  if (
    ts.isBinaryExpression(expr) &&
    (expr.operatorToken.kind === ts.SyntaxKind.BarBarToken || expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
  ) {
    return [...stringValuesOf(expr.left, constMap), ...stringValuesOf(expr.right, constMap)];
  }
  return [];
}

function parentOf(n: ts.Node | undefined): ts.Node | undefined {
  return n && !ts.isSourceFile(n) ? n.parent : undefined;
}

function findMethod(sf: ts.SourceFile, methodName: string): ts.MethodDeclaration {
  const result: { found: ts.MethodDeclaration | null } = { found: null };
  const visit = (node: ts.Node) => {
    if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === methodName) {
      result.found = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!result.found) throw new Error(`Method ${methodName} not found in session-transport.ts`);
  return result.found;
}

function findFunction(sf: ts.SourceFile, fnName: string): ts.FunctionDeclaration {
  const result: { found: ts.FunctionDeclaration | null } = { found: null };
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === fnName) {
      result.found = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!result.found) throw new Error(`Function ${fnName} not found in session-transport.ts`);
  return result.found;
}

function firstCallEnd(scope: ts.Node, predicate: (call: ts.CallExpression) => boolean): number {
  const result: { pos: number | null } = { pos: null };
  const visit = (node: ts.Node) => {
    if (result.pos !== null) return;
    if (ts.isCallExpression(node) && predicate(node)) {
      result.pos = node.getEnd();
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(scope);
  if (result.pos === null) throw new Error("Expected call boundary not found in session-transport.ts");
  return result.pos;
}

function propAccessName(expr: ts.Expression): string | null {
  return ts.isPropertyAccessExpression(expr) ? expr.name.text : null;
}

/** Collect every send-path AST root in `session-transport.ts` (methods + send-path helpers, excluding read-only capture/probe/broadcast). */
function sendPathRoots(sf: ts.SourceFile): ts.Node[] {
  const roots: ts.Node[] = [];
  for (const name of SEND_PATH_METHODS) roots.push(findMethod(sf, name));
  for (const name of SEND_PATH_FUNCTIONS) roots.push(findFunction(sf, name));
  return roots;
}

/** Extract every error code thrown by `TargetNodeAdmissionError` or `DeliveryGuardError` that SessionTransport forwards as a send refusal reason. */
function extractForwardedErrorCodes(): Set<string> {
  const codes: Set<string> = new Set();
  const targetNodeSf = ts.createSourceFile("target-node.ts", readFileSync(TARGET_NODE_URL, "utf8"), ts.ScriptTarget.Latest, true);
  const walkTarget = (n: ts.Node) => {
    if (ts.isPropertyDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === "code" && n.initializer && ts.isStringLiteral(n.initializer)) {
      codes.add(n.initializer.text);
    }
    ts.forEachChild(n, walkTarget);
  };
  walkTarget(targetNodeSf);

  const guardSf = ts.createSourceFile("seat-delivery-guard.ts", readFileSync(DELIVERY_GUARD_URL, "utf8"), ts.ScriptTarget.Latest, true);
  const walkGuard = (n: ts.Node) => {
    if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "DeliveryGuardError" && n.arguments && n.arguments.length >= 1) {
      const first = must(n.arguments[0]);
      if (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first)) {
        codes.add(first.text);
      }
    }
    ts.forEachChild(n, walkGuard);
  };
  walkGuard(guardSf);
  return codes;
}

/**
 * Extract the complete universe of refusal reasons emitted on SessionTransport's send paths
 * (every `{ ok: false, ..., reason: ... }` / `hcRefusal` return / `pasteTerminatorRefusal` / forwarded error codes).
 */
function extractSendPathRefusalReasons(sf: ts.SourceFile, includeForwardedErrorCodes = true): Set<string> {
  const constMap = collectTopLevelStringConsts(sf);
  const hcRefusal = findFunction(sf, "hcRefusal");
  const reasons: Set<string> = new Set();

  const walk = (node: ts.Node) => {
    if (ts.isObjectLiteralExpression(node)) {
      const okExpr = propValue(node, "ok");
      const reasonExpr = propValue(node, "reason");
      // Only refusal-shaped SendResults (skip ok: true like HANDED_TO_PUMP and non-SendResult eligibility probes).
      const isOkTrue = okExpr?.kind === ts.SyntaxKind.TrueKeyword;
      const p1 = parentOf(node);
      const p2 = parentOf(p1);
      const p3 = parentOf(p2);
      const isEligibilityCatch =
        p1 !== undefined &&
        ts.isParenthesizedExpression(p1) &&
        p2 !== undefined &&
        ts.isArrowFunction(p2) &&
        p3 !== undefined &&
        ts.isCallExpression(p3) &&
        propAccessName(p3.expression) === "catch" &&
        node.getText(sf).includes("eligibility_error");
      if (reasonExpr && !isOkTrue && !isEligibilityCatch) {
        for (const r of stringValuesOf(reasonExpr, constMap)) reasons.add(r);
      }
    }
    if (ts.isReturnStatement(node) && node.expression && ts.isStringLiteral(node.expression)) {
      const pos = node.getStart(sf);
      if (pos >= hcRefusal.getStart(sf) && pos <= hcRefusal.getEnd()) {
        reasons.add(node.expression.text);
      }
    }
    ts.forEachChild(node, walk);
  };

  for (const root of sendPathRoots(sf)) walk(root);
  if (includeForwardedErrorCodes) {
    for (const code of extractForwardedErrorCodes()) reasons.add(code);
  }
  return reasons;
}

/**
 * Audit every send-path return site in session-transport.ts that can produce any reason in `checkedReasons`.
 * Returns every violation where a listed reason could be returned with `sent: true`, after `inbox.deliver` in
 * `sendNative`, after `hcDelivery.deliver` (before `sendMessage`), after `submitInput` in `submitOnly` or
 * `sendMessage` in `sendUnguarded` (outside A2's `!textResult.ok` branch for `send_failed`), or from a
 * non-`not_delivered` hc outcome.
 */
function auditDefinitelyUnsentReasons(sf: ts.SourceFile, checkedReasons: ReadonlySet<string>): {
  violations: ReasonViolation[];
  matchedSites: Map<string, number[]>;
} {
  const constMap = collectTopLevelStringConsts(sf);
  const violations: ReasonViolation[] = [];
  const matchedSites: Map<string, number[]> = new Map();
  const recordSite = (reason: string, line: number) => {
    const list = matchedSites.get(reason) ?? [];
    list.push(line);
    matchedSites.set(reason, list);
  };

  // 1. Scan `sendNative`: nothing in checkedReasons may appear after `inbox.deliver(...)`.
  const sendNative = findMethod(sf, "sendNative");
  const nativeWritePos = firstCallEnd(sendNative, (c) => propAccessName(c.expression) === "deliver");

  // 2. Scan `sendUnguarded`: locate submitOnly `submitInput`, `hcDelivery.deliver`, `sendMessage`, and `!textResult.ok`.
  const sendUnguarded = findMethod(sf, "sendUnguarded");
  const submitOnlyEnterEnd = firstCallEnd(
    sendUnguarded,
    (c) => propAccessName(c.expression) === "submitInput",
  );
  const hcDeliverEnd = firstCallEnd(
    sendUnguarded,
    (c) => propAccessName(c.expression) === "deliver",
  );
  const regionBounds: { submitOnlyEnd: number | null; postPasteStart: number | null; sendMessageCallPos: number | null } = {
    submitOnlyEnd: null,
    postPasteStart: null,
    sendMessageCallPos: null,
  };
  const locateRegions = (node: ts.Node) => {
    if (ts.isIfStatement(node)) {
      const condText = node.expression.getText(sf);
      if (condText.includes("opts?.submitOnly") && regionBounds.submitOnlyEnd === null) {
        regionBounds.submitOnlyEnd = node.thenStatement.getEnd();
      }
      if (condText === "!textResult.ok" && regionBounds.postPasteStart === null) {
        regionBounds.postPasteStart = node.thenStatement.getEnd();
      }
    }
    if (ts.isCallExpression(node) && propAccessName(node.expression) === "sendMessage" && regionBounds.sendMessageCallPos === null) {
      regionBounds.sendMessageCallPos = node.getStart(sf);
    }
    ts.forEachChild(node, locateRegions);
  };
  locateRegions(sendUnguarded);
  if (regionBounds.submitOnlyEnd === null || regionBounds.postPasteStart === null || regionBounds.sendMessageCallPos === null) {
    throw new Error("Expected sendUnguarded write boundaries not found");
  }
  const submitOnlyBoundary = regionBounds.submitOnlyEnd;
  const postPasteBoundary = regionBounds.postPasteStart;
  const sendMessagePos = regionBounds.sendMessageCallPos;

  // Map helper functions in sendUnguarded like `const changedRecipient = (sent = false) => ({ ..., reason: "target_runtime_conflict" })`
  // so calls such as `changedRecipient(true)` in the post-paste region are caught.
  const helperReasons: Map<string, string[]> = new Map();
  const collectHelpers = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isArrowFunction(node.initializer)) {
      const reasons: string[] = [];
      const walk = (n: ts.Node) => {
        if (ts.isObjectLiteralExpression(n)) {
          const r = propValue(n, "reason");
          if (r) reasons.push(...stringValuesOf(r, constMap));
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
  const hcUnknown: { end: number | null } = { end: null };
  const locateHcUnknown = (node: ts.Node) => {
    if (ts.isIfStatement(node) && node.expression.getText(sf).includes('outcome.state === "unknown"')) {
      hcUnknown.end = node.getEnd();
    }
    ts.forEachChild(node, locateHcUnknown);
  };
  locateHcUnknown(hcRefusal);
  if (hcUnknown.end === null) throw new Error("Expected hcRefusal unknown branch not found");
  const hcUnknownBoundary = hcUnknown.end;

  // 4. Walk all SendResult-shaped object literals and helper calls across send-path roots only (excluding read-only capture()).
  const visit = (node: ts.Node) => {
    if (ts.isObjectLiteralExpression(node)) {
      const reasonExpr = propValue(node, "reason");
      if (reasonExpr) {
        const reasons = stringValuesOf(reasonExpr, constMap).filter((r) => checkedReasons.has(r));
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
            violations.push({ reason, line, kind: "post_paste_or_enter", detail: "Returned after submitInput in submitOnly" });
          }
          if (pos > hcDeliverEnd && pos < sendMessagePos) {
            violations.push({ reason, line, kind: "post_hc_deliver", detail: "Direct refusal returned after hcDelivery.deliver before sendMessage" });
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
          if (pos > hcDeliverEnd && pos < sendMessagePos) {
            violations.push({ reason, line, kind: "post_hc_deliver", detail: `Helper ${node.expression.text} called after hcDelivery.deliver before sendMessage` });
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
  for (const root of sendPathRoots(sf)) visit(root);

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

/**
 * Complete explicit classification of every send-path refusal reason emitted by SessionTransport that MUST stay
 * `unconfirmed` (outside DEFINITELY_UNSENT_REASONS). Any brand-new send refusal reason added to SessionTransport
 * fails the census below until deliberately classified into either DEFINITELY_UNSENT_REASONS or this set.
 */
const UNCONFIRMED_SEND_REFUSAL_REASONS: ReadonlySet<string> = new Set([
  // Bucket 2 — deterministic payload refusals (no retry spam):
  "empty_message",
  "invalid_delivery_id",
  "message_too_large",
  "paste_terminator_in_text",
  // Bucket 3 — post-paste / post-write / unverified submission:
  "submit_failed",
  "staged_mismatch",
  "staged_text_unconfirmed",
  // Bucket 4 — interactive / option / operator-policy / wait-for-idle / guard policy refusals:
  "dangerously_interact_requires_reason",
  "guard_lease_required",
  "guard_operation_in_progress",
  "guard_reason_required",
  "invalid_submit_only",
  "invalid_wait_for_idle",
  "no_observation_in_time",
  "preparation_cancelled",
  "prompt_override_audit_unavailable",
  "replace_key_needs_sender",
  "runner_input_no_override",
  "target_activity_unknown",
  "target_needs_input_unconfirmed",
  "typing_guard_enabled",
  "wait_for_idle_timeout",
  // Bucket 5 — shared pre- and post-paste recipient change:
  "target_runtime_conflict",
  // Bucket 6 — idempotency / lifecycle / ambiguous delivery outcomes (A3):
  "delivery_already_attempted",
  "delivery_identity_conflict",
  "delivery_in_flight",
  "delivery_outcome_unknown",
  "message_already_ended",
  "waiting_on_person",
]);

function checkClassificationPartition(emitted: ReadonlySet<string>): {
  overlap: string[];
  unclassified: string[];
  staleUnsent: string[];
  staleUnconfirmed: string[];
} {
  const overlap = [...DEFINITELY_UNSENT_REASONS].filter((r) => UNCONFIRMED_SEND_REFUSAL_REASONS.has(r)).sort();
  const unclassified = [...emitted].filter((r) => !DEFINITELY_UNSENT_REASONS.has(r) && !UNCONFIRMED_SEND_REFUSAL_REASONS.has(r)).sort();
  const staleUnsent = [...DEFINITELY_UNSENT_REASONS].filter((r) => !emitted.has(r)).sort();
  const staleUnconfirmed = [...UNCONFIRMED_SEND_REFUSAL_REASONS].filter((r) => !emitted.has(r)).sort();
  return { overlap, unclassified, staleUnsent, staleUnconfirmed };
}

describe("workspaces-40fq census: DEFINITELY_UNSENT_REASONS and full send-path refusal classification", () => {
  const source = readFileSync(SESSION_TRANSPORT_URL, "utf8");
  const sf = ts.createSourceFile("session-transport.ts", source, ts.ScriptTarget.Latest, true);

  it("holds the exact 14 approved reasons (4 original + 10 Bucket 1) and partitions every SessionTransport send-path refusal reason with zero unclassified or stale entries", () => {
    expect([...DEFINITELY_UNSENT_REASONS].sort()).toEqual([...APPROVED_DEFINITELY_UNSENT].sort());
    const emitted = extractSendPathRefusalReasons(sf);
    const { overlap, unclassified, staleUnsent, staleUnconfirmed } = checkClassificationPartition(emitted);
    expect(overlap, "DEFINITELY_UNSENT_REASONS and UNCONFIRMED_SEND_REFUSAL_REASONS must be disjoint").toEqual([]);
    expect(unclassified, "every send-path refusal reason in session-transport.ts must have an explicit class").toEqual([]);
    expect(staleUnsent, "every DEFINITELY_UNSENT_REASONS entry must be emitted on a send path").toEqual([]);
    expect(staleUnconfirmed, "every UNCONFIRMED_SEND_REFUSAL_REASONS entry must be emitted on a send path").toEqual([]);
  });

  it("never returns any DEFINITELY_UNSENT_REASONS code with sent: true, after inbox.deliver, after hcDelivery.deliver, after paste/Enter, or on non-not_delivered hc outcome", () => {
    const { violations, matchedSites } = auditDefinitelyUnsentReasons(sf, DEFINITELY_UNSENT_REASONS);
    expect(violations).toEqual([]);
    // Non-vacuity: every reason in DEFINITELY_UNSENT_REASONS actually appears at >= 1 concrete send-path site.
    for (const reason of DEFINITELY_UNSENT_REASONS) {
      expect(matchedSites.get(reason)?.length ?? 0, `expected >= 1 send-path return site for ${reason}`).toBeGreaterThanOrEqual(1);
    }
  });

  it("positive controls (real source): pins BOTH submitOnly and post-sendMessage submit_failed sites (kills M3) and changedRecipient(true) post-paste sent:true", () => {
    const submitAudit = auditDefinitelyUnsentReasons(sf, new Set(["submit_failed"]));
    expect(
      submitAudit.violations.some((v) => v.reason === "submit_failed" && v.kind === "post_paste_or_enter" && v.detail.includes("submitOnly")),
      "must flag submit_failed after submitInput in submitOnly",
    ).toBe(true);
    expect(
      submitAudit.violations.some((v) => v.reason === "submit_failed" && v.kind === "post_paste_or_enter" && v.detail.includes("after sendMessage in sendUnguarded")),
      "must flag submit_failed after sendMessage in sendUnguarded (guards pos > postPasteBoundary)",
    ).toBe(true);

    const conflictAudit = auditDefinitelyUnsentReasons(sf, new Set(["target_runtime_conflict"]));
    expect(conflictAudit.violations.some((v) => v.reason === "target_runtime_conflict" && v.kind === "sent_true")).toBe(true);
    expect(conflictAudit.violations.some((v) => v.reason === "target_runtime_conflict" && v.kind === "post_paste_or_enter")).toBe(true);
  });

  it("positive controls (synthetic mutations): catches unclassified refusal (M4), post-hcDelivery.deliver (M5), post-socket write, !textResult.ok non-send_failed, and hcRefusal pre-unknown", () => {
    const parseMutated = (mutatedSource: string) => ts.createSourceFile("session-transport.ts", mutatedSource, ts.ScriptTarget.Latest, true);

    // 1. M4 control: brand-new unclassified refusal reason injected pre-write in sendUnguarded.
    const m4Anchor = "const hcSeat = sessionMeta.attachmentType === \"hc\" && this.hcDelivery !== undefined;";
    expect(source).toContain(m4Anchor);
    const m4Sf = parseMutated(
      source.replace(m4Anchor, `if (text === "__probe__") return observe({ ok: false, sessionName, sent: false, reason: "brand_new_unclassified_refusal", error: "probe" });\n    ${m4Anchor}`),
    );
    expect(checkClassificationPartition(extractSendPathRefusalReasons(m4Sf)).unclassified).toEqual(["brand_new_unclassified_refusal"]);

    // 2. M5 control: direct DEFINITELY_UNSENT reason returned after hcDelivery.deliver and before sendMessage.
    const m5Anchor = 'hcVerified = hcOutcome.state === "delivered" && hcOutcome.verified;';
    expect(source).toContain(m5Anchor);
    const m5Sf = parseMutated(
      source.replace(m5Anchor, `${m5Anchor}\n      if (hcVerified) return observe({ ok: false, sessionName, sent: false, reason: "session_missing", error: "post-hc probe" });`),
    );
    const m5Audit = auditDefinitelyUnsentReasons(m5Sf, DEFINITELY_UNSENT_REASONS);
    expect(m5Audit.violations.some((v) => v.reason === "session_missing" && v.kind === "post_hc_deliver")).toBe(true);

    // 3. post_socket_write control: listed reason returned after inbox.deliver in sendNative.
    const nativeAnchor = 'if (delivered.kind === "pending") {';
    expect(source).toContain(nativeAnchor);
    const nativeSf = parseMutated(
      source.replace(nativeAnchor, `${nativeAnchor}\n      return { ok: false, sessionName, sent: false, reason: "session_missing", error: "post-socket probe" };`),
    );
    const nativeAudit = auditDefinitelyUnsentReasons(nativeSf, DEFINITELY_UNSENT_REASONS);
    expect(nativeAudit.violations.some((v) => v.reason === "session_missing" && v.kind === "post_socket_write")).toBe(true);

    // 4. !textResult.ok non-send_failed control: replacing send_failed with another listed reason inside !textResult.ok.
    const sendFailedAnchor = 'reason: "send_failed",\n          outcome: "failed",';
    expect(source).toContain(sendFailedAnchor);
    const nonSendFailedSf = parseMutated(
      source.replace(sendFailedAnchor, 'reason: "session_missing",\n          outcome: "failed",'),
    );
    const nonSendFailedAudit = auditDefinitelyUnsentReasons(nonSendFailedSf, DEFINITELY_UNSENT_REASONS);
    expect(
      nonSendFailedAudit.violations.some(
        (v) => v.reason === "session_missing" && v.kind === "post_paste_or_enter" && v.detail.includes("Only send_failed is permitted inside !textResult.ok"),
      ),
    ).toBe(true);

    // 5. hc_not_delivered_violated control: returning a listed reason in hcRefusal before excluding waiting/unknown.
    const hcAnchor = 'if (outcome.state === "waiting") {';
    expect(source).toContain(hcAnchor);
    const hcSf = parseMutated(
      source.replace(hcAnchor, `${hcAnchor}\n    if (sessionName === "__probe__") return "session_missing";`),
    );
    const hcAudit = auditDefinitelyUnsentReasons(hcSf, DEFINITELY_UNSENT_REASONS);
    expect(hcAudit.violations.some((v) => v.reason === "session_missing" && v.kind === "hc_not_delivered_violated")).toBe(true);
  });
});
