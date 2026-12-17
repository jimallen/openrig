import type { GateRecord, MessageId } from "./ports.js";
import type { Clock, Instant } from "../time-values.js";
import { SEEN_RETENTION_MS } from "./seen-retention.js";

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

/** What the retired target's gate evidence shows, read without judging it. */
export type RetiredEvidence =
  | { readonly kind: "received"; readonly record: GateRecord; readonly family: GateFamily }
  | {
      readonly kind: "not_found";
      /** Some evidence that could hold the receipt could not be read. */
      readonly unavailable: boolean;
      /** A record names the message but its body could not be confirmed. */
      readonly bodyUnconfirmed: boolean;
      /** The Pi gate log does not exist. */
      readonly piLogMissing: boolean;
    };

/** Reads a retired target's gate evidence for one marker. Reading never invokes a live gate, whose lookup can mutate it. */
export interface RetiredEvidenceReader {
  evidenceOf(row: RetiredTargetReceiptQuery & { readonly nonce: string }): RetiredEvidence;
}

/** The rule for when a retired target's evidence proves a message received, proves it absent, or proves neither. */
export class RetiredReceiptJudge implements RetiredTargetReceipts {
  private readonly evidence: RetiredEvidenceReader;
  private readonly clock: Clock;

  constructor(evidence: RetiredEvidenceReader, clock: Clock) {
    this.evidence = evidence;
    this.clock = clock;
  }

  receiptOf(row: RetiredTargetReceiptQuery): RetiredReceipt {
    if (row.multipart && row.attempted) return { kind: "unknown", cause: "multipart_not_verified" };
    if (row.nonce === null) return !row.attempted && !row.writeUncertain ? { kind: "absent" } : { kind: "unknown", cause: "missing_nonce" };
    const found = this.evidence.evidenceOf({ ...row, nonce: row.nonce });
    if (found.kind === "received") return found;
    if (row.gateFamily === null) return { kind: "unknown", cause: "unknown_gate_family" };
    if (found.bodyUnconfirmed) return { kind: "unknown", cause: "body_unconfirmed" };
    if (!row.attempted && !row.writeUncertain) return { kind: "absent" };
    if (found.unavailable) return { kind: "unknown", cause: "insufficient_evidence" };
    // Absence is provable only while a receipt would still be kept, from a readable admission time that is not in the future.
    const age = row.admittedAt === null ? Number.NaN : Date.parse(this.clock.now()) - Date.parse(row.admittedAt);
    if (row.writeUncertain || (row.gateFamily === "pi" && found.piLogMissing) || !Number.isFinite(age) || age < 0 || age >= SEEN_RETENTION_MS) {
      return { kind: "unknown", cause: "insufficient_evidence" };
    }
    return { kind: "absent" };
  }
}
