import type Database from "better-sqlite3";
import type { RigId } from "../domain/rig-id.js";
import type { SeatHistory } from "../domain/seat-messaging/seat-history-port.js";
import { canonicalSeatNameSql, composeSeatNameSql } from "./sqlite-seat-name-sql.js";

/** Facts about a seat's prior presence in a particular rig. */
export class SqliteSeatHistoryFacts implements SeatHistory {
  constructor(private readonly db: Database.Database) {}

  rigHadSeat(rigId: RigId, seat: string): boolean {
    try {
      return this.db.prepare(`
        SELECT 1 FROM events removed
         WHERE removed.rig_id = ? AND removed.type = 'node.removed'
           AND EXISTS (
             SELECT 1 FROM events named
              WHERE named.rig_id = removed.rig_id AND named.node_id = removed.node_id
                AND named.type IN ('node.added', 'node.launched', 'session.detached')
                AND (json_extract(named.payload, '$.sessionName') = ?
                     OR ${composeSeatNameSql("json_extract(named.payload, '$.logicalId')", "(SELECT name FROM rigs WHERE id = removed.rig_id)")} = ?
                     OR ${canonicalSeatNameSql("json_extract(named.payload, '$.logicalId')", "(SELECT name FROM rigs WHERE id = removed.rig_id)")} = ?))
         LIMIT 1`).get(rigId, seat, seat, seat) !== undefined;
    } catch (error) {
      if ((error as Error).message.includes("no such table")) return false;
      throw error;
    }
  }

  liveRigsNamedBy(seat: string): Array<{ id: RigId; name: string }> {
    if (!seat.includes("@")) return [];
    const hasArchive = (this.db.prepare("PRAGMA table_info(rigs)").all() as Array<{ name: string }>).some((c) => c.name === "archived_at");
    const archiveClause = hasArchive ? " AND archived_at IS NULL" : "";
    return this.db.prepare(`SELECT id, name FROM rigs WHERE name = ?${archiveClause}`).all(seat.slice(seat.lastIndexOf("@") + 1)) as Array<{ id: RigId; name: string }>;
  }
}
