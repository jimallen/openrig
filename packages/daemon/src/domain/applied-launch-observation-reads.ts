import type { AppliedLaunchObservation } from "./permission-drift.js";
import type { NodeId } from "./node-id.js";
import type { StoredTime } from "./time-values.js";

export interface StoredAppliedLaunchObservation extends AppliedLaunchObservation {
  generationUuid: string;
  observedAt: StoredTime | { nonText: unknown };
}

/**
 * The seat services' read of a seat's applied launch arguments (workspaces-yn3o.1 N1): the current observation for a node, and
 * the same-connection question a holder of the reads asks. The domain names this port; the SQLite observation adapter implements it,
 * so a service depends on the reads it makes, never on the store that owns the SQL.
 */
export interface AppliedLaunchObservationReads {
  readCurrent(nodeId: NodeId): StoredAppliedLaunchObservation | null;
  sharesConnectionWith(handle: unknown): boolean;
}
