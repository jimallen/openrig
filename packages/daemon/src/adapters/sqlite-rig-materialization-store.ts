import type Database from "better-sqlite3";
import type { RigMaterializationStore } from "../domain/rig-materialization-store.js";
import type { NodeId } from "../domain/node-id.js";
import type { RigRepository } from "../domain/rig-repository.js";

export class SqliteRigMaterializationStore implements RigMaterializationStore {
  constructor(private readonly db: Database.Database, private readonly rigs: RigRepository) {
    if (!rigs.sharesConnectionWith(db)) throw new Error("RigInstantiator: rigRepo must share the same db handle");
  }

  sharesConnectionWith(handle: unknown): boolean { return this.db === handle; }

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
