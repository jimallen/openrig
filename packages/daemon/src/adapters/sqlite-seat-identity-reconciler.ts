import type Database from "better-sqlite3";
import { registeredPaneSql } from "./sqlite-binding-pane.js";
import type { NodeId } from "../domain/node-id.js";
import type { SessionName } from "../domain/session-name.js";
import { claudeResumeRotation } from "../domain/session-registry.js";
import type { RunningSeat, SeatIdentityRunningSeats } from "../domain/seat-identity-reconciler.js";

interface SqlRunningSeatRow {
  node_id: NodeId;
  rig_id: string;
  logical_id: string;
  runtime: string | null;
  session_name: SessionName;
  tmux_pane: string | null;
  resume_token: string | null;
  resume_provenance: string | null;
  resume_rotated_from: string | null;
  resume_rotated_process: string | null;
  resume_launch_process: string | null;
}

export class SqliteSeatIdentityRunningSeats implements SeatIdentityRunningSeats {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }

  listRunningSeats(): RunningSeat[] {
    const rows = this.db.prepare(`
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
    `).all() as SqlRunningSeatRow[];
    return rows.map((row) => ({
      nodeId: row.node_id,
      rigId: row.rig_id,
      logicalId: row.logical_id,
      runtime: row.runtime,
      sessionName: row.session_name,
      tmuxPane: row.tmux_pane,
      resumeToken: row.resume_token,
      resumeRotation: claudeResumeRotation(row),
    }));
  }
}
