import { WAKE_INTENT_PREFIX } from "../outbox-handler.js";
import type { RetiredReceipt } from "./retired-target-receipts.js";
import type { SeatFate } from "./pump-ports.js";

/** Decisions shared by the pump and direct queue wake drain. A wake is a nudge for a durable item, not the item itself. */
export type RetiredSettlement =
  | { readonly kind: "hold" }
  | { readonly kind: "supersede"; readonly rewake: boolean }
  | { readonly kind: "received"; readonly receipt: Extract<RetiredReceipt, { kind: "received" }> }
  | { readonly kind: "return"; readonly verdict: "absent" | "unknown" };

export function settleRetiredTarget(input: {
  readonly wanted: boolean;
  readonly wake: boolean;
  readonly fate: SeatFate;
  readonly receipt: () => RetiredReceipt;
}): RetiredSettlement {
  if (!input.wanted) return { kind: "supersede", rewake: false };
  const retired = input.fate.kind === "removed" || (input.fate.kind === "gone" && (input.wake || input.fate.removedFromRig !== undefined));
  if (!retired) return { kind: "hold" };
  if (input.wake) return { kind: "supersede", rewake: true };
  const receipt = input.receipt();
  if (receipt.kind === "received") return { kind: "received", receipt };
  return { kind: "return", verdict: receipt.kind };
}

/** Everything the handler does with one message whose target is retired. The adapter applies it and decides nothing. */
export type RetiredTargetAction =
  | { readonly kind: "hold" }
  /** End the row with no return. A wake also re-wakes its durable item, and records `wakeReason` on it. */
  | { readonly kind: "supersede"; readonly wake: boolean; readonly rewake: boolean; readonly cancelReason: string; readonly wakeReason: string }
  | { readonly kind: "received"; readonly receipt: Extract<RetiredReceipt, { kind: "received" }> }
  /** Proven absence for a sender with no return queue: the established return path takes it, and this row stays open. */
  | { readonly kind: "fallback" }
  /** No evidence either way: never reported as non-delivery. `returnPath` says whether a replacement return carries the text. */
  | { readonly kind: "unverifiable"; readonly reason: string; readonly returnPath: "none" | "replacement" }
  /** Proven absence for a sender with a return queue: "Not delivered", returned to the sender. */
  | { readonly kind: "undeliverable"; readonly reason: string; readonly cause: "target_replaced" | "seat_gone" };

export function decideRetiredTarget(input: {
  readonly messageId: string;
  /** Null when the message is still wanted; otherwise why it is not. */
  readonly unwantedReason: string | null;
  readonly fate: SeatFate;
  readonly senderHasReturnQueue: boolean;
  readonly receipt: () => RetiredReceipt;
}): RetiredTargetAction {
  const wake = input.messageId.startsWith(WAKE_INTENT_PREFIX);
  const decision = settleRetiredTarget({ wanted: input.unwantedReason === null, wake, fate: input.fate, receipt: input.receipt });
  const reason = input.fate.kind === "removed" || input.fate.kind === "gone" ? input.fate.reason : "target retired";
  switch (decision.kind) {
    case "hold":
    case "received":
      return decision;
    case "supersede":
      return { kind: "supersede", wake, rewake: decision.rewake, cancelReason: input.unwantedReason ?? "wake target retired", wakeReason: reason };
    case "return":
      // Foreign and unaddressable senders retain the established return path for proven absence.
      // Unknown evidence must never be reported as non-delivery, even when there is no local return queue.
      if (!input.senderHasReturnQueue) return decision.verdict === "absent" ? { kind: "fallback" } : { kind: "unverifiable", reason, returnPath: "none" };
      return decision.verdict === "unknown"
        ? { kind: "unverifiable", reason, returnPath: "replacement" }
        : { kind: "undeliverable", reason, cause: input.fate.kind === "removed" ? "target_replaced" : "seat_gone" };
  }
}
