import type Database from "better-sqlite3";
import type { SessionReconcilerNodeRow, SessionReconcilerStorage } from "../domain/session-reconciler.js";
import type { NodeId } from "../domain/node-id.js";

export class SqliteSessionReconcilerStorage implements SessionReconcilerStorage {
  constructor(private readonly db: Database.Database) {}

  getNodeSummary(nodeId: string): SessionReconcilerNodeRow | undefined {
    return this.db
      .prepare("SELECT id, rig_id, logical_id, runtime, cwd FROM nodes WHERE id = ?")
      .get(nodeId) as SessionReconcilerNodeRow | undefined;
  }

  listRunningSessionIds(nodeId: NodeId): string[] {
    const rows = this.db
      .prepare("SELECT id FROM sessions WHERE node_id = ? AND status = 'running'")
      .all(nodeId) as Array<{ id: string }>;
    return rows.map((row) => row.id);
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
