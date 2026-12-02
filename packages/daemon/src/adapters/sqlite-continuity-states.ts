import type Database from "better-sqlite3";
import type { ContinuityStates } from "../domain/continuity-states.js";
import type { NodeId } from "../domain/node-id.js";
import type { RigId } from "../domain/rig-id.js";
import { timeTextOf } from "../domain/time-values.js";
import type { ContinuityState } from "../domain/types.js";

interface ContinuityStateRow { pod_id: string; node_id: NodeId; status: string; artifacts_json: string | null; last_sync_at: string | null; updated_at: string }

export class SqliteContinuityStates implements ContinuityStates {
  constructor(private readonly db: Database.Database) {}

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

  /** Every continuity row of a rig's pods (moved from PodRepository, workspaces-pocg.15.2). */
  getContinuityStatesForRig(rigId: RigId): ContinuityState[] {
    const podIds = this.db.prepare("SELECT id FROM pods WHERE rig_id = ?").all(rigId) as { id: string }[];
    return this.ofPods(podIds.map((p) => p.id));
  }

  /** Records a seat's continuity status in its pod, stamped by SQLite (moved from PodRepository, workspaces-pocg.15.2). */
  updateContinuityState(podId: string, nodeId: NodeId, status: "healthy" | "degraded" | "restoring", artifactsJson?: string): void {
    this.db.prepare(
      `INSERT INTO continuity_state (pod_id, node_id, status, artifacts_json, updated_at)
       VALUES (?, ?, ?, ?, datetime('now'))
       ON CONFLICT(pod_id, node_id) DO UPDATE SET status = ?, artifacts_json = ?, updated_at = datetime('now')`
    ).run(podId, nodeId, status, artifactsJson ?? null, status, artifactsJson ?? null);
  }
}
