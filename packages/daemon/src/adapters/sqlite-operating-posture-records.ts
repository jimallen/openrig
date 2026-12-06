import type Database from "better-sqlite3";
import type { OperatingPostureRecords } from "../domain/rig-mode/operating-posture.js";

export class SqliteOperatingPostureRecords implements OperatingPostureRecords {
  constructor(private readonly db: Database.Database) {}

  findRigIdsByIdOrName(value: string): string[] {
    const rows = this.db.prepare("SELECT id FROM rigs WHERE id = ? OR name = ?").all(value, value) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  getNodeCwd(nodeId: string): string | null {
    const seat = this.db.prepare("SELECT cwd FROM nodes WHERE id = ?").get(nodeId) as { cwd: string | null } | undefined;
    return seat?.cwd ?? null;
  }

  getRigName(rigId: string): string | null {
    const rig = this.db.prepare("SELECT name FROM rigs WHERE id = ?").get(rigId) as { name: string } | undefined;
    return rig?.name ?? null;
  }
}
