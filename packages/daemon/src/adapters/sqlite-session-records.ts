// The SQLite adapter of SessionRecords (workspaces-pocg.9 U12c, slices 1 and 2). It owns the ownership question's SQL (moved verbatim from session-owner.ts),
// the binding read and write (U12c-2, over its own connection only) and hands the four writes to the SessionRegistry that still writes the session and binding rows on the SAME connection; the registry's other methods move
// behind this adapter in the later U12c slices, as the rig repository stays the writer of its rows behind SqliteRigRecords. The writes carry no
// transaction of their own, so an adapter composing a cross-aggregate write runs them inside its own `db.transaction`.
import { findLatestSessionNameMatch } from "../domain/latest-session-name-match.js";
import type { SessionNameMatch } from "../domain/session-name-matches.js";
import type Database from "better-sqlite3";
import { monotonicFactory } from "ulid";
import { randomUUID } from "node:crypto";
import type { NodeId } from "../domain/node-id.js";
import type { SessionName } from "../domain/session-name.js";
import type { MintTenureOptions, OwnerLookup, SessionOwner, SessionRecords } from "../domain/session-records.js";
import type { LatestLiveSession, LatestNodeSession, OccupantKind, OccupantTenure, SessionRegistry, StatusTransitionResult } from "../domain/session-registry.js";
import type { RigId } from "../domain/rig-id.js";
import { INACTIVE_SESSION_STATUSES, LIVE_SESSION_STATUSES, sqlStatusList } from "../domain/session-status.js";
import { hasTerminalAddress } from "../domain/binding-pane.js";
import type { Binding, BindingFields, Session } from "../domain/types.js";

const ulid = monotonicFactory();

/** The occupant_tenures row as SQLite holds it. */
interface OccupantTenureRow {
  id: string;
  node_id: NodeId;
  generation_ordinal: number;
  generation_uuid: string;
  kind: string;
  native_session_id_at_boot: string | null;
  boot_at: string;
  /** Absent on a database that stops before migration 125. */
  conversation_uuid?: string | null;
}

function rowToTenure(row: OccupantTenureRow): OccupantTenure {
  return {
    id: row.id,
    nodeId: row.node_id,
    generationOrdinal: row.generation_ordinal,
    generationUuid: row.generation_uuid,
    kind: row.kind as OccupantKind,
    nativeSessionIdAtBoot: row.native_session_id_at_boot,
    bootAt: row.boot_at,
    conversationUuid: row.conversation_uuid ?? row.generation_uuid,
  };
}

/** The bindings row as SQLite holds it. */
interface BindingRow {
  id: string;
  node_id: NodeId;
  attachment_type: string | null;
  tmux_session: SessionName | null;
  tmux_window: string | null;
  tmux_pane: string | null;
  /** Absent on a database that stops before migration 121. */
  terminal_address?: string | null;
  external_session_name: SessionName | null;
  updated_at: string;
}

function rowToBinding(row: BindingRow): Binding {
  return {
    id: row.id,
    nodeId: row.node_id,
    attachmentType: (row.attachment_type as Binding["attachmentType"]) ?? "tmux",
    tmuxSession: row.tmux_session,
    tmuxWindow: row.tmux_window,
    tmuxPane: row.tmux_pane,
    terminalAddress: row.terminal_address ?? null,
    externalSessionName: row.external_session_name ?? null,
    updatedAt: row.updated_at,
  };
}

/** The sessions row as SQLite holds it. */
interface SessionRow {
  id: string;
  node_id: NodeId;
  session_name: SessionName;
  status: string;
  resume_type: string | null;
  resume_token: string | null;
  restore_policy: string | null;
  last_seen_at: string | null;
  created_at: string;
  origin: string;
  startup_status: string | null;
  startup_completed_at: string | null;
  fresh_start?: number | null;
  resume_provenance?: string | null;
  resume_last_verified?: string | null;
  resume_last_probe_status?: string | null;
}

function rowToSession(row: SessionRow): Session {
  return {
    id: row.id,
    nodeId: row.node_id,
    sessionName: row.session_name,
    status: row.status,
    resumeType: row.resume_type ?? null,
    resumeToken: row.resume_token ?? null,
    resumeProvenance: row.resume_provenance ?? null,
    resumeLastVerified: row.resume_last_verified ?? null,
    resumeLastProbeStatus: row.resume_last_probe_status ?? null,
    restorePolicy: row.restore_policy ?? "resume_if_possible",
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
    origin: (row.origin === "claimed" ? "claimed" : "launched"),
    startupStatus: (row.startup_status as Session["startupStatus"]) ?? "pending",
    startupCompletedAt: row.startup_completed_at ?? null,
    ...(row.fresh_start === 1 ? { freshStart: true } : {}),
  };
}

/** The columns the three live-session questions select, one row per session. */
interface LiveSessionRow {
  node_id: NodeId;
  session_id: string;
  session_name: SessionName;
  status: string;
  runtime: string | null;
  cwd: string | null;
  resume_type: string | null;
  resume_token: string | null;
  origin: string | null;
}

function liveSessionOf(r: LiveSessionRow): LatestLiveSession {
  return {
    nodeId: r.node_id,
    sessionId: r.session_id,
    sessionName: r.session_name,
    status: r.status,
    runtime: r.runtime,
    resumeType: r.resume_type,
    resumeToken: r.resume_token,
    cwd: r.cwd,
    origin: r.origin === "claimed" ? "claimed" : "launched",
  };
}

export class SqliteSessionRecords implements SessionRecords {
  constructor(private readonly db: Database.Database, private readonly registry: SessionRegistry) {
    if (registry.db !== db) throw new Error("SqliteSessionRecords: the session registry must share the adapter's db handle");
  }

  ownerOtherThan(sessionName: string, seat: NodeId, opts?: OwnerLookup): SessionOwner | null {
    const live = opts?.ignoreArchived ? " AND r.archived_at IS NULL" : "";
    const released = opts?.countReleased ? " OR (s.status = 'detached' AND s.origin = 'claimed')" : "";
    const excluded = [seat, ...(opts?.excludeNodeIds ?? [])];
    const notExcluded = `n.id NOT IN (${excluded.map(() => "?").join(", ")})`;
    const bindingOwner = this.db.prepare(`
      SELECT n.id AS node_id, n.logical_id, r.name AS rig_name, r.id AS rig_id
      FROM bindings b
      JOIN nodes n ON n.id = b.node_id
      JOIN rigs r ON r.id = n.rig_id
      WHERE b.tmux_session = ? AND ${notExcluded}${live}
      LIMIT 1
    `).get(sessionName, ...excluded) as SessionOwner | undefined;
    if (bindingOwner) return bindingOwner;

    return this.db.prepare(`
      SELECT n.id AS node_id, n.logical_id, r.name AS rig_name, r.id AS rig_id
      FROM sessions s
      JOIN nodes n ON n.id = s.node_id
      JOIN rigs r ON r.id = n.rig_id
      WHERE s.session_name = ? AND ${notExcluded} AND (s.status NOT IN (${sqlStatusList(INACTIVE_SESSION_STATUSES)})${released})${live}
      LIMIT 1
    `).get(sessionName, ...excluded) as SessionOwner | undefined ?? null;
  }

  markDetached(sessionId: string): StatusTransitionResult {
    return this.registry.markDetached(sessionId);
  }

  markSuperseded(sessionId: string): StatusTransitionResult {
    return this.registry.markSuperseded(sessionId);
  }

  supersedeLiveSessions(seat: NodeId): string[] {
    return this.registry.supersedeLiveSessions(seat);
  }

  clearBinding(seat: NodeId): void {
    this.registry.clearBinding(seat);
  }

  bindingOf(seat: NodeId): Binding | null {
    const row = this.db.prepare("SELECT * FROM bindings WHERE node_id = ?").get(seat) as BindingRow | undefined;
    return row ? rowToBinding(row) : null;
  }

  /** SessionRegistry.updateBinding's SQL, moved here verbatim (option (a): the registry keeps its copy until U12c-6, and session-records-bindings.test.ts runs
   *  both on one fixture so they cannot drift). Its own transaction nests as a savepoint under a caller's. */
  bind(seat: NodeId, fields: BindingFields): Binding {
    // Fixtures that stop before migration 121 have no terminal_address column; production always has it.
    const withAddress = hasTerminalAddress(this.db);
    const upsert = this.db.transaction(() => {
      const existing = this.db.prepare("SELECT * FROM bindings WHERE node_id = ?").get(seat) as BindingRow | undefined;
      if (existing) {
        // Partial update: only overwrite fields that are provided
        this.db
          .prepare(
            `UPDATE bindings SET
              attachment_type = ?,
              tmux_session = ?,
              tmux_window = ?,
              tmux_pane = ?,
              ${withAddress ? "terminal_address = ?," : ""}
              external_session_name = ?,
              updated_at = datetime('now')
            WHERE node_id = ?`
          )
          .run(
            fields.attachmentType ?? existing.attachment_type ?? "tmux",
            fields.tmuxSession ?? existing.tmux_session,
            fields.tmuxWindow ?? existing.tmux_window,
            fields.tmuxPane ?? existing.tmux_pane,
            ...(withAddress ? [fields.terminalAddress ?? existing.terminal_address ?? null] : []),
            fields.externalSessionName ?? existing.external_session_name,
            seat
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_window, tmux_pane, ${withAddress ? "terminal_address, " : ""}external_session_name)
             VALUES (?, ?, ?, ?, ?, ?, ${withAddress ? "?, " : ""}?)`
          )
          .run(
            ulid(),
            seat,
            fields.attachmentType ?? "tmux",
            fields.tmuxSession ?? null,
            fields.tmuxWindow ?? null,
            fields.tmuxPane ?? null,
            ...(withAddress ? [fields.terminalAddress ?? null] : []),
            fields.externalSessionName ?? null
          );
      }
    });
    upsert();
    return rowToBinding(this.db.prepare("SELECT * FROM bindings WHERE node_id = ?").get(seat) as BindingRow);
  }

  // READS (U12c-5a): SessionRegistry's read methods, their SQL moved here verbatim (option (a): the registry keeps its copies until U12c-6, and
  // session-records-reads.test.ts runs both on one fixture so they cannot drift).
  sessionsOfRig(rig: RigId): Session[] {
    const rows = this.db
      .prepare(
        `SELECT s.* FROM sessions s
         JOIN nodes n ON s.node_id = n.id
         WHERE n.rig_id = ?
         ORDER BY s.created_at`
      )
      .all(rig) as SessionRow[];
    return rows.map((r) => rowToSession(r));
  }

  latestSessionOf(seat: NodeId): LatestNodeSession | null {
    return this.db.prepare(
      "SELECT id, session_name, status, origin FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1"
    ).get(seat) as LatestNodeSession | undefined ?? null;
  }

  latestLiveSessionsOfRig(rig: RigId): LatestLiveSession[] {
    const rows = this.db.prepare(`
      SELECT n.id as node_id, s.id as session_id, s.session_name, s.status, n.runtime, n.cwd, s.resume_type, s.resume_token, s.origin
      FROM nodes n
      JOIN sessions s ON s.node_id = n.id
      WHERE n.rig_id = ?
        AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.created_at DESC, s2.id DESC LIMIT 1)
        AND s.status IN (${sqlStatusList(LIVE_SESSION_STATUSES)})
    `).all(rig) as LiveSessionRow[];
    return rows.map(liveSessionOf);
  }

  olderLiveSessionsOfRig(rig: RigId): LatestLiveSession[] {
    const rows = this.db.prepare(`
      SELECT n.id as node_id, s.id as session_id, s.session_name, s.status, n.runtime, n.cwd, s.resume_type, s.resume_token, s.origin
      FROM nodes n
      JOIN sessions s ON s.node_id = n.id
      WHERE n.rig_id = ?
        AND s.id <> (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.created_at DESC, s2.id DESC LIMIT 1)
        AND s.status IN (${sqlStatusList(LIVE_SESSION_STATUSES)})
      ORDER BY s.created_at, s.id
    `).all(rig) as LiveSessionRow[];
    return rows.map(liveSessionOf);
  }

  supersededLiveSessionsOfRig(rig: RigId): LatestLiveSession[] {
    const rows = this.db.prepare(`
      SELECT n.id as node_id, s.id as session_id, s.session_name, s.status, n.runtime, n.cwd, s.resume_type, s.resume_token, s.origin
      FROM nodes n
      JOIN sessions s ON s.node_id = n.id
      WHERE n.rig_id = ?
        AND s.status IN (${sqlStatusList(LIVE_SESSION_STATUSES)})
        AND EXISTS (
          SELECT 1 FROM sessions later
          WHERE later.node_id = n.id AND later.status IN (${sqlStatusList(LIVE_SESSION_STATUSES)})
            AND (later.created_at > s.created_at OR (later.created_at = s.created_at AND later.id > s.id))
        )
      ORDER BY s.created_at, s.id
    `).all(rig) as LiveSessionRow[];
    return rows.map(liveSessionOf);
  }

  claimedLiveSessionNamesOfRig(rig: RigId): Map<string, Set<string>> {
    const rows = this.db.prepare(`
      SELECT s.node_id, s.session_name FROM sessions s JOIN nodes n ON n.id = s.node_id
      WHERE n.rig_id = ? AND s.origin = 'claimed' AND s.status IN (${sqlStatusList(LIVE_SESSION_STATUSES)})
    `).all(rig) as Array<{ node_id: NodeId; session_name: SessionName }>;
    const byNode = new Map<string, Set<string>>();
    for (const row of rows) {
      let names = byNode.get(row.node_id);
      if (!names) byNode.set(row.node_id, names = new Set());
      names.add(row.session_name);
    }
    return byNode;
  }

  runtimeOfSessionName(sessionName: string): string | null {
    const row = this.db.prepare(
      "SELECT n.runtime AS runtime FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE s.session_name = ? ORDER BY (s.status = 'running') DESC, s.created_at DESC, s.id DESC LIMIT 1",
    ).get(sessionName) as { runtime: string | null } | undefined;
    return row?.runtime ?? null;
  }

  hasSessionHistory(seat: NodeId): boolean {
    return !!this.db.prepare("SELECT 1 FROM sessions WHERE node_id = ? LIMIT 1").get(seat);
  }

  latestSessionWasIntentionallyStopped(seat: NodeId): boolean {
    try {
      const row = this.db.prepare(
        "SELECT intentionally_stopped AS stopped FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1",
      ).get(seat) as { stopped: number } | undefined;
      return row?.stopped === 1;
    } catch {
      return false;
    }
  }

  /** Whether sessions and nodes both carry `column` (a fixture before the migration has neither); asked once per call, as the registry's copy caches it. */
  private bothTablesHave(column: string): boolean {
    const has = (table: string) => (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column);
    return has("sessions") && has("nodes");
  }

  launchedCodeModeOf(seat: NodeId, sessionName: string): boolean {
    if (!this.bothTablesHave("code_mode")) return false;
    const row = this.db.prepare("SELECT code_mode AS v FROM sessions WHERE node_id = ? AND session_name = ? ORDER BY rowid DESC LIMIT 1")
      .get(seat, sessionName) as { v: number | null } | undefined;
    return row?.v === 1;
  }

  launchedClaudeHomeOf(seat: NodeId, sessionName: string): string | null {
    if (!this.bothTablesHave("claude_config_dir")) return null;
    const row = this.db.prepare("SELECT claude_config_dir AS dir FROM sessions WHERE node_id = ? AND session_name = ? ORDER BY rowid DESC LIMIT 1")
      .get(seat, sessionName) as { dir: string | null } | undefined;
    return row?.dir ?? null;
  }

  sessionByName(sessionName: string): SessionNameMatch | null {
    return findLatestSessionNameMatch(this.db, sessionName);
  }

  sessionCodeModeOf(session: string): boolean {
    try {
      const row = this.db.prepare("SELECT code_mode AS v FROM sessions WHERE id = ?").get(session) as { v: number | null } | undefined;
      return row?.v === 1;
    } catch {
      return false;
    }
  }

  conversationCodeModeOf(conversationId: string, launchingSession?: string | null): boolean {
    try {
      const row = this.db.prepare("SELECT code_mode AS v FROM sessions WHERE resume_token = ? AND id IS NOT ? ORDER BY rowid DESC LIMIT 1")
        .get(conversationId, launchingSession ?? null) as { v: number | null } | undefined;
      return row?.v === 1;
    } catch {
      return false;
    }
  }

  recordCodeMode(session: string, codeMode: boolean): void {
    try {
      this.db.prepare("UPDATE sessions SET code_mode = ? WHERE id = ?").run(codeMode ? 1 : null, session);
    } catch { /* a reduced-schema database: nothing to record into */ }
  }

  currentTenureOf(seat: NodeId): OccupantTenure | null {
    const row = this.db
      .prepare("SELECT * FROM occupant_tenures WHERE node_id = ? ORDER BY generation_ordinal DESC LIMIT 1")
      .get(seat) as OccupantTenureRow | undefined;
    return row ? rowToTenure(row) : null;
  }

  generationRegisteredOn(seat: NodeId, generation: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM occupant_tenures WHERE node_id = ? AND generation_uuid = ? LIMIT 1").get(seat, generation));
  }

  /** SessionRegistry.mintOccupantTenure's SQL, moved here verbatim (option (a): the registry keeps its copy until U12c-6, and session-records-tenures.test.ts
   *  runs both on one fixture). Unlike the registry's copy it runs in its own transaction, so the insert and the conversation update commit together. */
  mintTenure(seat: NodeId, kind: OccupantKind, opts: MintTenureOptions = {}): OccupantTenure {
    const { nativeSessionIdAtBoot, reservedGeneration, continuesConversation = false } = opts;
    return this.db.transaction((): OccupantTenure => {
      if (nativeSessionIdAtBoot != null && nativeSessionIdAtBoot !== "") {
        const existing = this.db
          .prepare("SELECT * FROM occupant_tenures WHERE node_id = ? AND native_session_id_at_boot = ? ORDER BY generation_ordinal DESC LIMIT 1")
          .get(seat, nativeSessionIdAtBoot) as OccupantTenureRow | undefined;
        if (existing) return rowToTenure(existing); // continuation: no new generation
      }
      const nextOrdinal = (((this.db.prepare("SELECT MAX(generation_ordinal) AS m FROM occupant_tenures WHERE node_id = ?").get(seat) as { m: number | null }).m) ?? 0) + 1;
      const id = ulid();
      const generationUuid = reservedGeneration || randomUUID();
      this.db
        .prepare("INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind, native_session_id_at_boot) VALUES (?, ?, ?, ?, ?, ?)")
        .run(id, seat, nextOrdinal, generationUuid, kind, nativeSessionIdAtBoot ?? null);
      if (continuesConversation && this.tenuresHaveConversationColumn()) {
        this.db.prepare(
          `UPDATE occupant_tenures SET conversation_uuid = (
             SELECT coalesce(p.conversation_uuid, p.generation_uuid) FROM occupant_tenures p WHERE p.node_id = ? AND p.generation_ordinal = ?
           ) WHERE id = ?`
        ).run(seat, nextOrdinal - 1, id);
      }
      return rowToTenure(this.db.prepare("SELECT * FROM occupant_tenures WHERE id = ?").get(id) as OccupantTenureRow);
    })();
  }

  currentGenerationOfSessionName(sessionName: string): string | null {
    try {
      const row = findLatestSessionNameMatch(this.db, sessionName);
      if (!row) return null;
      return this.currentTenureOf(row.node_id)?.generationUuid ?? null;
    } catch {
      return null; // UNKNOWN on any lookup failure (e.g. a db without the tenure ledger)
    }
  }

  /** The column check is a PRAGMA per call, as the other column guards here are. */
  private tenuresHaveConversationColumn(): boolean {
    return (this.db.prepare("PRAGMA table_info(occupant_tenures)").all() as Array<{ name: string }>).some((c) => c.name === "conversation_uuid");
  }

  /** TRANSITIONAL (see SessionRecords.sharesConnectionWith). */
  sharesConnectionWith(handle: object): boolean {
    return handle === this.db;
  }
}
