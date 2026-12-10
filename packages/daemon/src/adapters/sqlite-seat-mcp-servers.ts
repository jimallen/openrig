import type Database from "better-sqlite3";
import type { NodeId } from "../domain/node-id.js";
import type { SeatMcpSelection } from "../domain/provider/codex/codex-mcp-servers.js";
import {
  readSeatMcpSelection,
  switchedOnSeatMcpNames,
  writeSeatMcpSelection,
  type SeatMcpStorage,
  type StoredSeatMcpServer,
} from "../domain/seat-mcp-servers.js";

export class SqliteSeatMcpStorage implements SeatMcpStorage {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }

  readColumn(nodeId: NodeId): { present: boolean; value: string | null } {
    try {
      const row = this.db.prepare("SELECT seat_mcp_servers FROM nodes WHERE id = ?").get(nodeId) as { seat_mcp_servers: string | null } | undefined;
      return { present: true, value: row?.seat_mcp_servers ?? null };
    } catch {
      return { present: false, value: null }; // an older database without the column: nothing is switched on
    }
  }

  writeColumn(nodeId: NodeId, value: string | null): boolean {
    return this.db.prepare("UPDATE nodes SET seat_mcp_servers = ? WHERE id = ?").run(value, nodeId).changes > 0;
  }
}

/** What every Codex launch of this seat renders. Unreadable or invalid storage is an error, never "none". */
export function readSeatMcpServers(db: Database.Database, nodeId: NodeId): SeatMcpSelection {
  return readSeatMcpSelection(new SqliteSeatMcpStorage(db), nodeId);
}

/** The names switched on for this seat (for reports); null when the storage cannot be read. */
export function switchedOnNames(db: Database.Database, nodeId: NodeId): string[] | null {
  return switchedOnSeatMcpNames(new SqliteSeatMcpStorage(db), nodeId);
}

/** Write one server's entry (or remove it with null). False when the column is missing or no row matched. */
export function writeSeatMcpServer(db: Database.Database, nodeId: NodeId, name: string, entry: StoredSeatMcpServer | null): boolean {
  return writeSeatMcpSelection(new SqliteSeatMcpStorage(db), nodeId, name, entry);
}
