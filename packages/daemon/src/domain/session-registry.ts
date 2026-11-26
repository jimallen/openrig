import type Database from "better-sqlite3";
import { sameProcessIdentity } from "./process-start-clock.js";
import type { Session, Binding, BindingFields } from "./types.js";
import type { SessionName } from "./session-name.js";
import type { SessionRecords } from "./session-records.js";
import type { Instant } from "./time-values.js";
import type { StartupStatus } from "./startup-status.js";
import type { SessionStatus } from "./session-status.js";

/** What a status transition did: written, an explicit no-op (the row is already at, or past, the target), or refused with a reason. */
export type StatusTransitionResult = { ok: true; noop?: true } | { ok: false; reason: string };
import type { ClaudeLaunchedProcess, ClaudeResumeRotation } from "./native-process-lineage.js";
import type { RigId } from "./rig-id.js";
import type { NodeId } from "./node-id.js";
import type { ResumeProof } from "./resume-proof.js";
import type { ResumeTokenRefusal, ResumeTokenWrite } from "./resume-token-policy.js";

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

  readonly db: Database.Database;
  /** `sessionRecords` is the session persistence port (workspaces-pocg.9.7.4): required, so a registry can never be built without it. Its SQL copies move to it method by method. */
  constructor(db: Database.Database, readonly sessionRecords: SessionRecords) {
    // TRANSITIONAL, until U12d-5 removes the registry's own handle: the records and the registry's remaining reads must be one connection.
    if (!sessionRecords.sharesConnectionWith(db)) throw new Error("SessionRegistry: the session records must share the registry's db handle");
    this.db = db;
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
    return this.sessionRecords.registerSession(nodeId, sessionName, { kind, reservedGeneration, freshStart, continuesConversation });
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
    return this.sessionRecords.registerClaimedSession(nodeId, sessionName, { kind, reservedGeneration, origin, launchedClaudeHome, launchedCodeMode });
  }

  /** True only when this exact generation is registered for this exact node. Throws on ledger faults so
   * callers can preserve the distinct generation_resolver_error verdict. */
  isOccupantGenerationRegistered(nodeId: NodeId, generationUuid: string): boolean {
    return this.sessionRecords.generationRegisteredOn(nodeId, generationUuid);
  }

  mintOccupantTenure(
    nodeId: NodeId,
    kind: OccupantKind,
    nativeSessionIdAtBoot?: string | null,
    reservedGeneration?: string | null,
    continuesConversation = false,
  ): OccupantTenure {
    return this.sessionRecords.mintTenure(nodeId, kind, { nativeSessionIdAtBoot, reservedGeneration, continuesConversation });
  }

  /** The LIVE (latest) occupant generation for a node, or null. Consumers compare an entry's minting
   *  generation_uuid to this to gate stale-generation state (the ghost-stage defect). */
  currentOccupantTenure(nodeId: NodeId): OccupantTenure | null {
    return this.sessionRecords.currentTenureOf(nodeId);
  }

  /** ghost-stage (b): the LIVE occupant generation_uuid for the node currently backing a session
   *  NAME, or null when UNKNOWN (no session row / no node / no tenure — consumers treat null as
   *  UNKNOWN, never as a match against a stale generation). This is the resolver the compaction
   *  enforcer's gen-scoped stage gate consumes. Never throws (a bad lookup returns null). */
  currentOccupantGenerationForSession(sessionName: string): string | null {
    return this.sessionRecords.currentGenerationOfSessionName(sessionName);
  }

  /** The ONE forward write of a session row's status (workspaces-pocg.6). The row's CURRENT status is read and the move is judged by
   *  the SessionStatus table (session-status.ts): a legal move is written (stamping last_seen_at, and setting `intentionally_stopped`
   *  only for `exited` with `stopIntent`, else clearing it, as the bare setter did); a write onto a row that is already at the target
   *  or already terminal is an explicit no-op that touches ONLY last_seen_at (a stop racing a supersede, an unclaim of an ended row);
   *  anything else is REFUSED: nothing is written, a warning names the move and the caller, and the reason is returned. A caller that
   *  can react (a launch, a stop) may; a best-effort one is safe, because the refused write never lands. */
  transition(sessionId: string, to: SessionStatus, opts?: { stopIntent?: boolean }): StatusTransitionResult {
    return this.sessionRecords.transition(sessionId, to, opts);
  }

  /** The one BACKWARD write: a compensation that puts a status it captured before a step back, after the step moved the row (restore's
   *  launch-failure rollback; rig down's put-back of a row it ended early after a failed kill). It bypasses the forward table on purpose
   *  and is named so a reviewer sees it. STATUS ONLY, and it clears the stop intent, as the old setter did: the rows it restores are
   *  never stopped on purpose, because `intentionally_stopped = 1` has exactly two writers (this file) and always comes with `exited`,
   *  and restore's captureNodeState keeps only rows that are neither exited nor superseded. If a terminal row is ever allowed into a
   *  captured state, revisit this: it would then need to carry the intent. */
  restoreStatus(sessionId: string, status: string): StatusTransitionResult {
    return this.sessionRecords.restoreStatus(sessionId, status);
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
    return this.sessionRecords.latestSessionWasIntentionallyStopped(nodeId);
  }

  /** The ONE write of a session row's startup_status (workspaces-pocg.11). The row's stored word is read and the move is judged by the
   *  StartupStatus table (startup-status.ts): a legal move is written, with `completedAt` into startup_completed_at when one is given; a
   *  write onto the status the row already has is an explicit no-op that writes nothing; anything else is REFUSED: nothing written, a
   *  warning naming the move and the caller, the reason returned. `onlyFrom` is a precondition on the row's own state (a SET of states,
   *  never a predicate): when the row is anywhere else nothing is written and {ok:false} comes back QUIETLY, because a caller such as the
   *  context monitor evaluates it on every poll and a miss there is routine, not an illegal move. A precondition about anything but this
   *  row's own status (the node's newer startup, say) stays in the caller. */
  transitionStartup(sessionId: string, to: string, opts?: { completedAt?: Instant; onlyFrom?: readonly StartupStatus[] }): StatusTransitionResult {
    return this.sessionRecords.transitionStartup(sessionId, to, opts);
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
    return this.sessionRecords.writeResumeToken(sessionId, type, token, provenance, opts);
  }

  /** Arm the launch about to resume `token` in this row's Claude process (null for a fresh launch).
   *  Recorded before the launch, since the SessionStart hook can land before the launch returns. It
   *  certifies nothing: it only lets the first hook after this launch name the token it replaced. */
  recordResumeLaunch(sessionId: string, token: string | null): void {
    this.sessionRecords.recordResumeLaunch(sessionId, token);
  }

  /** The process the launch path observed starting on `token`, right after that launch succeeded
   *  (`observeClaudeResumeLaunch`). Only a rotation whose hook came from this process counts. */
  recordResumeLaunchProcess(sessionId: string, token: string, process: ClaudeLaunchedProcess): void {
    this.sessionRecords.recordResumeLaunchProcess(sessionId, token, process);
  }

  /** True when this row's hook-recorded resume rotation started from `token`. */
  claudeResumeRotatedFrom(sessionId: string, token: string): boolean {
    return this.sessionRecords.claudeResumeRotatedFrom(sessionId, token);
  }

  /** A forked occupant (nodes.continuity_outcome = 'forked') whose own id is still pending must never
   *  record an id another session row already holds: in a fork's process that is its parent's
   *  (or a predecessor's) conversation, not its own. */
  isForkClaimingHeldToken(sessionId: string, type: string, token: string): boolean {
    return this.sessionRecords.isForkClaimingHeldToken(sessionId, type, token);
  }

  /** workspaces-dnec: the seats (session names, sorted, each once) of the rows of OTHER nodes, in rigs that are not archived, that
   *  hold this resume token. Two seats resuming one conversation would both write to it, so the write primitives refuse such a
   *  token. Not counted: the row's own node (a continuation onto a new row) and an archived rig (an old generation's history).
   *  Names only: the token is never returned. Throws when it cannot be read (the write primitives fail closed). */
  resumeTokenHoldersElsewhere(sessionId: string, type: string, token: string): string[] {
    return this.sessionRecords.resumeTokenHoldersElsewhere(sessionId, type, token);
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
    return this.sessionRecords.recordResumeAttempt(sessionId, type, token);
  }

  /** OF-162: keep this Claude session's resume id, but not as a usable one. Called when a fresh launch's first message
   *  was not seen submitted: Claude has then written no transcript, so `claude --resume <id>` would find nothing.
   *  Restore previews show it as unverified, crash-cart discovery skips it, and a late hook re-writing the same id does
   *  not certify it. Returns whether a stored Claude id was marked. */
  markResumeUnproven(sessionId: string): boolean {
    return this.sessionRecords.markResumeUnproven(sessionId);
  }

  /** OF-162: native evidence that the conversation exists (a prompt was submitted in the current generation, so Claude
   *  has persisted its transcript). Lifts only the `unproven` mark; any other status is left as it was. Only a proof the
   *  resume-proof rule minted lifts it (workspaces-a01a): anything else is refused and nothing is written. */
  confirmResumeProven(proof: ResumeProof): boolean {
    return this.sessionRecords.confirmResumeProven(proof);
  }

  /** OPR.0.4.3.20 FR-6 — record a live resume-probe outcome WITHOUT clearing the
   *  token. On `resumable` it stamps the freshness marker (equal-value-refresh);
   *  on `not_resumable` / `inconclusive` it marks the PRESENT token stale so the
   *  restore plan surfaces it as `stale/unverified — re-verify` (never a silent
   *  null). This replaces the old clear-on-not-resumable behavior (§2.1b) — the
   *  token stays put; FR-7's blank/fresh rollback catches an actually-unresumable
   *  token at restore time. */
  markResumeProbeResult(sessionId: string, status: "resumable" | "not_resumable" | "inconclusive"): void {
    this.sessionRecords.markResumeProbeResult(sessionId, status);
  }

  /** OPR.0.4.0.22 — resolve a canonical session name to the context needed to
   *  set its resume token: the latest session row + its node's runtime + the
   *  current resume provenance. Match inventory's ID ordering: the monotonic
   *  factory preserves registration order through clock rollback in this daemon.
   *  Returns null when no session matches. */
  findResumeContextByName(sessionName: string): ReturnType<SessionRecords["findResumeContextByName"]> {
    return this.sessionRecords.findResumeContextByName(sessionName);
  }

  clearResumeToken(sessionId: string): void {
    this.sessionRecords.clearResumeToken(sessionId);
  }

  markDetached(sessionId: string): StatusTransitionResult {
    return this.transition(sessionId, "detached");
  }

  markSuperseded(sessionId: string): StatusTransitionResult {
    return this.transition(sessionId, "superseded");
  }

  /** workspaces-fcw: the resume id a session row holds, as stored (untrimmed); null for a row without one, and for no row. */
  resumeTokenOf(sessionId: string): string | null {
    return this.sessionRecords.resumeTokenOf(sessionId);
  }

  /** workspaces-fcw: a node's newest session row by id, whatever its status (seat handover's departing occupant); null for none.
   *  "Newest" is by `id` alone, as latestSessionWasIntentionallyStopped and node-inventory pick it. */
  latestSessionOf(nodeId: NodeId): LatestNodeSession | null {
    return this.sessionRecords.latestSessionOf(nodeId);
  }

  /** workspaces-fcw: a handover's commit. Every live row of the node (not superseded, detached or exited) becomes superseded and
   *  has last_seen_at stamped; the ids are returned in id order. Unlike markSuperseded it leaves intentionally_stopped as it is.
   *  No transaction of its own: seat handover calls it inside its commit transaction. */
  supersedeLiveSessions(nodeId: NodeId): string[] {
    return this.sessionRecords.supersedeLiveSessions(nodeId);
  }

  clearBinding(nodeId: NodeId): void {
    this.sessionRecords.clearBinding(nodeId);
  }

  /** OF-259: the runtime of the seat a session name belongs to: the node of the running session row of that name, else of the newest one (names are
   *  reused across a rig's generations). Null when no row names it. */
  runtimeOfSessionName(sessionName: string): string | null {
    return this.sessionRecords.runtimeOfSessionName(sessionName);
  }

  getSessionsForRig(rigId: RigId): Session[] {
    return this.sessionRecords.sessionsOfRig(rigId);
  }

  getBindingForNode(nodeId: NodeId): Binding | null {
    return this.sessionRecords.bindingOf(nodeId);
  }

  updateBinding(nodeId: NodeId, fields: BindingFields): Binding {
    return this.sessionRecords.bind(nodeId, fields);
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
