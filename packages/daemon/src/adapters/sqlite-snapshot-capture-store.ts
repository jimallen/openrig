import type Database from "better-sqlite3";
import type { EventBus } from "../domain/event-bus.js";
import type { LogicalId } from "../domain/logical-id.js";
import type { NodeId } from "../domain/node-id.js";
import type { RigId } from "../domain/rig-id.js";
import type { SnapshotCaptureStore } from "../domain/snapshot-capture-store.js";
import type { NodeStartupSnapshot, SnapshotData, SnapshotRepository } from "../domain/snapshot-repository.js";

/** Owns SQLite snapshot facts and the shared transaction, never the capture policy. */
export class SqliteSnapshotCaptureStore implements SnapshotCaptureStore {
  constructor(private readonly db: Database.Database) {}
  sharesConnectionWith(handle: unknown): boolean { return this.db === handle; }
  isConnectionSharedBy(other: { sharesConnectionWith(handle: unknown): boolean }): boolean { return other.sharesConnectionWith(this.db); }
  nodeStartupSnapshot(nodeId: NodeId) {
    const ctx = this.db.prepare("SELECT * FROM node_startup_context WHERE node_id = ?")
      .get(nodeId) as { projection_entries_json: string; resolved_files_json: string; startup_actions_json: string; runtime: string } | undefined;
    return ctx ? {
      projectionEntries: JSON.parse(ctx.projection_entries_json) as NodeStartupSnapshot["projectionEntries"], resolvedStartupFiles: JSON.parse(ctx.resolved_files_json) as NodeStartupSnapshot["resolvedStartupFiles"],
      startupActions: JSON.parse(ctx.startup_actions_json) as NodeStartupSnapshot["startupActions"], runtime: ctx.runtime,
    } : null;
  }
  logicalIdOf(nodeId: NodeId): LogicalId | undefined {
    return (this.db.prepare("SELECT logical_id FROM nodes WHERE id = ?").get(nodeId) as { logical_id: LogicalId } | undefined)?.logical_id;
  }
  persistSnapshotAndEvent(snapshots: Pick<SnapshotRepository, "createSnapshot">, events: Pick<EventBus, "persistWithinTransaction">,
    rigId: RigId, kind: string, data: SnapshotData) {
    return this.db.transaction(() => {
      const snapshot = snapshots.createSnapshot(rigId, kind, data);
      const persistedEvent = events.persistWithinTransaction({ type: "snapshot.created", rigId, snapshotId: snapshot.id, kind });
      return { snapshot, persistedEvent };
    })();
  }
}
