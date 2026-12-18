// Pure domain decisions for T2 topology materialization (workspaces-pocg.9.53.3).
// No I/O, no database, no adapter imports. The owning adapter reads current rig/pod facts
// inside its transaction and calls these functions at each original step, preserving exact
// placement, error order, and conflict values.
import { archivedRigRefusal } from "./archived-rig.js";
import { logicalId, qualifyLogicalId, type LogicalId } from "./logical-id.js";
import type { NodeId } from "./node-id.js";
import type { RigId } from "./rig-id.js";
import type { MaterializeConflict, TopologyMaterialization } from "./rig-materialization-store.js";
import type { RigSpec, RigSpecPod } from "./rigspec-types.js";

export interface TopologyPreWriteFacts {
  readonly rigId?: RigId | undefined;
  readonly rigArchived?: boolean | undefined;
  readonly rigName: string;
  readonly existingLogicalIds: readonly LogicalId[];
  readonly plan: Pick<TopologyMaterialization, "existingPodNamespace" | "pods">;
}

export interface ExistingPodFacts {
  readonly rigName: string;
  readonly podId: string;
  readonly existingPodNamespace?: string | undefined;
  readonly existingPodFound: boolean;
}

export type EdgeResolution =
  | { ok: true; from: NodeId; to: NodeId; kind: string }
  | { ok: false; conflict: MaterializeConflict };

export interface TopologyArchivedFacts {
  readonly rigId: RigId;
  readonly rigName: string;
  readonly rigArchived: boolean;
}

/**
 * INV-ARCHIVED-RIG-NO-MATERIALIZE (workspaces-jjsga, F263): decide whether a target rig is archived
 * before any rig-level or topology writes execute inside the materialization transaction.
 */
export function decideTopologyArchivedConflict(facts: TopologyArchivedFacts): MaterializeConflict | null {
  if (!facts.rigArchived) return null;
  const refused = archivedRigRefusal({
    findRigById: (id) => ({ rig: { id, name: facts.rigName }, archived: true }),
  }, facts.rigId);
  return refused ? { kind: "rig_archived", rigId: facts.rigId, rig: facts.rigName, message: refused.message } : null;
}

/**
 * Decide pre-write topology conflicts (INV-ARCHIVED-RIG-NO-MATERIALIZE, pod_exists with
 * existingPodNamespace exception, logical_id_exists) from transaction-local facts.
 */
export function decideTopologyPreWriteConflict(facts: TopologyPreWriteFacts): MaterializeConflict | null {
  if (facts.rigArchived && facts.rigId !== undefined) {
    const archived = decideTopologyArchivedConflict({ rigId: facts.rigId, rigName: facts.rigName, rigArchived: true });
    if (archived) return archived;
  }
  const existingLogicalIdSet = new Set(facts.existingLogicalIds);
  const existingPods = new Set(
    facts.existingLogicalIds.flatMap((id) => {
      const dot = id.indexOf(".");
      return dot === -1 ? [] : [id.slice(0, dot)];
    }),
  );
  for (const pod of facts.plan.pods) {
    if (existingPods.has(pod.id) && facts.plan.existingPodNamespace !== pod.id) {
      return { kind: "pod_exists", pod: pod.id, rig: facts.rigName };
    }
    for (const member of pod.members) {
      if (existingLogicalIdSet.has(member.logicalId)) {
        return { kind: "logical_id_exists", logicalId: member.logicalId, rig: facts.rigName };
      }
    }
  }
  return null;
}

/** Decide whether a targeted existing pod is missing when materializing into an existing pod namespace. */
export function decideExistingPodConflict(facts: ExistingPodFacts): MaterializeConflict | null {
  if (facts.existingPodNamespace === facts.podId && !facts.existingPodFound) {
    return { kind: "existing_pod_missing", pod: facts.podId, rig: facts.rigName };
  }
  return null;
}

/** Resolve a pod-local edge against the rig's known nodes using pod-qualified logical ids. */
export function resolvePodEdge(facts: {
  readonly podId: string;
  readonly edge: RigSpecPod["edges"][number];
  readonly nodeIdsByLogical: ReadonlyMap<LogicalId, NodeId>;
}): EdgeResolution {
  const from = facts.nodeIdsByLogical.get(qualifyLogicalId(facts.podId, facts.edge.from));
  const to = facts.nodeIdsByLogical.get(qualifyLogicalId(facts.podId, facts.edge.to));
  if (!from || !to) {
    return { ok: false, conflict: { kind: "pod_edge_missing_node", pod: facts.podId, from: facts.edge.from, to: facts.edge.to } };
  }
  return { ok: true, from, to, kind: facts.edge.kind };
}

/** Resolve a cross-pod edge against the rig's known nodes. */
export function resolveCrossEdge(facts: {
  readonly edge: RigSpec["edges"][number];
  readonly nodeIdsByLogical: ReadonlyMap<LogicalId, NodeId>;
}): EdgeResolution {
  const from = facts.nodeIdsByLogical.get(logicalId(facts.edge.from));
  const to = facts.nodeIdsByLogical.get(logicalId(facts.edge.to));
  if (!from || !to) {
    return { ok: false, conflict: { kind: "cross_edge_missing_node", from: facts.edge.from, to: facts.edge.to } };
  }
  return { ok: true, from, to, kind: facts.edge.kind };
}
