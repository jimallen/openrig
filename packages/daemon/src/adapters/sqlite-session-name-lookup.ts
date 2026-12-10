import { timeTextOf } from "../domain/time-values.js";
import { registeredPaneSql } from "./sqlite-binding-pane.js";
import { claudeResumeRotation } from "../domain/session-registry.js";
import type Database from "better-sqlite3";
import { isRunningSessionStatus, runningSeatIfLive, selectLiveSessionMatches, selectNewestSessionMatch, selectSessionBinding, sessionNameRigIds, type SessionNameCandidate, type SessionNameLookup, type SessionNameRigFact, type SessionAbsenceTarget, type SessionDeliveryMeta, type RunningSessionSeat, type WakeSessionFact } from "../domain/session-name-lookup.js";
import type { NodeId } from "../domain/node-id.js";
import { rigId } from "../domain/rig-id.js";
import type { SessionName } from "../domain/session-name.js";
import { resolveStoredSeatName } from "./sqlite-seat-name-resolver.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";

interface SessionDeliveryRow { runtime: string | null; attachment_type: string | null; node_id: NodeId | null; binding_session: string | null; pane: string | null; occupant: string | null; resume_token: string | null; resume_provenance: string | null; resume_rotated_from: string | null; resume_rotated_process: string | null; resume_launch_process: string | null; }
interface MatchRow { id: string; node_id: NodeId; session_name: SessionName; rig_id: string }
const candidate = (row: MatchRow): SessionNameCandidate => ({ id: row.id, nodeId: row.node_id, sessionName: row.session_name, rigId: row.rig_id === "" ? "" : rigId(row.rig_id) });

/** SQLite facts for the session-name rules. Reads use the supplied connection, including its caller's transaction. */
export class SqliteSessionNameLookup implements SessionNameLookup {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
  }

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

  wakeSessionsBySeat(seat: string): WakeSessionFact[] {
    const pick = this.db.prepare(
      `SELECT s.id AS id, s.session_name AS sessionName, s.resume_token AS resumeToken,
              n.runtime AS runtime, s.created_at AS createdAt
         FROM sessions s JOIN nodes n ON s.node_id = n.id
        WHERE s.id = ?`,
    );
    return this.matches(seat)
      .map((match) => pick.get(match.id) as (Omit<WakeSessionFact, "createdAt"> & { createdAt: string }) | undefined)
      .filter((row): row is Omit<WakeSessionFact, "createdAt"> & { createdAt: string } => row !== undefined)
      .map((row) => ({ ...row, createdAt: timeTextOf(row.createdAt) }));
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

  absenceTarget(name: string, node: NodeId): SessionAbsenceTarget | undefined {
    const row = this.db
      .prepare(`
        SELECT s.id AS session_id, n.id AS node_id, n.rig_id AS rig_id, n.logical_id AS logical_id, s.session_name AS session_name, ${registeredPaneSql(this.db)} AS tmux_pane
        FROM nodes n
        JOIN sessions s ON s.node_id = n.id
          AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
        JOIN bindings b ON b.node_id = n.id AND b.tmux_session = s.session_name
        WHERE s.status = 'running'
          AND s.session_name = ?
          AND n.id = ?
        LIMIT 1
      `)
      .get(name, node) as { session_id: string; node_id: NodeId; rig_id: import("../domain/rig-id.js").RigId; logical_id: import("../domain/logical-id.js").LogicalId; session_name: SessionName; tmux_pane: string | null } | undefined;
    return row ? { sessionId: row.session_id, nodeId: row.node_id, rigId: row.rig_id, logicalId: row.logical_id, sessionName: row.session_name, pane: row.tmux_pane } : undefined;
  }

  deliveryMeta(sessionId: string): SessionDeliveryMeta | undefined {
    const row = this.db.prepare(`
      SELECT
        n.runtime AS runtime,
        b.attachment_type AS attachment_type,
        n.id AS node_id,
        b.tmux_session AS binding_session,
        ${registeredPaneSql(this.db)} AS pane,
        s.resume_token AS resume_token,
        s.resume_provenance AS resume_provenance,
        s.resume_rotated_from AS resume_rotated_from,
        s.resume_rotated_process AS resume_rotated_process,
        s.resume_launch_process AS resume_launch_process,
        (SELECT generation_uuid FROM occupant_tenures t WHERE t.node_id = n.id ORDER BY generation_ordinal DESC LIMIT 1) AS occupant
      FROM sessions s
      JOIN nodes n ON s.node_id = n.id
      LEFT JOIN bindings b ON b.node_id = n.id
      WHERE s.id = ?
    `).get(sessionId) as SessionDeliveryRow | undefined;
    return row ? { runtime: row.runtime, attachmentType: row.attachment_type, nodeId: row.node_id, bindingSession: row.binding_session,
      pane: row.pane, occupant: row.occupant, resumeToken: row.resume_token, rotation: claudeResumeRotation(row) } : undefined;
  }

  runningSeatOnNode(name: string, node: NodeId): RunningSessionSeat | null {
    const row = this.db.prepare(`SELECT s.node_id AS nodeId, n.runtime AS runtime FROM sessions s JOIN nodes n ON n.id = s.node_id
      WHERE s.session_name = ? AND s.node_id = ? AND s.status = 'running' ORDER BY s.created_at DESC, s.id DESC LIMIT 1`).get(name, node) as RunningSessionSeat | undefined;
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
    return this.db.transaction(() => {
      const resolved = resolveStoredSeatName(this.db, `${seat}@${rigName}`);
      const nodes = resolved.kind === "none" ? [] : resolved.kind === "unique" ? [resolved.nodeId] : resolved.nodeIds;
      return nodes.map((nodeId) => ({ nodeId, archived: this.isNodeArchived(nodeId) }));
    })();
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
