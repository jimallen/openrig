// SessionRecords: the Session aggregate's port (workspaces-pocg.9 U12c, slice 1). The aggregate is a session row and its binding; this port answers the
// questions anchored on them and takes the writes other adapters compose. It speaks the domain's words and holds no SQL, no `Database` and no table name.
//
// WRITES. markDetached and markSuperseded are plain statements on the adapter's one connection, with NO transaction of
// their own, so an adapter that owns a cross-aggregate operation (U12d's seat detachment: the session, the claim and the event on one commit) runs them
// inside its own `db.transaction`. A refused status move is the same result value it always was; it is the caller's to read.
//
// READS. ownerOtherThan is the question `findOtherSessionOwner` answered (session-owner.ts, deleted in this slice): which OTHER seat owns a tmux session
// name. It is a question about the session aggregate, so it lives here and not in a one-method port of its own (build-arch, 2026-11-24 04:03Z).
//
// TRANSITIONAL. `sharesConnectionWith` is the same-connection guard every consumer that runs this port's calls beside its own `db` keeps until U12d's
// census deletes the method (pocg9-rules, "Same-connection guards"). The rest of SessionRegistry's surface moves behind this port in the later U12c slices.

import type { NodeId } from "./node-id.js";
import type { SessionName } from "./session-name.js";
import type { RigId } from "./rig-id.js";
import type { LogicalId } from "./logical-id.js";
import type { ResumeIdentityQuery, ResumeIdentityRecordFacts, ResumeLaunchPlan, ResumeUnprovenMark } from "./resume-identity.js";
import type { LatestLiveSession, LatestNodeSession, OccupantKind, OccupantTenure, StatusTransitionResult } from "./session-registry.js";
import type { ResumeTokenWrite } from "./resume-token-policy.js";
import type { Binding, Session } from "./types.js";
import type { ClaudeLaunchedProcess } from "./native-process-lineage.js";
import type { SessionStatus } from "./session-status.js";
import type { StartupStatus } from "./startup-status.js";
import type { Instant, StoredTime, TimeText } from "./time-values.js";
import type { ResumeProof } from "./resume-proof.js";

/** The session and rig identifiers returned by the existing session-by-name contract. */
export interface SessionNameMatch {
  id: string;
  nodeId: NodeId;
  sessionName: SessionName;
  rigId: RigId | "";
}

/** The seat that owns a tmux session name, with the rig it sits in. A rig name is not unique, so "the same rig" is decided on `rigId`. */
export interface SessionOwner {
  nodeId: NodeId;
  logicalId: LogicalId;
  rigName: string;
  rigId: RigId;
}

/** Raw binding row matching a tmux session name, returned for domain ownership policy (workspaces-43k2.78 F210). */
export interface SessionOwnershipBindingRow {
  readonly nodeId: NodeId;
  readonly logicalId: LogicalId;
  readonly rigName: string;
  readonly rigId: RigId;
  readonly rigArchived: boolean;
}

/** Raw session row matching a tmux session name, returned for domain ownership policy (workspaces-43k2.78 F210). */
export interface SessionOwnershipSessionRow {
  readonly sessionId: string;
  readonly nodeId: NodeId;
  readonly logicalId: LogicalId;
  readonly rigName: string;
  readonly rigId: RigId;
  readonly rigArchived: boolean;
  readonly status: string;
  readonly origin: string;
  readonly createdAt: TimeText;
}

/** Raw binding and session rows matching a tmux session name (unfiltered). */
export interface SessionOwnershipCandidates {
  readonly bindings: readonly SessionOwnershipBindingRow[];
  readonly sessions: readonly SessionOwnershipSessionRow[];
}

/** Raw session row holding a resume token of a given type (unfiltered by archive state or seat, workspaces-43k2.78 F214). */
export interface ResumeTokenHolderRow {
  readonly sessionId: string;
  readonly nodeId: NodeId;
  readonly sessionName: SessionName;
  readonly resumeToken: string;
  readonly hasLiveRig: boolean;
}

/** Stored resume metadata facts for a single session row (workspaces-43k2.78 F214). */
export interface SessionResumeFacts {
  readonly sessionId: string;
  readonly nodeId: NodeId;
  readonly resumeType: string | null;
  readonly resumeToken: string | null;
}

/** An adopted session and the seat and binding it belongs to. */
export interface ClaimedSession {
  sessionId: string;
  sessionName: SessionName;
  nodeId: NodeId;
  rigId: RigId;
  logicalId: LogicalId;
  tmuxSession: SessionName | null;
}

/** Session and seat facts needed to decide whether a fallback can receive work. */
export interface FallbackSession {
  nodeId: NodeId;
  logicalId: LogicalId;
  status: string;
}

/** How wide ownership reaches. `ignoreArchived` skips owners in archived rigs. `excludeNodeIds` skips further seats, such as the rest of a group removed
 *  together. `countReleased` (opt-in, for the callers that ask "may I KILL this name?") lets a released adopted session hold its name too (OF-68 F9),
 *  parked, or superseded by a later launch, handover or restore of its seat until a newer row carries the name (workspaces-5rq6). */
export interface OwnerLookup {
  ignoreArchived?: boolean;
  excludeNodeIds?: readonly string[];
  countReleased?: boolean;
}

/** What a mint may carry beyond the seat and the kind. */
export interface MintTenureOptions {
  nativeSessionIdAtBoot?: string | null | undefined;
  reservedGeneration?: string | null | undefined;
  continuesConversation?: boolean;
}

/** The runtime's rank of a resume id source: hook > adoption > scrape (operator overrides by its own route). */
export type ResumeProvenance = "hook" | "scrape" | "operator" | "adoption";
/** A live resume-probe outcome. */
export type ResumeProbeStatus = "resumable" | "not_resumable" | "inconclusive";
/** What `findResumeContextByName` answers: where a session name's resume id would be set. */
export interface ResumeContext {
  sessionId: string;
  nodeId: NodeId;
  rigId: RigId;
  runtime: string | null;
  currentProvenance: string | null;
}

/** What a registration carries beyond the seat and the name. */
export interface RegisterSessionOptions {
  kind?: OccupantKind;
  /** The generation reserved before the process started (the tenure minted carries it). */
  reservedGeneration?: string | null | undefined;
  /** The launch is a fresh start by the operator's choice, recorded on the row. */
  freshStart?: boolean;
  /** The launch resumes the seat's saved conversation: the generation is new, the conversation is the predecessor's. */
  continuesConversation?: boolean;
}

export interface RegisterClaimedOptions {
  kind?: OccupantKind;
  reservedGeneration?: string | null | undefined;
  /** Who started the process: `claimed` (the person started it, OpenRig adopted it) or `launched` (a handover successor OpenRig launched). */
  origin?: "claimed" | "launched" | undefined;
  /** The Claude home a re-adopted process was launched with, when the caller knows it. */
  launchedClaudeHome?: string | null | undefined;
  /** The Code Mode a re-adopted process runs in, when the caller knows it. */
  launchedCodeMode?: boolean | undefined;
}

/** Session facts for a live preview; storage timestamps retain their exact text. */
export interface PreviewStoredSession {
  nodeId: NodeId;
  restorePolicy: string | null;
  resumeType: string | null;
  resumeToken: string | null;
  resumeProvenance?: string | null;
  resumeLastVerified?: string | null;
  resumeLastProbeStatus?: string | null;
  startupStatus?: string | null;
  startupCompletedAt: StoredTime | null;
  freshStart?: boolean;
  intentionallyStopped?: boolean;
  id: string;
  status: string | null;
}

/** A running, currently attached session whose transcript capture can be resumed. */
export interface RunningTranscriptCapture {
  rigName: string;
  sessionName: SessionName;
}

/** Facts a restore rechecks after awaiting the pane; null fields retain their stored meaning. */
export interface RestoreSession {
  nodeId: NodeId;
  sessionName: SessionName;
  status: string;
  resumeToken: string | null;
}

export interface LatestRestoreSession {
  sessionName: SessionName;
  resumeType: string | null;
  resumeToken: string | null;
  resumeProvenance: string | null;
  resumeRotatedFrom: string | null;
  resumeRotatedProcess: string | null;
  resumeLaunchProcess: string | null;
}

export interface SessionRecords {
  /** The bound terminal name for restore, or null if no name is bound. */
  restoreBindingName(seat: NodeId): SessionName | null;
  /** Exact session, read now, or null when removed. */
  restoreSession(id: string): RestoreSession | null;
  /** Latest session identity by creation time, with descending id breaking ties. */
  latestRestoreIdentity(seat: NodeId): { id: string; sessionName: SessionName; status: string } | null;
  /** The session's exact recorded resume type and token, or null if absent. */
  restoreResume(id: string): { resumeType: string | null; resumeToken: string | null } | null;
  /** Latest session's resume facts by creation time, with descending id breaking ties. */
  latestRestoreSession(seat: NodeId): LatestRestoreSession | null;
  /**
   * Running newest sessions attached to a tmux or hc binding, for transcript resumption.
   * Results are unordered; callers must not rely on their order.
   */
  runningTranscriptCaptures(): RunningTranscriptCapture[];
  /** Status of exactly this session row, or undefined when it no longer exists. */
  statusOfSession(id: string): string | undefined;
  /** Resolve an adopted session by exact id before considering its name. */
  claimedSessions(ref: string): { exact: boolean; matches: ClaimedSession[] };
  /** The newest session id by creation time, with id breaking ties. */
  latestSessionIdByCreation(seat: NodeId): string | null;
  /** Whether another live session of this seat carries the same name. */
  hasOtherLiveSessionNamed(seat: NodeId, except: string, name: SessionName): boolean;
  /** Distinct live adopted session names for a seat, except the specified row. */
  claimedLiveNamesExcept(seat: NodeId, except: string): SessionName[];
  /** Resolve the name using the shared session-name rule and return its seat facts. */
  fallbackSession(name: string): FallbackSession | null;
  /** Session-name resolution collaborator carried on this records port; it uses the same connection. */
  readonly sessionNameLookup: import("./session-name-lookup.js").SessionNameLookup;
  /** Raw binding and session candidate rows matching `sessionName` (unfiltered); domain ownership policy lives in `session-ownership.ts` (workspaces-43k2.78 F210). */
  bindingsAndSessionsForName(sessionName: string): SessionOwnershipCandidates;
  /** The session leaves its seat without ending the process: status `detached`, by the status table (a refused move writes nothing). */
  markDetached(sessionId: string): StatusTransitionResult;
  /** A newer occupant took the seat: status `superseded`, by the status table. */
  markSuperseded(sessionId: string): StatusTransitionResult;
  /** The unique binding and current occupant for a capture of this seat/session, or null when none or ambiguous.
   * Startup uses the rig database for this port; a hand-built app can supply a split sessionRecords. */
  captureBindingOf(seat: NodeId, session: string | null): { pane: string | null; occupant: string | null } | null;
  /** The seat's binding, or null when it has none. */
  bindingOf(seat: NodeId): Binding | null;
  /** Every session row of the rig, oldest first (by creation time), whatever its status. */
  sessionsOfRig(rig: RigId): Session[];
  /** Records the restore policy on an existing session, if it still exists. */
  setRestorePolicy(sessionId: string, policy: string): void;
  /** Rows in this rig ended by an intentional stop. Production uses the rig database; a hand-built app can inject a different store without a guard. */
  deliberatelyStoppedIdsOfRig(rig: RigId): ReadonlySet<string>;
  /** Live rows for the selected seats in the restore-preview base query order. */
  previewSessionsOfNodes(seats: readonly NodeId[]): PreviewStoredSession[];
  /** Each current occupant generation in this rig. */
  currentGenerationsOfRig(rig: RigId): { nodeId: NodeId; generation: string }[];
  /** The seat's NEWEST session row (by id alone), whatever its status; null for a seat that never ran. */
  latestSessionOf(seat: NodeId): LatestNodeSession | null;
  /** Every session row of the seat, whatever its status: ordered by id, or by creation time then id ("creation"). */
  sessionsOfSeat(seat: NodeId, order: "id" | "creation"): LatestNodeSession[];
  /** The seat's live-status (running, idle, unknown) rows other than `except`, oldest first (creation time, then id). */
  liveSessionsOfSeatExcept(seat: NodeId, except: string): LatestNodeSession[];
  /** Per seat of the rig, its newest session row (by creation time, then id) when that row is live (running, idle or unknown). */
  latestLiveSessionsOfRig(rig: RigId): LatestLiveSession[];
  /** Unarchived rigs with at least one node whose newest session (created time, then id) is running. */
  rigsWithLatestRunningSessions(): RigId[];
  /** The live rows that are NOT their seat's newest row: an older occupant that outlived a newer row. Oldest first. */
  olderLiveSessionsOfRig(rig: RigId): LatestLiveSession[];
  /** The live rows that have a LATER live row on the same seat: a seat's older duplicate occupants. A seat's only live row is never in it. Oldest first. */
  supersededLiveSessionsOfRig(rig: RigId): LatestLiveSession[];
  /** Per seat of the rig, the tmux names of its live adopted (`claimed`) rows, whichever row is newest. */
  claimedLiveSessionNamesOfRig(rig: RigId): Map<string, Set<string>>;
  /** The runtime of the seat a session name belongs to: the running row of that name, else the newest one. Null when no row names it. */
  runtimeOfSessionName(sessionName: string): string | null;
  /** Has the seat ever had a session row, whatever its status? */
  hasSessionHistory(seat: NodeId): boolean;
  /** Whether the seat's newest session row (by id) was intentionally stopped. An unreadable answer is false. */
  latestSessionWasIntentionallyStopped(seat: NodeId): boolean;
  /** The Code Mode the seat's newest session of this name runs in (false: none recorded). */
  launchedCodeModeOf(seat: NodeId, sessionName: string): boolean;
  /** The Claude home the seat's newest session of this name was launched with (null: none recorded). */
  launchedClaudeHomeOf(seat: NodeId, sessionName: string): string | null;
  /** The session row that answers a session name: the newest row of a live rig, or, when no live rig has the name, of an archived one (the one resolution `rig send`, whoami and transcripts share). */
  sessionByName(sessionName: string): SessionNameMatch | null;
  /** The mode a session's conversation was launched in (sessions.code_mode = 1). A session with no recorded mode, an unknown id, or a database without the column is not Code Mode. */
  sessionCodeModeOf(session: string): boolean;
  /** The mode of the conversation a launch continues, found by its native id: the newest session row carrying that resume token, other than the row of the launch asking. */
  conversationCodeModeOf(conversationId: string, launchingSession?: string | null): boolean;
  /** Record on a session row the mode its conversation runs in (null when off). Best effort: a database without the column keeps the row as it is. */
  recordCodeMode(session: string, codeMode: boolean): void;
  /** The seat's CURRENT occupant tenure: the highest generation ordinal it has minted; null for a seat with none. */
  currentTenureOf(seat: NodeId): OccupantTenure | null;
  /** True only when this exact generation is registered on this exact seat (current or not). Throws on a ledger fault, so a caller keeps its distinct
   *  resolver-error answer. */
  generationRegisteredOn(seat: NodeId, generation: string): boolean;
  /** The boot time and its stored spelling for an exact generation; null means no tenure, while an unreadable time has at: null. */
  tenureBootOf(seat: NodeId, generation: string): StoredTime | null;
  /** Mint the seat's next occupant tenure. A boot whose native session id the seat already recorded CONTINUES that tenure (the existing one is returned, no
   *  new generation). Otherwise the next ordinal (highest + 1) is written with `reservedGeneration` or a fresh one; a launch that resumed its predecessor's
   *  conversation (`continuesConversation`) records that conversation. A write that is its own atomic step (a savepoint under a caller's transaction, so a
   *  caller's rollback undoes it): a fault between the two statements leaves no partial row. Throws on a ledger fault. */
  mintTenure(seat: NodeId, kind: OccupantKind, opts?: MintTenureOptions): OccupantTenure;
  /** The generation of the tenure current on the seat that backs a session NAME; null when UNKNOWN (no session row, no seat, no tenure, no ledger). Never throws. */
  currentGenerationOfSessionName(sessionName: string): string | null;
  /** The resume id a session row holds, as stored (untrimmed); null for a row without one, and for no row. */
  resumeTokenOf(session: string): string | null;
  recapResumeTokenOf(seat: NodeId, sessionName: string): string | null;
  /** Empty the row's resume slot, its provenance and its verification-freshness columns. */
  clearResumeToken(session: string): void;
  /** Whether the row holds exactly this id of this type (a blank type or token never matches). The stored credential is not returned. */
  resumeTokenMatches(session: string, type: string, token: string): boolean;
  /** Raw session rows holding `token` (trimmed match) under `type`, unfiltered by archive state or seat (workspaces-43k2.78 F214). Throws when unreadable so callers fail closed. */
  sessionRowsHoldingResumeToken(type: string, token: string): ResumeTokenHolderRow[];
  /** Stored resume facts (nodeId, resumeType, resumeToken) for one session row, or null when absent (workspaces-43k2.78 F214). */
  resumeFactsOf(session: string): SessionResumeFacts | null;
  /** Stored `continuity_outcome` of the node backing `session`, or null when unset/absent; throws if unreadable (e.g. legacy schema without the column, workspaces-43k2.78 F214). */
  continuityOutcomeOfSession(session: string): string | null;
  /** The context needed to set a resume id by session NAME: the newest row of that name, its seat and rig, its runtime and its current provenance; null when no row matches. */
  findResumeContextByName(sessionName: string): ResumeContext | null;
  /** Keep a resume target that was attempted but not verified, only into an EMPTY row (a concurrent stronger write wins), and never an id another seat holds. True when written. */
  recordResumeAttempt(session: string, type: string, token: string): boolean;
  /** Mark the session named by a domain-minted `ResumeUnprovenMark` unproven and clear its freshness stamp.
   *  Anything not minted by `markSessionResumeUnproven` (`domain/resume-identity.ts`) is refused and nothing is written (workspaces-43k2.78 F214). */
  setResumeUnproven(mark: ResumeUnprovenMark): boolean;
  /** Lift only the unproven mark, for a proof the resume-proof rule minted (a prompt was submitted in the current generation).
   *  Anything else is refused and nothing is written. True when a mark was lifted. */
  confirmResumeProven(proof: ResumeProof): boolean;
  /** Record a live probe outcome WITHOUT clearing the id: resumable stamps freshness, the others mark the present id stale. Only a real
   *  resume probe's outcome comes here; equal-value evidence goes to restampResumeFreshness. */
  markResumeProbeResult(session: string, status: ResumeProbeStatus): void;
  /** Equal-value evidence (a live read naming the stored id): stamp freshness and re-verify a stale id, but certify nothing over an
   *  OF-162 `unproven` one (equalValueEvidenceCertifies; workspaces-ry8a). `observedType` and `observedToken` are the credential the
   *  evidence named (the resume type of its provider, and the id); nothing is stamped unless that pair is still the stored one, checked
   *  in the same transaction as the write (workspaces-gwp2; F001: the same id under another type is another credential). True when stamped. */
  restampResumeFreshness(session: string, observedType: string, observedToken: string): boolean;
  /** The resume launch armed for the row and not yet consumed by a hook, if any. */
  armedResumeLaunch(session: string): string | null;
  /** Arm the launch about to resume `token` in the row's Claude process (null for a fresh launch). It certifies nothing. */
  recordResumeLaunch(session: string, token: string | null): void;
  /** The process the launch path observed starting on `token`, right after that launch succeeded. */
  recordResumeLaunchProcess(session: string, token: string, process: ClaudeLaunchedProcess): void;
  /** True when the row's hook-recorded Claude resume rotation started from `token`. */
  claudeResumeRotatedFrom(session: string, token: string): boolean;
  /** Whether the row records this exact rotation: its resume token is `token` and it rotated from `from` (both compared as stored; null matches nothing). */
  resumeRotationRecorded(session: string, token: string | null, from: string | null): boolean;
  /** Store a resume id under the rank rule (hook > adoption > scrape; a lower rank never overwrites a higher one), never an empty one, never one another seat holds (unless the operator overrides), saying why a write did not happen. */
  writeResumeToken(session: string, type: string, token: string, provenance?: ResumeProvenance, opts?: { allowHeldByOtherSeat?: boolean }): ResumeTokenWrite;
  /** The facts a resume-identity decision needs for one report, read in ONE transaction. A fact that cannot be read is returned as unreadable (null, or `readable: false`), never thrown: the decision owns the fail-closed rules. */
  resumeIdentityFacts(query: ResumeIdentityQuery): ResumeIdentityRecordFacts;
  /** Apply an accepted identity: the write at hook rank and, in the same atomic step, what a Claude hook settles on the row (the launch it consumes, the rotation it proves), as the decision planned it. True when an id was written. */
  applyResumeIdentityWrite(session: string, type: string, token: string, launch: ResumeLaunchPlan | null): boolean;
  /** Can the occupant-tenure ledger be read at all? False when its table is missing or the read fails (a launch then carries no generation). */
  tenureLedgerAvailable(): boolean;
  /** Register a new session row for the seat: it inherits the seat's restore policy, records the Claude home and Code Mode the seat launches with now, and mints its occupant tenure best-effort (a ledger fault does not fail the registration). Throws on a name that breaks the launch naming rule. */
  registerSession(seat: NodeId, sessionName: SessionName, opts?: RegisterSessionOptions): Session;
  /** Register a claimed (adopted) session: the claim naming rule, status `running`, startup `ready`. */
  registerClaimedSession(seat: NodeId, sessionName: string, opts?: RegisterClaimedOptions): Session;
  /** The ONE forward write of a session row's status: the row's current status is read and the move judged by the SessionStatus table (session-status.ts). A legal move is written; a write onto a row already at the target or terminal is an explicit no-op that touches only last_seen_at; anything else is REFUSED with a warning and the reason returned. */
  transition(session: string, to: SessionStatus, opts?: { stopIntent?: boolean }): StatusTransitionResult;
  /** A supported stop (`rig down`, `rig seat stop`): `transition` onto `exited` with the stop intent. */
  markIntentionallyStopped(session: string): StatusTransitionResult;
  /** The one BACKWARD write: a compensation that puts a captured status back; status only, and it clears the stop intent.
   *  Enforces SEAT-INV-1 unless the narrow OF-68 F8 same-name duplicate kill-failure compensation opts in. */
  restoreStatus(session: string, status: string, opts?: { readonly allowDuplicateLiveSameName?: boolean }): StatusTransitionResult;
  /** The ONE write of a session row's startup_status, judged by the StartupStatus table; `onlyFrom` is a precondition on the row's own state and a miss returns {ok:false} quietly. */
  transitionStartup(session: string, to: string, opts?: { completedAt?: Instant; onlyFrom?: readonly StartupStatus[] }): StatusTransitionResult;
}

/** Thrown by UNAVAILABLE_SESSION_RECORDS on every question and write: a service built without the port fails loudly where it needs it. */
export class SessionRecordsUnavailableError extends Error {
  constructor(operation: string) {
    super(`SessionRecords is not wired: ${operation} was asked of a service built without the session port`);
    this.name = "SessionRecordsUnavailableError";
  }
}

/** The honest "no port" value: it answers nothing and writes nothing. It shares every connection only because it uses none. */
export const UNAVAILABLE_SESSION_RECORDS: SessionRecords = {
  restoreBindingName: () => { throw new SessionRecordsUnavailableError("restoreBindingName"); },
  restoreSession: () => { throw new SessionRecordsUnavailableError("restoreSession"); },
  latestRestoreIdentity: () => { throw new SessionRecordsUnavailableError("latestRestoreIdentity"); },
  restoreResume: () => { throw new SessionRecordsUnavailableError("restoreResume"); },
  latestRestoreSession: () => { throw new SessionRecordsUnavailableError("latestRestoreSession"); },
  claimedSessions: () => { throw new SessionRecordsUnavailableError("claimedSessions"); },
  rigsWithLatestRunningSessions: () => { throw new SessionRecordsUnavailableError("rigsWithLatestRunningSessions"); },
  runningTranscriptCaptures: () => { throw new SessionRecordsUnavailableError("runningTranscriptCaptures"); },
  latestSessionIdByCreation: () => { throw new SessionRecordsUnavailableError("latestSessionIdByCreation"); },
  hasOtherLiveSessionNamed: () => { throw new SessionRecordsUnavailableError("hasOtherLiveSessionNamed"); },
  claimedLiveNamesExcept: () => { throw new SessionRecordsUnavailableError("claimedLiveNamesExcept"); },
  fallbackSession: () => { throw new SessionRecordsUnavailableError("fallbackSession"); },
  statusOfSession: () => { throw new SessionRecordsUnavailableError("statusOfSession"); },
  sessionNameLookup: {
    matches: () => { throw new SessionRecordsUnavailableError("sessionNameLookup.matches"); },
    wakeSessionsBySeat: () => { throw new SessionRecordsUnavailableError("sessionNameLookup.wakeSessionsBySeat"); },
    latest: () => { throw new SessionRecordsUnavailableError("sessionNameLookup.latest"); },
    newestRunningSeat: () => { throw new SessionRecordsUnavailableError("sessionNameLookup.newestRunningSeat"); },
    absenceTarget: () => { throw new SessionRecordsUnavailableError("sessionNameLookup.absenceTarget"); },
    deliveryMeta: () => { throw new SessionRecordsUnavailableError("sessionNameLookup.deliveryMeta"); },
    runningSeatOnNode: () => { throw new SessionRecordsUnavailableError("sessionNameLookup.runningSeatOnNode"); },
    bindingNode: () => { throw new SessionRecordsUnavailableError("sessionNameLookup.bindingNode"); },
    running: () => { throw new SessionRecordsUnavailableError("sessionNameLookup.running"); },
    runningSeat: () => { throw new SessionRecordsUnavailableError("sessionNameLookup.runningSeat"); },
    composedSeats: () => { throw new SessionRecordsUnavailableError("sessionNameLookup.composedSeats"); },
    isNodeArchived: () => { throw new SessionRecordsUnavailableError("sessionNameLookup.isNodeArchived"); },
    rigFacts: () => { throw new SessionRecordsUnavailableError("sessionNameLookup.rigFacts"); },
  },
  bindingsAndSessionsForName: () => { throw new SessionRecordsUnavailableError("bindingsAndSessionsForName"); },
  markDetached: () => { throw new SessionRecordsUnavailableError("markDetached"); },
  markSuperseded: () => { throw new SessionRecordsUnavailableError("markSuperseded"); },
  captureBindingOf: () => { throw new SessionRecordsUnavailableError("captureBindingOf"); },
  bindingOf: () => { throw new SessionRecordsUnavailableError("bindingOf"); },
  sessionsOfRig: () => { throw new SessionRecordsUnavailableError("sessionsOfRig"); },
  setRestorePolicy: () => { throw new SessionRecordsUnavailableError("setRestorePolicy"); },
  deliberatelyStoppedIdsOfRig: () => { throw new SessionRecordsUnavailableError("deliberatelyStoppedIdsOfRig"); },
  previewSessionsOfNodes: () => { throw new SessionRecordsUnavailableError("previewSessionsOfNodes"); },
  currentGenerationsOfRig: () => { throw new SessionRecordsUnavailableError("currentGenerationsOfRig"); },
  latestSessionOf: () => { throw new SessionRecordsUnavailableError("latestSessionOf"); },
  sessionsOfSeat: () => { throw new SessionRecordsUnavailableError("sessionsOfSeat"); },
  liveSessionsOfSeatExcept: () => { throw new SessionRecordsUnavailableError("liveSessionsOfSeatExcept"); },
  latestLiveSessionsOfRig: () => { throw new SessionRecordsUnavailableError("latestLiveSessionsOfRig"); },
  olderLiveSessionsOfRig: () => { throw new SessionRecordsUnavailableError("olderLiveSessionsOfRig"); },
  supersededLiveSessionsOfRig: () => { throw new SessionRecordsUnavailableError("supersededLiveSessionsOfRig"); },
  claimedLiveSessionNamesOfRig: () => { throw new SessionRecordsUnavailableError("claimedLiveSessionNamesOfRig"); },
  runtimeOfSessionName: () => { throw new SessionRecordsUnavailableError("runtimeOfSessionName"); },
  hasSessionHistory: () => { throw new SessionRecordsUnavailableError("hasSessionHistory"); },
  latestSessionWasIntentionallyStopped: () => { throw new SessionRecordsUnavailableError("latestSessionWasIntentionallyStopped"); },
  launchedCodeModeOf: () => { throw new SessionRecordsUnavailableError("launchedCodeModeOf"); },
  launchedClaudeHomeOf: () => { throw new SessionRecordsUnavailableError("launchedClaudeHomeOf"); },
  sessionByName: () => { throw new SessionRecordsUnavailableError("sessionByName"); },
  sessionCodeModeOf: () => { throw new SessionRecordsUnavailableError("sessionCodeModeOf"); },
  conversationCodeModeOf: () => { throw new SessionRecordsUnavailableError("conversationCodeModeOf"); },
  recordCodeMode: () => { throw new SessionRecordsUnavailableError("recordCodeMode"); },
  currentTenureOf: () => { throw new SessionRecordsUnavailableError("currentTenureOf"); },
  generationRegisteredOn: () => { throw new SessionRecordsUnavailableError("generationRegisteredOn"); },
  tenureBootOf: () => { throw new SessionRecordsUnavailableError("tenureBootOf"); },
  mintTenure: () => { throw new SessionRecordsUnavailableError("mintTenure"); },
  currentGenerationOfSessionName: () => { throw new SessionRecordsUnavailableError("currentGenerationOfSessionName"); },
  resumeTokenOf: () => { throw new SessionRecordsUnavailableError("resumeTokenOf"); },
  recapResumeTokenOf: () => { throw new SessionRecordsUnavailableError("recapResumeTokenOf"); },
  clearResumeToken: () => { throw new SessionRecordsUnavailableError("clearResumeToken"); },
  resumeTokenMatches: () => { throw new SessionRecordsUnavailableError("resumeTokenMatches"); },
  sessionRowsHoldingResumeToken: () => { throw new SessionRecordsUnavailableError("sessionRowsHoldingResumeToken"); },
  resumeFactsOf: () => { throw new SessionRecordsUnavailableError("resumeFactsOf"); },
  continuityOutcomeOfSession: () => { throw new SessionRecordsUnavailableError("continuityOutcomeOfSession"); },
  findResumeContextByName: () => { throw new SessionRecordsUnavailableError("findResumeContextByName"); },
  recordResumeAttempt: () => { throw new SessionRecordsUnavailableError("recordResumeAttempt"); },
  setResumeUnproven: () => { throw new SessionRecordsUnavailableError("setResumeUnproven"); },
  confirmResumeProven: () => { throw new SessionRecordsUnavailableError("confirmResumeProven"); },
  markResumeProbeResult: () => { throw new SessionRecordsUnavailableError("markResumeProbeResult"); },
  restampResumeFreshness: () => { throw new SessionRecordsUnavailableError("restampResumeFreshness"); },
  armedResumeLaunch: () => { throw new SessionRecordsUnavailableError("armedResumeLaunch"); },
  recordResumeLaunch: () => { throw new SessionRecordsUnavailableError("recordResumeLaunch"); },
  recordResumeLaunchProcess: () => { throw new SessionRecordsUnavailableError("recordResumeLaunchProcess"); },
  claudeResumeRotatedFrom: () => { throw new SessionRecordsUnavailableError("claudeResumeRotatedFrom"); },
  resumeRotationRecorded: () => { throw new SessionRecordsUnavailableError("resumeRotationRecorded"); },
  writeResumeToken: () => { throw new SessionRecordsUnavailableError("writeResumeToken"); },
  resumeIdentityFacts: () => { throw new SessionRecordsUnavailableError("resumeIdentityFacts"); },
  applyResumeIdentityWrite: () => { throw new SessionRecordsUnavailableError("applyResumeIdentityWrite"); },
  tenureLedgerAvailable: () => { throw new SessionRecordsUnavailableError("tenureLedgerAvailable"); },
  registerSession: () => { throw new SessionRecordsUnavailableError("registerSession"); },
  registerClaimedSession: () => { throw new SessionRecordsUnavailableError("registerClaimedSession"); },
  transition: () => { throw new SessionRecordsUnavailableError("transition"); },
  markIntentionallyStopped: () => { throw new SessionRecordsUnavailableError("markIntentionallyStopped"); },
  restoreStatus: () => { throw new SessionRecordsUnavailableError("restoreStatus"); },
  transitionStartup: () => { throw new SessionRecordsUnavailableError("transitionStartup"); },
};
