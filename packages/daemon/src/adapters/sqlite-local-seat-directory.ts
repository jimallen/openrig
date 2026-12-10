// workspaces-pocg.8 F4: the SQLite side of the LocalSeatDirectory port (domain/seat-destination.ts): the rigs the daemon knows by name, and
// the nodes and sessions of each. The statements moved here from the composition root (startup.ts); the member match that one of
// them did in SQL (a CASE over logical_id) is the domain's seatMemberOf now.
import type Database from "better-sqlite3";
import type { LocalSeatDirectory } from "../domain/seat-destination.js";
import type { RigRepository } from "../domain/rig-repository.js";
import type { SessionName } from "../domain/session-name.js";

export class SqliteLocalSeatDirectory implements LocalSeatDirectory {
  private readonly db: Database.Database;
  private readonly rigRepo: RigRepository;
  constructor(db: Database.Database, rigRepo: RigRepository) {
    this.db = db;
    this.rigRepo = rigRepo;
  }

  unarchivedRigsNamed(rigName: string): ReadonlyArray<{ readonly id: string }> {
    return this.rigRepo.findUnarchivedRigsByName(rigName);
  }

  hasSessionNamed(rigId: string, sessionName: SessionName): boolean {
    return !!this.db.prepare(`SELECT 1 FROM sessions s JOIN nodes n ON n.id = s.node_id
        WHERE n.rig_id = ? AND s.session_name = ? LIMIT 1`).get(rigId, sessionName);
  }

  logicalIds(rigId: string): readonly string[] {
    return (this.db.prepare(`SELECT logical_id FROM nodes WHERE rig_id = ?`).all(rigId) as Array<{ logical_id: string }>).map((row) => row.logical_id);
  }

  seatNames(rigId: string): ReadonlyArray<{ readonly logicalId: string; readonly latestSessionName: SessionName | null }> {
    const rows = this.db.prepare(`SELECT n.logical_id, s.session_name
      FROM nodes n LEFT JOIN sessions s ON s.id =
        (SELECT id FROM sessions WHERE node_id = n.id ORDER BY id DESC LIMIT 1)
      WHERE n.rig_id = ?`).all(rigId) as Array<{ logical_id: string; session_name: SessionName | null }>;
    return rows.map((row) => ({ logicalId: row.logical_id, latestSessionName: row.session_name }));
  }
}
