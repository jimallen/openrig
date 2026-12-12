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
