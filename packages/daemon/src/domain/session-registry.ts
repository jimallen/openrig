import type Database from "better-sqlite3";
import { findLatestSessionNameMatch } from "./latest-session-name-match.js";
import { hasTerminalAddress } from "./binding-pane.js";
import { sameProcessIdentity } from "./process-start-clock.js";
import { mintSessionRowId } from "./session-row-id.js";
import { randomUUID } from "node:crypto";

const ulid = mintSessionRowId;
import type { Session, Binding, BindingFields } from "./types.js";
import { validateSessionName, validateClaimedSessionName, MAX_CLAIMED_SESSION_NAME_LENGTH, type SessionName } from "./session-name.js";
import { formatWatchdogRegistrationError } from "./watchdog-auto-registration.js";
import { canTransitionStartup, isStartupStatus, type StartupStatus } from "./startup-status.js";
import { canTransition, isSessionStatus, sqlStatusList, type SessionStatus, LIVE_SESSION_STATUSES } from "./session-status.js";

/** What a status transition did: written, an explicit no-op (the row is already at, or past, the target), or refused with a reason. */
export type StatusTransitionResult = { ok: true; noop?: true } | { ok: false; reason: string };
import type { ClaudeLaunchedProcess, ClaudeResumeRotation } from "./native-process-lineage.js";
import type { RigId } from "./rig-id.js";
import type { NodeId } from "./node-id.js";
import { provenSessionOf, type ResumeProof } from "./resume-proof.js";

// GHOST-STAGE atom-B (P12 3548d8eb) — the occupant-generation tenure.
/** How a Claude session began, as its SessionStart hook reports it (recordHookSessionIdentity). */
export interface ClaudeHookEvidence {
  source: string | null;
  currentGeneration: boolean;
  resumeLaunch?: string | null;
  launchedProcess?: ClaudeLaunchedProcess | null;
  /** The process table could not be read, so whether this hook came from the launched process is unknown (o9o.72). */
  launchedProcessUnknown?: boolean;
}

/** workspaces-sl1: what a Claude or Codex hook reports about its conversation, as recordHookResumeIdentity takes it. */
export interface HookResumeIdentity {
  runtime: string | null;
  type: string;
  token: string;
  /** Claude only: how the session began, for recordHookSessionIdentity. */
  claude?: ClaudeHookEvidence;
}

/** workspaces-kpp: the runtimes whose session identity comes from OpenRig's own runner (RPC get_state), which always carries the
 *  occupant generation it was launched with. Their identity is written only for the node's registered current occupant: none is
 *  held for a launch in flight and none is written for a seat with no tenure, unlike a Claude or Codex hook. */
const RUNNER_REPORTED_RUNTIMES: ReadonlySet<string> = new Set(["pi", "omp"]);

/** Why a runner's session identity was refused before any write (the route answers each with its own status and words). */
export type RunnerIdentityRefusal = "generation_unverifiable" | "generation_unresolvable" | "generation_mismatch" | "generation_resolver_error";

/** workspaces-kpp: the one resume-identity decision's answer. `refused` only under the runner policy; otherwise the identity was
 *  accepted and `written` says whether this row's token now came from it. */
export type ResumeIdentityDecision = { refused: RunnerIdentityRefusal } | { refused: null; written: boolean };

export type OccupantKind = "initial" | "handover" | "adopt" | "fresh";
export interface OccupantTenure {
  id: string;
  nodeId: NodeId;
  generationOrdinal: number;
  generationUuid: string;
  kind: OccupantKind;
  nativeSessionIdAtBoot: string | null;
  bootAt: string;
  /** The conversation this tenure belongs to: its own generation unless the launch resumed its predecessor's (see `mintOccupantTenure`). */
  conversationUuid: string;
}
interface OccupantTenureRow {
  id: string;
  node_id: NodeId;
  generation_ordinal: number;
  generation_uuid: string;
  kind: string;
  native_session_id_at_boot: string | null;
  boot_at: string;
  conversation_uuid?: string | null;
}

/** OF-162: the probe status of a resume id the runtime has not yet proved it persisted. Claude writes a transcript only
 *  after the first message, so the id its SessionStart hook reports names no conversation until a prompt is submitted. */
export const UNPROVEN_RESUME_STATUS = "unproven";

/** A token write that changes the value invalidates what was known about how the old one began. */
export const CLEAR_ROTATION_ON_TOKEN_CHANGE =
  "resume_rotated_from = CASE WHEN resume_token IS ? THEN resume_rotated_from ELSE NULL END, " +
  "resume_rotated_process = CASE WHEN resume_token IS ? THEN resume_rotated_process ELSE NULL END";

/** The columns `claudeResumeRotation` reads. */
export const CLAUDE_RESUME_ROTATION_COLUMNS = "resume_token, resume_provenance, resume_rotated_from, resume_rotated_process, resume_launch_process";

function launchedProcess(json: string | null | undefined): (ClaudeLaunchedProcess & { token?: unknown }) | null {
  try {
    const process = JSON.parse(json ?? "null") as (Partial<ClaudeLaunchedProcess> & { token?: unknown }) | null;
    return process && Number.isInteger(process.pid) && typeof process.startedAt === "string" && process.startedAt
      ? { pid: process.pid!, startedAt: process.startedAt, token: process.token } : null;
  } catch { return null; }
}

/** The rotation a Claude identity proof may accept besides the stored token (#1077): the token
 *  OpenRig launched this row's process to resume, when the first hook after that launch, sent by
 *  that process, said Claude continued it as the stored token; and that process, the only one whose
 *  argv may name it. The hook's process must be the one the launch path itself observed starting on
 *  that token (`resume_launch_process`): a process that replaced it before its hook arrived is not.
 *  Null unless the stored token is still that hook's own record. Callers pass it as `rotation`. */
export function claudeResumeRotation(row: {
  resume_token?: string | null;
  resume_provenance?: string | null;
  resume_rotated_from?: string | null;
  resume_rotated_process?: string | null;
  resume_launch_process?: string | null;
} | null | undefined): ClaudeResumeRotation | null {
  if (!row || row.resume_provenance !== "hook") return null;
  const from = row.resume_rotated_from?.trim();
  if (!from || from === row.resume_token?.trim()) return null;
  const hooked = launchedProcess(row.resume_rotated_process);
  const launch = launchedProcess(row.resume_launch_process);
  if (!hooked || !launch || launch.token !== from || !sameProcessIdentity(launch, hooked)) return null;
  return { token: from, process: { pid: hooked.pid, startedAt: hooked.startedAt } };
}

/** Resume-token provenance precedence (OPR.0.4.0.22; adoption rung added by
 *  OPR.0.4.3.20 FR-3). Higher rank wins; a lower-rank write never overwrites a
 *  higher-rank persisted token.
 *  operator/attested (deliberate set) > hook (runtime self-report) >
 *  adoption (captured at the reconcile/adopt/bind boundary) > scrape (pane).
 *  adoption sits BELOW hook deliberately: a live runtime hook self-report is
 *  fresher than an adoption-time snapshot, so hook must be able to refresh an
 *  adoption token (FR-3 §2.4 — do not freeze the token at adoption time and
 *  reintroduce the staleness the survive slice exists to kill). */
/** workspaces-dnec: the outcome of a resume-token write. A refusal by the holder rule names the seats that hold the token. */
export type ResumeTokenWrite =
  | { written: true }
  | { written: false; reason: "empty_token" | "lower_rank" | "no_row" | "holders_unreadable" }
  | { written: false; reason: "held_by_other_seat"; heldBy: string[] };
export type ResumeTokenRefusal = Extract<ResumeTokenWrite, { written: false }>;

/** The refusals that leave a token the caller derived NOT stored for this seat: the holder rule (or its unreadable check), or a row
 *  that is gone. A lower-rank write keeps a stronger source's token and an empty token was never one, so neither counts. */
export function resumeTokenNotRecorded(write: ResumeTokenWrite): write is ResumeTokenRefusal {
  return !write.written && (write.reason === "held_by_other_seat" || write.reason === "holders_unreadable" || write.reason === "no_row");
}

/** One plain sentence for a refusal, for warnings, logs and route answers. Names seats, never the token. */
export function describeResumeTokenRefusal(refusal: ResumeTokenRefusal): string {
  switch (refusal.reason) {
    case "held_by_other_seat": return `another seat already holds it (${refusal.heldBy.join(", ")}), in a rig that is not archived`;
    case "holders_unreadable": return "could not check whether another seat holds it";
    case "no_row": return "the session row no longer exists";
    case "lower_rank": return "a token from a stronger source is kept";
    case "empty_token": return "the token is empty";
  }
}

/** workspaces-dnec: how an adoption capture event reads a refused write. Only a lower-rank refusal is "preserved" (a stronger
 *  source's token is kept); the holder rule, an unreadable holder check and a gone row are "skipped", each by its own reason. */
export function resumeTokenCaptureRefusal(refusal: ResumeTokenRefusal):
  { outcome: "preserved"; reason: "higher_rank_present" } | { outcome: "skipped"; reason: "held_by_other_seat" | "holders_unreadable" | "no_session_row" | "invalid_token" } {
  switch (refusal.reason) {
    case "lower_rank": return { outcome: "preserved", reason: "higher_rank_present" };
    case "held_by_other_seat": return { outcome: "skipped", reason: "held_by_other_seat" };
    case "holders_unreadable": return { outcome: "skipped", reason: "holders_unreadable" };
    case "no_row": return { outcome: "skipped", reason: "no_session_row" };
    case "empty_token": return { outcome: "skipped", reason: "invalid_token" };
  }
}

export const RESUME_PROVENANCE_RANK: Record<string, number> = {
  scrape: 0,
  adoption: 1,
  hook: 2,
  operator: 3,
};

/** OPR.0.4.3.20 FR-4 — the latest live session per node, shape needed by the
 *  resume-metadata refresher (structurally compatible with ResumeRefreshSession). */
export interface LatestLiveSession {
  nodeId: NodeId;
  sessionId: string;
  sessionName: SessionName;
  status: string;
  runtime: string | null;
  resumeType: string | null;
  resumeToken: string | null;
  cwd: string | null;
  /** `claimed` for a session OpenRig adopted rather than launched. Absent where the reader did not select it. */
  origin?: "claimed" | "launched";
}

/** workspaces-fcw: a node's newest session row as seat handover reads it (latestSessionOf). */
export interface LatestNodeSession {
  id: string;
  session_name: SessionName;
  status: string;
  /** `claimed` for a session OpenRig adopted rather than launched (OF-164). */
  origin?: string | null;
}

export interface WatchdogRegistrationObserver {
  ensure(nodeId: NodeId, sessionName: string): unknown;
  assertCoverage(nodeId: NodeId, sessionName: string): unknown;
  isEligibleSessionName?(sessionName: string): boolean;
  reconcileHandover?(nodeId: NodeId, sessionName: string): unknown;
}

export class SessionRegistry {
  /** workspaces-sl1: each node's in-flight launch (reserveOccupantGeneration), and the id its hook reported while launching. In
   *  memory only: a daemon restart forgets it, and the launch's hooks are then refused as foreign (fail closed). */
  private readonly launches = new Map<string, { generation: string; held: HookResumeIdentity | null }>();

  readonly db: Database.Database;
  private watchdogRegistrationObserver?: WatchdogRegistrationObserver;
  constructor(db: Database.Database, watchdogRegistrationObserver?: WatchdogRegistrationObserver) {
    this.db = db;
    this.watchdogRegistrationObserver = watchdogRegistrationObserver;
  }

  private restorePolicyInheritable?: boolean;
  /** Both tables carry `restore_policy` in every migrated database; reduced-schema fixtures stop short of it. */
  private restorePolicyIsInheritable(): boolean {
    if (this.restorePolicyInheritable === undefined) {
      const has = (table: string) => (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === "restore_policy");
      this.restorePolicyInheritable = has("sessions") && has("nodes");
    }
    return this.restorePolicyInheritable;
  }

  private conversationColumn?: boolean;
  /** Every migrated database carries `occupant_tenures.conversation_uuid` (125); a database from before it keeps every tenure its own conversation. */
  private tenuresHaveConversationColumn(): boolean {
    if (this.conversationColumn === undefined) {
      this.conversationColumn = (this.db.prepare("PRAGMA table_info(occupant_tenures)").all() as Array<{ name: string }>).some((c) => c.name === "conversation_uuid");
    }
    return this.conversationColumn;
  }

  private freshStartColumn?: boolean;
  private claudeHomeColumns?: boolean;

  /** Record on the new session row the Claude config home its seat launches with now (nodes.claude_config_dir; NULL = the daemon's
   *  own). Readers of a running conversation's files key on this, not on the seat's later choice (set-claude-home restarts nothing). */
  private recordLaunchedClaudeHome(sessionId: string, nodeId: NodeId): void {
    if (!this.hasClaudeHomeColumns()) return;
    this.db.prepare("UPDATE sessions SET claude_config_dir = (SELECT claude_config_dir FROM nodes WHERE id = ?) WHERE id = ?").run(nodeId, sessionId);
  }

  private codeModeColumns?: boolean;

  /** workspaces-o9o.123: record on the new session row the seat's Code Mode declaration (nodes.code_mode), the mode a FRESH launch
   *  of it runs in. A launch that continues a conversation (resume, restore, fork) overwrites it with that conversation's recorded
   *  mode once it knows the conversation (StartupOrchestrator, through SessionRecords.conversationCodeModeOf), and a re-adoption carries the old row's. */
  private recordLaunchedCodeMode(sessionId: string, nodeId: NodeId): void {
    if (!this.hasCodeModeColumns()) return;
    this.db.prepare("UPDATE sessions SET code_mode = (SELECT code_mode FROM nodes WHERE id = ?) WHERE id = ?").run(nodeId, sessionId);
  }

  private hasCodeModeColumns(): boolean {
    if (this.codeModeColumns === undefined) {
      const has = (table: string) => (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === "code_mode");
      this.codeModeColumns = has("sessions") && has("nodes");
    }
    return this.codeModeColumns;
  }

  /** The Code Mode the seat's newest session of this name runs in (false: none recorded). A re-adoption of that same live process
   *  (reconcile) carries it to the new row, as it carries the Claude home. */
  launchedCodeModeOf(nodeId: NodeId, sessionName: string): boolean {
    if (!this.hasCodeModeColumns()) return false;
    const row = this.db.prepare("SELECT code_mode AS v FROM sessions WHERE node_id = ? AND session_name = ? ORDER BY rowid DESC LIMIT 1")
      .get(nodeId, sessionName) as { v: number | null } | undefined;
    return row?.v === 1;
  }

  private hasClaudeHomeColumns(): boolean {
    if (this.claudeHomeColumns === undefined) {
      const has = (table: string) => (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === "claude_config_dir");
      this.claudeHomeColumns = has("sessions") && has("nodes");
    }
    return this.claudeHomeColumns;
  }

  /** The Claude home the seat's newest session of this name was launched with (null: none recorded, or the daemon's own). A
   *  re-adoption of that same live process (reconcile, crash-cart, topology converge) carries it to the new row. */
  launchedClaudeHomeOf(nodeId: NodeId, sessionName: string): string | null {
    if (!this.hasClaudeHomeColumns()) return null;
    const row = this.db.prepare("SELECT claude_config_dir AS dir FROM sessions WHERE node_id = ? AND session_name = ? ORDER BY rowid DESC LIMIT 1")
      .get(nodeId, sessionName) as { dir: string | null } | undefined;
    return row?.dir ?? null;
  }
  /** Every migrated database carries `sessions.fresh_start`; reduced-schema fixtures stop short of it. */
  private sessionsHaveFreshStartColumn(): boolean {
    if (this.freshStartColumn === undefined) {
      this.freshStartColumn = (this.db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).some((c) => c.name === "fresh_start");
    }
    return this.freshStartColumn;
  }

  setWatchdogRegistrationObserver(observer: WatchdogRegistrationObserver): void {
    this.watchdogRegistrationObserver = observer;
  }

  registerSession(
    nodeId: NodeId,
    sessionName: SessionName,
    kind: OccupantKind = "initial",
    reservedGeneration?: string | null,
    freshStart = false,
    /** The launch resumes the seat's saved conversation: the generation is new (a restart supersedes what is bound to the one before), the
     *  conversation is the predecessor's. False for every launch that starts one: a first boot, `--fresh`, a rebuild, a handover. */
    continuesConversation = false,
  ): Session {
    if (!validateSessionName(sessionName)) {
      throw new Error(
        `Invalid session name "${sessionName}": must match legacy r{NN}-{suffix} or canonical {pod}-{member}@{rig} format with allowed characters (a-z, A-Z, 0-9, -, _, ., @)`
      );
    }

    const id = ulid();
    // A new occupant inherits its seat's restore policy. Without this every session after the first fell back to the
    // column default (`resume_if_possible`), so a terminal seat (`checkpoint_only`, never has a resume token) came back
    // from each restart as a seat that "had a session but no token" and stopped for a decision forever.
    if (this.restorePolicyIsInheritable()) {
      this.db
        .prepare(
          "INSERT INTO sessions (id, node_id, session_name, restore_policy) VALUES (?, ?, ?, COALESCE((SELECT restore_policy FROM nodes WHERE id = ?), 'resume_if_possible'))"
        )
        .run(id, nodeId, sessionName, nodeId);
    } else {
      this.db
        .prepare(
          "INSERT INTO sessions (id, node_id, session_name) VALUES (?, ?, ?)"
        )
        .run(id, nodeId, sessionName);
    }
    // A fresh launch, by any route, is the operator's choice not to continue an earlier conversation. Record that on
    // the row so a failed one cannot later be read as an ordinary failed launch (active-occupant.ts).
    if ((kind === "fresh" || freshStart) && this.sessionsHaveFreshStartColumn()) {
      this.db.prepare("UPDATE sessions SET fresh_start = 1 WHERE id = ?").run(id);
    }
    this.recordLaunchedClaudeHome(id, nodeId);
    this.recordLaunchedCodeMode(id, nodeId);
    this.mintOccupantTenureBestEffort(nodeId, kind, reservedGeneration, continuesConversation); // atom-B: mint this occupant generation
    this.observeWatchdogRegistration(nodeId, sessionName, kind);
    return this.rowToSession(
      this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow
    );
  }

  /** Register a claimed session — skips naming validation, sets origin='claimed', startup_status='ready'.
   *  `origin` says who started the process: 'claimed' (the default) for a session the person started and OpenRig adopted;
   *  'launched' for a handover successor OpenRig itself launched (OF-155 review: every origin='claimed' reader, such as
   *  rig seat stop refusing and rig down leaving the session running, means "a session the person started"). */
  registerClaimedSession(
    nodeId: NodeId,
    sessionName: string,
    kind: OccupantKind = "adopt",
    reservedGeneration?: string | null,
    origin: "claimed" | "launched" = "claimed",
    /** The home the claimed process was launched with, when the caller knows it (a re-adopted process OpenRig launched). */
    launchedClaudeHome?: string | null,
    /** workspaces-o9o.123: the Code Mode that re-adopted process runs in, when the caller knows it. */
    launchedCodeMode?: boolean,
  ): Session {
    if (!validateClaimedSessionName(sessionName)) {
      throw new Error(
        `Invalid claimed session name "${sessionName.slice(0, 40).replace(/[^\x20-\x7e]/g, "?")}${sessionName.length > 40 ? "..." : ""}": allowed characters are a-z, A-Z, 0-9, -, _, ., @, at most ${MAX_CLAIMED_SESSION_NAME_LENGTH} of them`,
      );
    }
    const id = ulid();
    // A claimed session (claim, self-attach, handover) is a new occupant of the same seat, so it inherits the seat's
    // restore policy exactly as `registerSession` does.
    if (this.restorePolicyIsInheritable()) {
      this.db
        .prepare(
          "INSERT INTO sessions (id, node_id, session_name, status, origin, startup_status, restore_policy) VALUES (?, ?, ?, 'running', ?, 'ready', COALESCE((SELECT restore_policy FROM nodes WHERE id = ?), 'resume_if_possible'))"
        )
        .run(id, nodeId, sessionName, origin, nodeId);
    } else {
      this.db
        .prepare(
          "INSERT INTO sessions (id, node_id, session_name, status, origin, startup_status) VALUES (?, ?, ?, 'running', ?, 'ready')"
        )
        .run(id, nodeId, sessionName, origin);
    }
    // A successor OpenRig launched (a handover) ran with the seat's home; a session the person started and OpenRig claimed did not
    // necessarily, so it records none (the daemon's own selection is what its readers assume).
    if (origin === "launched") this.recordLaunchedClaudeHome(id, nodeId);
    else if (launchedClaudeHome && this.hasClaudeHomeColumns()) {
      this.db.prepare("UPDATE sessions SET claude_config_dir = ? WHERE id = ?").run(launchedClaudeHome, id);
    }
    // workspaces-o9o.123: a successor OpenRig launched starts from the seat's declaration (the handover overwrites it with a forked
    // conversation's mode); a claimed session's mode is unknown (NULL), unless the caller re-adopts a process it knows (reconcile).
    if (origin === "launched") this.recordLaunchedCodeMode(id, nodeId);
    else if (launchedCodeMode && this.hasCodeModeColumns()) {
      this.db.prepare("UPDATE sessions SET code_mode = 1 WHERE id = ?").run(id);
    }
    this.mintOccupantTenureBestEffort(nodeId, kind, reservedGeneration); // atom-B: mint this occupant generation
    this.observeWatchdogRegistration(nodeId, sessionName, kind);

    return this.rowToSession(
      this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow
    );
  }

  /**
   * atom-B — mint (or CONTINUE) the occupant-generation tenure for a node. RELAUNCH is a CONTINUATION:
   * if the same native session id is already recorded for this node, return the existing tenure WITHOUT
   * minting a new generation. A new occupant (initial/handover/adopt, or a new/unknown native session)
   * mints the next generation_ordinal with a fresh generation_uuid. Append-only — the ledger is never
   * mutated. (Relaunch also naturally continues by NOT re-calling the register verbs; the native-session
   * dedup here is the safety net for a re-register.)
   */
  /** atom-B — mint the occupant tenure at a register verb, but FAIL-ISOLATED: a session registration
   *  (a core operation) must NOT die because the additive occupant-generation ledger write failed
   *  (e.g. a db that has not run migration 060). On failure we LOG loudly (once per process — a
   *  missing ledger table in production is a visible defect) and let the register succeed;
   *  generation-scoped consumers degrade to loud-pending, never a silent-wrong. Direct callers that
   *  REQUIRE the tenure use `mintOccupantTenure` (which throws). */
  private mintOccupantTenureBestEffort(
    nodeId: NodeId,
    kind: OccupantKind,
    reservedGeneration?: string | null,
    continuesConversation = false,
  ): void {
    try {
      this.mintOccupantTenure(nodeId, kind, null, reservedGeneration, continuesConversation);
    } catch (e) {
      if (!SessionRegistry.tenureMintWarned) {
        SessionRegistry.tenureMintWarned = true;
        // Attributable (node_id + kind/verb) so a failed mint is traceable from logs (orch note 1);
        // once-per-process to avoid spamming a stale-migration db, but the FIRST failure pins the node.
        console.warn(
          `[session-registry] occupant-tenure mint FAILED for node_id="${nodeId}" (kind=${kind}): ${(e as Error).message} — ` +
            `registration proceeds, but generation-scoped ghost-stage protection is UNAVAILABLE for this node. ` +
            `Ensure migration 060_occupant_tenures ran. (Further mint failures suppressed this process.)`,
        );
      }
    }
  }
  private static tenureMintWarned = false;

  /** Public for SqliteSessionRecords's register verbs (TRANSITIONAL until U12c-6b-4 moves the observer to the adapter). */
  observeWatchdogRegistration(nodeId: NodeId, sessionName: string, kind: OccupantKind): void {
    const observer = this.watchdogRegistrationObserver;
    if (!observer) return;
    if (observer.isEligibleSessionName?.(sessionName) === false) {
      if (kind === "handover" && observer.reconcileHandover) {
        this.runWatchdogEnsure(nodeId, sessionName, () => observer.reconcileHandover!(nodeId, sessionName));
      }
      return;
    }
    this.runWatchdogEnsure(nodeId, sessionName, () => observer.ensure(nodeId, sessionName));
    try {
      observer.assertCoverage(nodeId, sessionName);
    } catch (error) {
      console.warn(
        `[session-registry] watchdog coverage FAILED for node_id="${nodeId}" ` +
        `session="${sessionName}": ${formatWatchdogRegistrationError(error)}`,
      );
    }
  }

  private runWatchdogEnsure(nodeId: NodeId, sessionName: string, ensure: () => unknown): void {
    try {
      ensure();
    } catch (error) {
      if (!SessionRegistry.watchdogEnsureWarned) {
        SessionRegistry.watchdogEnsureWarned = true;
        console.warn(
          `[session-registry] watchdog auto-registration FAILED for node_id="${nodeId}" ` +
          `session="${sessionName}": ${formatWatchdogRegistrationError(error)} ` +
          `(further ensure failures suppressed this process)`,
        );
      }
    }
  }
  private static watchdogEnsureWarned = false;

  /** Reserve the generation that a managed process will carry before it starts. The capability probe
   * is read-only: a failed/missing ledger yields null and launch continues without fabricating state.
   * workspaces-sl1: the reservation is also the node's IN-FLIGHT LAUNCH (in memory only, so a daemon restart forgets it): until
   * the registration that consumes it, a hook naming this generation writes no row and its id is held for that registration
   * (applyHeldLaunchIdentity). A failed launch drops it (abandonLaunch). */
  reserveOccupantGeneration(nodeId: NodeId): string | null {
    try {
      this.db.prepare("SELECT 1 FROM occupant_tenures LIMIT 1").get();
    } catch {
      return null;
    }
    const generation = randomUUID();
    this.launches.set(nodeId, { generation, held: null });
    return generation;
  }

  /** workspaces-sl1: the generation of the node's launch in flight (reserved, not yet registered or dropped); null for none. */
  inFlightLaunch(nodeId: NodeId): string | null {
    return this.launches.get(nodeId)?.generation ?? null;
  }

  /** U12c-4b: the hook identity a launch in flight holds for the registration that consumes it (the LaunchStanding view of the ledger this class still keeps until U12c-4c). Only the node's in-flight generation holds; any other holds nothing (false). */
  holdLaunchIdentity(nodeId: NodeId, generation: string, identity: HookResumeIdentity): boolean {
    const launch = this.launches.get(nodeId);
    if (!launch || launch.generation !== generation) return false;
    launch.held = identity;
    return true;
  }

  /** workspaces-sl1: a launch that will not register drops its reservation and anything its hook reported. Its generation is then
   *  refused like any other a node with a current tenure did not register. */
  abandonLaunch(nodeId: NodeId, generation: string | null): void {
    if (generation && this.launches.get(nodeId)?.generation === generation) this.launches.delete(nodeId);
  }

  /** workspaces-sl1: the registration that consumed `generation` (now the node's current tenure) applies the id its launch's hook
   *  reported while launching, onto `sessionId`, through the same decision as a live hook (the fork-claim rule included). Call it
   *  once the row exists and the node's continuity is recorded. True when an id was written. Never throws. */
  applyHeldLaunchIdentity(nodeId: NodeId, sessionId: string, generation: string | null): boolean {
    const launch = generation ? this.launches.get(nodeId) : undefined;
    if (!launch || launch.generation !== generation) return false;
    this.launches.delete(nodeId);
    if (!launch.held) return false;
    try {
      return this.recordHookResumeIdentity({ ...launch.held, sessionId, nodeId, generation });
    } catch {
      return false;
    }
  }

  /** True only when this exact generation is registered for this exact node. Throws on ledger faults so
   * callers can preserve the distinct generation_resolver_error verdict. */
  isOccupantGenerationRegistered(nodeId: NodeId, generationUuid: string): boolean {
    return Boolean(this.db.prepare(
      "SELECT 1 FROM occupant_tenures WHERE node_id = ? AND generation_uuid = ? LIMIT 1",
    ).get(nodeId, generationUuid));
  }

  mintOccupantTenure(
    nodeId: NodeId,
    kind: OccupantKind,
    nativeSessionIdAtBoot?: string | null,
    reservedGeneration?: string | null,
    continuesConversation = false,
  ): OccupantTenure {
    if (nativeSessionIdAtBoot != null && nativeSessionIdAtBoot !== "") {
      const existing = this.db
        .prepare(
          "SELECT * FROM occupant_tenures WHERE node_id = ? AND native_session_id_at_boot = ? ORDER BY generation_ordinal DESC LIMIT 1"
        )
        .get(nodeId, nativeSessionIdAtBoot) as OccupantTenureRow | undefined;
      if (existing) return this.rowToTenure(existing); // continuation — no new generation
    }
    const nextOrdinal =
      (((this.db
        .prepare("SELECT MAX(generation_ordinal) AS m FROM occupant_tenures WHERE node_id = ?")
        .get(nodeId) as { m: number | null }).m) ?? 0) + 1;
    const id = ulid();
    const generationUuid = reservedGeneration || randomUUID();
    this.db
      .prepare(
        "INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind, native_session_id_at_boot) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(id, nodeId, nextOrdinal, generationUuid, kind, nativeSessionIdAtBoot ?? null);
    // A resume continues its predecessor's conversation (a first launch has none, so the column stays NULL); any other launch leaves it NULL, which reads
    // as the tenure's own generation.
    // The generation is new either way: lifecycle text bound to the one before still ends.
    if (continuesConversation && this.tenuresHaveConversationColumn()) {
      this.db.prepare(
        `UPDATE occupant_tenures SET conversation_uuid = (
           SELECT coalesce(p.conversation_uuid, p.generation_uuid) FROM occupant_tenures p WHERE p.node_id = ? AND p.generation_ordinal = ?
         ) WHERE id = ?`
      ).run(nodeId, nextOrdinal - 1, id);
    }
    return this.rowToTenure(
      this.db.prepare("SELECT * FROM occupant_tenures WHERE id = ?").get(id) as OccupantTenureRow
    );
  }

  /** The LIVE (latest) occupant generation for a node, or null. Consumers compare an entry's minting
   *  generation_uuid to this to gate stale-generation state (the ghost-stage defect). */
  currentOccupantTenure(nodeId: NodeId): OccupantTenure | null {
    const row = this.db
      .prepare("SELECT * FROM occupant_tenures WHERE node_id = ? ORDER BY generation_ordinal DESC LIMIT 1")
      .get(nodeId) as OccupantTenureRow | undefined;
    return row ? this.rowToTenure(row) : null;
  }

  /** ghost-stage (b): the LIVE occupant generation_uuid for the node currently backing a session
   *  NAME, or null when UNKNOWN (no session row / no node / no tenure — consumers treat null as
   *  UNKNOWN, never as a match against a stale generation). This is the resolver the compaction
   *  enforcer's gen-scoped stage gate consumes. Never throws (a bad lookup returns null). */
  currentOccupantGenerationForSession(sessionName: string): string | null {
    try {
      const row = findLatestSessionNameMatch(this.db, sessionName);
      if (!row) return null;
      return this.currentOccupantTenure(row.node_id)?.generationUuid ?? null;
    } catch {
      return null; // UNKNOWN on any lookup failure (e.g. a db without the tenure ledger)
    }
  }

  private rowToTenure(row: OccupantTenureRow): OccupantTenure {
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

  /** The ONE forward write of a session row's status (workspaces-pocg.6). The row's CURRENT status is read and the move is judged by
   *  the SessionStatus table (session-status.ts): a legal move is written (stamping last_seen_at, and setting `intentionally_stopped`
   *  only for `exited` with `stopIntent`, else clearing it, as the bare setter did); a write onto a row that is already at the target
   *  or already terminal is an explicit no-op that touches ONLY last_seen_at (a stop racing a supersede, an unclaim of an ended row);
   *  anything else is REFUSED: nothing is written, a warning names the move and the caller, and the reason is returned. A caller that
   *  can react (a launch, a stop) may; a best-effort one is safe, because the refused write never lands. */
  transition(sessionId: string, to: SessionStatus, opts?: { stopIntent?: boolean }): StatusTransitionResult {
    const row = this.db.prepare("SELECT status, intentionally_stopped AS stopped FROM sessions WHERE id = ?").get(sessionId) as { status: string; stopped: number } | undefined;
    if (!row) return this.refuseStatusWrite(sessionId, `no session row ${sessionId}`);
    const stopIntent = to === "exited" && opts?.stopIntent === true;
    // A stop already recorded on this exited row is the same stop again: a no-op, not a second write of the mark.
    const verdict = stopIntent && row.status === "exited" && row.stopped === 1 ? { kind: "noop" as const } : canTransition(row.status, to, { stopIntent });
    if (verdict.kind === "refused") return this.refuseStatusWrite(sessionId, verdict.reason);
    if (verdict.kind === "noop") {
      this.db.prepare("UPDATE sessions SET last_seen_at = datetime('now') WHERE id = ?").run(sessionId);
      return { ok: true, noop: true };
    }
    this.db.prepare("UPDATE sessions SET status = ?, intentionally_stopped = ?, last_seen_at = datetime('now') WHERE id = ?").run(to, stopIntent ? 1 : 0, sessionId);
    return { ok: true };
  }

  /** The one BACKWARD write: a compensation that puts a status it captured before a step back, after the step moved the row (restore's
   *  launch-failure rollback; rig down's put-back of a row it ended early after a failed kill). It bypasses the forward table on purpose
   *  and is named so a reviewer sees it. STATUS ONLY, and it clears the stop intent, as the old setter did: the rows it restores are
   *  never stopped on purpose, because `intentionally_stopped = 1` has exactly two writers (this file) and always comes with `exited`,
   *  and restore's captureNodeState keeps only rows that are neither exited nor superseded. If a terminal row is ever allowed into a
   *  captured state, revisit this: it would then need to carry the intent. */
  restoreStatus(sessionId: string, status: string): StatusTransitionResult {
    if (!isSessionStatus(status)) return this.refuseStatusWrite(sessionId, `"${status}" is not a session status`);
    const written = this.db.prepare("UPDATE sessions SET status = ?, intentionally_stopped = 0, last_seen_at = datetime('now') WHERE id = ?").run(status, sessionId);
    return written.changes === 0 ? this.refuseStatusWrite(sessionId, `no session row ${sessionId}`) : { ok: true };
  }

  /** A refused status write: nothing written, a warning with the reason and the calling frame, the reason returned. */
  private refuseStatusWrite(sessionId: string, reason: string): { ok: false; reason: string } {
    const frame = (new Error().stack ?? "").split("\n").slice(3, 4).join("").trim();
    console.warn(`session-registry: refused a session status write for ${sessionId}: ${reason}${frame ? ` (caller ${frame})` : ""}`);
    return { ok: false, reason };
  }

  /** A supported stop is distinct from an observed exit. Any later status write
   * clears the intent, including a resume of this same session row. */
  markIntentionallyStopped(sessionId: string): StatusTransitionResult {
    return this.transition(sessionId, "exited", { stopIntent: true });
  }

  /** Did a supported stop (`rig down`, `rig seat stop`) end the seat's NEWEST session row? A stop clears the seat's binding,
   *  so this tells "no binding because the seat was stopped" from "no binding because the data is old or damaged".
   *  "Newest" is by `id` alone, as node-inventory.ts picks a seat's latest session: ids are monotonic, so registration order
   *  survives a clock rollback or equal timestamps that `created_at` would misorder.
   *  An unreadable answer is `false`: the caller then keeps warning. */
  latestSessionWasIntentionallyStopped(nodeId: NodeId): boolean {
    try {
      const row = this.db.prepare(
        "SELECT intentionally_stopped AS stopped FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1",
      ).get(nodeId) as { stopped: number } | undefined;
      return row?.stopped === 1;
    } catch {
      return false;
    }
  }

  /** Has this seat ever had a session row (any status)? workspaces-sue: a seat whose sessions have all ended still has a history
   *  a relaunch restores from; only a seat that never ran has none. */
  hasSessionHistory(nodeId: NodeId): boolean {
    return !!this.db.prepare("SELECT 1 FROM sessions WHERE node_id = ? LIMIT 1").get(nodeId);
  }

  /** The ONE write of a session row's startup_status (workspaces-pocg.11). The row's stored word is read and the move is judged by the
   *  StartupStatus table (startup-status.ts): a legal move is written, with `completedAt` into startup_completed_at when one is given; a
   *  write onto the status the row already has is an explicit no-op that writes nothing; anything else is REFUSED: nothing written, a
   *  warning naming the move and the caller, the reason returned. `onlyFrom` is a precondition on the row's own state (a SET of states,
   *  never a predicate): when the row is anywhere else nothing is written and {ok:false} comes back QUIETLY, because a caller such as the
   *  context monitor evaluates it on every poll and a miss there is routine, not an illegal move. A precondition about anything but this
   *  row's own status (the node's newer startup, say) stays in the caller. */
  transitionStartup(sessionId: string, to: string, opts?: { completedAt?: string; onlyFrom?: readonly StartupStatus[] }): StatusTransitionResult {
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

  /** A refused startup status write: nothing written, a warning with the reason and the calling frame, the reason returned. */
  private refuseStartupWrite(sessionId: string, reason: string): { ok: false; reason: string } {
    const frame = (new Error().stack ?? "").split("\n").slice(3, 4).join("").trim();
    console.warn(`session-registry: refused a startup status write for ${sessionId}: ${reason}${frame ? ` (caller ${frame})` : ""}`);
    return { ok: false, reason };
  }

  // OPR.0.4.0.22 — resume-token provenance precedence. A deliberate
  // operator/attested set is authoritative and OUTRANKS the runtime hook, the
  // adoption-boundary capture, and the pane scrape (hook > adoption > scrape).
  // A lower-rank write must never clobber a higher-rank persisted token.
  //
  // OPR.0.4.3.20 FR-3 — validity-before-rank guard: an empty/whitespace token
  // is a SKIP, never a write. "Flakiness = missing = no-write, not a bad
  // write." This runs BEFORE the rank comparison so NO caller (a flaky hook,
  // adoption capture, or scrape) can ever replace a valid stored token with an
  // empty one, even from a higher-provenance source.
  //
  // Returns whether a write actually happened: `true` when the UPDATE changed a
  // row, `false` on an empty-token skip, a lower-rank no-op, or a session id that
  // names no row (workspaces-dgrz). Callers that only set-and-forget can
  // ignore it; the adoption-capture path uses it so its audit event never
  // falsely claims a captured write when the provenance guard refused it.
  //
  // workspaces-dnec: and never a token another node's row holds in a rig that is not archived (resumeTokenHeldElsewhere). Only the
  // operator route may pass `allowHeldByOtherSeat`, after its own refusal names the holders and the operator overrides it.
  updateResumeToken(sessionId: string, type: string, token: string, provenance?: "hook" | "scrape" | "operator" | "adoption",
    opts?: { allowHeldByOtherSeat?: boolean }): boolean {
    return this.writeResumeToken(sessionId, type, token, provenance, opts).written;
  }

  /** updateResumeToken, saying why a write did not happen (workspaces-dnec, verify-qa2 F1-F5): a caller that reports or records the
   *  outcome reads this, so a refused write is never reported as persisted. `held_by_other_seat` names the seats (never the token). */
  writeResumeToken(sessionId: string, type: string, token: string, provenance?: "hook" | "scrape" | "operator" | "adoption",
    opts?: { allowHeldByOtherSeat?: boolean }): ResumeTokenWrite {
    if (typeof token !== "string" || token.trim().length === 0) return { written: false, reason: "empty_token" };
    if (opts?.allowHeldByOtherSeat !== true) {
      let heldBy: string[];
      try {
        heldBy = this.resumeTokenHoldersElsewhere(sessionId, type, token);
      } catch {
        return { written: false, reason: "holders_unreadable" }; // fail closed, as resumeTokenHeldElsewhere
      }
      if (heldBy.length > 0) return { written: false, reason: "held_by_other_seat", heldBy };
    }
    if (provenance) {
      const existing = this.db.prepare(
        "SELECT resume_provenance FROM sessions WHERE id = ?"
      ).get(sessionId) as { resume_provenance: string | null } | undefined;
      const existingProv = existing?.resume_provenance ?? null;
      if (existingProv) {
        const existingRank = RESUME_PROVENANCE_RANK[existingProv] ?? -1;
        const newRank = RESUME_PROVENANCE_RANK[provenance] ?? -1;
        if (newRank < existingRank) return { written: false, reason: "lower_rank" }; // lower-rank cannot overwrite higher-rank
      }
    }
    const prov = provenance ?? null;
    // workspaces-dgrz: true only when the UPDATE changed a row; a session id that names no row is no write. An unchanged token
    // re-written on a real row still changes it (the stamps below), so it stays a write.
    // OPR.0.4.3.20 FR-6 — stamp-on-verify (+ equal-value-refresh): a token
    // (re-)derived from live state IS a verification, so refresh the freshness
    // marker + mark the last probe `resumable` on EVERY successful write, even
    // when the token value is unchanged (a re-verified-but-unchanged token must
    // not look untouched). The plan reads these to compute present/stale.
    const changed = this.db
      .prepare(
        "UPDATE sessions SET resume_type = ?, resume_token = ?, resume_provenance = COALESCE(?, resume_provenance), " +
          // OF-162: re-writing the SAME token (a late SessionStart hook) must not certify a conversation that was never
          // persisted; only a token change, or `confirmResumeProven`, lifts the `unproven` mark.
          `resume_last_verified = CASE WHEN resume_token IS ? AND resume_last_probe_status = '${UNPROVEN_RESUME_STATUS}' THEN resume_last_verified ELSE datetime('now') END, ` +
          `resume_last_probe_status = CASE WHEN resume_token IS ? AND resume_last_probe_status = '${UNPROVEN_RESUME_STATUS}' THEN '${UNPROVEN_RESUME_STATUS}' ELSE 'resumable' END, ` +
          `${CLEAR_ROTATION_ON_TOKEN_CHANGE} WHERE id = ?`,
      )
      .run(type, token, prov, token, token, token, token, sessionId).changes > 0;
    return changed ? { written: true } : { written: false, reason: "no_row" };
  }

  /**
   * workspaces-sl1: RESUME-IDENTITY ATTRIBUTION, the invariant this aggregate owns. A session row's resume token is only ever a
   * conversation id its own occupant reported, and a forked occupant never records an id another row holds. This is the one place a
   * Claude or Codex hook's id is decided (the hook route is a thin adapter over it), by where the hook's generation stands
   * (generationStanding):
   * - current, or none named (a seat OpenRig did not launch): written by its runtime's rules (Claude: recordHookSessionIdentity;
   *   others: updateResumeToken at hook rank);
   * - superseded (a retiree's late hook): written nowhere;
   * - launching (the node's in-flight launch, not registered yet): held for the registration that consumes it
   *   (applyHeldLaunchIdentity), written nowhere now;
   * - foreign (not registered, not in flight, while the node has a current tenure: a launch the daemon forgot or abandoned):
   *   written nowhere, so a restart mid-launch fails closed; a ledger read that errors is foreign too on any node with other session
   *   history (verify-qa2, second review, F3);
   * - unknown (no tenure row: a first-ever launch, or a node whose history predates the ledger; or a ledger read that errors on a
   *   node whose only row is the hook's own): written as today.
   * And whatever the standing, a forked seat never takes an id another row holds. A fork state that cannot be read fails closed:
   * an id another row holds is refused all the same (forkClaimsHeldToken).
   * workspaces-kpp: Pi and OMP (RUNNER_REPORTED_RUNTIMES) go through the same decision under the runner policy
   * (decideResumeIdentity). True when an id was written. */
  recordHookResumeIdentity(input: HookResumeIdentity & { sessionId: string; nodeId: NodeId; generation: string | null }): boolean {
    const decision = this.decideResumeIdentity(input);
    return decision.refused === null && decision.written;
  }

  /** workspaces-kpp: the resume-identity decision for every runtime, by policy:
   * - hook policy (Claude, Codex and the rest): by generationStanding, as recordHookResumeIdentity describes; never refused;
   * - runner policy (Pi, OMP): only the node's registered CURRENT occupant is accepted, and anything else is refused before any
   *   write: no generation (generation_unverifiable); no current tenure, or a generation the node never registered, a launch in
   *   flight included (generation_unresolvable); a registered generation that is not current (generation_mismatch); a ledger that
   *   cannot be read (generation_resolver_error).
   * Accepted under either policy, the fork-only rule then applies (a forked seat never takes an id another row holds; measured for
   * Pi on pi 1.4.0: `--fork` writes a new session file, so a fork reporting its parent's file reports a conversation not its own).
   * `token: null` is an accepted identity with nothing to record (an OMP file not materialized yet): judged, written nowhere. */
  decideResumeIdentity(input: Omit<HookResumeIdentity, "token"> & { token: string | null; sessionId: string; nodeId: NodeId; generation: string | null }): ResumeIdentityDecision {
    if (input.runtime !== null && RUNNER_REPORTED_RUNTIMES.has(input.runtime)) {
      const refused = this.runnerGenerationRefusal(input.nodeId, input.generation);
      if (refused) return { refused };
    } else {
      const standing = input.generation ? this.generationStanding(input.nodeId, input.generation, input.sessionId) : "unknown";
      if (standing === "launching") {
        // Not a row yet: held for the registration that consumes the launch (applyHeldLaunchIdentity). Not persisted.
        if (input.token !== null) {
          this.launches.get(input.nodeId)!.held = { runtime: input.runtime, type: input.type, token: input.token, ...(input.claude ? { claude: input.claude } : {}) };
        }
        return { refused: null, written: false };
      }
      if (standing === "superseded" || standing === "foreign") return { refused: null, written: false };
    }
    if (input.token === null || this.forkClaimsHeldToken(input.sessionId, input.type, input.token)) return { refused: null, written: false };
    const written = input.runtime === "claude-code" && input.claude
      ? this.recordHookSessionIdentity(input.sessionId, input.type, input.token, input.claude)
      : this.updateResumeToken(input.sessionId, input.type, input.token, "hook");
    return { refused: null, written };
  }

  /** The runner policy's generation check (the Pi and OMP routes' gate before workspaces-kpp, kept in its order: the ledger is read
   *  first, so an unreadable one answers generation_resolver_error even for a post that names no generation). */
  private runnerGenerationRefusal(nodeId: NodeId, generation: string | null): RunnerIdentityRefusal | null {
    try {
      const current = this.currentOccupantTenure(nodeId);
      if (!generation) return "generation_unverifiable";
      if (!current || !this.isOccupantGenerationRegistered(nodeId, generation)) return "generation_unresolvable";
      if (current.generationUuid !== generation) return "generation_mismatch";
      return null;
    } catch {
      return "generation_resolver_error";
    }
  }

  /** isForkClaimingHeldToken for the write decision. A fork state that cannot be read (an older schema without
   *  nodes.continuity_outcome, or a failed query) fails closed (verify-qa2, second review, F1): the id is refused when another row
   *  holds it, which needs no fork state; and when even that cannot be read, it is refused. */
  private forkClaimsHeldToken(sessionId: string, type: string, token: string): boolean {
    try {
      return this.isForkClaimingHeldToken(sessionId, type, token);
    } catch {
      try {
        return this.isTokenHeldByAnotherRow(sessionId, type, token);
      } catch {
        return true;
      }
    }
  }

  /** Where a hook's generation stands on its node:
   *  current: the node's current tenure;
   *  superseded: registered on the node, no longer current (a retiree's late hook);
   *  launching: the node's in-flight launch, not registered yet;
   *  foreign: not registered, not in flight, while the node has a current tenure (a launch the daemon forgot, or abandoned);
   *  unknown: the node has no tenure row: a first-ever launch, or a node whose history predates the ledger or whose mint failed
   *    (nothing backfills tenures: migration 060 creates the table and only registration mints, best effort). Written as today.
   *  verify-qa2 (second review, F3, CoS's narrower rule): a ledger READ that errors fails closed: foreign whenever the node has any
   *  other session row (or that cannot be read either); unknown only when the hook's own row is the node's only one. */
  private generationStanding(nodeId: NodeId, generation: string, sessionId: string): "current" | "superseded" | "launching" | "foreign" | "unknown" {
    try {
      const current = this.currentOccupantTenure(nodeId);
      if (current?.generationUuid === generation) return "current";
      if (this.isOccupantGenerationRegistered(nodeId, generation)) return "superseded";
      if (this.launches.get(nodeId)?.generation === generation) return "launching";
      return current ? "foreign" : "unknown";
    } catch {
      if (this.launches.get(nodeId)?.generation === generation) return "launching";
      return this.hasOtherSession(nodeId, sessionId) ? "foreign" : "unknown";
    }
  }

  /** Does the node have a session row other than `sessionId`? Unreadable counts as yes (fail closed). */
  private hasOtherSession(nodeId: NodeId, sessionId: string): boolean {
    try {
      return Boolean(this.db.prepare("SELECT 1 FROM sessions WHERE node_id = ? AND id != ? LIMIT 1").get(nodeId, sessionId));
    } catch {
      return true;
    }
  }

  /** Record a Claude SessionStart hook's session id, with the evidence of how it began (#1077).
   *
   * The write itself follows `updateResumeToken`'s hook rank. The first hook carrying the node's
   * current occupant generation after OpenRig launched this row with `--resume <T1>` consumes that
   * launch, whatever its source: only that hook can name T1 as the token it replaced, and only when
   * it reports `source: "resume"`, a different id, and the launch marker OpenRig put on that
   * process's command (`OPENRIG_RESUME_LAUNCH=T1`), which a Claude started by hand in the pane does
   * not carry, and when the caller observed that the hook came from the launched process itself
   * (`claudeHookFromLaunchedProcess`): a child `claude -p --resume` inherits the marker but is a
   * different process. The rotation keeps that process (pid and start time), and only it may later
   * name T1. Any later hook (an in-process `/resume`, a child `claude -p --resume` sharing the
   * seat's environment, a replacement process) has no launch to name, which leaves today's refusal
   * in place. */
  recordHookSessionIdentity(
    sessionId: string,
    type: string,
    token: string,
    evidence: ClaudeHookEvidence,
  ): boolean {
    return this.db.transaction(() => {
      const launched = (this.db.prepare("SELECT resume_launch_token FROM sessions WHERE id = ?").get(sessionId) as
        { resume_launch_token: string | null } | undefined)?.resume_launch_token?.trim() || null;
      const written = this.updateResumeToken(sessionId, type, token, "hook");
      // An unknown launching process leaves the launch armed: consuming it here would lose the rotation for good on one
      // unreadable process table (workspaces-o9o.72). It only matters to a later first hook that names this launch, and
      // the next launch re-arms it.
      if (launched && evidence.currentGeneration && !(evidence.launchedProcessUnknown && !evidence.launchedProcess)) {
        this.db.prepare("UPDATE sessions SET resume_launch_token = NULL WHERE id = ?").run(sessionId);
        if (written && evidence.source === "resume" && evidence.resumeLaunch?.trim() === launched
          && evidence.launchedProcess && launched !== token.trim()) {
          this.db.prepare("UPDATE sessions SET resume_rotated_from = ?, resume_rotated_process = ? WHERE id = ?").run(launched,
            JSON.stringify({ pid: evidence.launchedProcess.pid, startedAt: evidence.launchedProcess.startedAt }), sessionId);
        }
      }
      return written;
    })();
  }

  /** The resume launch armed for this row and not yet consumed by a hook, if any. */
  armedResumeLaunch(sessionId: string): string | null {
    return (this.db.prepare("SELECT resume_launch_token FROM sessions WHERE id = ?").get(sessionId) as
      { resume_launch_token: string | null } | undefined)?.resume_launch_token?.trim() || null;
  }

  /** Arm the launch about to resume `token` in this row's Claude process (null for a fresh launch).
   *  Recorded before the launch, since the SessionStart hook can land before the launch returns. It
   *  certifies nothing: it only lets the first hook after this launch name the token it replaced. */
  recordResumeLaunch(sessionId: string, token: string | null): void {
    this.db.prepare("UPDATE sessions SET resume_launch_token = ?, resume_launch_process = NULL WHERE id = ?").run(token?.trim() || null, sessionId);
  }

  /** The process the launch path observed starting on `token`, right after that launch succeeded
   *  (`observeClaudeResumeLaunch`). Only a rotation whose hook came from this process counts. */
  recordResumeLaunchProcess(sessionId: string, token: string, process: ClaudeLaunchedProcess): void {
    this.db.prepare("UPDATE sessions SET resume_launch_process = ? WHERE id = ?")
      .run(JSON.stringify({ token: token.trim(), pid: process.pid, startedAt: process.startedAt }), sessionId);
  }

  /** True when this row's hook-recorded resume rotation started from `token`. */
  claudeResumeRotatedFrom(sessionId: string, token: string): boolean {
    const row = this.db.prepare(
      `SELECT ${CLAUDE_RESUME_ROTATION_COLUMNS} FROM sessions WHERE id = ? AND resume_type = 'claude_id'`,
    ).get(sessionId) as Parameters<typeof claudeResumeRotation>[0];
    return claudeResumeRotation(row)?.token === token.trim();
  }

  /** A forked occupant (nodes.continuity_outcome = 'forked') whose own id is still pending must never
   *  record an id another session row already holds: in a fork's process that is its parent's
   *  (or a predecessor's) conversation, not its own. */
  isForkClaimingHeldToken(sessionId: string, type: string, token: string): boolean {
    return Boolean(this.db.prepare(
      "SELECT 1 FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE s.id = ? AND n.continuity_outcome = 'forked' " +
        "AND EXISTS (SELECT 1 FROM sessions o WHERE o.id != s.id AND o.resume_type = ? AND o.resume_token = ?)",
    ).get(sessionId, type, token));
  }

  /** workspaces-sl1: does a session row other than `sessionId` hold this id? Needs no fork state (nodes.continuity_outcome). */
  isTokenHeldByAnotherRow(sessionId: string, type: string, token: string): boolean {
    return Boolean(this.db.prepare(
      "SELECT 1 FROM sessions WHERE id != ? AND resume_type = ? AND resume_token = ? LIMIT 1",
    ).get(sessionId, type, token));
  }

  /** Test durable identity without returning the stored credential or changing
   *  its provenance. An equal protected token needs no lower-ranked write. */
  resumeTokenMatches(sessionId: string, type: string, token: string): boolean {
    if (!type.trim() || !token.trim()) return false;
    return Boolean(this.db.prepare(
      "SELECT 1 FROM sessions WHERE id = ? AND resume_type = ? AND resume_token = ?",
    ).get(sessionId, type, token));
  }

  /** workspaces-dnec: the seats (session names, sorted, each once) of the rows of OTHER nodes, in rigs that are not archived, that
   *  hold this resume token. Two seats resuming one conversation would both write to it, so the write primitives refuse such a
   *  token. Not counted: the row's own node (a continuation onto a new row) and an archived rig (an old generation's history).
   *  Names only: the token is never returned. Throws when it cannot be read (the write primitives fail closed). */
  resumeTokenHoldersElsewhere(sessionId: string, type: string, token: string): string[] {
    const rows = this.db.prepare(
      "SELECT DISTINCT o.session_name AS session_name FROM sessions o /* dnec: held by another node */ " +
        "JOIN nodes n ON n.id = o.node_id JOIN rigs r ON r.id = n.rig_id " +
        "WHERE o.resume_type = ? AND trim(o.resume_token) = ? AND r.archived_at IS NULL " +
        "AND o.node_id != (SELECT s.node_id FROM sessions s WHERE s.id = ?) ORDER BY o.session_name",
    ).all(type, token.trim(), sessionId) as Array<{ session_name: SessionName }>;
    return rows.map((row) => row.session_name);
  }

  /** The write primitives' check: held elsewhere, or unreadable (refused: fail closed, as sl1's forkClaimsHeldToken). */
  private resumeTokenHeldElsewhere(sessionId: string, type: string, token: string): boolean {
    try {
      return this.resumeTokenHoldersElsewhere(sessionId, type, token).length > 0;
    } catch {
      return true;
    }
  }

  /** Preserve a resume target that was attempted but not verified.
   *
   * Attention outcomes include live chooser prompts, runner exits, and
   * readiness timeouts, so reaching one cannot certify the token as resumable.
   * Only fill an empty session row: a concurrent hook/operator write is
   * stronger evidence and must win. */
  recordResumeAttempt(sessionId: string, type: string, token: string): boolean {
    const normalizedType = type.trim();
    const normalizedToken = token.trim();
    if (!normalizedType || !normalizedToken) return false;
    if (this.resumeTokenHeldElsewhere(sessionId, normalizedType, normalizedToken)) return false; // workspaces-dnec
    const result = this.db
      .prepare(
        "UPDATE sessions SET resume_type = ?, resume_token = ?, resume_provenance = NULL, " +
          "resume_last_verified = NULL, resume_last_probe_status = NULL, resume_rotated_from = NULL, resume_rotated_process = NULL " +
          "WHERE id = ? AND (resume_token IS NULL OR trim(resume_token) = '') " +
          "AND resume_provenance IS NULL AND resume_last_verified IS NULL AND resume_last_probe_status IS NULL",
      )
      .run(normalizedType, normalizedToken, sessionId);
    return result.changes > 0;
  }

  /** OF-162: keep this Claude session's resume id, but not as a usable one. Called when a fresh launch's first message
   *  was not seen submitted: Claude has then written no transcript, so `claude --resume <id>` would find nothing.
   *  Restore previews show it as unverified, crash-cart discovery skips it, and a late hook re-writing the same id does
   *  not certify it. Returns whether a stored Claude id was marked. */
  markResumeUnproven(sessionId: string): boolean {
    return this.db.prepare(
      `UPDATE sessions SET resume_last_probe_status = '${UNPROVEN_RESUME_STATUS}', resume_last_verified = NULL ` +
      "WHERE id = ? AND resume_type = 'claude_id' AND resume_token IS NOT NULL AND trim(resume_token) != ''",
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
    const latest = findLatestSessionNameMatch(this.db, sessionName);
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

  clearResumeToken(sessionId: string): void {
    // OPR.0.4.3.20 FR-6 — also null the verification-freshness columns so a
    // cleared slot carries no orphan freshness. NOTE: after §2.1b the refresher
    // validate path marks-stale instead of clearing, so this has no in-tree
    // caller on the live path; kept for explicit-clear callers/tests.
    this.db
      .prepare("UPDATE sessions SET resume_type = NULL, resume_token = NULL, resume_provenance = NULL, resume_last_verified = NULL, resume_last_probe_status = NULL, resume_rotated_from = NULL, resume_rotated_process = NULL WHERE id = ?")
      .run(sessionId);
  }

  markDetached(sessionId: string): StatusTransitionResult {
    return this.transition(sessionId, "detached");
  }

  markSuperseded(sessionId: string): StatusTransitionResult {
    return this.transition(sessionId, "superseded");
  }

  /** workspaces-fcw: the resume id a session row holds, as stored (untrimmed); null for a row without one, and for no row. */
  resumeTokenOf(sessionId: string): string | null {
    const row = this.db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(sessionId) as { resume_token: string | null } | undefined;
    return row?.resume_token ?? null;
  }

  /** workspaces-fcw: a node's newest session row by id, whatever its status (seat handover's departing occupant); null for none.
   *  "Newest" is by `id` alone, as latestSessionWasIntentionallyStopped and node-inventory pick it. */
  latestSessionOf(nodeId: NodeId): LatestNodeSession | null {
    return this.db.prepare(
      "SELECT id, session_name, status, origin FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1"
    ).get(nodeId) as LatestNodeSession | undefined ?? null;
  }

  /** workspaces-fcw: a handover's commit. Every live row of the node (not superseded, detached or exited) becomes superseded and
   *  has last_seen_at stamped; the ids are returned in id order. Unlike markSuperseded it leaves intentionally_stopped as it is.
   *  No transaction of its own: seat handover calls it inside its commit transaction. */
  supersedeLiveSessions(nodeId: NodeId): string[] {
    const ids = (this.db.prepare(
      `SELECT id FROM sessions WHERE node_id = ? AND status IN (${sqlStatusList(LIVE_SESSION_STATUSES)}) ORDER BY id`
    ).all(nodeId) as Array<{ id: string }>).map((row) => row.id);
    if (ids.length > 0) {
      // Positive membership (verify-qa2 F1): a row whose stored word is outside the vocabulary is not live, so it is left as it is, as
      // transition() leaves it. Every live word -> superseded is a legal edge of the table, so this set-based write is the same move.
      this.db.prepare(
        `UPDATE sessions SET status = 'superseded', last_seen_at = datetime('now') WHERE status IN (${sqlStatusList(LIVE_SESSION_STATUSES)}) AND id IN (${ids.map(() => "?").join(",")})`
      ).run(...ids);
    }
    return ids;
  }

  clearBinding(nodeId: NodeId): void {
    this.db.prepare("DELETE FROM bindings WHERE node_id = ?").run(nodeId);
  }

  /** OF-259: the runtime of the seat a session name belongs to: the node of the running session row of that name, else of the newest one (names are
   *  reused across a rig's generations). Null when no row names it. */
  runtimeOfSessionName(sessionName: string): string | null {
    const row = this.db.prepare(
      "SELECT n.runtime AS runtime FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE s.session_name = ? ORDER BY (s.status = 'running') DESC, s.created_at DESC, s.id DESC LIMIT 1",
    ).get(sessionName) as { runtime: string | null } | undefined;
    return row?.runtime ?? null;
  }

  getSessionsForRig(rigId: RigId): Session[] {
    const rows = this.db
      .prepare(
        `SELECT s.* FROM sessions s
         JOIN nodes n ON s.node_id = n.id
         WHERE n.rig_id = ?
         ORDER BY s.created_at`
      )
      .all(rigId) as SessionRow[];

    return rows.map((r) => this.rowToSession(r));
  }

  /** OPR.0.4.3.20 FR-4 — the latest session PER NODE, filtered to live statuses
   *  (running / idle / unknown), with the fields the resume-metadata refresher
   *  needs. Lifted from rig-teardown so both the teardown pre-down path and the
   *  FR-4 periodic/manual snapshot refresh call ONE query (no duplication). */
  getLatestLiveSessions(rigId: RigId): LatestLiveSession[] {
    const rows = this.db.prepare(`
      SELECT n.id as node_id, s.id as session_id, s.session_name, s.status, n.runtime, n.cwd, s.resume_type, s.resume_token, s.origin
      FROM nodes n
      JOIN sessions s ON s.node_id = n.id
      WHERE n.rig_id = ?
        AND s.id = (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.created_at DESC, s2.id DESC LIMIT 1)
        AND s.status IN (${sqlStatusList(LIVE_SESSION_STATUSES)})
    `).all(rigId) as Array<{ node_id: NodeId; session_id: string; session_name: SessionName; status: string; runtime: string | null; cwd: string | null; resume_type: string | null; resume_token: string | null; origin: string | null }>;

    return rows.map((r) => ({
      nodeId: r.node_id,
      sessionId: r.session_id,
      sessionName: r.session_name,
      status: r.status,
      runtime: r.runtime,
      resumeType: r.resume_type,
      resumeToken: r.resume_token,
      cwd: r.cwd,
      // OF-155: teardown leaves an adopted latest session running, as it does an adopted older one.
      origin: r.origin === "claimed" ? "claimed" : "launched",
    }));
  }

  /** OF-54 — the live (running / idle / unknown) rows that are NOT their node's latest session: an older occupant
   *  that outlived a newer row (the newer row exited, or is a dead running row). `getLatestLiveSessions` cannot
   *  see them, so `rig down` left them running and restore kept refusing `rig_not_stopped`. "Latest" is the same
   *  definition `getLatestLiveSessions` uses (created_at, then id). */
  getOlderLiveSessions(rigId: RigId): LatestLiveSession[] {
    const rows = this.db.prepare(`
      SELECT n.id as node_id, s.id as session_id, s.session_name, s.status, n.runtime, n.cwd, s.resume_type, s.resume_token, s.origin
      FROM nodes n
      JOIN sessions s ON s.node_id = n.id
      WHERE n.rig_id = ?
        AND s.id <> (SELECT s2.id FROM sessions s2 WHERE s2.node_id = n.id ORDER BY s2.created_at DESC, s2.id DESC LIMIT 1)
        AND s.status IN (${sqlStatusList(LIVE_SESSION_STATUSES)})
      ORDER BY s.created_at, s.id
    `).all(rigId) as Array<{ node_id: NodeId; session_id: string; session_name: SessionName; status: string; runtime: string | null; cwd: string | null; resume_type: string | null; resume_token: string | null; origin: string | null }>;

    return rows.map((r) => ({
      nodeId: r.node_id,
      sessionId: r.session_id,
      sessionName: r.session_name,
      status: r.status,
      runtime: r.runtime,
      resumeType: r.resume_type,
      resumeToken: r.resume_token,
      cwd: r.cwd,
      origin: r.origin === "claimed" ? "claimed" : "launched",
    }));
  }

  /** OF-116 F7 — the live (running / idle / unknown) rows that have a LATER live row on the same node: a seat's older
   *  duplicate occupants. Unlike `getOlderLiveSessions`, a seat's only live row is never in this set, even when it is not
   *  the node's newest row (a newer row exited), so ending these leaves exactly one live occupant per seat. "Later" is
   *  the order `getLatestLiveSessions` uses (created_at, then id). */
  getSupersededLiveSessions(rigId: RigId): LatestLiveSession[] {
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
    `).all(rigId) as Array<{ node_id: NodeId; session_id: string; session_name: SessionName; status: string; runtime: string | null; cwd: string | null; resume_type: string | null; resume_token: string | null; origin: string | null }>;
    return rows.map((r) => ({
      nodeId: r.node_id,
      sessionId: r.session_id,
      sessionName: r.session_name,
      status: r.status,
      runtime: r.runtime,
      resumeType: r.resume_type,
      resumeToken: r.resume_token,
      cwd: r.cwd,
      origin: r.origin === "claimed" ? "claimed" : "launched",
    }));
  }

  /** OF-116 N3 — per node of the rig, the tmux names of its live adopted (`claimed`) rows, whichever row is newest. */
  getClaimedLiveSessionNames(rigId: RigId): Map<string, Set<string>> {
    const rows = this.db.prepare(`
      SELECT s.node_id, s.session_name FROM sessions s JOIN nodes n ON n.id = s.node_id
      WHERE n.rig_id = ? AND s.origin = 'claimed' AND s.status IN (${sqlStatusList(LIVE_SESSION_STATUSES)})
    `).all(rigId) as Array<{ node_id: NodeId; session_name: SessionName }>;
    const byNode = new Map<string, Set<string>>();
    for (const row of rows) {
      let names = byNode.get(row.node_id);
      if (!names) byNode.set(row.node_id, names = new Set());
      names.add(row.session_name);
    }
    return byNode;
  }

  getBindingForNode(nodeId: NodeId): Binding | null {
    const row = this.db
      .prepare("SELECT * FROM bindings WHERE node_id = ?")
      .get(nodeId) as BindingRow | undefined;

    return row ? this.rowToBinding(row) : null;
  }

  updateBinding(nodeId: NodeId, fields: BindingFields): Binding {
    // Fixtures that stop before migration 121 have no terminal_address column; production always has it.
    const withAddress = hasTerminalAddress(this.db);
    // Atomic upsert: entire read-modify-write is inside a transaction
    const upsert = this.db.transaction(() => {
      const existing = this.db
        .prepare("SELECT * FROM bindings WHERE node_id = ?")
        .get(nodeId) as BindingRow | undefined;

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
            nodeId
          );
      } else {
        const id = ulid();
        this.db
          .prepare(
            `INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_window, tmux_pane, ${withAddress ? "terminal_address, " : ""}external_session_name)
             VALUES (?, ?, ?, ?, ?, ?, ${withAddress ? "?, " : ""}?)`
          )
          .run(
            id,
            nodeId,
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

    return this.rowToBinding(
      this.db.prepare("SELECT * FROM bindings WHERE node_id = ?").get(nodeId) as BindingRow
    );
  }

  // -- Row-to-domain mappers --

  private rowToSession(row: SessionRow): Session {
    return {
      id: row.id,
      nodeId: row.node_id,
      sessionName: row.session_name,
      status: row.status,
      resumeType: row.resume_type ?? null,
      resumeToken: row.resume_token ?? null,
      // OPR.0.4.3.20 FR-6 — carry provenance + verification freshness so a
      // snapshot's serialized sessions (and getSessionsForRig) surface token
      // state in the restore plan. Nullable/degrading for pre-45 rows.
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

  private rowToBinding(row: BindingRow): Binding {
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
}

// -- Raw DB row types (snake_case) --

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
  // OPR.0.4.3.20 FR-3/FR-6 — resume ledger provenance + verification freshness.
  resume_provenance?: string | null;
  resume_last_verified?: string | null;
  resume_last_probe_status?: string | null;
}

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
