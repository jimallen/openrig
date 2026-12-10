// The SQLite adapter of Mission Control's destination sources (domain/mission-control/destinations.ts): the topology
// sessions and the queue-named sessions, each guarded by a table-exists probe so a store that has not created the table
// yet answers an empty list. SQL stays here, at the edge. Read-only.

import type Database from "better-sqlite3";
import type { DestinationFacts, MissionControlDestinationSources, TopologySession } from "../domain/mission-control/destinations.js";
import type { LogicalId } from "../domain/logical-id.js";
import type { SessionName } from "../domain/session-name.js";

export class SqliteMissionControlDestinations implements MissionControlDestinationSources {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }

  read(): DestinationFacts {
    return { topology: this.topology(), queueNamed: this.queueNamed() };
  }

  private tableExists(tableName: string): boolean {
    const row = this.db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName) as { present: number } | undefined;
    return Boolean(row);
  }

  private topology(): TopologySession[] {
    if (!(this.tableExists("sessions") && this.tableExists("nodes") && this.tableExists("rigs"))) return [];
    const rows = this.db
      .prepare(
        `
            SELECT
              s.session_name,
              s.status,
              n.logical_id,
              n.runtime,
              r.name AS rig_name
            FROM sessions s
            JOIN nodes n ON n.id = s.node_id
            JOIN rigs r ON r.id = n.rig_id
            WHERE s.session_name IS NOT NULL AND TRIM(s.session_name) != ''
            ORDER BY r.name COLLATE NOCASE, n.logical_id COLLATE NOCASE, s.session_name COLLATE NOCASE
          `,
      )
      .all() as Array<{
        session_name: SessionName;
        status: string | null;
        logical_id: LogicalId | null;
        runtime: string | null;
        rig_name: string | null;
      }>;
    return rows.map((row) => ({
      sessionName: row.session_name,
      status: row.status,
      logicalId: row.logical_id,
      runtime: row.runtime,
      rigName: row.rig_name,
    }));
  }

  private queueNamed(): SessionName[] {
    if (!this.tableExists("queue_items")) return [];
    const rows = this.db
      .prepare(
        `
            SELECT DISTINCT TRIM(session_name) AS session_name
            FROM (
              SELECT source_session AS session_name FROM queue_items
              UNION
              SELECT destination_session AS session_name FROM queue_items
              UNION
              SELECT handed_off_to AS session_name FROM queue_items
              UNION
              SELECT handed_off_from AS session_name FROM queue_items
            )
            WHERE session_name IS NOT NULL AND TRIM(session_name) != ''
            ORDER BY session_name COLLATE NOCASE
          `,
      )
      .all() as Array<{ session_name: SessionName }>;
    return rows.map((row) => row.session_name);
  }
}
