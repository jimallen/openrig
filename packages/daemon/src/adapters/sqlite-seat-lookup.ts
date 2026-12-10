// workspaces-pocg.9.3 (R1): the SQLite side of the seat lookup port (domain/seat-lookup.ts). The four statements are the activity routes' own,
// moved here unchanged (routes/activity.ts held them against a raw database handle).
import type { Database } from "better-sqlite3";
import type { LatestSession, RigNamed, RunningSeat, SeatLookup } from "../domain/seat-lookup.js";
import type { NodeId } from "../domain/node-id.js";
import type { SessionName } from "../domain/session-name.js";

export class SqliteSeatLookup implements SeatLookup {
  private readonly db: Database;
  constructor(db: Database) {
    this.db = db;
  }

  latestSessionOfSeat(nodeId: NodeId): LatestSession | undefined {
    const row = this.db.prepare("SELECT id, session_name, status FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1")
      .get(nodeId) as { id: string; session_name: SessionName; status: string } | undefined;
    return row ? { id: row.id, sessionName: row.session_name, status: row.status } : undefined;
  }

  rigNamed(name: string): RigNamed | undefined {
    return this.db.prepare("SELECT id, name FROM rigs WHERE name = ?").get(name) as RigNamed | undefined;
  }

  rigNames(): string[] {
    return (this.db.prepare("SELECT name FROM rigs ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
  }

  runningSeatsOfRig(rigName: string): RunningSeat[] {
    const rows = this.db.prepare(`
    SELECT n.id AS node_id, s.session_name AS session_name
    FROM nodes n
    JOIN rigs r ON r.id = n.rig_id
    JOIN sessions s ON s.node_id = n.id
      AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
    WHERE s.status = 'running' AND s.session_name IS NOT NULL AND r.name = ?
  `).all(rigName) as Array<{ node_id: NodeId; session_name: SessionName }>;
    return rows.map((r) => ({ nodeId: r.node_id, sessionName: r.session_name }));
  }
}
