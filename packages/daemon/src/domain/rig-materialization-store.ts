import type { NodeId } from "./node-id.js";
import type { RigId } from "./rig-id.js";
import type { Committed } from "./rig-records.js";
import type { NodeOptions } from "./rig-repository.js";
import type { Rig } from "./types.js";
import type { RigSpec, RigSpecPod } from "./rigspec-types.js";
import type { ResolvedPolicyAttachment } from "./permission-policy/ports.js";

/** A domain decision, retaining the exact value thrown at its original transaction step. */
export type DeferredMaterialization<T> = { ok: true; value: T } | { ok: false; failure: unknown };

/** Existing synchronous running-session check, re-evaluated inside generation creation. */
export type GenerationStillStopped = (rigId: RigId) => boolean;

/** One member's already-decided node and policy outcomes. */
export interface TopologyMemberPlan {
  logicalId: LogicalId;
  options: DeferredMaterialization<NodeOptions>;
  attachment: DeferredMaterialization<ResolvedPolicyAttachment | undefined>;
}

/** Already-resolved rig-level permission policy metadata persisted inside a rig-creation transaction. */
export interface RigPolicyPlan {
  ref: string;
  declaringDir: string;
  attachment: DeferredMaterialization<ResolvedPolicyAttachment>;
}

/** A value-only plan whose writes and conflict checks share one transaction. */
export interface TopologyMaterialization {
  name: string;
  version: string;
  targetRigId?: RigId | undefined;
  existingPodNamespace?: string | undefined;
  suppressSummaryEvent?: boolean | undefined;
  workspace?: RigSpec["workspace"];
  managedBlocks?: RigSpec["managedBlocks"];
  rigPolicy?: RigPolicyPlan;
  pods: { id: string; label: string; summary?: string | undefined; continuityPolicy?: RigSpecPod["continuityPolicy"]; members: TopologyMemberPlan[]; edges: RigSpecPod["edges"] }[];
  edges: RigSpec["edges"];
}

export type MaterializeConflict =
  | { kind: "rig_archived"; rigId: RigId; rig: string; message: string }
  | { kind: "pod_exists"; pod: string; rig: string }
  | { kind: "logical_id_exists"; logicalId: LogicalId; rig: string }
  | { kind: "existing_pod_missing"; pod: string; rig: string }
  | { kind: "pod_edge_missing_node"; pod: string; from: string; to: string }
  | { kind: "cross_edge_missing_node"; from: string; to: string }
  | { kind: "edge_would_cycle"; from: string; to: string; edgeKind: string };

/** Atomically records a rig and its initial topology before any seats launch. */
export interface RigMaterializationStore {
  /** Persist a complete topology atomically, retaining conflicts as domain values. */
  materializeTopology(plan: TopologyMaterialization): { ok: true; rigId: RigId; nodeIds: NodeId[] } | { ok: false; conflict: MaterializeConflict };
  /** Create one seat and its required policy provenance as a single unit. */
  createSeatWithProvenance(input: { rigId: RigId; logicalId: LogicalId; options: NodeOptions; provenance: DeferredMaterialization<ResolvedPolicyAttachment | undefined> }): NodeId;
  /**
   * Archive only the generations just confirmed stopped and create the replacement with its rig-row metadata atomically. Each archive is
   * the RigRecords archive (the record, its rig.archived event and the seat-credential revocation, one commit with the swap); the caller
   * completes each committed archive after the commit with the lifecycle rule (afterArchiveCommitted), as `rig archive` does.
   */
  createRigGeneration(input: {
    name: string;
    installRoot?: string | undefined;
    specSourcePath?: string | undefined;
    nonInterruptive?: boolean | undefined;
    questionAutoAnswerMinutes?: number | undefined;
    workspace?: RigSpec["workspace"];
    managedBlocks?: RigSpec["managedBlocks"];
    rigPolicy?: RigPolicyPlan;
    replacing?: { expected: RigId[]; archive: RigId[]; stillStopped: GenerationStillStopped };
  }): { ok: true; rig: Rig; archived: { rigId: RigId; committed: Committed }[] } | { ok: false; refusal: "generation_changed" };
  createRigWithTopology(input: {
    name: string;
    nonInterruptive?: boolean;
    nodes: { logicalId: LogicalId; options: NodeOptions }[];
    edges: { from: string; to: string; kind: string }[];
  }): { rigId: RigId; nodeIds: Record<string, NodeId> };
}
import type { LogicalId } from "./logical-id.js";
