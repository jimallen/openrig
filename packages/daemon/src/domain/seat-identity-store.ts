import type { SeatIdentityVerdict } from "./types.js";
import type { RigId } from "./rig-id.js";
import type { NodeId } from "./node-id.js";

/** Stored identity verdicts. A missing or unreadable store has no verdicts. */
export interface SeatIdentityVerdicts {
  /** Results are unordered maps; callers must not depend on their iteration order. */
  getForRig(rigId: RigId): Map<string, SeatIdentityVerdict>;
  /** Both grouping and per-rig maps are unordered. */
  getForAllRigs(): Map<string, Map<string, SeatIdentityVerdict>>;
  getForNode(nodeId: NodeId): SeatIdentityVerdict | null;
  /** Transitional identity check for consumers that still carry a database handle. */
  sharesConnectionWith(handle: unknown): boolean;
}
