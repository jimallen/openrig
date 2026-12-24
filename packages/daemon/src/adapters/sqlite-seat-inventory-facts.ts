import { timeTextOf } from "../domain/time-values.js";
// The SQLite adapter of SeatInventoryFacts (workspaces-pocg.9 U12d-3a). Every statement here moved from domain/node-inventory.ts unchanged; what a
// fact MEANS stays in the domain. Read-only: it owns no write, and `inSnapshot` runs the caller's reads in one deferred transaction.
import type Database from "better-sqlite3";
import type { LogicalId } from "../domain/logical-id.js";
import type { NodeId } from "../domain/node-id.js";
import type { RigId } from "../domain/rig-id.js";
import { storedTimeOf } from "../domain/time-values.js";
import type { SessionName } from "../domain/session-name.js";
import { findLatestUsableSnapshot, findLatestUsableSnapshotsForAllRigs } from "./sqlite-rig-repository-records.js";
import type {
  ActivitySamplingSeat, AssignedWorkCounts, SeatInventoryEdge, SeatHistoryEvent, SeatInventoryFact, InventoryScope, SeatRestartResultEvent, SeatRestoreEvent, SeatInventoryFacts, SeatSavedRecord, SeatStartupContext, GenerationIdentity,
} from "../domain/seat/seat-inventory-facts.js";
import type { UsableOccupantSnapshot } from "../domain/snapshot-repository.js";
import { nodeOfSeat, type SqliteSeatReader } from "./sqlite-seat-reader.js";
import { seatId, type SeatId, type SeatIdentity } from "../domain/seat/seat.js";
import { buildOrientedMap } from "../domain/startup-proof.js";
import type { NodeOriented } from "../domain/lifecycle-state-types.js";
import type { Binding } from "../domain/types.js";
import { SqliteRigEventLog } from "./sqlite-rig-event-log.js";
import { safeSqliteInteger } from "./sqlite-safe-integer.js";
import { SEAT_RESTART_FINISHED_EVENT } from "../domain/seat-restart-outcome.js";
import { requireSameConnection } from "./sqlite-connection.js";
import { bindSqliteConnection, sqliteConnectionOf, type SqliteConnectionHandle } from "./sqlite-connection-identity.js";
import { createSqlitePriorNodeFilter, queueItemsHasDestinationNodeColumns } from "./sqlite-queue-destination-node.js";
import { SeatInventoryService, type SeatInventory } from "../domain/node-inventory.js";

/** Adapter-edge SQLite connection identity for a SeatInventory (unwraps SeatInventoryService to its facts port; fails closed on unknown objects). */
export function sqliteConnectionForSeatInventory(inventory: SeatInventory): SqliteConnectionHandle {
  if (inventory instanceof SeatInventoryService) {
    return sqliteConnectionOf(inventory.inventoryFacts);
  }
  return sqliteConnectionOf(inventory);
}

const hasColumn = (db: Database.Database, table: string, column: string): boolean =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as { name?: string }[]).some((row) => row.name === column);

// Database columns stop at this adapter; the inventory consumes seat facts.
interface SqlSeatRow {
  node_id: NodeId;
  rig_id: RigId;
  rig_name: string;
  logical_id: LogicalId;
  pod_id: string | null;
  pod_namespace: string | null;
  role: string | null;
  runtime: string | null;
  model: string | null;
  codex_config_profile: string | null;
  agent_ref: string | null;
  profile: string | null;
  cwd: string | null;
  restore_policy: string | null;
  resolved_spec_name: string | null;
  resolved_spec_version: string | null;
  resolved_spec_hash: string | null;
  occupant_lifecycle: string | null;
  continuity_outcome: string | null;
  handover_result: string | null;
  previous_occupant: string | null;
  handover_at: string | null;
  // Newest session fields (may be null if no session)
  session_id: string | null;
  session_name: SessionName | null;
  session_created_at: string | null;
  session_status: string | null;
  intentionally_stopped: number | null;
  startup_status: string | null;
  resume_type: string | null;
  resume_token: string | null;
  session_code_mode?: number | null;
  node_code_mode?: number | null;
  node_remote_control?: number | null;
  node_claude_config_dir?: string | null;
  /** workspaces-8ul: the Claude config home the latest conversation was launched with (sessions.claude_config_dir). */
  session_claude_config_dir?: string | null;
  startup_completed_at: string | null;
  binding_attachment_type: string | null;
  binding_id: string | null;
  binding_tmux_pane: string | null;
  /** Set when the seat is bound to an hc terminal; null for tmux and external_cli. */
  binding_terminal_address: string | null;
}

function seatFact(row: SqlSeatRow): SeatInventoryFact {
  return {
    nodeId: row.node_id,
    rigId: row.rig_id,
    rigName: row.rig_name,
    logicalId: row.logical_id,
    podId: row.pod_id,
    podNamespace: row.pod_namespace,
    role: row.role,
    runtime: row.runtime,
    model: row.model,
    codexConfigProfile: row.codex_config_profile,
    agentRef: row.agent_ref,
    profile: row.profile,
    cwd: row.cwd,
    restorePolicy: row.restore_policy,
    resolvedSpecName: row.resolved_spec_name,
    resolvedSpecVersion: row.resolved_spec_version,
    resolvedSpecHash: row.resolved_spec_hash,
    occupantLifecycle: row.occupant_lifecycle,
    continuityOutcome: row.continuity_outcome,
    handoverResult: row.handover_result,
    previousOccupant: row.previous_occupant,
    handoverAt: row.handover_at === null ? null : storedTimeOf(row.handover_at),
    sessionId: row.session_id,
    sessionName: row.session_name,
    sessionCreatedAt: row.session_created_at === null ? null : storedTimeOf(row.session_created_at),
    sessionStatus: row.session_status,
    intentionallyStopped: row.intentionally_stopped === 1,
    startupStatus: row.startup_status,
    resumeType: row.resume_type,
    resumeToken: row.resume_token,
    sessionCodeMode: row.session_code_mode === 1,
    nodeCodeMode: row.node_code_mode === 1 ? true : row.node_code_mode === 0 ? false : null,
    nodeRemoteControl: row.node_remote_control === 1,
    nodeClaudeConfigDir: row.node_claude_config_dir ?? null,
    sessionClaudeConfigDir: row.session_claude_config_dir,
    startupCompletedAt: row.startup_completed_at === null ? null : storedTimeOf(row.startup_completed_at),
    bindingAttachmentType: row.binding_attachment_type,
    bindingId: row.binding_id,
    bindingTmuxPane: row.binding_tmux_pane,
    bindingTerminalAddress: row.binding_terminal_address,
  };
}

interface BindingRow {
  id: string;
  attachment_type: string | null;
  tmux_session: Binding["tmuxSession"];
  tmux_window: string | null;
  tmux_pane: string | null;
  terminal_address?: string | null;
  external_session_name: Binding["externalSessionName"];
  updated_at: string;
}

export class SqliteSeatInventoryFacts implements SeatInventoryFacts {
  private readonly db: Database.Database;
  private readonly seats: SqliteSeatReader;
  restoreSpecVersion(node: NodeId): string | null {
    return (this.db.prepare("SELECT resolved_spec_version AS version FROM nodes WHERE id = ?").get(node) as { version: string | null } | undefined)?.version ?? null;
  }

  restoreRig(node: NodeId): RigId | null {
    return (this.db.prepare("SELECT rig_id AS rig FROM nodes WHERE id = ?").get(node) as { rig: RigId } | undefined)?.rig ?? null;
  }

  restoreSeatIdentity(node: NodeId): { runtime: string | null; logicalId: LogicalId } | null {
    return this.db.prepare("SELECT runtime, logical_id AS logicalId FROM nodes WHERE id = ?").get(node) as { runtime: string | null; logicalId: LogicalId } | undefined ?? null;
  }
  /**
   * The seat reader owns the seats' identity observations; this adapter answers them inside its own snapshot (`inSnapshot`), so the reader
   * must read the same connection: one on another would answer from a different moment than the rows it gates (workspaces-apx4, the
   * guard that was SeatInventoryService's, text unchanged).
   */
  constructor(db: Database.Database, seats: SqliteSeatReader) {
    this.db = db;
    this.seats = seats;
    requireSameConnection(db, seats, "SeatInventoryService: the seat reader must read the same database connection as the facts (identity is read inside the facts' one snapshot)");
    bindSqliteConnection(this, db);
  }

  activitySamplingSeats(): ActivitySamplingSeat[] {
    const rows = this.db.prepare(`
      SELECT s.session_name as session_name, n.id as node_id, n.runtime as runtime,
        COALESCE(b.attachment_type, 'tmux') as attachment_type
      FROM nodes n
      JOIN sessions s ON s.node_id = n.id
        AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
      LEFT JOIN bindings b ON b.node_id = n.id
      WHERE s.status = 'running'
        AND s.session_name IS NOT NULL
    `).all() as { session_name: SessionName; node_id: NodeId; runtime: string | null; attachment_type: string }[];
    return rows.map((row) => ({ nodeId: row.node_id, sessionName: row.session_name, runtime: row.runtime, attachmentType: row.attachment_type }));
  }

  identityOfNode(node: NodeId): GenerationIdentity | null { return this.seats.identityOfNode(node); }

  identityOfRig(rig: RigId): ReadonlyMap<LogicalId, SeatIdentity> {
    return this.seats.identityOfRig(rig);
  }

  identityOfAllRigs(): ReadonlyMap<RigId, ReadonlyMap<LogicalId, SeatIdentity>> {
    return this.seats.identityOfAllRigs();
  }

  inSnapshot<T>(read: () => T): T {
    // A read inside an open transaction joins it; better-sqlite3 turns a nested call into a savepoint.
    return this.db.transaction(read)();
  }

  seatRows(scope: InventoryScope): SeatInventoryFact[] {
    if (scope === "all") return this.runSeatRowQuery("", "n.rig_id, n.created_at", []);
    if ("rig" in scope) return this.runSeatRowQuery("WHERE n.rig_id = ?", "n.created_at", [scope.rig]);
    const [test, rigs] = "rigs" in scope ? ["IN", scope.rigs] : ["NOT IN", scope.without];
    return this.runSeatRowQuery(`WHERE n.rig_id ${test} (${rigs.map(() => "?").join(", ")})`, "n.rig_id, n.created_at", rigs);
  }

  private runSeatRowQuery(whereClause: string, orderClause: string, params: readonly string[]): SeatInventoryFact[] {
    const db = this.db;
    // Join nodes with newest session (max ULID = max session.id string comparison) and the rig name
    const codexConfigProfileSelect = hasColumn(db, "nodes", "codex_config_profile") ? "n.codex_config_profile" : "NULL";
    // Fixtures that list their migrations by hand may stop before 121 (hc terminal address). Without the column an hc
    // verdict simply cannot apply (fail-open, as for an absent verdict); production always has it.
    const terminalAddressSelect = hasColumn(db, "bindings", "terminal_address") ? "b.terminal_address" : "NULL";
    // workspaces-o9o.123 & workspaces-vf4pb.1: session and node code_mode declarations; reduced-schema fixtures stop short of them.
    const sessionCodeModeSelect = hasColumn(db, "sessions", "code_mode") ? "s.code_mode" : "NULL";
    const nodeCodeModeSelect = hasColumn(db, "nodes", "code_mode") ? "n.code_mode" : "NULL";
    const nodeRemoteControlSelect = hasColumn(db, "nodes", "remote_control") ? "n.remote_control" : "NULL";
    const nodeClaudeConfigDirSelect = hasColumn(db, "nodes", "claude_config_dir") ? "n.claude_config_dir" : "NULL";
    const sessionClaudeConfigDirSelect = hasColumn(db, "sessions", "claude_config_dir") ? "s.claude_config_dir" : "NULL";
    const stmt = db.prepare(`
    SELECT
      n.id as node_id,
      n.rig_id,
      r.name as rig_name,
      n.logical_id,
      n.pod_id,
      p.namespace as pod_namespace,
      n.role,
      n.runtime,
      n.model,
      ${codexConfigProfileSelect} as codex_config_profile,
      n.agent_ref,
      n.profile,
      n.cwd,
      n.restore_policy,
      n.resolved_spec_name,
      n.resolved_spec_version,
      n.resolved_spec_hash,
      n.occupant_lifecycle,
      n.continuity_outcome,
      n.handover_result,
      n.previous_occupant,
      n.handover_at,
      s.id as session_id,
      s.session_name,
      s.created_at as session_created_at,
      s.status as session_status,
      s.intentionally_stopped,
      s.startup_status,
      s.resume_type,
      s.resume_token,
      ${sessionCodeModeSelect} as session_code_mode,
      ${nodeCodeModeSelect} as node_code_mode,
      ${nodeRemoteControlSelect} as node_remote_control,
      ${nodeClaudeConfigDirSelect} as node_claude_config_dir,
      ${sessionClaudeConfigDirSelect} as session_claude_config_dir,
      s.startup_completed_at,
      b.attachment_type as binding_attachment_type,
      b.id as binding_id,
      b.tmux_pane as binding_tmux_pane,
      ${terminalAddressSelect} as binding_terminal_address
    FROM nodes n
    JOIN rigs r ON r.id = n.rig_id
    LEFT JOIN pods p ON p.id = n.pod_id
    LEFT JOIN sessions s ON s.node_id = n.id
      AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.id DESC LIMIT 1)
    LEFT JOIN bindings b ON b.node_id = n.id
    ${whereClause}
    ORDER BY ${orderClause}
  `);
    return (stmt.all(...params) as SqlSeatRow[]).map(seatFact);
  }

  usableSnapshot(rig: RigId): UsableOccupantSnapshot | null {
    return findLatestUsableSnapshot(this.db, rig);
  }

  usableSnapshots(): Map<string, UsableOccupantSnapshot> {
    return findLatestUsableSnapshotsForAllRigs(this.db);
  }

  /** PL-007: defensive, since migration 038 may not be applied in older fixtures that bypass the canonical migration list. */
  workspaceJson(rig: RigId): string | null {
    try {
      const row = this.db.prepare("SELECT workspace_json FROM rigs WHERE id = ?").get(rig) as { workspace_json: string | null } | undefined;
      const workspaceJson = row?.workspace_json;
      return workspaceJson !== null && workspaceJson !== undefined && workspaceJson.length > 0 ? workspaceJson : null;
    } catch {
      return null;
    }
  }

  workspaceJsonOfAllRigs(): Map<string, string> {
    const out: Map<string, string> = new Map();
    try {
      const rows = this.db.prepare("SELECT id, workspace_json FROM rigs").all() as { id: string; workspace_json: string | null }[];
      for (const row of rows) if (row.workspace_json) out.set(row.id, row.workspace_json);
    } catch { /* column/table absent: empty, as the per-rig read answers null */ }
    return out;
  }

  // One batch for either the selected rig or the fleet. Keep the outcome arm's existing partial indexes; exclude the rig-only index for starts
  // (NULL node_id) so the node/type index can select them, with a scan fallback if it is absent. UNION ALL adds attempt boundaries without a
  // per-node receipt query. Ascending seq: the fold overwrites in order, which preserves the former newest-node, first-wins result.
  restoreEvents(rig?: RigId): SeatRestoreEvent[] {
    const filter = rig ? " AND rig_id = ?" : "";
    const startsFilter = rig ? " AND +rig_id = ?" : "";
    return this.db.prepare(`
    SELECT type, payload, seq, rig_id AS rigId, node_id AS nodeId FROM events
      WHERE type IN ('restore.completed', 'restore.subset_completed', 'restore.outcome_reconciled')${filter}
    UNION ALL
    SELECT type, payload, seq, rig_id AS rigId, node_id AS nodeId FROM events
      WHERE node_id IS NULL AND type = 'restore.started'${startsFilter}
    ORDER BY seq ASC
  `).all(...(rig ? [rig, rig] : [])) as SeatRestoreEvent[];
  }

  // kox5 F1 re-review: one batch per projection, through idx_events_type_created_at; restart results are few (one per restart).
  restartResults(rig?: RigId): SeatRestartResultEvent[] {
    const filter = rig ? " AND rig_id = ?" : "";
    return this.db.prepare(`SELECT node_id AS nodeId, payload, seq FROM events WHERE type = ? AND node_id IS NOT NULL${filter} ORDER BY seq ASC`)
      .all(SEAT_RESTART_FINISHED_EVENT, ...(rig ? [rig] : [])) as SeatRestartResultEvent[];
  }

  orientedSeats(): Map<string, NodeOriented> {
    return buildOrientedMap(new SqliteRigEventLog(this.db));
  }

  latestStartupFailure(rig: RigId, node: NodeId): string | null {
    const row = this.db.prepare(
      "SELECT payload FROM events WHERE rig_id = ? AND node_id = ? AND type = 'node.startup_failed' ORDER BY seq DESC LIMIT 1",
    ).get(rig, node) as { payload: string } | undefined;
    return row?.payload ?? null;
  }

  latestHeldEvent(node: NodeId): { seq: number; payload: string } | null {
    const row = this.db.prepare(
      "SELECT seq, payload FROM events WHERE node_id = ? AND type = 'node.held' ORDER BY seq DESC LIMIT 1",
    ).get(node) as { seq: number; payload: string } | undefined;
    return row ? { ...row, seq: safeSqliteInteger(row.seq, "events.seq") } : null;
  }

  restoreReceiptsAfter(rig: RigId, seq: number): string[] {
    // restore.completed / restore.subset_completed are rig-scoped (no top-level nodeId), so the caller reads the payloads for node containment.
    return (this.db.prepare(
      "SELECT payload FROM events WHERE rig_id = ? AND type IN ('restore.completed', 'restore.subset_completed') AND seq > ? ORDER BY seq DESC",
    ).all(rig, seq) as { payload: string }[]).map((row) => row.payload);
  }

  latestSessionCodeMode(node: NodeId): boolean {
    if (!hasColumn(this.db, "sessions", "code_mode")) return false;
    const row = this.db.prepare("SELECT code_mode AS v FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(node) as { v: number | null } | undefined;
    return row?.v === 1;
  }

  latestSessionClaudeConfigDir(node: NodeId): string | null {
    if (!hasColumn(this.db, "sessions", "claude_config_dir")) return null;
    const row = this.db.prepare("SELECT claude_config_dir AS v FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(node) as { v: string | null } | undefined;
    return row?.v ?? null;
  }

  nodeIdOf(rig: RigId, logicalId: LogicalId): NodeId | null {
    return nodeOfSeat(this.db, seatId(rig, logicalId));
  }

  seatOfNode(node: NodeId): SeatId | null {
    const row = this.db.prepare("SELECT rig_id, logical_id FROM nodes WHERE id = ?").get(node) as { rig_id: RigId; logical_id: LogicalId } | undefined;
    return row ? seatId(row.rig_id, row.logical_id) : null;
  }

  nodeIdsOfRig(rig: RigId): Map<LogicalId, NodeId> {
    const rows = this.db.prepare("SELECT id, logical_id FROM nodes WHERE rig_id = ?").all(rig) as { id: NodeId; logical_id: LogicalId }[];
    return new Map(rows.map((row) => [row.logical_id, row.id]));
  }

  binding(node: NodeId): Binding | null {
    const row = this.db.prepare("SELECT * FROM bindings WHERE node_id = ?").get(node) as BindingRow | undefined;
    if (!row) return null;
    return {
      id: row.id,
      nodeId: node,
      attachmentType: (row.attachment_type as Binding["attachmentType"]) ?? "tmux",
      tmuxSession: row.tmux_session,
      tmuxWindow: row.tmux_window,
      tmuxPane: row.tmux_pane,
      terminalAddress: row.terminal_address ?? null,
      externalSessionName: row.external_session_name ?? null,
      updatedAt: timeTextOf(row.updated_at),
    };
  }

  startupContext(node: NodeId): SeatStartupContext | null {
    return (this.db.prepare("SELECT node_id AS nodeId, projection_entries_json AS projectionEntriesJson, resolved_files_json AS resolvedFilesJson, startup_actions_json AS startupActionsJson, runtime FROM node_startup_context WHERE node_id = ?").get(node) as SeatStartupContext | undefined) ?? null;
  }

  seatRecordColumns(node: NodeId): SeatSavedRecord {
    try {
      return (this.db.prepare("SELECT package_refs AS packageRefs, session_source_json AS sessionSourceJson FROM nodes WHERE id = ?").get(node) as SeatSavedRecord | undefined) ?? {};
    } catch {
      return {}; // an older fixture without session_source_json: nothing to surface
    }
  }

  recentEvents(node: NodeId, limit: number): SeatHistoryEvent[] {
    const rows = this.db.prepare("SELECT seq, rig_id AS rigId, node_id AS nodeId, type, payload, created_at AS createdAt FROM events WHERE node_id = ? ORDER BY seq DESC LIMIT ?").all(node, limit) as (Omit<SeatHistoryEvent, "createdAt"> & { createdAt: string })[];
    return rows.map((row) => ({ ...row, seq: safeSqliteInteger(row.seq, "events.seq"), createdAt: storedTimeOf(row.createdAt) }));
  }

  edgesOf(rig: RigId, node: NodeId): SeatInventoryEdge[] {
    return this.db.prepare(
      "SELECT e.kind, e.source_id AS sourceId, e.target_id AS targetId, src.logical_id AS srcLogical, tgt.logical_id AS tgtLogical " +
      "FROM edges e " +
      "JOIN nodes src ON src.id = e.source_id " +
      "JOIN nodes tgt ON tgt.id = e.target_id " +
      "WHERE e.rig_id = ? AND (e.source_id = ? OR e.target_id = ?)",
    ).all(rig, node, node) as SeatInventoryEdge[];
  }

  assignedWorkBySession(): Map<string, AssignedWorkCounts> {
    if (queueItemsHasDestinationNodeColumns(this.db)) {
      const rows = this.db.prepare(`
        SELECT destination_session, state, destination_node_id, destination_node_recorded
        FROM queue_items
        WHERE state IN ('pending', 'in-progress', 'blocked')
      `).all() as {
        destination_session: string;
        state: string;
        destination_node_id: string | null;
        destination_node_recorded: number;
      }[];
      const isPriorNode = createSqlitePriorNodeFilter(this.db);
      const out: Map<string, AssignedWorkCounts> = new Map();
      for (const r of rows) {
        if (isPriorNode(r.destination_session, r)) continue;
        const cur = out.get(r.destination_session) ?? {
          assignedWorkCount: 0,
          pendingWorkCount: 0,
          inProgressWorkCount: 0,
          blockedWorkCount: 0,
        };
        cur.assignedWorkCount += 1;
        if (r.state === "pending") cur.pendingWorkCount += 1;
        else if (r.state === "in-progress") cur.inProgressWorkCount += 1;
        else if (r.state === "blocked") cur.blockedWorkCount += 1;
        out.set(r.destination_session, cur);
      }
      return out;
    }
    const rows = this.db.prepare(`
    SELECT destination_session,
      COUNT(*) as assigned_count,
      SUM(CASE WHEN state = 'pending' THEN 1 ELSE 0 END) as pending_count,
      SUM(CASE WHEN state = 'in-progress' THEN 1 ELSE 0 END) as in_progress_count,
      SUM(CASE WHEN state = 'blocked' THEN 1 ELSE 0 END) as blocked_count
    FROM queue_items
    WHERE state IN ('pending', 'in-progress', 'blocked')
    GROUP BY destination_session
  `).all() as { destination_session: string; assigned_count: number; pending_count: number; in_progress_count: number; blocked_count: number }[];
    const out: Map<string, AssignedWorkCounts> = new Map();
    for (const r of rows) {
      out.set(r.destination_session, {
        assignedWorkCount: r.assigned_count,
        pendingWorkCount: r.pending_count,
        inProgressWorkCount: r.in_progress_count,
        blockedWorkCount: r.blocked_count,
      });
    }
    return out;
  }
}
