// Pure domain decisions for T2 topology materialization (workspaces-pocg.9.53.3).
// No I/O, no database, no adapter imports. The owning adapter reads current rig/pod facts
// inside its transaction and calls these functions at each original step, preserving exact
// placement, error order, and conflict values.
import { logicalId, qualifyLogicalId, type LogicalId } from "./logical-id.js";
import type { NodeId } from "./node-id.js";
import type { MaterializeConflict, TopologyMaterialization } from "./rig-materialization-store.js";
import type { RigSpec, RigSpecPod } from "./rigspec-types.js";

export interface TopologyPreWriteFacts {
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

/** Decide pre-write topology conflicts (pod_exists with existingPodNamespace exception, logical_id_exists) from transaction-local facts. */
export function decideTopologyPreWriteConflict(facts: TopologyPreWriteFacts): MaterializeConflict | null {
  const existingLogicalIdSet = new Set(facts.existingLogicalIds);
  const existingPods = new Set(
    facts.existingLogicalIds
      .map((id) => (id.includes(".") ? id.split(".")[0]! : null))
      .filter((value): value is string => value !== null),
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
