import type { AppliedLaunchObservation } from "./permission-drift.js";
import type { NodeId } from "./node-id.js";

export interface StoredAppliedLaunchObservation extends AppliedLaunchObservation {
  generationUuid: string;
  observedAt: string;
}

/**
 * The seat services' read of a seat's applied launch arguments (workspaces-yn3o.1 N1): the current observation for a node, and
 * the same-connection question a holder of the reads asks. The domain names this port; AppliedLaunchObservationStore implements it,
 * so a service depends on the reads it makes, never on the store that owns the SQL.
 */
export interface AppliedLaunchObservationReads {
  readCurrent(nodeId: NodeId): StoredAppliedLaunchObservation | null;
  sharesConnectionWith(handle: unknown): boolean;
}
