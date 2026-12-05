import type { NodeId } from "./node-id.js";
import type { RigId } from "./rig-id.js";
import type { NodeOptions } from "./rig-repository.js";

/** Atomically records a rig and its initial topology before any seats launch. */
export interface RigMaterializationStore {
  createRigWithTopology(input: {
    name: string;
    nonInterruptive?: boolean;
    nodes: Array<{ logicalId: LogicalId; options: NodeOptions }>;
    edges: Array<{ from: string; to: string; kind: string }>;
  }): { rigId: RigId; nodeIds: Record<string, NodeId> };
}
import type { LogicalId } from "./logical-id.js";
