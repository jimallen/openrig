import type Database from "better-sqlite3";
import type { ContinuityState, ContinuityStates } from "../domain/continuity-states.js";
import type { NodeId } from "../domain/node-id.js";
import { timeTextOf } from "../domain/time-values.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";

interface ContinuityStateRow { pod_id: string; node_id: NodeId; status: string; artifacts_json: string | null; last_sync_at: string | null; updated_at: string }

export class SqliteContinuityStates implements ContinuityStates {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
  }

  statusOf(podId: string, nodeId: NodeId): string | undefined {
    const row = this.db.prepare("SELECT status FROM continuity_state WHERE pod_id = ? AND node_id = ?").get(podId, nodeId) as { status: string } | undefined;
    return row?.status;
  }

  ofPods(podIds: readonly string[]): ContinuityState[] {
    if (podIds.length === 0) return [];
    const rows = this.db.prepare(
      `SELECT * FROM continuity_state WHERE pod_id IN (${podIds.map(() => "?").join(",")})`
    ).all(...podIds) as ContinuityStateRow[];
    return rows.map((r) => ({
      podId: r.pod_id,
      nodeId: r.node_id,
      status: r.status as "healthy" | "degraded" | "restoring",
      artifactsJson: r.artifacts_json,
      lastSyncAt: r.last_sync_at === null ? null : timeTextOf(r.last_sync_at),
      updatedAt: timeTextOf(r.updated_at),
    }));
  }
}
