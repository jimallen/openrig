import type Database from "better-sqlite3";
import type { ClassifierOccupants } from "../domain/classification-ports.js";
import type { ClassifierOccupant } from "../domain/classification-sources.js";

// workspaces-pocg.9 U5: the SQLite side of the ClassifierOccupants question port. Same real running-session/tenure sources as startup liveness;
// no daemon pseudo-session. These reads cross nodes, bindings, sessions and occupant_tenures, which the topology units (U12) will own.

export class SqliteClassifierOccupants implements ClassifierOccupants {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }

  candidatesFor(session: string): ClassifierOccupant[] {
    return this.db.prepare(`SELECT DISTINCT n.id AS nodeId, n.rig_id AS rigId, b.tmux_session AS session,
    o.generation_uuid AS generation FROM nodes n JOIN bindings b ON b.node_id=n.id
    JOIN sessions s ON s.node_id=n.id AND s.session_name=b.tmux_session AND s.status='running'
      AND s.id=(SELECT id FROM sessions WHERE node_id=n.id ORDER BY id DESC LIMIT 1)
    JOIN occupant_tenures o ON o.node_id=n.id
      AND o.generation_ordinal=(SELECT MAX(generation_ordinal) FROM occupant_tenures WHERE node_id=n.id)
    WHERE b.tmux_session=? LIMIT 2`).all(session) as ClassifierOccupant[];
  }

  rosterSessions(rigId: string, limit: number): string[] {
    const rows = this.db
      .prepare(`SELECT DISTINCT b.tmux_session AS session FROM bindings b JOIN nodes n ON n.id=b.node_id WHERE n.rig_id=? ORDER BY session LIMIT ?`)
      .all(rigId, limit) as { session: string }[];
    return rows.map((row) => row.session);
  }
}
