import type { NodeId } from "./node-id.js";
import type { RigId } from "./rig-id.js";
import type { TimeText } from "./time-values.js";

/** A seat's stored native permission selection as its row holds it: not yet validated (the NativePermissionStore decides on it). */
export interface NativePermissionSelectionRecord {
  runtime: string;
  mode: string;
  actor: string;
  reason: string;
  updatedAt: TimeText;
}

/** The facts a no-policy launch default is decided on: the seat's rig name, both declared policies and its Codex profile. */
export interface LaunchDefaultFacts {
  rigName: string;
  memberPolicy: string | null;
  rigPolicy: string | null;
  codexProfile: string | null;
}

/** A seat's declared permission policy, its resolved launch posture and its rig. */
export interface NodePermissionPolicy {
  permissionPolicy: string | null;
  launchPosture: string | null;
  rigId: RigId | null;
}

/** A rig's declared permission policy and its resolved launch posture. */
export interface RigPermissionPolicy {
  permissionPolicy: string | null;
  launchPosture: string | null;
}

/**
 * The records a seat's native permission decisions read and write (workspaces-pocg.15.4): the outbound port of NativePermissionStore.
 * Each lookup may throw when its store is unavailable; the store decides which of those failures it tolerates.
 */
export interface NativePermissionRecords {
  selectionOf(nodeId: NodeId): NativePermissionSelectionRecord | null;
  saveSelection(nodeId: NodeId, selection: { runtime: string; mode: string }, actor: string, reason: string): void;
  clearSelection(nodeId: NodeId): void;
  launchDefaultFactsOf(nodeId: NodeId): LaunchDefaultFacts | undefined;
  nodePolicyOf(nodeId: NodeId): NodePermissionPolicy | undefined;
  rigPolicyOf(rigId: RigId): RigPermissionPolicy | undefined;
  /** TRANSITIONAL: whether these records run on the given database handle. A permission decision read from another database would
   *  launch a seat with that database's selection, so every holder of the store refuses a foreign one (workspaces-pocg.15.4 N1). */
  sharesConnectionWith(handle: unknown): boolean;
}
