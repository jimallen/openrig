import type Database from "better-sqlite3";
import { registeredPaneSql } from "./sqlite-binding-pane.js";
import type { RunningSeatRow, SeatIdentityRunningSeats } from "../domain/seat-identity-reconciler.js";

export class SqliteSeatIdentityRunningSeats implements SeatIdentityRunningSeats {
  constructor(private readonly db: Database.Database) {}

  listRunningSeats(): RunningSeatRow[] {
    return this.db.prepare(`
      SELECT n.id as node_id, n.rig_id as rig_id, n.logical_id as logical_id, n.runtime as runtime,
             s.session_name as session_name, ${registeredPaneSql(this.db)} as tmux_pane, s.resume_token as resume_token,
             s.resume_provenance as resume_provenance,
             s.resume_rotated_from as resume_rotated_from,
             s.resume_rotated_process as resume_rotated_process,
             s.resume_launch_process as resume_launch_process
      FROM nodes n
      JOIN sessions s ON s.node_id = n.id
        AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
      LEFT JOIN bindings b ON b.node_id = n.id
      WHERE s.status = 'running'
        AND s.session_name IS NOT NULL
        AND COALESCE(b.attachment_type, 'tmux') IN ('tmux', 'hc')
    `).all() as RunningSeatRow[];
  }
}
