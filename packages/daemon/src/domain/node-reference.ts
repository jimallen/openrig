import type { LogicalId } from "./logical-id.js";
import type { NodeId } from "./node-id.js";

/** Resolve a wire reference against actual seat identities; an exact node id takes precedence over a logical id. */
export function resolveNodeReference<T extends { readonly id: NodeId; readonly logicalId: LogicalId }>(nodes: readonly T[], ref: string): T | undefined {
  return nodes.find((node) => node.id === ref) ?? nodes.find((node) => node.logicalId === ref);
}
