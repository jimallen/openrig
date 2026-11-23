import type { Checkpoint } from "./types.js";
import type { NodeId } from "./node-id.js";
import type { RigId } from "./rig-id.js";

/** What a seat's checkpoint is made from. */
export interface CreateCheckpointData {
  summary: string;
  currentTask?: string | null;
  nextStep?: string | null;
  blockedOn?: string | null;
  keyArtifacts?: string[];
  confidence?: string | null;
  podId?: string | null;
  continuitySource?: string | null;
  continuityArtifactsJson?: string | null;
}

/**
 * The record of each seat's checkpoints, as the domain asks of it (workspaces-pocg.9 U4a: the port, in the domain's words; the SQLite side is
 * adapters/sqlite-checkpoint-store.ts). A checkpoint whose saved key-artifact list is not a JSON list of strings reads with the flag
 * `keyArtifactsUnreadable` and an empty list, never a quiet empty value.
 */
export interface CheckpointStore {
  /**
   * TRANSITIONAL (U12d deletes it with the guards that call it): true when this store writes through the given storage handle. SnapshotCapture and
   * RestoreOrchestrator still open their own transaction around calls to the store, which is atomic only on one connection, so their constructors and
   * createApp refuse a store for which this is false.
   */
  sharesConnectionWith(handle: unknown): boolean;
  /** Record a checkpoint for a seat and return it as stored. */
  createCheckpoint(nodeId: NodeId, data: CreateCheckpointData): Checkpoint;
  /** The seat's newest checkpoint, or null when it has none. */
  getLatestCheckpoint(nodeId: NodeId): Checkpoint | null;
  /** Every checkpoint of the seat, oldest first. */
  getCheckpointsForNode(nodeId: NodeId): Checkpoint[];
  /** The newest checkpoint of every seat of the rig (null for a seat with none), keyed by node id. */
  getCheckpointsForRig(rigId: RigId): Record<string, Checkpoint | null>;
}
