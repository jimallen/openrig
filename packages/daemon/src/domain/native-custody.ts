import type { DeliveryCustody, OutboxDeliveryState, SeatMessageClass } from "./outbox-handler.js";
import type { NodeId } from "./node-id.js";
import type { Instant } from "./time-values.js";

export interface NativeClaim { id: string; nonce: string; created: boolean }
export interface NativeClaimRequest {
  rows: ReadonlyArray<{ id: string | null; nonce: string }>;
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
