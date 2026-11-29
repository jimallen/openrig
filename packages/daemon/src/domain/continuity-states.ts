import type { NodeId } from "./node-id.js";

/** A seat's continuity status within its pod; absent when that pair has no row. */
export interface ContinuityStates {
  statusOf(podId: string, nodeId: NodeId): string | undefined;
}
