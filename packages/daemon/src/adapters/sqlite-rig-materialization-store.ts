import type Database from "better-sqlite3";
import type { DeferredMaterialization, MaterializeConflict, RigMaterializationStore, TopologyMaterialization } from "../domain/rig-materialization-store.js";
import type { PodRepository } from "../domain/pod-repository.js";
import type { EventBus } from "../domain/event-bus.js";
import { logicalId, qualifyLogicalId } from "../domain/logical-id.js";
import type { NodeId } from "../domain/node-id.js";
import type { RigRepository } from "../domain/rig-repository.js";

class GenerationSetChanged extends Error {}
class TopologyConflict extends Error {
  constructor(readonly conflict: MaterializeConflict) { super(conflict.kind); }
}
function decided<T>(decision: DeferredMaterialization<T>): T {
  if (!decision.ok) throw decision.failure;
  return decision.value;
}

export class SqliteRigMaterializationStore implements RigMaterializationStore {
  constructor(private readonly db: Database.Database, private readonly rigs: RigRepository, private readonly pods?: PodRepository, private readonly events?: EventBus) {
    if (!rigs.sharesConnectionWith(db)) throw new Error("RigInstantiator: rigRepo must share the same db handle");
  }

  sharesConnectionWith(handle: unknown): boolean { return this.db === handle; }

  materializeTopology(plan: TopologyMaterialization): ReturnType<RigMaterializationStore["materializeTopology"]> {
    const pods = this.pods;
    const events = this.events;
    if (!pods || !events) throw new Error("Topology materialization needs pod and event collaborators");
    const persisted: Array<ReturnType<EventBus["persistWithinTransaction"]>> = [];
    try {
      const result = this.db.transaction(() => {
        let rigId = plan.targetRigId;
        if (!rigId) {
          rigId = this.rigs.createRig(plan.name).id;
          persisted.push(events.persistWithinTransaction({ type: "rig.created", rigId }));
        }
        if (plan.workspace) this.rigs.setRigWorkspace(rigId, plan.workspace);
        if (plan.managedBlocks?.["claude-code"]) this.rigs.setRigClaudeManagedBlockFile(rigId, plan.managedBlocks["claude-code"]);
        if (plan.managedBlocks?.codex) this.rigs.setRigManagedBlockDestination(rigId, "codex", plan.managedBlocks.codex);
        if (plan.managedBlocks?.pi) this.rigs.setRigManagedBlockDestination(rigId, "pi", plan.managedBlocks.pi);
        if (plan.rigPolicy) {
          this.rigs.setRigPermissionPolicy(rigId, plan.rigPolicy.ref);
          const attachment = decided(plan.rigPolicy.attachment);
          this.rigs.setRigPolicyProvenance(rigId, { origin: attachment.origin, resolvedTarget: attachment.resolvedTarget ?? null,
            declaringDir: attachment.origin === "custom" ? plan.rigPolicy.declaringDir : null, launchPosture: attachment.launchPosture });
        }
        const current = this.rigs.getRig(rigId)!;
        const nodeIdsByLogical = new Map(current.nodes.map((node) => [node.logicalId, node.id]));
        const existingPods = new Set(current.nodes.map((node) => node.logicalId.includes(".") ? node.logicalId.split(".")[0]! : null)
          .filter((value): value is string => value !== null));
        for (const pod of plan.pods) {
          if (existingPods.has(pod.id) && plan.existingPodNamespace !== pod.id) throw new TopologyConflict({ kind: "pod_exists", pod: pod.id, rig: current.rig.name });
          for (const member of pod.members) {
            if (nodeIdsByLogical.has(member.logicalId)) throw new TopologyConflict({ kind: "logical_id_exists", logicalId: member.logicalId, rig: current.rig.name });
          }
        }
        const nodeIds: NodeId[] = [];
        for (const pod of plan.pods) {
          const existing = plan.existingPodNamespace === pod.id ? pods.getPodByNamespace(rigId, pod.id) : null;
          if (plan.existingPodNamespace === pod.id && !existing) throw new TopologyConflict({ kind: "existing_pod_missing", pod: pod.id, rig: current.rig.name });
          const recorded = existing ?? pods.createPod(rigId, pod.id, pod.label, {
            summary: pod.summary,
            continuityPolicyJson: pod.continuityPolicy ? JSON.stringify(pod.continuityPolicy) : undefined,
          });
          if (!existing) persisted.push(events.persistWithinTransaction({ type: "pod.created", rigId, podId: recorded.id, namespace: recorded.namespace, label: pod.label }));
          for (const member of pod.members) {
            const node = this.rigs.addNode(rigId, member.logicalId, { ...decided(member.options), podId: recorded.id });
            const event = events.persistWithinTransaction({ type: "node.added", rigId, nodeId: node.id, logicalId: member.logicalId });
            nodeIdsByLogical.set(member.logicalId, node.id);
            const attachment = decided(member.attachment);
            if (attachment) this.rigs.setNodePolicyProvenance(node.id, { origin: attachment.origin, resolvedTarget: attachment.resolvedTarget ?? null,
              declaringDir: attachment.declaringDir ?? null, launchPosture: attachment.launchPosture });
            else if (plan.targetRigId) {
              const inherited = this.rigs.getRigPolicyProvenance(rigId);
              if (inherited) this.rigs.setNodePolicyProvenance(node.id, { origin: inherited.origin, resolvedTarget: inherited.resolvedTarget,
                declaringDir: inherited.declaringDir, launchPosture: inherited.launchPosture });
            }
            nodeIds.push(node.id);
            persisted.push(event);
          }
        }
        for (const pod of plan.pods) for (const edge of pod.edges) {
          const from = nodeIdsByLogical.get(qualifyLogicalId(pod.id, edge.from));
          const to = nodeIdsByLogical.get(qualifyLogicalId(pod.id, edge.to));
          if (!from || !to) throw new TopologyConflict({ kind: "pod_edge_missing_node", pod: pod.id, from: edge.from, to: edge.to });
          this.rigs.addEdge(rigId, from, to, edge.kind);
        }
        for (const edge of plan.edges) {
          const from = nodeIdsByLogical.get(logicalId(edge.from));
          const to = nodeIdsByLogical.get(logicalId(edge.to));
          if (!from || !to) throw new TopologyConflict({ kind: "cross_edge_missing_node", from: edge.from, to: edge.to });
          this.rigs.addEdge(rigId, from, to, edge.kind);
        }
        persisted.push(events.persistWithinTransaction({ type: "topology.roster_recorded", rigId, intendedNodeIds: [...nodeIdsByLogical.values()], source: "materialized_topology" }));
        if (!plan.suppressSummaryEvent) persisted.push(events.persistWithinTransaction({ type: "rig.imported", rigId, specName: plan.name, specVersion: plan.version }));
        return { rigId, nodeIds };
      })();
      for (const event of persisted) events.notifySubscribers(event);
      return { ok: true, ...result };
    } catch (error) {
      if (error instanceof TopologyConflict) return { ok: false, conflict: error.conflict };
      throw error;
    }
  }

  createSeatWithProvenance(input: Parameters<RigMaterializationStore["createSeatWithProvenance"]>[0]): NodeId {
    return this.db.transaction(() => {
      const node = this.rigs.addNode(input.rigId, input.logicalId, input.options);
      if (!input.provenance.ok) throw input.provenance.failure;
      const attachment = input.provenance.value;
      if (attachment) this.rigs.setNodePolicyProvenance(node.id, {
        origin: attachment.origin,
        resolvedTarget: attachment.resolvedTarget ?? null,
        declaringDir: attachment.declaringDir ?? null,
        launchPosture: attachment.launchPosture,
      });
      return node.id;
    })();
  }

  createRigGeneration(input: Parameters<RigMaterializationStore["createRigGeneration"]>[0]): ReturnType<RigMaterializationStore["createRigGeneration"]> {
    try {
      const rig = this.db.transaction(() => {
        if (input.replacing) {
          const current = this.rigs.findUnarchivedRigsByName(input.name).map((rig) => rig.id).sort();
          if (current.join(",") !== [...input.replacing.expected].sort().join(",")) throw new GenerationSetChanged();
          for (const id of input.replacing.archive) {
            if (!input.replacing.stillStopped(id) || !this.rigs.archiveRig(id)) throw new GenerationSetChanged();
          }
        }
        const created = this.rigs.createRig(input.name, input.installRoot);
        if (input.specSourcePath) this.rigs.setRigSpecSource(created.id, input.specSourcePath);
        return created;
      })();
      return { ok: true, rig };
    } catch (error) {
      if (error instanceof GenerationSetChanged) return { ok: false, refusal: "generation_changed" };
      throw error;
    }
  }

  createRigWithTopology(input: Parameters<RigMaterializationStore["createRigWithTopology"]>[0]): ReturnType<RigMaterializationStore["createRigWithTopology"]> {
    return this.db.transaction(() => {
      const rig = this.rigs.createRig(input.name);
      if (input.nonInterruptive !== undefined) this.rigs.setRigNonInterruptive(rig.id, input.nonInterruptive);
      const nodeIds: Record<string, NodeId> = {};
      for (const node of input.nodes) nodeIds[node.logicalId] = this.rigs.addNode(rig.id, node.logicalId, node.options).id;
      for (const edge of input.edges) this.rigs.addEdge(rig.id, nodeIds[edge.from]!, nodeIds[edge.to]!, edge.kind);
      return { rigId: rig.id, nodeIds };
    })();
  }
}
