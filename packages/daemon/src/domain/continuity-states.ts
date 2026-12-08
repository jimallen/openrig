import type { NodeId } from "./node-id.js";
import type { TimeText } from "./time-values.js";

export interface ContinuityState {
  podId: string;
  nodeId: NodeId;
  status: "healthy" | "degraded" | "restoring";
  artifactsJson: string | null;
  /** The continuity row's text, as a snapshot copies it into its own store (workspaces-pocg.15.2). */
  lastSyncAt: TimeText | null;
  updatedAt: TimeText;
}

/** A seat's continuity status within its pod; absent when that pair has no row. */
export interface ContinuityStates {
  statusOf(podId: string, nodeId: NodeId): string | undefined;
  /** Every continuity row of these pods, its times as the text the row holds (workspaces-pocg.15.2); none when no pod is given. */
  ofPods(podIds: readonly string[]): ContinuityState[];
}
