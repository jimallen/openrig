// The SQLite read ACL of the seat context (workspaces-pocg.23, D1 of build-arch's pocg.10 D0 design). It implements the domain's SeatReader
// port and is the only place that translates a seat's persistence form (a node row, its session rows, its binding row) into the Seat the
// domain speaks. node_id, snake_case columns and row shapes stay inside this file: a Seat snapshot carries none of them.
//
// A stored word the domain's value objects do not know (a status outside SessionStatus or StartupStatus) is a corrupt row, and the read
// fails loudly naming it, rather than minting a status the table never defined.
import type Database from "better-sqlite3";
import type { SessionRecords } from "../domain/session-records.js";
import type { RigId } from "../domain/rig-id.js";
import { rigId } from "../domain/rig-id.js";
import { logicalId } from "../domain/logical-id.js";
import { sessionName } from "../domain/session-name.js";
import type { NodeId } from "../domain/node-id.js";
import type { SeatStartupEvidence } from "../domain/seat/seat-startup-evidence.js";
import type { GenerationIdentity } from "../domain/seat/seat-inventory-facts.js";
import { storedTimeOf, timeTextOf } from "../domain/time-values.js";
import { isRuntime, type Runtime } from "../domain/runtime.js";
import { isSessionStatus } from "../domain/session-status.js";
import { isStartupStatus } from "../domain/startup-status.js";
import type { Seat, SeatBinding, SeatId, SeatIdentity, SeatSession } from "../domain/seat/seat.js";
import { bindingCarriesPane, currentOccupant, liveSessions, planFreshLaunch, seatId, type SeatAttachmentKind } from "../domain/seat/seat.js";
import type { LogicalId } from "../domain/logical-id.js";
import type { SeatLaunchDeclaration, SeatReader } from "../domain/seat/seat-reader.js";
import { resolveSeatEffort, type EffortResolution } from "../domain/seat-effort.js";
import { NativePermissionStore } from "../domain/native-permission-store.js";
import { SqliteNativePermissionRecords } from "./sqlite-native-permission-records.js";
import { switchedOnNames } from "./sqlite-seat-mcp-servers.js";
import { answeringAttachment, type AttachmentCandidate, type NameAttachment } from "../domain/seat/name-attachment.js";
import { SqliteSessionNameLookup } from "./sqlite-session-name-lookup.js";
import { resolveStoredSeatName } from "./sqlite-seat-name-resolver.js";
import { registerStoredInstantMs } from "../db/connection.js";
import type { SqliteConnectionHolder } from "./sqlite-connection.js";
import { bindSqliteConnection, sqliteConnectionOf } from "./sqlite-connection-identity.js";
import type { NodeBinding } from "../domain/runtime-adapter.js";
import { safeSqliteInteger } from "./sqlite-safe-integer.js";

interface NodeRow { id: NodeId; logical_id: string; runtime: string | null }
interface SessionRow { id: string; session_name: string; status: string; startup_status: string; intentionally_stopped: number }
interface IdentityRow {
  rig_id?: string;
  logical_id: string; verdict: string; evidence_source: string | null; reason: string | null; registered_pane: string | null;
  observed_pid: number | null; observed_command: string | null; matched_layer: number | null; session_name: string | null; observed_at: string;
}
interface PaneBindingRow { tmux_session: string | null; attachment_type: string | null }
interface BindingRow extends PaneBindingRow {
  tmux_window: string | null;
  tmux_pane: string | null;
  terminal_address?: string | null;
  external_session_name?: string | null;
}

function attachmentKindOf(value: string | null): SeatAttachmentKind {
  return value === null || value === "tmux" ? "tmux" : value === "hc" || value === "external_cli" ? value : "unknown";
}

function bindingOf(row: BindingRow): SeatBinding {
  return {
    attachmentKind: attachmentKindOf(row.attachment_type),
    tmuxSession: row.tmux_session,
    tmuxWindow: row.tmux_window,
    tmuxPane: row.tmux_pane,
    terminalAddress: row.terminal_address ?? null,
    externalSessionName: row.external_session_name ?? null,
  };
}

function readBindingRow(db: Database.Database, nodeId: NodeId): BindingRow | undefined {
  const cols = new Set(
    (db.prepare("SELECT name FROM pragma_table_info('bindings')").all() as { name: string }[]).map((r) => r.name),
  );
  const selectCols = ["tmux_session", "tmux_window", "tmux_pane", "attachment_type"];
  if (cols.has("terminal_address")) selectCols.push("terminal_address");
  if (cols.has("external_session_name")) selectCols.push("external_session_name");
  return db.prepare(`SELECT ${selectCols.join(", ")} FROM bindings WHERE node_id = ?`).get(nodeId) as BindingRow | undefined;
}

function identityOf(row: Omit<IdentityRow, "logical_id" | "rig_id">): SeatIdentity {
  return {
    verdict: row.verdict as SeatIdentity["verdict"],
    evidenceSource: row.evidence_source as SeatIdentity["evidenceSource"],
    reason: row.reason as SeatIdentity["reason"],
    evidence: {
      registeredPane: row.registered_pane,
      observedPid: row.observed_pid === null ? null : safeSqliteInteger(row.observed_pid, "seat_identity_verdicts.observed_pid"),
      observedCommand: row.observed_command,
      matchedLayer: row.matched_layer === null ? null : safeSqliteInteger(row.matched_layer, "seat_identity_verdicts.matched_layer"),
    },
    sessionName: row.session_name,
    observedAt: timeTextOf(row.observed_at),
  };
}

/** The node row of a seat position, or null. The adapters' own lookup; the id it returns never leaves them. */
export function nodeOfSeat(db: Database.Database, id: SeatId): NodeId | null {
  const row = db.prepare("SELECT id FROM nodes WHERE rig_id = ? AND logical_id = ?").get(id.rig, id.logicalId) as { id: NodeId } | undefined;
  return row?.id ?? null;
}

/** The seat position of a node row, or null: the adapters' way from a node id they hold to the SeatId the writer is keyed by (workspaces-3lrr). */
export function seatOfNode(db: Database.Database, node: NodeId): SeatId | null {
  const row = db.prepare("SELECT rig_id, logical_id FROM nodes WHERE id = ?").get(node) as { rig_id: string; logical_id: string } | undefined;
  return row ? seatId(rigId(row.rig_id), logicalId(row.logical_id)) : null;
}

/** The seat position a session row belongs to, or null when there is no such row. */
export function seatOfSession(db: Database.Database, sessionId: string): SeatId | null {
  const row = db.prepare("SELECT n.rig_id, n.logical_id FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE s.id = ?").get(sessionId) as { rig_id: string; logical_id: string } | undefined;
  return row ? seatId(rigId(row.rig_id), logicalId(row.logical_id)) : null;
}

function toSession(row: SessionRow): SeatSession {
  if (!isSessionStatus(row.status)) throw new Error(`sqlite-seat-reader: session ${row.id} holds the status "${row.status}", which is not a session status`);
  if (!isStartupStatus(row.startup_status)) throw new Error(`sqlite-seat-reader: session ${row.id} holds the startup status "${row.startup_status}", which is not a startup status`);
  return {
    sessionId: row.id,
    sessionName: sessionName(row.session_name),
    status: row.status,
    startupStatus: row.startup_status,
    stoppedOnPurpose: row.intentionally_stopped === 1,
  };
}

function reconstitute(db: Database.Database, rig: RigId, node: NodeRow): Seat {
  const sessions = (db.prepare(
    "SELECT id, session_name, status, startup_status, intentionally_stopped FROM sessions WHERE node_id = ? ORDER BY id",
  ).all(node.id) as SessionRow[]).map(toSession);
  const bindingRow = readBindingRow(db, node.id);
  const binding: SeatBinding | null = bindingRow
    ? bindingOf(bindingRow)
    : null;
  const runtime: Runtime | null = isRuntime(node.runtime) ? node.runtime : null;
  return { id: seatId(rig, logicalId(node.logical_id)), runtime, sessions, binding };
}

export class SqliteSeatReader implements SeatReader, SeatStartupEvidence, SqliteConnectionHolder {
  private readonly db: Database.Database;
  private readonly records: Pick<SessionRecords, "tenureBootOf"> | undefined;
  constructor(db: Database.Database, records?: Pick<SessionRecords, "tenureBootOf">) {
    this.db = db;
    this.records = records;
    if (records && !sqliteConnectionOf(records).sharesConnectionWith(db)) throw new Error("SqliteSeatReader: session records must share the database connection");
    bindSqliteConnection(this, db);
  }

  /** Transcript path sampled during the requested seat occupant generation. */
  transcriptOfOccupant(
    targetSession: string,
    occupantGeneration: string | null,
  ): string | null {
    if (!occupantGeneration) return null;
    if (!this.records) throw new Error("SqliteSeatReader: session records are not wired");
    const records = this.records;
    registerStoredInstantMs(this.db);
    return this.db.transaction(() => {
      const rows = this.db.prepare(
        `SELECT session.node_id, usage.transcript_path, usage.sampled_at
           FROM sessions AS session
           JOIN context_usage AS usage ON usage.node_id = session.node_id
          WHERE session.session_name = ? AND usage.session_name = ?
            AND usage.transcript_path IS NOT NULL AND usage.transcript_path != ''
            AND usage.sampled_at IS NOT NULL
          ORDER BY session.id DESC`,
      ).iterate(targetSession, targetSession) as IterableIterator<{ node_id: NodeId; transcript_path: string; sampled_at: string }>;
      const afterBoot = this.db.prepare("SELECT stored_instant_ms(?) >= ? AS valid");
      for (const row of rows) {
        const boot = records.tenureBootOf(row.node_id, occupantGeneration);
        if (boot?.at && (afterBoot.get(row.sampled_at, Date.parse(boot.at)) as { valid: number | null }).valid === 1) return row.transcript_path;
      }
      return null;
    })();
  }


  hasStartupContext(node: NodeId): boolean {
    return this.db.prepare("SELECT 1 FROM node_startup_context WHERE node_id = ?").get(node) !== undefined;
  }

  hasNativeIdentityOrAppliedLaunch(node: NodeId): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM occupant_tenures WHERE node_id = ? AND native_session_id_at_boot IS NOT NULL").get(node))
      || Boolean(this.db.prepare("SELECT 1 FROM applied_launch_observations a JOIN occupant_tenures t USING (generation_uuid) WHERE t.node_id = ?").get(node));
  }

  agentReferenceOf(node: NodeId): string | null {
    const row = this.db.prepare("SELECT agent_ref FROM nodes WHERE id = ?").get(node) as { agent_ref: string | null } | undefined;
    return row?.agent_ref ?? null;
  }

  startupProjectionOf(node: NodeId): { projectionEntriesJson: string; resolvedFilesJson: string } | null {
    const row = this.db.prepare("SELECT projection_entries_json, resolved_files_json FROM node_startup_context WHERE node_id = ?")
      .get(node) as { projection_entries_json: string; resolved_files_json: string } | undefined;
    return row ? { projectionEntriesJson: row.projection_entries_json, resolvedFilesJson: row.resolved_files_json } : null;
  }
  /** The connection this reader reads through, for an adapter that composes it (adapters/sqlite-connection.ts). Adapter-only. */
  get connection(): Database.Database { return this.db; }

  /** One read transaction per snapshot: the node, session and binding rows of a seat are read at ONE moment, so a second connection committing
   *  between the SELECTs cannot yield a Seat that never existed (an old logical id with a new session). */
  seat(id: SeatId): Seat | null {
    return this.db.transaction((): Seat | null => {
      const node = this.db.prepare("SELECT id, logical_id, runtime FROM nodes WHERE rig_id = ? AND logical_id = ?").get(id.rig, id.logicalId) as NodeRow | undefined;
      return node ? reconstitute(this.db, id.rig, node) : null;
    })();
  }

  launchOccupancy(id: SeatId): { readonly bound: boolean; readonly hasLiveSession: boolean } | null {
    const snapshot = this.seat(id);
    return snapshot === null ? null : { bound: snapshot.binding !== null, hasLiveSession: liveSessions(snapshot).length > 0 };
  }

  freshLaunchSupersedable(id: SeatId): readonly string[] {
    const snapshot = this.seat(id);
    return snapshot === null ? [] : planFreshLaunch(snapshot).supersede;
  }

  launchDeclaration(id: SeatId): SeatLaunchDeclaration | null {
    const row = this.db.prepare("SELECT runtime, cwd, agent_ref, profile FROM nodes WHERE rig_id = ? AND logical_id = ?").get(id.rig, id.logicalId) as
      { runtime: string | null; cwd: string | null; agent_ref: string | null; profile: string | null } | undefined;
    return row ? { runtime: row.runtime, cwd: row.cwd, agentRef: row.agent_ref, profile: row.profile } : null;
  }

  effortOf(id: SeatId): EffortResolution | null {
    let row: { effort: string | null; effort_choice: string | null } | undefined;
    try {
      row = this.db.prepare("SELECT effort, effort_choice FROM nodes WHERE rig_id = ? AND logical_id = ?").get(id.rig, id.logicalId) as typeof row;
    } catch {
      return null; // an older database without the columns
    }
    return row ? resolveSeatEffort({ effort: row.effort, effortChoice: row.effort_choice }) : null;
  }

  savedEffortOf(node: NodeId): EffortResolution | null {
    try {
      const row = this.db.prepare("SELECT effort, effort_choice FROM nodes WHERE id = ?").get(node) as
        | { effort: string | null; effort_choice: string | null } | undefined;
      return row ? resolveSeatEffort({ effort: row.effort, effortChoice: row.effort_choice }) : null;
    } catch {
      try {
        const row = this.db.prepare("SELECT effort FROM nodes WHERE id = ?").get(node) as { effort: string | null } | undefined;
        return row ? resolveSeatEffort({ effort: row.effort }) : null;
      } catch {
        return null;
      }
    }
  }

  declaredLaunchPosture(id: SeatId): { seat: string | null; rig: string | null } | null {
    const row = this.db.prepare("SELECT n.policy_launch_posture AS node, r.rig_policy_launch_posture AS rig FROM nodes n JOIN rigs r ON r.id = n.rig_id WHERE n.rig_id = ? AND n.logical_id = ?")
      .get(id.rig, id.logicalId) as { node: string | null; rig: string | null } | undefined;
    return row ? { seat: row.node, rig: row.rig } : null;
  }

  claudeHomeSupported(): boolean {
    return this.db.prepare("SELECT 1 FROM pragma_table_info('nodes') WHERE name = 'claude_config_dir'").get() !== undefined;
  }

  codeModeSupported(): boolean {
    return this.db.prepare("SELECT 1 FROM pragma_table_info('nodes') WHERE name = 'code_mode'").get() !== undefined;
  }

  permissionLaunchOverride(id: SeatId, runtime: string): Pick<NodeBinding, "launchPosture" | "permissionMode" | "kernelAuthority" | "teamPermissionDefault"> {
    const node = nodeOfSeat(this.db, id);
    if (!node) throw new Error(`sqlite-seat-reader: no seat ${id.logicalId} in rig ${id.rig} to read a permission selection for`);
    return new NativePermissionStore(new SqliteNativePermissionRecords(this.db)).launchOverride(node, runtime);
  }

  mcpServersOn(id: SeatId): string[] | null {
    const node = nodeOfSeat(this.db, id);
    return node ? switchedOnNames(this.db, node) : null;
  }

  seatsOfRig(rig: RigId): readonly Seat[] {
    return this.db.transaction((): readonly Seat[] => {
      const nodes = this.db.prepare("SELECT id, logical_id, runtime FROM nodes WHERE rig_id = ? ORDER BY logical_id").all(rig) as NodeRow[];
      return nodes.map((node) => reconstitute(this.db, rigId(rig), node));
    })();
  }

  currentOccupant(id: SeatId): SeatSession | null {
    const seat = this.seat(id);
    return seat ? currentOccupant(seat) : null;
  }

  /** Defensive single-seat identity observation by node id; a missing row or missing table stays null, while a corrupt numeric field fails closed. */
  identityForNode(nodeId: NodeId): SeatIdentity | null {
    let row: Omit<IdentityRow, "logical_id" | "rig_id"> | undefined;
    try {
      row = this.db.prepare("SELECT * FROM seat_identity_verdicts WHERE node_id = ?").get(nodeId) as Omit<IdentityRow, "logical_id" | "rig_id"> | undefined;
    } catch { return null; }
    return row ? identityOf(row) : null;
  }

  /** The raw single-seat identity verdict; a missing table or unreadable row stays unknown. */
  identityOfNode(nodeId: NodeId): GenerationIdentity | null {
    const identity = this.identityForNode(nodeId);
    if (!identity) return null;
    return {
      verdict: identity.verdict,
      sessionName: identity.sessionName,
      registeredPane: identity.evidence.registeredPane,
      observedPid: identity.evidence.observedPid,
      observedAt: storedTimeOf(identity.observedAt),
    };
  }

  /** Defensive as the store it replaces was: a database without the verdict table (a curated fixture) has no observations, never a crash. */
  identityOfRig(rig: RigId): ReadonlyMap<LogicalId, SeatIdentity> {
    const out: Map<LogicalId, SeatIdentity> = new Map();
    let rows: IdentityRow[];
    try {
      rows = this.db.prepare(
        "SELECT n.logical_id AS logical_id, v.verdict, v.evidence_source, v.reason, v.registered_pane, v.observed_pid, v.observed_command, v.matched_layer, v.session_name, v.observed_at FROM seat_identity_verdicts v JOIN nodes n ON n.id = v.node_id WHERE n.rig_id = ?",
      ).all(rig) as IdentityRow[];
    } catch {
      return out;
    }
    for (const row of rows) out.set(logicalId(row.logical_id), identityOf(row));
    return out;
  }

  /** The same read for every rig in one query (the fleet inventory), grouped by rig. */
  identityOfAllRigs(): ReadonlyMap<RigId, ReadonlyMap<LogicalId, SeatIdentity>> {
    const out: Map<RigId, Map<LogicalId, SeatIdentity>> = new Map();
    let rows: IdentityRow[];
    try {
      rows = this.db.prepare(
        "SELECT n.rig_id AS rig_id, n.logical_id AS logical_id, v.verdict, v.evidence_source, v.reason, v.registered_pane, v.observed_pid, v.observed_command, v.matched_layer, v.session_name, v.observed_at FROM seat_identity_verdicts v JOIN nodes n ON n.id = v.node_id",
      ).all() as IdentityRow[];
    } catch {
      return out;
    }
    for (const row of rows) {
      if (row.rig_id === undefined) throw new Error(`SqliteSeatReader: missing rig_id for logical_id ${row.logical_id}`);
      const rig = rigId(row.rig_id);
      let seats = out.get(rig);
      if (!seats) { seats = new Map(); out.set(rig, seats); }
      seats.set(logicalId(row.logical_id), identityOf(row));
    }
    return out;
  }

  /** The seats that answer the name, by a session of that name and, for a canonical `<member>@<rig>`, by rig name and dash-form logical id;
   *  each with its archive state and whether its binding names a pane (an explicit tmux or hc attachment with a session; external_cli is
   *  paneless). The live-before-archived rule is the domain's (answeringAttachment). One read transaction: the rows are read at one moment.
   *  A store without seats is `no-seats`; one that cannot be read (a partial schema) is `unreadable`. */
  attachmentAnswering(name: string): NameAttachment {
    try {
      return this.db.transaction((): NameAttachment => {
        const anySeat = this.db.prepare("SELECT 1 FROM sessions LIMIT 1").get() ?? this.db.prepare("SELECT 1 FROM nodes LIMIT 1").get();
        if (!anySeat) return { kind: "no-seats" };
        const lookup = new SqliteSessionNameLookup(this.db);
        const resolved = resolveStoredSeatName(this.db, name);
        const selected = resolved.kind === "none" ? [] : resolved.kind === "unique" ? [resolved.nodeId] : resolved.nodeIds;
        const nodes = selected.map((nodeId) => ({ nodeId, archived: lookup.isNodeArchived(nodeId) }));
        const bindingsOfNode = this.db.prepare("SELECT tmux_session, attachment_type FROM bindings WHERE node_id = ?");
        const candidates: AttachmentCandidate[] = nodes.map((n) => ({
          archived: n.archived,
          paneBound: (bindingsOfNode.all(n.nodeId) as PaneBindingRow[]).some((row) => bindingCarriesPane({ attachmentKind: attachmentKindOf(row.attachment_type), tmuxSession: row.tmux_session })),
        }));
        return answeringAttachment(candidates);
      })();
    } catch {
      return { kind: "unreadable" };
    }
  }
}
