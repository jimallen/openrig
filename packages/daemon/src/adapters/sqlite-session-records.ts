import { timeTextOf } from "../domain/time-values.js";
// The SQLite adapter of SessionRecords (workspaces-pocg.9 U12c, slices 1 and 2; workspaces-43k2.78 U2 moved ownership & resume-identity policy to domain).
// It owns the raw SQL reads/writes behind SessionRecords (unfiltered ownership candidates, resume token holder/fact queries, unconditional unproven marking,
// the binding read and write (U12c-2, over its own connection only) and (U12c-6a) the session status writes, supersede and clear-binding SQL, moved verbatim from the SessionRegistry, whose copies stay until U12c-6b; the registry's remaining
// methods move behind this adapter in the rest of U12c-6a. The writes carry no
// transaction of their own, so an adapter composing a cross-aggregate write runs them inside its own `db.transaction`.
import { bindSqliteConnection } from "./sqlite-connection-identity.js";
import { safeSqliteInteger } from "./sqlite-safe-integer.js";
import { SqliteSessionNameLookup } from "./sqlite-session-name-lookup.js";
import type { SessionNameMatch } from "../domain/session-records.js";
import type Database from "better-sqlite3";
import { mintSessionRowId } from "../domain/session-row-id.js";
import { randomUUID } from "node:crypto";
import type { NodeId } from "../domain/node-id.js";
import { MAX_CLAIMED_SESSION_NAME_LENGTH, validateClaimedSessionName, validateSessionName, type SessionName } from "../domain/session-name.js";
import type { ClaimedSession, FallbackSession, LatestRestoreSession, MintTenureOptions, RegisterClaimedOptions, RegisterSessionOptions, RestoreSession, ResumeTokenHolderRow, SessionOwnershipCandidates, SessionRecords, SessionResumeFacts } from "../domain/session-records.js";
import type { LatestLiveSession, LatestNodeSession, OccupantKind, OccupantTenure, StatusTransitionResult, WatchdogRegistrationObserver } from "../domain/session-registry.js";
import type { RigId } from "../domain/rig-id.js";
import type { LogicalId } from "../domain/logical-id.js";
import { LIVE_SESSION_STATUSES, canTransition, isLiveSessionStatus, isSessionStatus, sqlStatusList, type SessionStatus } from "../domain/session-status.js";
import { canTransitionStartup, isStartupStatus, type StartupStatus } from "../domain/startup-status.js";
import { hasTerminalAddress, registeredPaneSql } from "./sqlite-binding-pane.js";
import type { Binding, BindingFields, Session } from "../domain/types.js";
import type { ClaudeLaunchedProcess } from "../domain/native-process-lineage.js";
import { CLAUDE_RESUME_ROTATION_COLUMNS, claudeResumeRotation } from "../domain/session-registry.js";
import { observeWatchdogRegistration } from "../domain/watchdog-registration-observation.js";
import { UNPROVEN_RESUME_STATUS, decideResumeAttempt, decideResumeTokenWrite, equalValueRestampPermitted, resumeAttemptTarget, type ResumeTokenWrite, type ResumeWriteProvenance, type StoredResume, type StoredResumeFact } from "../domain/resume-token-policy.js";
import { findResumeTokenHoldersElsewhere, isForkClaimingHeldToken, unprovenMarkSessionOf, type ResumeIdentityQuery, type ResumeIdentityRecordFacts, type ResumeLaunchPlan, type ResumeUnprovenMark, type TenureFact } from "../domain/resume-identity.js";
import { storedTimeOf, type Instant, type StoredTime } from "../domain/time-values.js";
import { provenSessionOf, type ResumeProof } from "../domain/resume-proof.js";
import { resolveEffectiveCodeMode } from "../domain/provider/ports.js";

import type { PreviewStoredSession } from "../domain/session-records.js";

const ulid = mintSessionRowId;

interface OwnershipBindingDbRow {
  node_id: NodeId;
  logical_id: LogicalId;
  rig_name: string;
  rig_id: RigId;
  rig_archived: number;
}

interface OwnershipSessionDbRow {
  session_id: string;
  node_id: NodeId;
  logical_id: LogicalId;
  rig_name: string;
  rig_id: RigId;
  rig_archived: number;
  status: string;
  origin: string;
  created_at: string;
}

interface ResumeTokenHolderDbRow {
  session_id: string;
  node_id: NodeId;
  session_name: SessionName;
  resume_token: string;
  has_live_rig: number;
}

interface SessionResumeFactsDbRow {
  session_id: string;
  node_id: NodeId;
  resume_type: string | null;
  resume_token: string | null;
}

interface SessionContinuityOutcomeDbRow {
  continuity_outcome: string | null;
}

interface LatestNodeSessionRow {
  id: string;
  session_name: SessionName;
  status: string;
  origin?: string | null;
}

function rowToLatestNodeSession(row: LatestNodeSessionRow): LatestNodeSession {
  return {
    id: row.id,
    sessionName: row.session_name,
    status: row.status,
    ...(row.origin !== undefined ? { origin: row.origin } : {}),
  };
}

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
    generationOrdinal: safeSqliteInteger(row.generation_ordinal, "generation_ordinal"),
    generationUuid: row.generation_uuid,
    kind: row.kind as OccupantKind,
    nativeSessionIdAtBoot: row.native_session_id_at_boot,
    bootAt: storedTimeOf(row.boot_at),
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
    updatedAt: timeTextOf(row.updated_at),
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
    lastSeenAt: row.last_seen_at === null ? null : timeTextOf(row.last_seen_at),
    createdAt: timeTextOf(row.created_at),
    origin: (row.origin === "claimed" ? "claimed" : "launched"),
    startupStatus: (row.startup_status as Session["startupStatus"] | null | undefined) ?? "pending",
    startupCompletedAt: row.startup_completed_at == null ? null : timeTextOf(row.startup_completed_at),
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

/** The first frame of the caller that asked for a refused write, so the warning names the code that made the bad call. The registry's delegators sit between that caller and the adapter, so they are skipped. */
function callerFrame(stack: string | undefined): string {
  return (stack ?? "").split("\n").slice(3).find((line) => !/[\\/]session-registry\.[jt]s/.test(line))?.trim() ?? "";
}

export class SqliteSessionRecords implements SessionRecords {
  private readonly db: Database.Database;
  private readonly watchdogObserver: () => WatchdogRegistrationObserver | undefined;
  restoreBindingName(seat: NodeId): SessionName | null {
    return (this.db.prepare("SELECT tmux_session FROM bindings WHERE node_id = ?").get(seat) as { tmux_session: SessionName | null } | undefined)?.tmux_session ?? null;
  }
  restoreSession(id: string): RestoreSession | null {
    return this.db.prepare("SELECT node_id AS nodeId, session_name AS sessionName, status, resume_token AS resumeToken FROM sessions WHERE id = ?")
      .get(id) as RestoreSession | undefined ?? null;
  }

  latestRestoreIdentity(seat: NodeId): { id: string; sessionName: SessionName; status: string } | null {
    return this.db.prepare("SELECT id, session_name AS sessionName, status FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
      .get(seat) as { id: string; sessionName: SessionName; status: string } | undefined ?? null;
  }

  restoreResume(id: string): { resumeType: string | null; resumeToken: string | null } | null {
    return this.db.prepare("SELECT resume_type AS resumeType, resume_token AS resumeToken FROM sessions WHERE id = ?")
      .get(id) as { resumeType: string | null; resumeToken: string | null } | undefined ?? null;
  }

  latestRestoreSession(seat: NodeId): LatestRestoreSession | null {
    return this.db.prepare(`SELECT session_name AS sessionName,
      resume_type AS resumeType, resume_token AS resumeToken, resume_provenance AS resumeProvenance,
      resume_rotated_from AS resumeRotatedFrom, resume_rotated_process AS resumeRotatedProcess,
      resume_launch_process AS resumeLaunchProcess FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`).get(seat) as LatestRestoreSession | undefined ?? null;
  }
  statusOfSession(id: string): string | undefined {
    return (this.db.prepare("SELECT status FROM sessions WHERE id = ?").get(id) as { status: string } | undefined)?.status;
  }

  /** `watchdogObserver` is read at each registration, not once: the composition root builds the observer after these records (it needs them for its
   *  jobs repository), so it hands a thunk that answers undefined until the observer exists. */
  readonly sessionNameLookup: import("../domain/session-name-lookup.js").SessionNameLookup;
  constructor(db: Database.Database, watchdogObserver: () => WatchdogRegistrationObserver | undefined = () => undefined) {
    this.db = db;
    this.watchdogObserver = watchdogObserver;
    this.sessionNameLookup = new SqliteSessionNameLookup(db);
    bindSqliteConnection(this, db);
  }

  claimedSessions(ref: string): { exact: boolean; matches: ClaimedSession[] } {
    const select = `SELECT s.id AS sessionId, s.session_name AS sessionName, n.id AS nodeId, n.rig_id AS rigId, n.logical_id AS logicalId, b.tmux_session AS tmuxSession
      FROM sessions s JOIN nodes n ON n.id = s.node_id LEFT JOIN bindings b ON b.node_id = n.id`;
    const exact = this.db.prepare(`${select} WHERE s.id = ? AND s.origin = 'claimed' LIMIT 1`).get(ref) as ClaimedSession | undefined;
    if (exact) return { exact: true, matches: [exact] };
    const matches = this.db.prepare(`${select} WHERE s.session_name = ? AND s.origin = 'claimed' ORDER BY s.created_at DESC, s.id DESC`)
      .all(ref) as ClaimedSession[];
    return { exact: false, matches };
  }

  claimedLiveNamesExcept(seat: NodeId, except: string): SessionName[] {
    return (this.db.prepare(`SELECT DISTINCT session_name FROM sessions WHERE node_id = ? AND id <> ? AND origin = 'claimed' AND status IN (${sqlStatusList(LIVE_SESSION_STATUSES)})`)
      .all(seat, except) as { session_name: SessionName }[]).map((row) => row.session_name);
  }

  latestSessionIdByCreation(seat: NodeId): string | null {
    return (this.db.prepare("SELECT id FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
      .get(seat) as { id: string } | undefined)?.id ?? null;
  }

  hasOtherLiveSessionNamed(seat: NodeId, except: string, name: SessionName): boolean {
    return this.db.prepare(`SELECT 1 FROM sessions WHERE node_id = ? AND id <> ? AND session_name = ? AND status IN (${sqlStatusList(LIVE_SESSION_STATUSES)}) LIMIT 1`)
      .get(seat, except, name) !== undefined;
  }

  fallbackSession(name: string): FallbackSession | null {
    const latest = this.sessionByName(name);
    if (!latest) return null;
    return this.db.prepare(`SELECT s.node_id AS nodeId, n.logical_id AS logicalId, s.status FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE s.id = ?`)
      .get(latest.id) as FallbackSession | undefined ?? null;
  }

  bindingsAndSessionsForName(sessionName: string): SessionOwnershipCandidates {
    const bindings = this.db.prepare<[string], OwnershipBindingDbRow>(`
      SELECT n.id AS node_id, n.logical_id, r.name AS rig_name, r.id AS rig_id,
        (r.archived_at IS NOT NULL) AS rig_archived
      FROM bindings b
      JOIN nodes n ON n.id = b.node_id
      JOIN rigs r ON r.id = n.rig_id
      WHERE b.tmux_session = ?
    `).all(sessionName).map((row) => ({
      nodeId: row.node_id,
      logicalId: row.logical_id,
      rigName: row.rig_name,
      rigId: row.rig_id,
      rigArchived: row.rig_archived !== 0,
    }));

    const sessions = this.db.prepare<[string], OwnershipSessionDbRow>(`
      SELECT s.id AS session_id, n.id AS node_id, n.logical_id, r.name AS rig_name, r.id AS rig_id,
        (r.archived_at IS NOT NULL) AS rig_archived, s.status, s.origin, s.created_at
      FROM sessions s
      JOIN nodes n ON n.id = s.node_id
      JOIN rigs r ON r.id = n.rig_id
      WHERE s.session_name = ?
    `).all(sessionName).map((row) => ({
      sessionId: row.session_id,
      nodeId: row.node_id,
      logicalId: row.logical_id,
      rigName: row.rig_name,
      rigId: row.rig_id,
      rigArchived: row.rig_archived !== 0,
      status: row.status,
      origin: row.origin,
      createdAt: timeTextOf(row.created_at),
    }));

    return { bindings, sessions };
  }

  markDetached(sessionId: string): StatusTransitionResult {
    return this.transition(sessionId, "detached");
  }

  markSuperseded(sessionId: string): StatusTransitionResult {
    return this.transition(sessionId, "superseded");
  }

  /** U12c-6a: SessionRegistry.supersedeLiveSessions's SQL, moved here verbatim (option (a): the registry keeps its copy until U12c-6b, and
   *  session-records-status.test.ts runs both on one fixture). No transaction of its own. */
  supersedeLiveSessions(seat: NodeId): string[] {
    const ids = (this.db.prepare(
      `SELECT id FROM sessions WHERE node_id = ? AND status IN (${sqlStatusList(LIVE_SESSION_STATUSES)}) ORDER BY id`
    ).all(seat) as { id: string }[]).map((row) => row.id);
    if (ids.length > 0) {
      this.db.prepare(
        `UPDATE sessions SET status = 'superseded', last_seen_at = datetime('now') WHERE status IN (${sqlStatusList(LIVE_SESSION_STATUSES)}) AND id IN (${ids.map(() => "?").join(",")})`
      ).run(...ids);
    }
    return ids;
  }

  /** U12c-6a: SessionRegistry.clearBinding's SQL, moved here verbatim (same rule as supersedeLiveSessions). */
  clearBinding(seat: NodeId): void {
    this.db.prepare("DELETE FROM bindings WHERE node_id = ?").run(seat);
  }

  /** U12c-6a: SessionRegistry.transition's SQL and judgement (the SessionStatus table, session-status.ts), moved here verbatim. */
  transition(sessionId: string, to: SessionStatus, opts?: { stopIntent?: boolean }): StatusTransitionResult {
    const row = this.db.prepare("SELECT status, intentionally_stopped AS stopped FROM sessions WHERE id = ?").get(sessionId) as { status: string; stopped: number } | undefined;
    if (!row) return this.refuseStatusWrite(sessionId, `no session row ${sessionId}`);
    const stopIntent = to === "exited" && opts?.stopIntent === true;
    const verdict = stopIntent && row.status === "exited" && row.stopped === 1 ? { kind: "noop" as const } : canTransition(row.status, to, { stopIntent });
    if (verdict.kind === "refused") return this.refuseStatusWrite(sessionId, verdict.reason);
    if (verdict.kind === "noop") {
      this.db.prepare("UPDATE sessions SET last_seen_at = datetime('now') WHERE id = ?").run(sessionId);
      return { ok: true, noop: true };
    }
    this.db.prepare("UPDATE sessions SET status = ?, intentionally_stopped = ?, last_seen_at = datetime('now') WHERE id = ?").run(to, stopIntent ? 1 : 0, sessionId);
    return { ok: true };
  }

  markIntentionallyStopped(sessionId: string): StatusTransitionResult {
    return this.transition(sessionId, "exited", { stopIntent: true });
  }

  /** U12c-6a + workspaces-kf3p5 (F261): the one BACKWARD write (a compensation), status only, clearing stop intent.
   *  Enforces SEAT-INV-1 (single live session per seat) unless the narrow OF-68 F8 failed-kill duplicate rollback opts in
   *  and an existing live row on the node already carries the exact same tmux session_name. */
  restoreStatus(sessionId: string, status: string, opts?: { readonly allowDuplicateLiveSameName?: boolean }): StatusTransitionResult {
    if (!isSessionStatus(status)) return this.refuseStatusWrite(sessionId, `"${status}" is not a session status`);
    const target = this.db.prepare<[string], { node_id: string; session_name: string }>("SELECT node_id, session_name FROM sessions WHERE id = ?").get(sessionId);
    if (!target) return this.refuseStatusWrite(sessionId, `no session row ${sessionId}`);
    if (isLiveSessionStatus(status)) {
      const otherLive = this.db.prepare<[string, string], { id: string; session_name: string }>(
        `SELECT id, session_name FROM sessions WHERE node_id = ? AND id <> ? AND status IN (${sqlStatusList(LIVE_SESSION_STATUSES)})`,
      ).all(target.node_id, sessionId);
      if (otherLive.length > 0) {
        const permittedDuplicate = opts?.allowDuplicateLiveSameName === true
          && otherLive.some((row) => row.session_name === target.session_name);
        if (!permittedDuplicate) {
          return this.refuseStatusWrite(
            sessionId,
            `SEAT-INV-1: cannot restore session ${sessionId} to ${status} while node ${target.node_id} already has live session (${otherLive.map((r) => r.id).join(", ")})`,
          );
        }
      }
    }
    const written = this.db.prepare("UPDATE sessions SET status = ?, intentionally_stopped = 0, last_seen_at = datetime('now') WHERE id = ?").run(status, sessionId);
    return written.changes === 0 ? this.refuseStatusWrite(sessionId, `no session row ${sessionId}`) : { ok: true };
  }

  private refuseStatusWrite(sessionId: string, reason: string): { ok: false; reason: string } {
    const frame = callerFrame(new Error().stack);
    console.warn(`session-registry: refused a session status write for ${sessionId}: ${reason}${frame ? ` (caller ${frame})` : ""}`);
    return { ok: false, reason };
  }

  /** U12c-6a: SessionRegistry.transitionStartup, moved verbatim (the StartupStatus table, startup-status.ts). */
  transitionStartup(sessionId: string, to: string, opts?: { completedAt?: Instant; onlyFrom?: readonly StartupStatus[] }): StatusTransitionResult {
    const row = this.db.prepare("SELECT startup_status AS startup FROM sessions WHERE id = ?").get(sessionId) as { startup: string } | undefined;
    if (!row) return this.refuseStartupWrite(sessionId, `no session row ${sessionId}`);
    if (!isStartupStatus(to)) return this.refuseStartupWrite(sessionId, `"${to}" is not a startup status`);
    if (opts?.onlyFrom && !(opts.onlyFrom as readonly string[]).includes(row.startup)) {
      return { ok: false, reason: `the row is ${row.startup}, not one of ${opts.onlyFrom.join(", ")}` };
    }
    const verdict = canTransitionStartup(row.startup, to);
    if (verdict.kind === "refused") return this.refuseStartupWrite(sessionId, verdict.reason);
    if (verdict.kind === "noop") return { ok: true, noop: true };
    if (opts?.completedAt) this.db.prepare("UPDATE sessions SET startup_status = ?, startup_completed_at = ? WHERE id = ?").run(to, opts.completedAt, sessionId);
    else this.db.prepare("UPDATE sessions SET startup_status = ? WHERE id = ?").run(to, sessionId);
    return { ok: true };
  }

  private refuseStartupWrite(sessionId: string, reason: string): { ok: false; reason: string } {
    const frame = callerFrame(new Error().stack);
    console.warn(`session-registry: refused a startup status write for ${sessionId}: ${reason}${frame ? ` (caller ${frame})` : ""}`);
    return { ok: false, reason };
  }

  /** U12c-6a: SessionRegistry.registerSession's SQL, moved here verbatim (option (a): the registry keeps its copy until U12c-6b, and session-records-register.test.ts
   *  runs both on one fixture). The occupant tenure is minted best-effort in this call; the watchdog observation stays with the registry (a policy, not a record). */
  registerSession(seat: NodeId, sessionName: SessionName, opts: RegisterSessionOptions = {}): Session {
    const { kind = "initial", reservedGeneration, freshStart = false, continuesConversation = false } = opts;
    if (!validateSessionName(sessionName)) {
      throw new Error(
        `Invalid session name "${sessionName}": must match legacy r{NN}-{suffix} or canonical {pod}-{member}@{rig} format with allowed characters (a-z, A-Z, 0-9, -, _, ., @)`
      );
    }
    const id = ulid();
    if (this.bothTablesHave("restore_policy")) {
      this.db
        .prepare("INSERT INTO sessions (id, node_id, session_name, restore_policy) VALUES (?, ?, ?, COALESCE((SELECT restore_policy FROM nodes WHERE id = ?), 'resume_if_possible'))")
        .run(id, seat, sessionName, seat);
    } else {
      this.db.prepare("INSERT INTO sessions (id, node_id, session_name) VALUES (?, ?, ?)").run(id, seat, sessionName);
    }
    if ((kind === "fresh" || freshStart) && this.sessionsHaveColumn("fresh_start")) {
      this.db.prepare("UPDATE sessions SET fresh_start = 1 WHERE id = ?").run(id);
    }
    this.recordLaunchedClaudeHome(id, seat);
    // workspaces-vf4pb.1 (F003): a session registered to continue an existing conversation (resume) must not eagerly
    // inherit fresh default-on Code Mode; the orchestrator records the conversation's actual launched mode.
    if (!continuesConversation) this.recordLaunchedCodeMode(id, seat);
    this.mintTenureBestEffort(seat, kind, reservedGeneration, continuesConversation);
    // The watchdog auto-registration observer is told through the one domain function (watchdog-registration-observation.ts); the composition root hands it in.
    observeWatchdogRegistration(this.watchdogObserver(), seat, sessionName, kind);
    return rowToSession(this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow);
  }

  /** U12c-6a: SessionRegistry.registerClaimedSession's SQL, moved verbatim (same rule as registerSession). It skips the launch naming rule, sets origin and startup_status 'ready'. */
  registerClaimedSession(seat: NodeId, sessionName: string, opts: RegisterClaimedOptions = {}): Session {
    const { kind = "adopt", reservedGeneration, origin = "claimed", launchedClaudeHome, launchedCodeMode } = opts;
    if (!validateClaimedSessionName(sessionName)) {
      throw new Error(
        `Invalid claimed session name "${sessionName.slice(0, 40).replace(/[^\x20-\x7e]/g, "?")}${sessionName.length > 40 ? "..." : ""}": allowed characters are a-z, A-Z, 0-9, -, _, ., @, at most ${String(MAX_CLAIMED_SESSION_NAME_LENGTH)} of them`,
      );
    }
    const id = ulid();
    if (this.bothTablesHave("restore_policy")) {
      this.db
        .prepare("INSERT INTO sessions (id, node_id, session_name, status, origin, startup_status, restore_policy) VALUES (?, ?, ?, 'running', ?, 'ready', COALESCE((SELECT restore_policy FROM nodes WHERE id = ?), 'resume_if_possible'))")
        .run(id, seat, sessionName, origin, seat);
    } else {
      this.db
        .prepare("INSERT INTO sessions (id, node_id, session_name, status, origin, startup_status) VALUES (?, ?, ?, 'running', ?, 'ready')")
        .run(id, seat, sessionName, origin);
    }
    if (origin === "launched") this.recordLaunchedClaudeHome(id, seat);
    else if (launchedClaudeHome && this.bothTablesHave("claude_config_dir")) {
      this.db.prepare("UPDATE sessions SET claude_config_dir = ? WHERE id = ?").run(launchedClaudeHome, id);
    }
    if (launchedCodeMode !== undefined && this.bothTablesHave("code_mode")) {
      this.db.prepare("UPDATE sessions SET code_mode = ? WHERE id = ?").run(launchedCodeMode ? 1 : null, id);
    } else if (origin === "launched") {
      this.recordLaunchedCodeMode(id, seat);
    }
    this.mintTenureBestEffort(seat, kind, reservedGeneration);
    // The watchdog auto-registration observer is told through the one domain function (watchdog-registration-observation.ts); the composition root hands it in.
    observeWatchdogRegistration(this.watchdogObserver(), seat, sessionName, kind);
    return rowToSession(this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow);
  }

  private readonly sessionColumns: Map<string, boolean> = new Map();

  /** Whether sessions carries `column`; answered once per instance, like bothTablesHave (a migration never runs under a live adapter). */
  private sessionsHaveColumn(column: string): boolean {
    const known = this.sessionColumns.get(column);
    if (known !== undefined) return known;
    const has = (this.db.prepare("PRAGMA table_info(sessions)").all() as { name: string }[]).some((c) => c.name === column);
    this.sessionColumns.set(column, has);
    return has;
  }

  private recordLaunchedClaudeHome(sessionId: string, seat: NodeId): void {
    if (!this.bothTablesHave("claude_config_dir")) return;
    this.db.prepare("UPDATE sessions SET claude_config_dir = (SELECT claude_config_dir FROM nodes WHERE id = ?) WHERE id = ?").run(seat, sessionId);
  }

  private recordLaunchedCodeMode(sessionId: string, seat: NodeId): void {
    if (!this.bothTablesHave("code_mode")) return;
    const nodeCols = new Set(
      this.db.prepare<[], { name: string }>("PRAGMA table_info(nodes)").all().map((c) => c.name),
    );
    const rcSql = nodeCols.has("remote_control") ? "n.remote_control" : "NULL";
    const homeSql = nodeCols.has("claude_config_dir") ? "n.claude_config_dir" : "NULL";
    const row = this.db
      .prepare<
        [NodeId],
        {
          runtime: string | null;
          code_mode: number | null;
          remote_control: number | null;
          claude_config_dir: string | null;
          rig_name: string | null;
        }
      >(
        `SELECT n.runtime, n.code_mode, ${rcSql} AS remote_control, ${homeSql} AS claude_config_dir, r.name AS rig_name
         FROM nodes n LEFT JOIN rigs r ON r.id = n.rig_id WHERE n.id = ?`,
      )
      .get(seat);
    const declared = row?.code_mode === 1 ? true : row?.code_mode === 0 ? false : undefined;
    const effective = row
      ? resolveEffectiveCodeMode({
          runtime: row.runtime,
          declared,
          remoteControl: row.remote_control === 1,
          claudeConfigDir: row.claude_config_dir,
          rigName: row.rig_name,
        })
      : false;
    this.db.prepare("UPDATE sessions SET code_mode = ? WHERE id = ?").run(effective ? 1 : null, sessionId);
  }

  /** A registration must not die because the additive tenure ledger write failed (a database that has not run the tenure migration): the failure is logged once per process and registration proceeds. */
  private mintTenureBestEffort(seat: NodeId, kind: OccupantKind, reservedGeneration?: string | null, continuesConversation = false): void {
    try {
      this.mintTenure(seat, kind, { reservedGeneration, continuesConversation });
    } catch (e) {
      if (!SqliteSessionRecords.tenureMintWarned) {
        SqliteSessionRecords.tenureMintWarned = true;
        console.warn(
          `[session-records] occupant-tenure mint FAILED for node_id="${seat}" (kind=${kind}): ${(e as Error).message} — ` +
            `registration proceeds, but generation-scoped ghost-stage protection is UNAVAILABLE for this node. ` +
            `Ensure migration 060_occupant_tenures ran. (Further mint failures suppressed this process.)`,
        );
      }
    }
  }
  private static tenureMintWarned = false;

  captureBindingOf(seat: NodeId, session: string | null): { pane: string | null; occupant: string | null } | null {
    const db = this.db;
    const rows = db.prepare(`SELECT ${registeredPaneSql(db, "b")} AS pane, o.generation_uuid AS occupant
        FROM bindings b LEFT JOIN occupant_tenures o ON o.node_id=b.node_id
        AND o.generation_ordinal=(SELECT MAX(generation_ordinal) FROM occupant_tenures WHERE node_id=b.node_id)
        WHERE b.node_id=? AND b.tmux_session=? LIMIT 2`).all(seat, session) as { pane: string | null; occupant: string | null }[];
    const [only] = rows;
    return rows.length === 1 && only !== undefined ? only : null;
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
    // workspaces-qxov9: BEGIN IMMEDIATE acquires the write lock before the initial SELECT so busy_timeout
    // is honored under concurrent writers instead of failing immediately with SQLITE_BUSY / SQLITE_BUSY_SNAPSHOT.
    upsert.immediate();
    return rowToBinding(this.db.prepare("SELECT * FROM bindings WHERE node_id = ?").get(seat) as BindingRow);
  }

  // READS (U12c-5a): SessionRegistry's read methods, their SQL moved here verbatim (option (a): the registry keeps its copies until U12c-6, and
  // session-records-reads.test.ts runs both on one fixture so they cannot drift).
  setRestorePolicy(sessionId: string, policy: string): void {
    this.db.prepare("UPDATE sessions SET restore_policy = ? WHERE id = ?").run(policy, sessionId);
  }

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

  deliberatelyStoppedIdsOfRig(rig: RigId): ReadonlySet<string> {
    const rows = this.db.prepare(
      `SELECT s.id FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE n.rig_id = ? AND s.status = 'exited' AND s.intentionally_stopped = 1`,
    ).all(rig) as { id: string }[];
    return new Set(rows.map((row) => row.id));
  }

  previewSessionsOfNodes(seats: readonly NodeId[]): PreviewStoredSession[] {
    if (seats.length === 0) return [];
    const placeholders = seats.map(() => "?").join(",");
    const rows = this.db.prepare(
      `SELECT id, node_id, restore_policy, resume_type, resume_token, resume_provenance, resume_last_verified, resume_last_probe_status, startup_status, startup_completed_at, fresh_start, status, intentionally_stopped FROM sessions WHERE node_id IN (${placeholders})`
    ).all(...seats) as { id: string; node_id: NodeId; restore_policy: string | null; resume_type: string | null; resume_token: string | null; resume_provenance: string | null; resume_last_verified: string | null; resume_last_probe_status: string | null; startup_status: string | null; startup_completed_at: string | null; fresh_start: number | null; status: string | null; intentionally_stopped: number | null }[];
    return rows.map((r) => ({ nodeId: r.node_id, restorePolicy: r.restore_policy, resumeType: r.resume_type,
      resumeToken: r.resume_token, resumeProvenance: r.resume_provenance, resumeLastVerified: r.resume_last_verified,
      resumeLastProbeStatus: r.resume_last_probe_status, startupStatus: r.startup_status, startupCompletedAt: r.startup_completed_at === null ? null : storedTimeOf(r.startup_completed_at),
      freshStart: r.fresh_start === 1, id: r.id, status: r.status,
      ...(r.status === "exited" && r.intentionally_stopped === 1 ? { intentionallyStopped: true } : {}) }));
  }

  currentGenerationsOfRig(rig: RigId): { nodeId: NodeId; generation: string }[] {
    return this.db.prepare(`
      SELECT t.node_id AS nodeId, t.generation_uuid AS generation
      FROM occupant_tenures t JOIN nodes n ON n.id = t.node_id
      WHERE n.rig_id = ? AND t.generation_ordinal =
        (SELECT MAX(t2.generation_ordinal) FROM occupant_tenures t2 WHERE t2.node_id = t.node_id)
    `).all(rig) as { nodeId: NodeId; generation: string }[];
  }

  latestSessionOf(seat: NodeId): LatestNodeSession | null {
    const row = this.db.prepare(
      "SELECT id, session_name, status, origin FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1"
    ).get(seat) as LatestNodeSessionRow | undefined;
    return row ? rowToLatestNodeSession(row) : null;
  }

  sessionsOfSeat(seat: NodeId, order: "id" | "creation"): LatestNodeSession[] {
    const rows = this.db.prepare(order === "id"
      ? "SELECT id, session_name, status, origin FROM sessions WHERE node_id = ? ORDER BY id"
      : "SELECT id, session_name, status, origin FROM sessions WHERE node_id = ? ORDER BY created_at, id"
    ).all(seat) as LatestNodeSessionRow[];
    return rows.map(rowToLatestNodeSession);
  }

  liveSessionsOfSeatExcept(seat: NodeId, except: string): LatestNodeSession[] {
    const rows = this.db.prepare(
      `SELECT id, session_name, status, origin FROM sessions WHERE node_id = ? AND id <> ? AND status IN (${sqlStatusList(LIVE_SESSION_STATUSES)}) ORDER BY created_at, id`,
    ).all(seat, except) as LatestNodeSessionRow[];
    return rows.map(rowToLatestNodeSession);
  }

  unretiredSessionIdsOf(seat: NodeId): string[] {
    return (this.db.prepare("SELECT id FROM sessions WHERE node_id = ? AND status NOT IN ('superseded', 'exited')")
      .all(seat) as { id: string }[]).map((row) => row.id);
  }

  rigsWithLatestRunningSessions(): RigId[] {
    const rows = this.db.prepare(
      `SELECT DISTINCT r.id FROM rigs r
       JOIN nodes n ON n.rig_id = r.id
       WHERE r.archived_at IS NULL
         AND (SELECT s.status FROM sessions s WHERE s.node_id = n.id
              ORDER BY s.created_at DESC, s.id DESC LIMIT 1) = 'running'`
    ).all() as { id: RigId }[];
    return rows.map((row) => row.id);
  }

  runningTranscriptCaptures(): { rigName: string; sessionName: SessionName }[] {
    const rows = this.db.prepare(`
    SELECT r.name AS rig_name, s.session_name
    FROM sessions s
    JOIN nodes n ON n.id = s.node_id
    JOIN rigs r ON r.id = n.rig_id
    JOIN bindings b ON b.node_id = n.id
    WHERE s.status = 'running'
      AND s.id = (
        SELECT s2.id FROM sessions s2
        WHERE s2.node_id = n.id
        ORDER BY s2.id DESC
        LIMIT 1
      )
      AND COALESCE(b.attachment_type, 'tmux') IN ('tmux', 'hc')
      AND b.tmux_session = s.session_name
  `).all() as { rig_name: string; session_name: SessionName }[];
    return rows.map((row) => ({ rigName: row.rig_name, sessionName: row.session_name }));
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
    `).all(rig) as { node_id: NodeId; session_name: SessionName }[];
    const byNode: Map<string, Set<string>> = new Map();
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

  private readonly columnPairs: Map<string, boolean> = new Map();

  /** Whether sessions and nodes both carry `column` (a fixture before the migration has neither); answered once per instance, as the registry's copy cached it (a migration never runs under a live adapter). */
  private bothTablesHave(column: string): boolean {
    const known = this.columnPairs.get(column);
    if (known !== undefined) return known;
    const has = (table: string) => (this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === column);
    const both = has("sessions") && has("nodes");
    this.columnPairs.set(column, both);
    return both;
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
    const row = this.sessionNameLookup.latest(sessionName);
    return row ? { id: row.id, nodeId: row.nodeId, sessionName: row.sessionName, rigId: row.rigId } : null;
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

  /** The one node a generation (or conversation) id was minted on, or null when none or more than one is. Every production database runs migration 125
   *  (startup.ts migrates ALL_MIGRATIONS before it builds this adapter), so there is no pre-125 variant (qat8 ruling 3). */
  nodeOfGeneration(generation: string): NodeId | null {
    const rows = this.db.prepare("SELECT DISTINCT node_id AS nodeId FROM occupant_tenures WHERE generation_uuid = ? OR conversation_uuid = ? LIMIT 2")
      .all(generation, generation) as { nodeId: NodeId }[];
    const [only] = rows;
    return rows.length === 1 && only !== undefined ? only.nodeId : null;
  }

  private tenureBootRow(seat: NodeId, generation: string): { boot_at: string } | undefined {
    return this.db.prepare("SELECT boot_at FROM occupant_tenures WHERE node_id = ? AND generation_uuid = ? LIMIT 1").get(seat, generation) as { boot_at: string } | undefined;
  }

  tenureBootOf(seat: NodeId, generation: string): StoredTime | null {
    const row = this.tenureBootRow(seat, generation);
    return row ? storedTimeOf(row.boot_at) : null;
  }

  generationRegisteredOn(seat: NodeId, generation: string): boolean {
    return this.tenureBootRow(seat, generation) !== undefined;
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
      const lastOrdinal = ((this.db.prepare("SELECT MAX(generation_ordinal) AS m FROM occupant_tenures WHERE node_id = ?").get(seat) as { m: number | null }).m) ?? 0;
      const nextOrdinal = safeSqliteInteger(safeSqliteInteger(lastOrdinal, "generation_ordinal") + 1, "generation_ordinal");
      const id = ulid();
      const generationUuid = reservedGeneration !== null && reservedGeneration !== undefined && reservedGeneration.length > 0 ? reservedGeneration : randomUUID();
      this.db
        .prepare("INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind, native_session_id_at_boot) VALUES (?, ?, ?, ?, ?, ?)")
        .run(id, seat, nextOrdinal, generationUuid, kind, nativeSessionIdAtBoot ?? null);
      if (continuesConversation && tenuresHaveConversationColumn(this.db)) {
        this.db.prepare(
          `UPDATE occupant_tenures SET conversation_uuid = (
             SELECT coalesce(p.conversation_uuid, p.generation_uuid) FROM occupant_tenures p WHERE p.node_id = ? AND p.generation_ordinal = ?
           ) WHERE id = ?`
        ).run(seat, nextOrdinal - 1, id);
      }
      return rowToTenure(this.db.prepare("SELECT * FROM occupant_tenures WHERE id = ?").get(id) as OccupantTenureRow);
    }).immediate();
  }

  currentGenerationOfSessionName(sessionName: string): string | null {
    try {
      const row = this.sessionNameLookup.latest(sessionName);
      if (!row) return null;
      return this.currentTenureOf(row.nodeId)?.generationUuid ?? null;
    } catch {
      return null; // UNKNOWN on any lookup failure (e.g. a db without the tenure ledger)
    }
  }

  // U12c-4a: the resume-token, resume-proof and launch-arming SQL, moved VERBATIM from SessionRegistry (which keeps its copies until U12c-6).

  /** workspaces-fcw: the resume id a session row holds, as stored (untrimmed); null for a row without one, and for no row. */
  recapResumeTokenOf(seat: NodeId, sessionName: string): string | null {
    const row = this.db.prepare("SELECT resume_token FROM sessions WHERE node_id = ? AND session_name = ? ORDER BY id DESC LIMIT 1")
      .get(seat, sessionName) as { resume_token: string | null } | undefined;
    return row?.resume_token ?? null;
  }

  resumeTokenOf(sessionId: string): string | null {
    const row = this.db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(sessionId) as { resume_token: string | null } | undefined;
    return row?.resume_token ?? null;
  }

  clearResumeToken(sessionId: string): void {
    // OPR.0.4.3.20 FR-6 — also null the verification-freshness columns so a
    // cleared slot carries no orphan freshness. NOTE: after §2.1b the refresher
    // validate path marks-stale instead of clearing, so this has no in-tree
    // caller on the live path; kept for explicit-clear callers/tests.
    this.db
      .prepare("UPDATE sessions SET resume_type = NULL, resume_token = NULL, resume_provenance = NULL, resume_last_verified = NULL, resume_last_probe_status = NULL, resume_rotated_from = NULL, resume_rotated_process = NULL WHERE id = ?")
      .run(sessionId);
  }

  /** Test durable identity without returning the stored credential or changing
   *  its provenance. An equal protected token needs no lower-ranked write. */
  resumeTokenMatches(sessionId: string, type: string, token: string): boolean {
    if (!type.trim() || !token.trim()) return false;
    return Boolean(this.db.prepare(
      "SELECT 1 FROM sessions WHERE id = ? AND resume_type = ? AND resume_token = ?",
    ).get(sessionId, type, token));
  }

  /** Raw session rows holding `token` (trimmed match) under `type`, unfiltered by archive state or seat (workspaces-43k2.78 F214). */
  sessionRowsHoldingResumeToken(type: string, token: string): ResumeTokenHolderRow[] {
    const rows = this.db.prepare<[string, string], ResumeTokenHolderDbRow>(
      "SELECT o.id AS session_id, o.node_id, o.session_name, o.resume_token, " +
        "(r.id IS NOT NULL AND r.archived_at IS NULL) AS has_live_rig " +
        "FROM sessions o /* dnec: resume token holders */ LEFT JOIN nodes n ON n.id = o.node_id LEFT JOIN rigs r ON r.id = n.rig_id " +
        "WHERE o.resume_type = ? AND trim(o.resume_token) = ?",
    ).all(type, token.trim());
    return rows.map((row) => ({
      sessionId: row.session_id,
      nodeId: row.node_id,
      sessionName: row.session_name,
      resumeToken: row.resume_token,
      hasLiveRig: row.has_live_rig !== 0,
    }));
  }

  /** Stored resume facts for one session row, or null when absent (workspaces-43k2.78 F214). */
  resumeFactsOf(sessionId: string): SessionResumeFacts | null {
    const row = this.db.prepare<[string], SessionResumeFactsDbRow>(
      "SELECT id AS session_id, node_id, resume_type, resume_token FROM sessions WHERE id = ?",
    ).get(sessionId);
    if (!row) return null;
    return {
      sessionId: row.session_id,
      nodeId: row.node_id,
      resumeType: row.resume_type,
      resumeToken: row.resume_token,
    };
  }

  /** Stored `continuity_outcome` of the node backing `sessionId`, or null when unset/absent (workspaces-43k2.78 F214). */
  continuityOutcomeOfSession(sessionId: string): string | null {
    const row = this.db.prepare<[string], SessionContinuityOutcomeDbRow>(
      "SELECT n.continuity_outcome FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE s.id = ?",
    ).get(sessionId);
    return row ? row.continuity_outcome : null;
  }

  /** The write primitives' check: held elsewhere, or unreadable (refused: fail closed, as sl1's forkClaimsHeldToken). */
  private resumeTokenHeldElsewhere(sessionId: string, type: string, token: string): boolean {
    try {
      return findResumeTokenHoldersElsewhere(this, sessionId, type, token).length > 0;
    } catch {
      return true;
    }
  }

  /** OPR.0.4.0.22 — resolve a canonical session name to the context needed to
   *  set its resume token: the latest session row + its node's runtime + the
   *  current resume provenance. Match inventory's ID ordering: the monotonic
   *  factory preserves registration order through clock rollback in this daemon.
   *  Returns null when no session matches. */
  findResumeContextByName(sessionName: string): {
    sessionId: string;
    nodeId: NodeId;
    rigId: RigId;
    runtime: string | null;
    currentProvenance: string | null;
  } | null {
    const latest = this.sessionNameLookup.latest(sessionName);
    const row = latest ? this.db.prepare(
      `SELECT s.id as session_id, s.node_id, n.rig_id, n.runtime, s.resume_provenance
       FROM sessions s
       JOIN nodes n ON n.id = s.node_id
       WHERE s.id = ?`
    ).get(latest.id) as {
      session_id: string;
      node_id: NodeId;
      rig_id: RigId;
      runtime: string | null;
      resume_provenance: string | null;
    } | undefined : undefined;
    if (!row) return null;
    return {
      sessionId: row.session_id,
      nodeId: row.node_id,
      rigId: row.rig_id,
      runtime: row.runtime,
      currentProvenance: row.resume_provenance ?? null,
    };
  }

  /** Preserve a resume target that was attempted but not verified.
   *
   * Attention outcomes include live chooser prompts, runner exits, and
   * readiness timeouts, so reaching one cannot certify the token as resumable.
   * Only fill an empty session row: a concurrent hook/operator write is
   * stronger evidence and must win. */
  recordResumeAttempt(sessionId: string, type: string, token: string): boolean {
    const target = resumeAttemptTarget(type, token);
    if (!target) return false;
    return this.db.transaction((): boolean => {
      const read = this.readStoredResume(sessionId);
      const plan = decideResumeAttempt({ heldElsewhere: this.resumeTokenHeldElsewhere(sessionId, target.type, target.token), stored: read.fact }, target);
      if (plan.action === "refuse") return false;
      if (plan.action === "unreadable") throw read.fault;
      return this.db
        .prepare(
          "UPDATE sessions SET resume_type = ?, resume_token = ?, resume_provenance = NULL, " +
            "resume_last_verified = NULL, resume_last_probe_status = NULL, resume_rotated_from = NULL, resume_rotated_process = NULL WHERE id = ?",
        )
        .run(plan.type, plan.token, sessionId).changes > 0;
    }).immediate();
  }

  /** The row's stored resume state, as the write policies read it; a faulting read is recorded as "unreadable" with its error, for the adapter to rethrow if the decision reaches it. */
  private readStoredResume(sessionId: string): { fact: StoredResumeFact; fault: unknown } {
    try {
      return { fact: this.storedResume(sessionId), fault: null };
    } catch (fault) {
      return { fact: "unreadable", fault };
    }
  }

  private storedResume(sessionId: string): StoredResume | null {
    const row = this.db.prepare("SELECT resume_type, resume_token, resume_provenance, resume_last_verified, resume_last_probe_status FROM sessions WHERE id = ?").get(sessionId) as
      { resume_type: string | null; resume_token: string | null; resume_provenance: string | null; resume_last_verified: string | null; resume_last_probe_status: string | null } | undefined;
    return row ? { type: row.resume_type, token: row.resume_token, provenance: row.resume_provenance, lastVerified: row.resume_last_verified, probeStatus: row.resume_last_probe_status } : null;
  }

  /** Mark the session named by a domain-minted `ResumeUnprovenMark` unproven and clear its freshness stamp; unminted values are refused (workspaces-43k2.78 F214). */
  setResumeUnproven(mark: ResumeUnprovenMark): boolean {
    const sessionId = unprovenMarkSessionOf(mark);
    if (sessionId === null) return false;
    return this.db.prepare(
      `UPDATE sessions SET resume_last_probe_status = '${UNPROVEN_RESUME_STATUS}', resume_last_verified = NULL WHERE id = ?`,
    ).run(sessionId).changes > 0;
  }

  /** OF-162: native evidence that the conversation exists (a prompt was submitted in the current generation, so Claude
   *  has persisted its transcript). Lifts only the `unproven` mark; any other status is left as it was. Only a proof the
   *  resume-proof rule minted lifts it (workspaces-a01a): anything else is refused and nothing is written. */
  confirmResumeProven(proof: ResumeProof): boolean {
    const sessionId = provenSessionOf(proof);
    if (sessionId === null) return false;
    return this.db.prepare(
      "UPDATE sessions SET resume_last_verified = datetime('now'), resume_last_probe_status = 'resumable' " +
      `WHERE id = ? AND resume_last_probe_status = '${UNPROVEN_RESUME_STATUS}'`,
    ).run(sessionId).changes > 0;
  }

  /** OPR.0.4.3.20 FR-6 — record a live resume-probe outcome WITHOUT clearing the
   *  token. On `resumable` it stamps the freshness marker (equal-value-refresh);
   *  on `not_resumable` / `inconclusive` it marks the PRESENT token stale so the
   *  restore plan surfaces it as `stale/unverified — re-verify` (never a silent
   *  null). This replaces the old clear-on-not-resumable behavior (§2.1b) — the
   *  token stays put; FR-7's blank/fresh rollback catches an actually-unresumable
   *  token at restore time. */
  markResumeProbeResult(sessionId: string, status: "resumable" | "not_resumable" | "inconclusive"): void {
    if (status === "resumable") {
      this.db
        .prepare("UPDATE sessions SET resume_last_verified = datetime('now'), resume_last_probe_status = 'resumable' WHERE id = ?")
        .run(sessionId);
      return;
    }
    this.db
      .prepare("UPDATE sessions SET resume_last_probe_status = ? WHERE id = ?")
      .run(status, sessionId);
  }

  /** workspaces-ry8a: equal-value evidence re-stamps freshness unless the stored id is unproven; workspaces-gwp2: and only when the
   *  stored credential, type and id, is still the one the evidence named (the domain's equalValueRestampPermitted). The read and the
   *  write are one transaction. */
  restampResumeFreshness(sessionId: string, observedType: string, observedToken: string): boolean {
    return this.db.transaction((): boolean => {
      if (!equalValueRestampPermitted(this.storedResume(sessionId), { type: observedType, token: observedToken })) return false;
      return this.db
        .prepare("UPDATE sessions SET resume_last_verified = datetime('now'), resume_last_probe_status = 'resumable' WHERE id = ?")
        .run(sessionId).changes > 0;
    }).immediate();
  }

  /** The resume launch armed for this row and not yet consumed by a hook, if any. */
  armedResumeLaunch(sessionId: string): string | null {
    const trimmed = (this.db.prepare("SELECT resume_launch_token FROM sessions WHERE id = ?").get(sessionId) as
      { resume_launch_token: string | null } | undefined)?.resume_launch_token?.trim();
    return trimmed !== undefined && trimmed.length > 0 ? trimmed : null;
  }

  /** Arm the launch about to resume `token` in this row's Claude process (null for a fresh launch).
   *  Recorded before the launch, since the SessionStart hook can land before the launch returns. It
   *  certifies nothing: it only lets the first hook after this launch name the token it replaced. */
  recordResumeLaunch(sessionId: string, token: string | null): void {
    const trimmed = token?.trim();
    this.db.prepare("UPDATE sessions SET resume_launch_token = ?, resume_launch_process = NULL WHERE id = ?").run(trimmed !== undefined && trimmed.length > 0 ? trimmed : null, sessionId);
  }

  /** The process the launch path observed starting on `token`, right after that launch succeeded
   *  (`observeClaudeResumeLaunch`). Only a rotation whose hook came from this process counts. */
  recordResumeLaunchProcess(sessionId: string, token: string, process: ClaudeLaunchedProcess): void {
    this.db.prepare("UPDATE sessions SET resume_launch_process = ? WHERE id = ?")
      .run(JSON.stringify({ token: token.trim(), pid: process.pid, startedAt: process.startedAt }), sessionId);
  }

  /** True when this row's hook-recorded resume rotation started from `token`. */
  resumeRotationRecorded(sessionId: string, token: string | null, from: string | null): boolean {
    return this.db.prepare("SELECT 1 FROM sessions WHERE id = ? AND resume_token = ? AND resume_rotated_from = ?").get(sessionId, token, from) !== undefined;
  }

  claudeResumeRotatedFrom(sessionId: string, token: string): boolean {
    const row = this.db.prepare(
      `SELECT ${CLAUDE_RESUME_ROTATION_COLUMNS} FROM sessions WHERE id = ? AND resume_type = 'claude_id'`,
    ).get(sessionId) as Parameters<typeof claudeResumeRotation>[0];
    return claudeResumeRotation(row)?.token === token.trim();
  }

  /** updateResumeToken, saying why a write did not happen (workspaces-dnec, verify-qa2 F1-F5): a caller that reports or records the
   *  outcome reads this, so a refused write is never reported as persisted. `held_by_other_seat` names the seats (never the token). */
  writeResumeToken(sessionId: string, type: string, token: string, provenance?: ResumeWriteProvenance,
    opts?: { allowHeldByOtherSeat?: boolean }): ResumeTokenWrite {
    return this.db.transaction((): ResumeTokenWrite => {
      const input = { type, token, provenance, allowHeldByOtherSeat: opts?.allowHeldByOtherSeat };
      let holdersElsewhere: string[] | null = [];
      if (opts?.allowHeldByOtherSeat !== true && typeof token === "string") {
        try {
          holdersElsewhere = findResumeTokenHoldersElsewhere(this, sessionId, type, token);
        } catch {
          holdersElsewhere = null; // fail closed, as resumeTokenHeldElsewhere
        }
      }
      const read = this.readStoredResume(sessionId);
      const plan = decideResumeTokenWrite({ holdersElsewhere, stored: read.fact }, input);
      if (plan.action === "refuse") return plan.refusal;
      if (plan.action === "unreadable") throw read.fault;
      // workspaces-dgrz: true only when the UPDATE changed a row. An unchanged token re-written on a real row still changes it (the stamps below), so it stays a write.
      // OPR.0.4.3.20 FR-6 stamp-on-verify (+ equal-value-refresh) and OF-162 (the unproven re-write) are the plan's `certify`; the rotation drop is its `clearRotation`.
      const changed = this.db
        .prepare(
          "UPDATE sessions SET resume_type = ?, resume_token = ?, resume_provenance = COALESCE(?, resume_provenance), " +
            "resume_last_verified = CASE WHEN ? THEN datetime('now') ELSE resume_last_verified END, " +
            "resume_last_probe_status = CASE WHEN ? THEN 'resumable' ELSE resume_last_probe_status END, " +
            "resume_rotated_from = CASE WHEN ? THEN NULL ELSE resume_rotated_from END, " +
            "resume_rotated_process = CASE WHEN ? THEN NULL ELSE resume_rotated_process END WHERE id = ?",
        )
        .run(plan.type, plan.token, plan.provenance, plan.certify ? 1 : 0, plan.certify ? 1 : 0, plan.clearRotation ? 1 : 0, plan.clearRotation ? 1 : 0, sessionId).changes > 0;
      return changed ? { written: true } : { written: false, reason: "no_row" };
    }).immediate();
  }

  /** U12c-4c / workspaces-43k2.25 (F139): probe the tenure table through the adapter's schema shape helper without minting an empty NodeId or adding SQL literals. */
  tenureLedgerAvailable(): boolean {
    try {
      return occupantTenuresSchemaShape(this.db).exists;
    } catch {
      return false;
    }
  }

  // U12c-4b: the hook identity writes, copied verbatim from SessionRegistry (the decision itself is the domain function in resume-identity.ts).

  /** workspaces-sl1: does a session row other than `sessionId` hold this id? Needs no fork state (nodes.continuity_outcome). */
  isTokenHeldByAnotherRow(sessionId: string, type: string, token: string): boolean {
    return Boolean(this.db.prepare(
      "SELECT 1 FROM sessions WHERE id != ? AND resume_type = ? AND resume_token = ? LIMIT 1",
    ).get(sessionId, type, token));
  }

  /** Does the node have a session row other than `sessionId`? Unreadable counts as yes (fail closed). */
  seatHasOtherSession(nodeId: NodeId, sessionId: string): boolean {
    try {
      return this.readSeatHasOtherSession(nodeId, sessionId);
    } catch {
      return true;
    }
  }

  private readSeatHasOtherSession(nodeId: NodeId, sessionId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM sessions WHERE node_id = ? AND id != ? LIMIT 1").get(nodeId, sessionId));
  }

  /** U12c-4b: the facts a resume-identity decision needs, read in one transaction (a fault in any read is returned as an unreadable fact, never thrown: the decision owns the fail-closed rules). */
  resumeIdentityFacts(query: ResumeIdentityQuery): ResumeIdentityRecordFacts {
    return this.db.transaction((): ResumeIdentityRecordFacts => {
      let tenure: TenureFact;
      try {
        const current = this.currentTenureOf(query.seat);
        const currentGeneration = current?.generationUuid ?? null;
        // The current tenure is registered by definition: the registered-generations read happens only for another generation, as the base did, so a fault in it cannot unseat "current".
        const generationRegistered = !query.generation ? false : currentGeneration === query.generation ? true : this.generationRegisteredOn(query.seat, query.generation);
        tenure = { readable: true, currentGeneration, generationRegistered };
      } catch {
        let seatHasOtherSession: boolean | null;
        try {
          seatHasOtherSession = this.readSeatHasOtherSession(query.seat, query.session);
        } catch {
          seatHasOtherSession = null;
        }
        tenure = { readable: false, seatHasOtherSession };
      }
      let forkClaimsHeldToken: boolean | null = false;
      let tokenHeldByAnotherRow: boolean | null = false;
      if (query.token !== null) {
        try {
          forkClaimsHeldToken = isForkClaimingHeldToken(this, query.session, query.type, query.token);
        } catch {
          forkClaimsHeldToken = null;
          try {
            tokenHeldByAnotherRow = this.isTokenHeldByAnotherRow(query.session, query.type, query.token);
          } catch {
            tokenHeldByAnotherRow = null;
          }
        }
      }
      const trimmedArmed = (this.db.prepare("SELECT resume_launch_token FROM sessions WHERE id = ?").get(query.session) as { resume_launch_token: string | null } | undefined)?.resume_launch_token?.trim();
      const armed = trimmedArmed !== undefined && trimmedArmed.length > 0 ? trimmedArmed : null;
      return { tenure, forkClaimsHeldToken, tokenHeldByAnotherRow, armedLaunch: armed };
    })();
  }

  /** Apply an accepted identity as the decision planned it (#1077, workspaces-o9o.72): the write at hook rank, then, when the plan consumes the launch, clear it and, when the plan carries a rotation and the token was actually written, record it. */
  applyResumeIdentityWrite(sessionId: string, type: string, token: string, launch: ResumeLaunchPlan | null): boolean {
    return this.db.transaction(() => {
      const written = this.writeResumeToken(sessionId, type, token, "hook").written;
      if (launch?.consumeLaunch) {
        this.db.prepare("UPDATE sessions SET resume_launch_token = NULL WHERE id = ?").run(sessionId);
        if (written && launch.rotation) {
          this.db.prepare("UPDATE sessions SET resume_rotated_from = ?, resume_rotated_process = ? WHERE id = ?").run(launch.rotation.from, JSON.stringify(launch.rotation.process), sessionId);
        }
      }
      return written;
    }).immediate();
  }

}

/** The tenure schema probe is owned by the session-records adapter. */
export function occupantTenuresSchemaShape(db: Database.Database): { exists: boolean; hasConversation: boolean } {
  const cols = db.prepare("PRAGMA table_info(occupant_tenures)").all() as { name: string }[];
  return { exists: cols.length > 0, hasConversation: cols.some((c) => c.name === "conversation_uuid") };
}

export function tenuresHaveConversationColumn(db: Database.Database): boolean {
  return occupantTenuresSchemaShape(db).hasConversation;
}
