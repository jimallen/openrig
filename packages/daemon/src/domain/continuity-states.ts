import type { NodeId } from "./node-id.js";
import type { ContinuityState } from "./types.js";

/** A seat's continuity status within its pod; absent when that pair has no row. */
export interface ContinuityStates {
  statusOf(podId: string, nodeId: NodeId): string | undefined;
  /** Every continuity row of these pods, its times as the text the row holds (workspaces-pocg.15.2); none when no pod is given. */
  ofPods(podIds: readonly string[]): ContinuityState[];
  /** TRANSITIONAL: the same-connection question SnapshotCapture asks of every store it captures from (workspaces-pocg.15.2 N1). */
  sharesConnectionWith(handle: unknown): boolean;
}
