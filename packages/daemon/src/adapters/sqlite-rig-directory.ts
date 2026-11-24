// The SQLite adapter of RigDirectory (workspaces-pocg.9 U12d-2). Read-only: the four questions the rig lifecycle service used to answer with SQL
// over its own handle, moved here with the statements unchanged.
import type Database from "better-sqlite3";
import type { PodMember, PodRef, RigDirectory, SeatLifecycleRow, SeatReleaseRow } from "../domain/rig-directory.js";
import type { RigId } from "../domain/rig-id.js";

const SEAT_BY = (column: "id" | "logical_id") => `
      SELECT n.id AS node_id, n.rig_id, n.logical_id, n.pod_id, b.tmux_session,
        s.id AS latest_session_id,
        s.session_name AS latest_session_name,
        s.status AS latest_session_status,
        s.origin AS latest_session_origin
      FROM nodes n
      LEFT JOIN bindings b ON b.node_id = n.id
      LEFT JOIN sessions s ON s.id = (
        SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.created_at DESC, s2.id DESC LIMIT 1
      )
      WHERE n.rig_id = ? AND n.${column} = ?
      LIMIT 1
    `;

export class SqliteRigDirectory implements RigDirectory {
  constructor(private readonly db: Database.Database) {}

  resolveSeat(rigId: RigId, ref: string): SeatLifecycleRow | null {
    const exactId = this.db.prepare(SEAT_BY("id")).get(rigId, ref) as SeatLifecycleRow | undefined;
    if (exactId) return exactId;
    return (this.db.prepare(SEAT_BY("logical_id")).get(rigId, ref) as SeatLifecycleRow | undefined) ?? null;
  }

  resolvePod(rigId: RigId, ref: string): PodRef | null {
    const exactId = this.db.prepare(`
      SELECT id, namespace
      FROM pods
      WHERE rig_id = ? AND id = ?
      LIMIT 1
    `).get(rigId, ref) as PodRef | undefined;
    if (exactId) return exactId;
    const byNamespace = this.db.prepare(`
      SELECT id, namespace
      FROM pods
      WHERE rig_id = ? AND namespace = ?
      LIMIT 1
    `).get(rigId, ref) as PodRef | undefined;
    return byNamespace ?? null;
  }

  podMembers(rigId: RigId, podId: string): PodMember[] {
    return this.db.prepare(`
      SELECT n.id, n.logical_id,
        (SELECT s.session_name FROM sessions s WHERE s.node_id = n.id ORDER BY s.created_at DESC, s.id DESC LIMIT 1) AS latest_session_name,
        (SELECT s.id FROM sessions s WHERE s.node_id = n.id ORDER BY s.created_at DESC, s.id DESC LIMIT 1) AS latest_session_id
      FROM nodes n
      WHERE n.rig_id = ? AND n.pod_id = ?
      ORDER BY n.logical_id
    `).all(rigId, podId) as PodMember[];
  }

  releaseRows(rigId: RigId): SeatReleaseRow[] {
    return this.db.prepare(`
      SELECT
        n.id AS node_id,
        n.logical_id,
        s.id AS session_id,
        s.session_name,
        s.origin AS session_origin
      FROM nodes n
      LEFT JOIN sessions s ON s.id = (
        SELECT s2.id
        FROM sessions s2
        WHERE s2.node_id = n.id
        ORDER BY s2.created_at DESC, s2.id DESC
        LIMIT 1
      )
      WHERE n.rig_id = ?
      ORDER BY n.logical_id
    `).all(rigId) as SeatReleaseRow[];
  }
}
