import type Database from "better-sqlite3";
import type { SessionReconcilerNodeRow, SessionReconcilerStorage } from "../domain/session-reconciler.js";

export class SqliteSessionReconcilerStorage implements SessionReconcilerStorage {
  constructor(private readonly db: Database.Database) {}

  getNodeSummary(nodeId: string): SessionReconcilerNodeRow | undefined {
    return this.db
      .prepare("SELECT id, rig_id, logical_id, runtime, cwd FROM nodes WHERE id = ?")
      .get(nodeId) as SessionReconcilerNodeRow | undefined;
  }

  runInTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  sharesConnectionWith(handle: unknown): boolean {
    return handle === this.db;
  }

  isConnectionSharedBy(collaborator: { sharesConnectionWith(handle: unknown): boolean }): boolean {
    return collaborator.sharesConnectionWith(this.db);
  }
}
