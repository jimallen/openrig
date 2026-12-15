/**
 * workspaces-tb12y (43k2 F507): the class of a failed wake, decided once, when the failure is written, from the transport's
 * typed reason. Before this, the attention route classified `last_nudge_result` by matching words in adapter error text
 * (`not found`, `interactive prompt`, `timed out`), so a session named "timeout-…" or a reworded error moved a failure between
 * classes, and refusals whose text lacked the words (a runner holding input, a wait that ended busy) read as unknown.
 *
 * - `permanent-topology`: the destination does not resolve here (its session is gone, or the pump ended the wake because the
 *   addressed seat is gone, was replaced, or was never bound on the far host). Retrying the same address cannot help.
 * - `transient`: a live, resolvable seat refused THIS attempt and nothing was sent: it was holding input, or it was still busy
 *   when the wait for idle ended.
 * - `unknown`: anything else. A reason this table does not name is never guessed into a class.
 *
 * The rows written before this rule carry a class the migration backfilled from the old words (once, in SQL); nothing here reads
 * error text.
 */

export type NudgeFailureClass = "permanent-topology" | "transient" | "unknown";

/** Why the pump ended a wake undelivered (`outbox_entries.ack_evidence` on an undeliverable row). */
export type WakeEndedEvidence = "seat_gone" | "target_replaced" | "far_unbound";

/** The pump's evidence read back from a row; anything but the three typed endings (an older row) is null, so it classes as unknown. */
export function wakeEndedEvidenceOf(text: string | null | undefined): WakeEndedEvidence | null {
  return text === "seat_gone" || text === "target_replaced" || text === "far_unbound" ? text : null;
}

/** The typed facts a failure writer has at hand. Error text is deliberately not one of them. */
export interface NudgeFailureEvidence {
  /** The transport's machine reason (`SendResult.reason`), when the failure came from a send. */
  readonly transportReason?: string | null | undefined;
  /** The pump's typed reason for ending the wake, when the failure is a pump-ended wake. */
  readonly wakeEnded?: WakeEndedEvidence | null | undefined;
  /** LEGACY ONLY: the error text of a watchdog history row recorded before its typed reason was kept. Read only when the
   *  evidence carries no typed reason at all (condition 3); see legacyNudgeFailureClassOfText. */
  readonly legacyText?: string | undefined;
}

/** The transport's refusal of a live seat that is holding input (an interactive prompt, a runner's held paste, an
 *  unconfirmed staged text): nothing was sent. Every variant carries this one reason. */
export const TARGET_NEEDS_INPUT = "target_needs_input";
const TRANSIENT_REASONS: ReadonlySet<string> = new Set([TARGET_NEEDS_INPUT, "wait_for_idle_timeout"]);
const PERMANENT_REASONS: ReadonlySet<string> = new Set(["session_missing"]);

/** The class to store with a nudge result: null unless the result is a recorded failure (`failed:`), else the one rule below. */
export function storedClassForNudgeResult(result: string, evidence: NudgeFailureEvidence | undefined): NudgeFailureClass | null {
  return result.startsWith("failed:") ? nudgeFailureClassOf(evidence ?? {}) : null;
}

/** The one rule: the class of a failed wake from its typed evidence. */
export function nudgeFailureClassOf(evidence: NudgeFailureEvidence): NudgeFailureClass {
  if (evidence.wakeEnded) return "permanent-topology";
  const reason = evidence.transportReason;
  if (typeof reason !== "string") return evidence.legacyText === undefined ? "unknown" : legacyNudgeFailureClassOfText(evidence.legacyText);
  if (PERMANENT_REASONS.has(reason)) return "permanent-topology";
  if (TRANSIENT_REASONS.has(reason)) return "transient";
  return "unknown";
}

/** A refusal by a live seat holding input: the transport sent nothing because the seat needs attention first. */
export function isHeldInputRefusal(transportReason: unknown): boolean {
  return transportReason === TARGET_NEEDS_INPUT;
}

function isNudgeFailureClass(text: string): text is NudgeFailureClass {
  return text === "permanent-topology" || text === "transient" || text === "unknown";
}

/** A stored class read back. A value this code never writes reads as `unknown`, never as a confident class. */
export function storedNudgeFailureClass(text: string | null | undefined): NudgeFailureClass | null {
  if (text === null || text === undefined) return null;
  return isNudgeFailureClass(text) ? text : "unknown";
}

/**
 * LEGACY ONLY (exec-cos ruling, workspaces-tb12y condition 3): a watchdog history row recorded before the transport's typed reason
 * was kept (`evaluationNotes.transportReason`, 43135dbf9) has only the error text. Such a row keeps the rule it had: the class from
 * the old words, and "refused" only for the interactive-prompt refusal text. Never call these for a row that carries a typed reason.
 */
export function legacyNudgeFailureClassOfText(text: string): NudgeFailureClass {
  if (/\bnot found\b/i.test(text)) return "permanent-topology";
  if (/interactive prompt|\btimed?\s?out\b/i.test(text)) return "transient";
  return "unknown";
}

/** LEGACY ONLY: the interactive-prompt refusal text (session-transport needsInputRefusal), for history rows without a typed reason. */
export function legacyIsInteractivePromptRefusalText(text: string): boolean {
  return text.startsWith("Refused:") && text.includes("interactive prompt");
}
