import type Database from "better-sqlite3";
import { isRunningSessionStatus, runningSeatIfLive, selectLiveSessionMatches, selectNewestSessionMatch, selectSessionBinding, sessionNameRigIds, type SessionNameCandidate, type SessionNameLookup, type SessionNameRigFact, type RunningSessionSeat } from "../domain/session-name-lookup.js";
import type { NodeId } from "../domain/node-id.js";
import { rigId } from "../domain/rig-id.js";
import type { SessionName } from "../domain/session-name.js";

interface MatchRow { id: string; node_id: NodeId; session_name: SessionName; rig_id: string }
const candidate = (row: MatchRow): SessionNameCandidate => ({ id: row.id, nodeId: row.node_id, sessionName: row.session_name, rigId: row.rig_id === "" ? "" : rigId(row.rig_id) });

/** SQLite facts for the session-name rules. Reads use the supplied connection, including its caller's transaction. */
export class SqliteSessionNameLookup implements SessionNameLookup {
  constructor(private readonly db: Database.Database) {}
  sharesConnectionWith(handle: unknown): boolean { return handle === this.db; }

  private hasArchive(): boolean {
    return (this.db.prepare("PRAGMA table_info(rigs)").all() as Array<{ name: string }>).some((column) => column.name === "archived_at");
  }

  private hasTopology(): boolean {
    const tables = new Set((this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('rigs', 'nodes')").all() as Array<{ name: string }>).map((row) => row.name));
    return tables.has("rigs") && tables.has("nodes");
  }

  matches(name: string): SessionNameCandidate[] {
    const hasArchive = this.hasArchive();
    const read = (condition: string | null): SessionNameCandidate[] => (this.db.prepare(`
      SELECT s.id AS id, s.node_id AS node_id, s.session_name AS session_name, n.rig_id AS rig_id
      FROM sessions s
      JOIN nodes n ON n.id = s.node_id
      JOIN rigs r ON r.id = n.rig_id
      WHERE s.session_name = ?${condition ? ` AND ${condition}` : ""}
      ORDER BY s.id DESC
    `).all(name) as MatchRow[]).map(candidate);
    if (!hasArchive) return read(null);
    const live = read("r.archived_at IS NULL");
    return selectLiveSessionMatches(live) ?? read("r.archived_at IS NOT NULL");
  }

  latest(name: string): SessionNameCandidate | null {
    if (this.hasTopology()) return selectNewestSessionMatch(this.matches(name));
    const row = this.db.prepare("SELECT id, node_id, session_name FROM sessions WHERE session_name = ? ORDER BY id DESC LIMIT 1")
      .get(name) as Omit<MatchRow, "rig_id"> | undefined;
    return row ? candidate({ ...row, rig_id: "" }) : null;
  }

  newestRunningSeat(name: string): RunningSessionSeat | null {
    const row = this.db.prepare(`SELECT s.node_id AS nodeId, n.runtime AS runtime FROM sessions s JOIN nodes n ON n.id = s.node_id
      WHERE s.session_name = ? AND s.status = 'running' ORDER BY s.created_at DESC, s.id DESC LIMIT 1`).get(name) as RunningSessionSeat | undefined;
    return row ?? null;
  }

  bindingNode(name: string): NodeId | null {
    const hasArchive = this.hasTopology() && this.hasArchive();
    if (hasArchive) {
      const rows = this.db.prepare(`
        SELECT b.node_id AS node_id, (r.archived_at IS NOT NULL) AS archived
        FROM bindings b JOIN nodes n ON n.id = b.node_id JOIN rigs r ON r.id = n.rig_id
        WHERE b.tmux_session = ? ORDER BY b.id DESC
      `).all(name) as Array<{ node_id: NodeId; archived: number }>;
      return selectSessionBinding(rows.map((row) => ({ nodeId: row.node_id, archived: row.archived === 1 })));
    }
    const row = this.db.prepare("SELECT node_id FROM bindings WHERE tmux_session = ? ORDER BY id DESC LIMIT 1")
      .get(name) as { node_id: NodeId } | undefined;
    return row?.node_id ?? null;
  }

  running(name: string): boolean {
    const latest = this.latest(name);
    if (!latest) return false;
    const row = this.db.prepare("SELECT status FROM sessions WHERE id = ?").get(latest.id) as { status: string } | undefined;
    return isRunningSessionStatus(row?.status);
  }

  runningSeat(name: string): string | null { return runningSeatIfLive(name, this.running(name)); }

  composedSeats(rigName: string, seat: string): Array<{ nodeId: NodeId; archived: boolean }> {
    const hasArchive = this.hasArchive();
    const rows = this.db.prepare(`
      SELECT n.id AS node_id, ${hasArchive ? "(r.archived_at IS NOT NULL)" : "0"} AS archived
      FROM nodes n JOIN rigs r ON r.id = n.rig_id
      WHERE r.name = ? AND REPLACE(n.logical_id, '.', '-') = ?
    `).all(rigName, seat) as Array<{ node_id: NodeId; archived: number }>;
    return rows.map((row) => ({ nodeId: row.node_id, archived: row.archived === 1 }));
  }

  isNodeArchived(node: NodeId): boolean {
    if (!this.hasArchive()) return false;
    const row = this.db.prepare("SELECT r.archived_at AS archived_at FROM nodes n JOIN rigs r ON r.id = n.rig_id WHERE n.id = ?")
      .get(node) as { archived_at: string | null } | undefined;
    return row?.archived_at != null;
  }

  rigFacts(matches: readonly SessionNameCandidate[]): SessionNameRigFact[] {
    const hasArchive = this.hasArchive();
    const rigRow = this.db.prepare(`SELECT name${hasArchive ? ", archived_at" : ""} FROM rigs WHERE id = ?`);
    return sessionNameRigIds(matches).map((rigId) => {
      const row = rigRow.get(rigId) as { name: string; archived_at?: string | null } | undefined;
      return { rigId, name: row?.name ?? null, archived: row?.archived_at != null };
    });
  }
}
