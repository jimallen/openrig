import type { NodeId } from "./node-id.js";
import type { OutboxDeliveryState } from "./outbox-handler.js";

/** Readable row facts needed to verify node ownership and delivery state for held-message retirement. */
export interface HeldRetirementEntry {
  readonly deliveryState: OutboxDeliveryState;
  readonly guardNodeId: NodeId | null;
}

/** What the store knows about one held message when someone asks to retire it, read in this order and only as needed. */
export interface HeldRetirementFacts {
  /** It is held, and its guard binding names no node (the quota's only way out for it). */
  unreadableHeld(): boolean;
  /** Its guard binding is readable JSON (only asked of an unreadable held row). */
  bindingIsJson(): boolean;
  /** It was already released by this act while its binding named no node. */
  releasedUnreadable(): boolean;
  /** The readable row's delivery state and bound node id, or null when there is no such message. */
  entry(): HeldRetirementEntry | null;
}

export type HeldRetirementRefusalCode =
  | "retirement_reason_required"
  | "outbox_not_found"
  | "wrong_node"
  | "delivery_not_retained";

export type HeldRetirement =
  /** Release a held row whose binding names no node; the reason records which form was unreadable. */
  | { readonly kind: "release_unreadable"; readonly reason: string }
  /** Retiring a released unreadable row again is the same answer, not a refusal of the row that was just released. */
  | { readonly kind: "already_released" }
  /** Retiring a retired row again is the same answer. */
  | { readonly kind: "already_retired" }
  | { readonly kind: "retire"; readonly reason: string }
  | { readonly kind: "refused"; readonly code: HeldRetirementRefusalCode; readonly message: string };

/**
 * workspaces-d8uw2 (F513): the rule for retiring a held message by hand — who must say so, which node owns
 * the held row (enforced before state checks, mirroring decideHcRetirement), which unreadable rows may be
 * released by id, and what is recorded.
 */
export function decideHeldRetirement(
  outboxId: string,
  nodeId: NodeId,
  actor: string,
  reason: string,
  facts: HeldRetirementFacts,
): HeldRetirement {
  if (!actor.trim() || !reason.trim()) {
    return { kind: "refused", code: "retirement_reason_required", message: "Actor and reason are required." };
  }
  if (facts.unreadableHeld()) {
    const suffix = facts.bindingIsJson() ? "guard_binding did not name a node when retired" : "guard_binding was not readable JSON when retired";
    return { kind: "release_unreadable", reason: `${reason} [${suffix}]` };
  }
  if (facts.releasedUnreadable()) return { kind: "already_released" };
  const row = facts.entry();
  if (!row) {
    return { kind: "refused", code: "outbox_not_found", message: `outbox ${outboxId} not found` };
  }
  if (row.guardNodeId !== nodeId) {
    return { kind: "refused", code: "wrong_node", message: "No held message for this node and ID" };
  }
  if (row.deliveryState === "retired") return { kind: "already_retired" };
  if (row.deliveryState !== "retained") {
    return { kind: "refused", code: "delivery_not_retained", message: "Only retained messages can be retired." };
  }
  return { kind: "retire", reason };
}
