import type Database from "better-sqlite3";
import { SnapshotCapture } from "../domain/snapshot-capture.js";
import { SqliteSnapshotCaptureStore } from "./sqlite-snapshot-capture-store.js";

/** SQLite composition for capture; domain capture itself never holds the handle. */
export class SqliteSnapshotCapture extends SnapshotCapture {
  constructor(deps: Omit<ConstructorParameters<typeof SnapshotCapture>[0], "store"> & { db: Database.Database }) {
    const { db, ...rest } = deps;
    super({ ...rest, store: new SqliteSnapshotCaptureStore(db) });
  }
}
