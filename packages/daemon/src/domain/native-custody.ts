import type { DeliveryCustody, OutboxDeliveryState, SeatMessageClass } from "./outbox-handler.js";
import type { NodeId } from "./node-id.js";
import type { Instant } from "./time-values.js";

export interface NativeClaim { id: string; nonce: string; created: boolean }
export interface NativeClaimRequest {
  rows: readonly { id: string | null; nonce: string }[];
  writtenAt: Instant;
  transcriptPath: string | null;
  deliveryCustody?: DeliveryCustody | undefined;
  committed: boolean;
  nodeId: NodeId;
  senderSession: string;
  destinationSession: string;
  body: string;
  auditPointer?: string | undefined;
  identityProvenance: string | null;
  /** workspaces-865n: the class of the message written, recorded on every row this claim creates. */
  messageClass: SeatMessageClass;
}

export type NativeClaimPlan = { kind: "new_row" } | {
  kind: "existing";
  custody: "given" | "fresh" | "none";
  ifUnclaimed: { kind: "new_attempt" } | { kind: "refuse"; message: string };
};

export function nativeRowNotClaimable(id: string): string { return `native: row ${id} is not claimable`; }
export function nativeNewRowNotClaimable(id: string): string { return `native: new row ${id} not claimable`; }

/** Decide custody for one row from facts read in the owning transaction. */
export function planNativeClaim(facts: {
  id: string | null;
  state: OutboxDeliveryState | null;
  former: OutboxDeliveryState | undefined;
  hasCustody: boolean;
  committed: boolean;
}): NativeClaimPlan {
  if (!facts.id || facts.state === null) return { kind: "new_row" };
  const settled = facts.former !== undefined && ["delivered", "indeterminate", "retained", "retired"].includes(facts.former);
  const prior = facts.former ?? facts.state;
  return {
    kind: "existing",
    custody: settled ? "none" : facts.hasCustody ? "given" : "fresh",
    ifUnclaimed: facts.committed || !["delivered", "failed", "indeterminate"].includes(prior)
      ? { kind: "refuse", message: nativeRowNotClaimable(facts.id) } : { kind: "new_attempt" },
  };
}

/** Facts read from an outbox row to decide a native-hook ack transition (workspaces-6oe5x F516). */
export interface NativeAckCandidate {
  readonly state: string;
  readonly path: string | null;
  readonly evidence: string | null;
  readonly detail: string | null;
  readonly nonce: string | null;
  readonly destinationSession: string;
  readonly ackPromptId: string | null;
  readonly pumpOwned: boolean;
}

export interface NativeAckInput {
  readonly nonce: string;
  readonly destinationSession: string;
  readonly promptId: string | null;
}

export type NativeAckDecision =
  | { readonly kind: "settle"; readonly fromState: "sending" | "indeterminate" | "failed" | "retained"; readonly detail: string | null }
  | { readonly kind: "acked" }
  | { readonly kind: "already_delivered" }
  | { readonly kind: "no_match" };

/**
 * Pure transition decider for a native-hook delivery ack (workspaces-6oe5x F516).
 * Owns nonce/seat matching, pump-ownership exclusion, duplicate-prompt blocking, ncomms-3b G1
 * indeterminate fallback blocking, and late-ack recovery detail synthesis.
 */
export function decideNativeAck(row: NativeAckCandidate | undefined, input: NativeAckInput): NativeAckDecision {
  if (!row || row.nonce !== input.nonce || row.destinationSession !== input.destinationSession) return { kind: "no_match" };
  if (row.pumpOwned) return { kind: "no_match" };
  if (row.state === "sending" && row.path === "native" && row.evidence === "native_written") {
    return { kind: "settle", fromState: "sending", detail: null };
  }
  if (row.state === "delivered") {
    return input.promptId !== null && row.ackPromptId === input.promptId ? { kind: "acked" } : { kind: "already_delivered" };
  }
  if (row.state === "indeterminate" && row.evidence === "native_unconfirmed") {
    return { kind: "settle", fromState: "indeterminate", detail: `late, after indeterminate (${row.detail ?? "unconfirmed"})` };
  }
  // ncomms-3b G1: an indeterminate row that is NOT native_unconfirmed is a tmux fallback that pasted without a confirmed
  // render, or timed out: the paste may have landed, so a late native copy is a duplicate.
  if (row.state === "indeterminate") return { kind: "already_delivered" };
  // Native-unconfirmed failure still has its tmux fallback copy in flight.
  if (row.state === "failed" && row.evidence === "native_unconfirmed") return { kind: "already_delivered" };
  if (row.state === "failed" || row.state === "retained") {
    return { kind: "settle", fromState: row.state, detail: "late, after a fallback that did not land" };
  }
  return { kind: "no_match" };
}
