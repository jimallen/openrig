import type Database from "better-sqlite3";
import { SnapshotCapture } from "../domain/snapshot-capture.js";
import type { ComposedRigRepository } from "./compose-rig-repository.js";
import { SqliteSnapshotCaptureStore } from "./sqlite-snapshot-capture-store.js";
import { sqliteConnectionForEventLog } from "./sqlite-rig-event-log.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";

/** SQLite composition for capture; domain capture itself never holds the handle. */
export class SqliteSnapshotCapture extends SnapshotCapture {
  constructor(deps: Omit<ConstructorParameters<typeof SnapshotCapture>[0], "store" | "rigRepo"> & { db: Database.Database; composedRigRepo: ComposedRigRepository }) {
    const { db, composedRigRepo, ...rest } = deps;
    const store = new SqliteSnapshotCaptureStore(db);
    const storeConn = sqliteConnectionOf(store);
    if (!storeConn.isConnectionSharedBy(composedRigRepo.connection)) {
      throw new Error("SnapshotCapture: rigRepo must share the same db handle");
    }
    if (!storeConn.isConnectionSharedBy(sqliteConnectionOf(rest.sessionRegistry.sessionRecords))) {
      throw new Error("SnapshotCapture: sessionRegistry must share the same db handle");
    }
    if (!storeConn.isConnectionSharedBy(sqliteConnectionForEventLog(rest.eventBus.eventLog))) {
      throw new Error("SnapshotCapture: eventBus must share the same db handle");
    }
    if (!storeConn.isConnectionSharedBy(sqliteConnectionOf(rest.snapshotRepo))) {
      throw new Error("SnapshotCapture: snapshotRepo must share the same db handle");
    }
    if (!storeConn.isConnectionSharedBy(sqliteConnectionOf(rest.checkpointStore))) {
      throw new Error("SnapshotCapture: checkpointStore must share the same db handle");
    }
    if (!storeConn.isConnectionSharedBy(sqliteConnectionOf(rest.continuityStates))) {
      throw new Error("SnapshotCapture: continuityStates must share the same db handle");
    }
    if (!storeConn.isConnectionSharedBy(sqliteConnectionOf(rest.podRepo))) {
      throw new Error("SnapshotCapture: podRepo must share the same db handle");
    }
    super({ ...rest, rigRepo: composedRigRepo.repository, store });
  }
}
