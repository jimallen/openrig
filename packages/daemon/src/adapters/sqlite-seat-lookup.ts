// workspaces-pocg.9.3 (R1) + workspaces-1kzs3 (F511): the SQLite side of the seat lookup port (domain/seat-lookup.ts).
// Rig resolution delegates to domain/rig-ref.ts via dbRigLookup (exact id first, archived excluded) and running seats are scoped strictly by rig_id.
import type { Database } from "better-sqlite3";
import type { LatestSession, RunningSeat, SeatLookup } from "../domain/seat-lookup.js";
import type { LogicalId } from "../domain/logical-id.js";
import type { NodeId } from "../domain/node-id.js";
import type { RigId } from "../domain/rig-id.js";
import type { RigRefLookup } from "../domain/rig-ref.js";
import type { SessionName } from "../domain/session-name.js";
import { dbRigLookup } from "./sqlite-rig-ref-lookup.js";

export class SqliteSeatLookup implements SeatLookup {
  private readonly db: Database;
  readonly rigRefs: RigRefLookup;
  constructor(db: Database) {
    this.db = db;
    this.rigRefs = dbRigLookup(db);
  }

  latestSessionOfSeat(nodeId: NodeId): LatestSession | undefined {
    const row = this.db.prepare("SELECT id, session_name, status FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1")
      .get(nodeId) as { id: string; session_name: SessionName; status: string } | undefined;
    return row ? { id: row.id, sessionName: row.session_name, status: row.status } : undefined;
  }

  rigNames(): string[] {
    const hasArchived = this.db.prepare("SELECT 1 FROM pragma_table_info('rigs') WHERE name = 'archived_at'").get() !== undefined;
    return (this.db.prepare(
      `SELECT DISTINCT name FROM rigs${hasArchived ? " WHERE archived_at IS NULL" : ""} ORDER BY name`,
    ).all() as { name: string }[]).map((r) => r.name);
  }

  runningSeatsOfRigId(rigId: RigId): RunningSeat[] {
    const hasLogicalId = this.db.prepare("SELECT 1 FROM pragma_table_info('nodes') WHERE name = 'logical_id'").get() !== undefined;
    const rows = this.db.prepare(`
    SELECT n.id AS node_id${hasLogicalId ? ", n.logical_id AS logical_id" : ""}, s.session_name AS session_name
    FROM nodes n
    JOIN sessions s ON s.node_id = n.id
      AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
    WHERE s.status = 'running' AND s.session_name IS NOT NULL AND n.rig_id = ?
  `).all(rigId) as { node_id: NodeId; logical_id?: LogicalId | null; session_name: SessionName }[];
    return rows.map((r) => ({
      nodeId: r.node_id,
      sessionName: r.session_name,
      ...(r.logical_id ? { logicalId: r.logical_id } : {}),
    }));
  }
}
