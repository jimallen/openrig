import type { NodeId } from "../node-id.js";

/** Stored facts needed to decide whether a first start may be retried and to verify seat provenance. */
export interface SeatStartupEvidence {
  hasStartupContext(node: NodeId): boolean;
  hasNativeIdentityOrAppliedLaunch(node: NodeId): boolean;
  agentReferenceOf(node: NodeId): string | null;
  startupProjectionOf(node: NodeId): { projectionEntriesJson: string; resolvedFilesJson: string } | null;
}
