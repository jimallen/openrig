import { OutboxHandlerError, type OutboxDeliveryState } from "./outbox-handler.js";

/** What the store knows about one held message when someone asks to retire it, read in this order and only as needed. */
export interface HeldRetirementFacts {
  /** It is held, and its guard binding names no node (the quota's only way out for it). */
  unreadableHeld(): boolean;
  /** Its guard binding is readable JSON (only asked of an unreadable held row). */
  bindingIsJson(): boolean;
  /** It was already released by this act while its binding named no node. */
  releasedUnreadable(): boolean;
  /** Its delivery state; throws when there is no such message. */
  deliveryState(): OutboxDeliveryState;
}

export type HeldRetirement =
  /** Release a held row whose binding names no node; the reason records which form was unreadable. */
  | { readonly kind: "release_unreadable"; readonly reason: string }
  /** Retiring a released unreadable row again is the same answer, not a refusal of the row that was just released. */
  | { readonly kind: "already_released" }
  /** Retiring a retired row again is the same answer. */
  | { readonly kind: "already_retired" }
  | { readonly kind: "retire"; readonly reason: string };

/** The rule for retiring a held message by hand: who must say so, which rows may go, and what is recorded. */
export function decideHeldRetirement(actor: string, reason: string, facts: HeldRetirementFacts): HeldRetirement {
  if (!actor.trim() || !reason.trim()) throw new OutboxHandlerError("retirement_reason_required", "Actor and reason are required.");
  if (facts.unreadableHeld()) {
    const suffix = facts.bindingIsJson() ? "guard_binding did not name a node when retired" : "guard_binding was not readable JSON when retired";
    return { kind: "release_unreadable", reason: `${reason} [${suffix}]` };
  }
  if (facts.releasedUnreadable()) return { kind: "already_released" };
  const state = facts.deliveryState();
  if (state === "retired") return { kind: "already_retired" };
  if (state !== "retained") throw new OutboxHandlerError("delivery_not_retained", "Only retained messages can be retired.");
  return { kind: "retire", reason };
}
