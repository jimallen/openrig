import type Database from "better-sqlite3";
import type { SessionName } from "../domain/session-name.js";
import type { RunningTmuxSeat, RunningTmuxSeatLister } from "../domain/seat-structural-activity-service.js";

interface SqlRunningTmuxSeatRow {
  session_name: SessionName;
  runtime: string | null;
}

export function sqliteRunningTmuxSeats(db: Database.Database): RunningTmuxSeatLister {
  return (): RunningTmuxSeat[] => {
    const rows = db.prepare(`
      SELECT s.session_name as session_name, n.runtime as runtime
      FROM nodes n
      JOIN sessions s ON s.node_id = n.id
        AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
      LEFT JOIN bindings b ON b.node_id = n.id
      WHERE s.status = 'running'
        AND s.session_name IS NOT NULL
        AND COALESCE(b.attachment_type, 'tmux') IN ('tmux', 'hc')
    `).all() as SqlRunningTmuxSeatRow[];
    return rows.map((row) => ({
      sessionName: row.session_name,
      runtime: row.runtime,
    }));
  };
}
