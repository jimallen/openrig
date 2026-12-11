import type Database from "better-sqlite3";
import type { LogicalId } from "../domain/logical-id.js";
import type { NodeId } from "../domain/node-id.js";
import type { RigId } from "../domain/rig-id.js";
import type { SnapshotCaptureStore } from "../domain/snapshot-capture-store.js";
import type { NodeStartupSnapshot, SnapshotData, SnapshotRepository } from "../domain/snapshot-repository.js";
import { appendEventInTransaction } from "./sqlite-rig-event-log.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";

interface NodeStartupContextRow {
  projection_entries_json: string;
  resolved_files_json: string;
  startup_actions_json: string;
  runtime: string;
}

/** Owns SQLite snapshot facts and the shared transaction, never the capture policy. */
export class SqliteSnapshotCaptureStore implements SnapshotCaptureStore {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
  }
  nodeStartupSnapshot(nodeId: NodeId): NodeStartupSnapshot | null {
    const ctx = this.db.prepare<[NodeId], NodeStartupContextRow>("SELECT * FROM node_startup_context WHERE node_id = ?").get(nodeId);
    return ctx ? {
      projectionEntries: JSON.parse(ctx.projection_entries_json) as NodeStartupSnapshot["projectionEntries"], resolvedStartupFiles: JSON.parse(ctx.resolved_files_json) as NodeStartupSnapshot["resolvedStartupFiles"],
      startupActions: JSON.parse(ctx.startup_actions_json) as NodeStartupSnapshot["startupActions"], runtime: ctx.runtime,
    } : null;
  }
  logicalIdOf(nodeId: NodeId): LogicalId | undefined {
    return this.db.prepare<[NodeId], { logical_id: LogicalId }>("SELECT logical_id FROM nodes WHERE id = ?").get(nodeId)?.logical_id;
  }
  persistSnapshotAndEvent(snapshots: Pick<SnapshotRepository, "createSnapshot">,
    rigId: RigId, kind: string, data: SnapshotData): ReturnType<SnapshotCaptureStore["persistSnapshotAndEvent"]> {
    return this.db.transaction(() => {
      const snapshot = snapshots.createSnapshot(rigId, kind, data);
      const persistedEvent = appendEventInTransaction(this.db, { type: "snapshot.created", rigId, snapshotId: snapshot.id, kind });
      return { snapshot, persistedEvent };
    })();
  }
}
