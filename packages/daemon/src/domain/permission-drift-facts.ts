import type { NodeId } from "./node-id.js";
import type { AppliedLaunchObservation } from "./permission-drift.js";

/** Stored facts needed to diagnose the runtime posture of one seat. */
export interface PermissionDriftFacts {
  of(nodeId: NodeId): { runtime: string | null; cwd: string | null; applied: AppliedLaunchObservation | null } | null;
}
