import type { RigId } from "./rig-id.js";

/** Archive status used to omit deliberately put-away rigs from seat health. */
export interface ArchivedRigFacts {
  /** Archived rig IDs as an unordered set; callers must not depend on iteration order. */
  archivedRigIds(): ReadonlySet<RigId>;
}
