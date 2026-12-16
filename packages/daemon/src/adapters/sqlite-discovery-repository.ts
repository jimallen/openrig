import type Database from "better-sqlite3";
import { ulid } from "ulid";
import type { DiscoveredSession, DiscoveryStatus, RuntimeHint, Confidence } from "../domain/discovery-types.js";
import { storedTimeOf } from "../domain/time-values.js";
import type { DiscoveryRepository, UpsertData } from "../domain/discovery-repository.js";
import type { SessionName } from "../domain/session-name.js";
import type { NodeId } from "../domain/node-id.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";
import { safeSqliteInteger } from "./sqlite-safe-integer.js";

// workspaces-pocg.9 U5: the SQLite side of the DiscoveryRepository port (domain/discovery-repository.ts), the discovered_sessions table.

interface DiscoveredSessionRow {
  id: string;
  tmux_session: SessionName;
  tmux_window: string | null;
  tmux_pane: string | null;
  pid: number | null;
  cwd: string | null;
  active_command: string | null;
  runtime_hint: string;
  confidence: string;
  evidence_json: string | null;
  config_json: string | null;
  status: string;
  claimed_node_id: NodeId | null;
  first_seen_at: string;
  last_seen_at: string;
}

export class SqliteDiscoveryRepository implements DiscoveryRepository {
  private readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
  }

  /** Upsert: preserve id + first_seen_at on rescan, update mutable fields. OF-154: a claim whose node was deleted
   *  (claimed_node_id set NULL by the foreign key, migration 013) holds nothing, so a rescan makes the record active again. */
  upsertDiscoveredSession(data: UpsertData): DiscoveredSession {
    const pid = data.pid === null || data.pid === undefined ? null : safeSqliteInteger(data.pid, "discovered_sessions.pid");
    const existing = this.db.prepare(
      "SELECT id, first_seen_at FROM discovered_sessions WHERE tmux_session = ? AND tmux_pane = ?"
    ).get(data.tmuxSession, data.tmuxPane) as { id: string; first_seen_at: string } | undefined;

    if (existing) {
      this.db.prepare(
        `UPDATE discovered_sessions SET
          tmux_window = ?, pid = ?, cwd = ?, active_command = ?,
          runtime_hint = ?, confidence = ?, evidence_json = ?, config_json = ?,
          last_seen_at = datetime('now'),
          status = CASE WHEN status = 'claimed' AND claimed_node_id IS NOT NULL THEN 'claimed' ELSE 'active' END
        WHERE id = ?`
      ).run(
        data.tmuxWindow ?? null, pid, data.cwd ?? null, data.activeCommand ?? null,
        data.runtimeHint, data.confidence, data.evidenceJson ?? null, data.configJson ?? null,
        existing.id,
      );
      const updated = this.getDiscoveredSession(existing.id);
      if (!updated) throw new Error(`Discovered session missing after update: ${existing.id}`);
      return updated;
    }

    const id = ulid();
    this.db.prepare(
      `INSERT INTO discovered_sessions (id, tmux_session, tmux_window, tmux_pane, pid, cwd, active_command, runtime_hint, confidence, evidence_json, config_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id, data.tmuxSession, data.tmuxWindow ?? null, data.tmuxPane,
      pid, data.cwd ?? null, data.activeCommand ?? null,
      data.runtimeHint, data.confidence, data.evidenceJson ?? null, data.configJson ?? null,
    );
    const created = this.getDiscoveredSession(id);
    if (!created) throw new Error(`Discovered session missing after insert: ${id}`);
    return created;
  }

  markVanished(ids: string[]): void {
    if (ids.length === 0) return;
    const placeholders = ids.map(() => "?").join(",");
    this.db.prepare(
      `UPDATE discovered_sessions SET status = 'vanished', last_seen_at = datetime('now') WHERE id IN (${placeholders}) AND status = 'active'`
    ).run(...ids);
  }

  markClaimed(id: string, nodeId: string): void {
    this.db.prepare(
      "UPDATE discovered_sessions SET status = 'claimed', claimed_node_id = ? WHERE id = ?"
    ).run(nodeId, id);
  }

  releaseClaimByNodeId(nodeId: string): void {
    this.db.prepare(
      "UPDATE discovered_sessions SET status = 'active', claimed_node_id = NULL, last_seen_at = datetime('now') WHERE claimed_node_id = ?"
    ).run(nodeId);
  }

  /** OF-144: release only the discovery record of one tmux session the node claimed (an older adopted row's). */
  releaseClaimByNodeAndSession(nodeId: string, tmuxSession: string): void {
    this.db.prepare(
      "UPDATE discovered_sessions SET status = 'active', claimed_node_id = NULL, last_seen_at = datetime('now') WHERE claimed_node_id = ? AND tmux_session = ?"
    ).run(nodeId, tmuxSession);
  }

  listDiscovered(status?: DiscoveryStatus): DiscoveredSession[] {
    const rows = status
      ? this.db.prepare("SELECT * FROM discovered_sessions WHERE status = ? ORDER BY last_seen_at DESC").all(status) as DiscoveredSessionRow[]
      : this.db.prepare("SELECT * FROM discovered_sessions ORDER BY last_seen_at DESC").all() as DiscoveredSessionRow[];
    return rows.map((r) => this.rowToSession(r));
  }

  getDiscoveredSession(id: string): DiscoveredSession | null {
    const row = this.db.prepare("SELECT * FROM discovered_sessions WHERE id = ?").get(id) as DiscoveredSessionRow | undefined;
    return row ? this.rowToSession(row) : null;
  }

  /** Get IDs of all active discovered sessions */
  getActiveIds(): string[] {
    const rows = this.db.prepare("SELECT id FROM discovered_sessions WHERE status = 'active'").all() as { id: string }[];
    return rows.map((r) => r.id);
  }

  /** Get active session by tmux identity */
  getByTmuxIdentity(tmuxSession: string, tmuxPane: string): DiscoveredSession | null {
    const row = this.db.prepare(
      "SELECT * FROM discovered_sessions WHERE tmux_session = ? AND tmux_pane = ? AND status != 'vanished'"
    ).get(tmuxSession, tmuxPane) as DiscoveredSessionRow | undefined;
    return row ? this.rowToSession(row) : null;
  }

  private rowToSession(row: DiscoveredSessionRow): DiscoveredSession {
    return {
      id: row.id,
      tmuxSession: row.tmux_session,
      tmuxWindow: row.tmux_window,
      tmuxPane: row.tmux_pane,
      pid: row.pid === null ? null : safeSqliteInteger(row.pid, "discovered_sessions.pid"),
      cwd: row.cwd,
      activeCommand: row.active_command,
      runtimeHint: row.runtime_hint as RuntimeHint,
      confidence: row.confidence as Confidence,
      evidenceJson: row.evidence_json,
      configJson: row.config_json,
      status: row.status as DiscoveryStatus,
      claimedNodeId: row.claimed_node_id,
      firstSeenAt: storedTimeOf(row.first_seen_at),
      lastSeenAt: storedTimeOf(row.last_seen_at),
    };
  }
}
