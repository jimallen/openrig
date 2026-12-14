// workspaces-xvp1 (nzmp F005): the policy for an operator closing an unsettled hc send, and the two hc label sets it rests on.
// Pure: no I/O. An outbox adapter reads the row, asks decideHcRetirement, and on `retire` runs its own compare-and-set, whose
// condition is the same unsettled set, so a row settled in between is not retired.
import type { OutboxAckEvidence } from "../outbox-handler.js";
import { HC_UNSETTLED_ESCALATE_AFTER_MS } from "./hc-unsettled-health.js";

/** The labels of an hc row that is neither delivered nor failed: the core may still deliver it (`waiting_on_person`), its reply
 *  was lost (`outcome_unknown`), a crashed daemon left the claim (`crash_reconciled`), or the sweep proved the send lost with a core
 *  restart (`send_gone`). Such a row is listed in `rig health`, counts as an open message, and is the only kind an operator may retire. */
export const HC_UNSETTLED_EVIDENCE: readonly ["waiting_on_person", "outcome_unknown", "crash_reconciled", "send_gone"] =
  ["waiting_on_person", "outcome_unknown", "crash_reconciled", "send_gone"] as const satisfies readonly OutboxAckEvidence[];
export type HcUnsettledEvidence = (typeof HC_UNSETTLED_EVIDENCE)[number];

/** The unsettled labels the sweep can still settle by reading the seat: the ones that carry a pending record. `crash_reconciled` and
 *  `send_gone` are unsettled but nothing can settle them by reading, so only a person closes them. A subset of HC_UNSETTLED_EVIDENCE
 *  by construction (its element type is HcUnsettledEvidence). */
export const HC_SWEEPABLE_EVIDENCE: readonly ["waiting_on_person", "outcome_unknown"] =
  ["waiting_on_person", "outcome_unknown"] as const satisfies readonly HcUnsettledEvidence[];

/** An unsettled-hc label test on a stored value. */
export function isHcUnsettledEvidence(evidence: string | null): evidence is HcUnsettledEvidence {
  return evidence !== null && (HC_UNSETTLED_EVIDENCE as readonly string[]).includes(evidence);
}

/** The fields of an outbox row the retirement decision reads. `dispatchedAtMs` is NaN when the stored time cannot be read. */
export interface HcRetirementCandidate {
  outboxId: string;
  destinationSession: string;
  deliveryState: string;
  deliveryPath: string | null;
  ackEvidence: string | null;
  dispatchedAtMs: number;
}

export type HcRetirementRefusalCode = "retirement_reason_required" | "outbox_not_found" | "wrong_seat" | "not_unsettled" | "not_escalated";

export type HcRetirementDecision =
  /** Retire the row; the adapter's compare-and-set must still find it indeterminate, hc and unsettled. */
  | { kind: "retire" }
  /** Already closed this way: the same answer as the first close, nothing changes. */
  | { kind: "already_retired" }
  | { kind: "refused"; code: HcRetirementRefusalCode; message: string };

/**
 * May an operator close the unsettled hc send `outboxId` (its row, or undefined when none was found) for `seat`? Refused, with nothing
 * to change, in this order: a missing actor or reason, no such row, a row that names another seat, a row that is not an unsettled hc send (delivered, failed, retired by another verb, another transport's), and a
 * row not yet past the escalation age (the sweep may still settle it, and `rig health` has not named it). A row this verb already
 * retired answers `already_retired`.
 */
export function decideHcRetirement(
  outboxId: string, row: HcRetirementCandidate | undefined, seat: string, actor: string, reason: string, nowMs: number,
): HcRetirementDecision {
  if (!actor.trim() || !reason.trim()) return { kind: "refused", code: "retirement_reason_required", message: "Actor and reason are required." };
  if (!row) return { kind: "refused", code: "outbox_not_found", message: `outbox ${outboxId} not found` };
  if (row.destinationSession !== seat) {
    return { kind: "refused", code: "wrong_seat", message: `outbox ${row.outboxId} is for ${row.destinationSession}, not ${seat}` };
  }
  const unsettledLabel = row.deliveryPath === "hc" && isHcUnsettledEvidence(row.ackEvidence);
  if (row.deliveryState === "retired" && unsettledLabel) return { kind: "already_retired" };
  if (row.deliveryState !== "indeterminate" || !unsettledLabel) {
    return {
      kind: "refused", code: "not_unsettled",
      message: `outbox ${row.outboxId} is ${row.deliveryState}${row.ackEvidence ? ` (${row.ackEvidence})` : ""}, not an unsettled send to an hc seat; nothing was changed.`,
    };
  }
  if (!Number.isFinite(row.dispatchedAtMs) || nowMs - row.dispatchedAtMs <= HC_UNSETTLED_ESCALATE_AFTER_MS) {
    return {
      kind: "refused", code: "not_escalated",
      message: `outbox ${row.outboxId} has not waited past ${String(Math.floor(HC_UNSETTLED_ESCALATE_AFTER_MS / 60_000))} min; the sweep may still settle it. Nothing was changed.`,
    };
  }
  return { kind: "retire" };
}
