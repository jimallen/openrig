import type { GateRecord, MessageId } from "./ports.js";
import type { Instant } from "../time-values.js";

/** Gate identity is saved while the original target is still present. */
export type GateFamily = "hook" | "pi";

export interface RetiredTargetReceiptQuery {
  readonly id: MessageId;
  readonly seat: string;
  readonly nonce: string | null;
  readonly gateFamily: GateFamily | null;
  readonly attempted: boolean;
  readonly writeUncertain: boolean;
  /** A multi-part message needs evidence for every part, not just its parent marker. */
  readonly multipart?: boolean;
  /** Null when the stored admission time cannot be read as an instant. */
  readonly admittedAt: Instant | null;
}

export type RetiredReceipt =
  | { readonly kind: "received"; readonly record: GateRecord; readonly family: GateFamily }
  | { readonly kind: "absent" }
  | { readonly kind: "unknown"; readonly cause: string };

/** A read-only question about evidence belonging to a retired target. */
export interface RetiredTargetReceipts {
  receiptOf(row: RetiredTargetReceiptQuery): RetiredReceipt;
}
