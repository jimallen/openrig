import type { LogicalId } from "./logical-id.js";
import type { NodeId } from "./node-id.js";
import type { RigId } from "./rig-id.js";
import type { NodeStartupSnapshot, Snapshot, SnapshotData, SnapshotRepository } from "./snapshot-repository.js";
import type { PersistedEvent } from "./types.js";

/** Stored facts and the atomic write needed by snapshot capture. */
export interface SnapshotCaptureStore {
  sharesConnectionWith(handle: unknown): boolean;
  isConnectionSharedBy(other: { sharesConnectionWith(handle: unknown): boolean }): boolean;
  nodeStartupSnapshot(nodeId: NodeId): NodeStartupSnapshot | null;
  logicalIdOf(nodeId: NodeId): LogicalId | undefined;
  /** Atomically persist the snapshot row and its `snapshot.created` event in one storage transaction. */
  persistSnapshotAndEvent(snapshots: Pick<SnapshotRepository, "createSnapshot">,
    rigId: RigId, kind: string, data: SnapshotData): { snapshot: Snapshot; persistedEvent: PersistedEvent };
}
