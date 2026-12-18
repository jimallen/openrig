import type Database from "better-sqlite3";
import type { DeferredMaterialization, MaterializeConflict, RigMaterializationStore, TopologyMaterialization } from "../domain/rig-materialization-store.js";
import type { PodRepository } from "../domain/pod-repository.js";
import type { EventBus } from "../domain/event-bus.js";
import type { NodeId } from "../domain/node-id.js";
import type { RigId } from "../domain/rig-id.js";
import type { Committed, RigRecords } from "../domain/rig-records.js";
import { SqliteRigRecords } from "./sqlite-rig-records.js";
import type { RigRepository } from "../domain/rig-repository.js";
import type { PersistedEvent } from "../domain/rig-event-types.js";
import type { ComposedRigRepository } from "./compose-rig-repository.js";
import type { SqliteRigRepositoryRecords } from "./sqlite-rig-repository-records.js";
import { appendEventInTransaction } from "./sqlite-rig-event-log.js";
import { decideExistingPodConflict, decideTopologyArchivedConflict, decideTopologyPreWriteConflict, resolveCrossEdge, resolvePodEdge } from "../domain/rig-topology-decisions.js";
import { wouldCreateLaunchCycle } from "../domain/rig-edge-service.js";

class GenerationSetChanged extends Error {}
class TopologyConflict extends Error {
  readonly conflict: MaterializeConflict;
  constructor(conflict: MaterializeConflict) {
    super(conflict.kind);
    this.conflict = conflict;
  }
}
function decided<T>(decision: DeferredMaterialization<T>): T {
  if (!decision.ok) throw decision.failure;
  return decision.value;
}

export class SqliteRigMaterializationStore implements RigMaterializationStore {
  private readonly db: Database.Database;
  private readonly pods: PodRepository | undefined;
  private readonly events: EventBus | undefined;
  private readonly rigs: RigRepository;
  /** The rig columns this store writes one at a time (workspaces-43k2.34: the workspace write left the domain repository). */
  private readonly rigColumns: SqliteRigRepositoryRecords;
  /** The rig record's atomic transitions; the generation swap archives through them (workspaces-7qaq). The composition root hands in
   *  the one instance its other collaborators use; it must write on this connection, so its transaction nests in the swap's. */
  private readonly records: RigRecords;
  constructor(db: Database.Database, composedRigRepo: ComposedRigRepository, records: SqliteRigRecords, pods?: PodRepository, events?: EventBus) {
    this.db = db;
    this.pods = pods;
    this.events = events;
    if (!composedRigRepo.connection.sharesConnectionWith(db)) throw new Error("RigInstantiator: rigRepo must share the same db handle");
    if (!records.sharesConnectionWith(db)) throw new Error("RigMaterializationStore: the rig records must share the same db handle");
    this.rigs = composedRigRepo.repository;
    this.rigColumns = composedRigRepo.connection;
    this.records = records;
  }

  sharesConnectionWith(handle: unknown): boolean { return this.db === handle; }

  materializeTopology(plan: TopologyMaterialization): ReturnType<RigMaterializationStore["materializeTopology"]> {
    const pods = this.pods;
    const events = this.events;
    if (!pods || !events) throw new Error("Topology materialization needs pod and event collaborators");
    const persisted: PersistedEvent[] = [];
    try {
      const result = this.db.transaction(() => {
        let rigId = plan.targetRigId;
        if (!rigId) {
          rigId = this.rigs.createRig(plan.name).id;
          persisted.push(appendEventInTransaction(this.db, { type: "rig.created", rigId }));
        }
        // INV-ARCHIVED-RIG-NO-MATERIALIZE (workspaces-jjsga, F263): refuse archived rigs BEFORE writing
        // workspace/managedBlocks/rigPolicy/pods/nodes, while preserving rig-attachment vs pod-conflict order
        // for active rigs below.
        const targetRecord = this.rigs.findRigById(rigId);
        const archivedConflict = decideTopologyArchivedConflict({
          rigId,
          rigName: targetRecord?.rig.name ?? plan.name,
          rigArchived: targetRecord?.archived === true,
        });
        if (archivedConflict) throw new TopologyConflict(archivedConflict);
        if (plan.workspace) this.rigColumns.setRigWorkspace(rigId, plan.workspace);
        if (plan.managedBlocks?.["claude-code"]) this.rigs.setRigClaudeManagedBlockFile(rigId, plan.managedBlocks["claude-code"]);
        if (plan.managedBlocks?.codex) this.rigs.setRigManagedBlockDestination(rigId, "codex", plan.managedBlocks.codex);
        if (plan.managedBlocks?.pi) this.rigs.setRigManagedBlockDestination(rigId, "pi", plan.managedBlocks.pi);
        if (plan.rigPolicy) {
          this.rigs.setRigPermissionPolicy(rigId, plan.rigPolicy.ref);
          const attachment = decided(plan.rigPolicy.attachment);
          this.rigs.setRigPolicyProvenance(rigId, { origin: attachment.origin, resolvedTarget: attachment.resolvedTarget ?? null,
            declaringDir: attachment.origin === "custom" ? plan.rigPolicy.declaringDir : null, launchPosture: attachment.launchPosture });
        }
        const current = this.rigs.getRig(rigId);
        if (!current) throw new Error(`RigMaterializationStore: rig not found: ${rigId}`);
        const preConflict = decideTopologyPreWriteConflict({
          rigId: current.rig.id,
          rigArchived: targetRecord?.archived === true,
          rigName: current.rig.name,
          existingLogicalIds: current.nodes.map((node) => node.logicalId),
          plan,
        });
        if (preConflict) throw new TopologyConflict(preConflict);
        const nodeIdsByLogical = new Map(current.nodes.map((node) => [node.logicalId, node.id]));
        const nodeIds: NodeId[] = [];
        for (const pod of plan.pods) {
          const existing = plan.existingPodNamespace === pod.id ? pods.getPodByNamespace(rigId, pod.id) : null;
          const podConflict = decideExistingPodConflict({
            rigName: current.rig.name,
            podId: pod.id,
            existingPodNamespace: plan.existingPodNamespace,
            existingPodFound: existing !== null,
          });
          if (podConflict) throw new TopologyConflict(podConflict);
          const recorded = existing ?? pods.createPod(rigId, pod.id, pod.label, {
            summary: pod.summary,
            continuityPolicyJson: pod.continuityPolicy ? JSON.stringify(pod.continuityPolicy) : undefined,
          });
          if (!existing) persisted.push(appendEventInTransaction(this.db, { type: "pod.created", rigId, podId: recorded.id, namespace: recorded.namespace, label: pod.label }));
          for (const member of pod.members) {
            const node = this.rigs.addNode(rigId, member.logicalId, { ...decided(member.options), podId: recorded.id });
            const event = appendEventInTransaction(this.db, { type: "node.added", rigId, nodeId: node.id, logicalId: member.logicalId });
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
        const edges = current.edges.map(({ sourceId, targetId, kind }) => ({ sourceId, targetId, kind }));
        const logicalByNodeId = new Map([...nodeIdsByLogical].map(([logical, id]) => [id, logical]));
        const addResolvedEdge = (resolved: { from: NodeId; to: NodeId; kind: string }) => {
          const next = { sourceId: resolved.from, targetId: resolved.to, kind: resolved.kind };
          if (wouldCreateLaunchCycle(edges, next)) throw new TopologyConflict({ kind: "edge_would_cycle", from: logicalByNodeId.get(resolved.from) ?? resolved.from, to: logicalByNodeId.get(resolved.to) ?? resolved.to, edgeKind: resolved.kind });
          this.rigs.addEdge(rigId, resolved.from, resolved.to, resolved.kind);
          edges.push(next);
        };
        for (const pod of plan.pods) for (const edge of pod.edges) {
          const resolved = resolvePodEdge({ podId: pod.id, edge, nodeIdsByLogical });
          if (!resolved.ok) throw new TopologyConflict(resolved.conflict);
          addResolvedEdge(resolved);
        }
        for (const edge of plan.edges) {
          const resolved = resolveCrossEdge({ edge, nodeIdsByLogical });
          if (!resolved.ok) throw new TopologyConflict(resolved.conflict);
          addResolvedEdge(resolved);
        }
        persisted.push(appendEventInTransaction(this.db, { type: "topology.roster_recorded", rigId, intendedNodeIds: [...nodeIdsByLogical.values()], source: "materialized_topology" }));
        if (!plan.suppressSummaryEvent) persisted.push(appendEventInTransaction(this.db, { type: "rig.imported", rigId, specName: plan.name, specVersion: plan.version }));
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
        const archived: { rigId: RigId; committed: Committed }[] = [];
        if (input.replacing) {
          const current = this.rigs.findUnarchivedRigsByName(input.name).map((rig) => rig.id).sort();
          if (current.join(",") !== [...input.replacing.expected].sort().join(",")) throw new GenerationSetChanged();
          for (const id of input.replacing.archive) {
            if (!input.replacing.stillStopped(id)) throw new GenerationSetChanged();
            // workspaces-7qaq: the RigRecords archive (record, rig.archived, credential revocation), nested in this transaction.
            const committed = this.records.archiveRig(id);
            if (!committed.changed) throw new GenerationSetChanged();
            archived.push({ rigId: id, committed });
          }
        }
        const created = this.rigs.createRig(input.name, input.installRoot);
        if (input.specSourcePath) this.rigs.setRigSpecSource(created.id, input.specSourcePath);
        if (input.nonInterruptive !== undefined) this.rigs.setRigNonInterruptive(created.id, input.nonInterruptive);
        if (input.questionAutoAnswerMinutes !== undefined) this.rigs.setRigQuestionAutoAnswerMinutes(created.id, input.questionAutoAnswerMinutes);
        if (input.workspace) this.rigColumns.setRigWorkspace(created.id, input.workspace);
        if (input.managedBlocks?.["claude-code"]) this.rigs.setRigClaudeManagedBlockFile(created.id, input.managedBlocks["claude-code"]);
        if (input.managedBlocks?.codex) this.rigs.setRigManagedBlockDestination(created.id, "codex", input.managedBlocks.codex);
        if (input.managedBlocks?.pi) this.rigs.setRigManagedBlockDestination(created.id, "pi", input.managedBlocks.pi);
        if (input.rigPolicy) {
          this.rigs.setRigPermissionPolicy(created.id, input.rigPolicy.ref);
          const attachment = decided(input.rigPolicy.attachment);
          this.rigs.setRigPolicyProvenance(created.id, {
            origin: attachment.origin,
            resolvedTarget: attachment.resolvedTarget ?? null,
            declaringDir: attachment.origin === "custom" ? input.rigPolicy.declaringDir : null,
            launchPosture: attachment.launchPosture,
          });
        }
        return { created, archived };
      })();
      return { ok: true, rig: rig.created, archived: rig.archived };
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
      for (const edge of input.edges) {
        const fromId = nodeIds[edge.from];
        const toId = nodeIds[edge.to];
        if (fromId === undefined || toId === undefined) {
          throw new Error(`RigMaterializationStore: unknown edge endpoint (${edge.from} -> ${edge.to})`);
        }
        this.rigs.addEdge(rig.id, fromId, toId, edge.kind);
      }
      return { rigId: rig.id, nodeIds };
    })();
  }
}
