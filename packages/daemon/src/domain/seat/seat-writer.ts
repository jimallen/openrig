// SeatWriter: the outbound command port of the seat context (workspaces-pocg.23). Coarse, named operations, each atomic in the adapter that
// implements it (the in-memory fake in D1; the SQLite adapter returns in D2 with its connection guard and the U7 event composition). Status moves go through SessionStatus and StartupStatus; there is no generic
// "set the status" and no raw database. An operation is one of: done, a no-op the tables define, refused with a reason, or a seat that does
// not exist.
//
// Not in D1, by design: the event a launch or a stop records. The first consumer of this port reads only; the adopting units that write
// compose the event through the adapter's transaction (appendEventInTransaction) when they take their first write.

import type { SessionName } from "../session-name.js";
import type { RigId } from "../rig-id.js";
import type { NodeId } from "../node-id.js";
import type { LogicalId } from "../logical-id.js";
import type { StartupStatus } from "../startup-status.js";
import type { SeatBindingExact, SeatBindingUpdate, SeatId, SeatIdentity, StopIntent } from "./seat.js";
import type { PersistedEvent, RigEvent } from "../rig-event-types.js";
import type { Session } from "../types.js";
import type { RegisterClaimedOptions, RegisterSessionOptions } from "../session-records.js";
import type { Instant } from "../time-values.js";
import type { NativePermissionSelection } from "../native-permission-selection.js";
import type { StoredNativePermissionSelection } from "../native-permission-store.js";
import type { StoredSeatMcpServer } from "../seat-mcp-servers.js";
import type { PiModelOverrides } from "../runner-vocabulary.js";
import type { PiSkillOverride } from "../provider/ports.js";
import type { SkillsAfterLaunch } from "../seat-skill-drift.js";
import type { ResolvedSeatSpec } from "../rig-repository-records.js";

export type SeatWriteOutcome =
  | { readonly kind: "done" }
  | { readonly kind: "noop" }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "no-seat" };

/** workspaces-bfhvm: what a launch-attempt rollback puts back, as one atomic seat write. */
export interface LaunchAttemptRollback {
  /** Retire the current occupant (the launch being rolled back) first. */
  readonly supersedeCurrent: boolean;
  /** The seat's rows as they were before the launch, each back to its prior status (SEAT-INV-1 + SEAT-INV-4 compensation). */
  readonly priorSessions: readonly { readonly sessionId: string; readonly status: string }[];
  /** The prior binding to put back exactly; null clears it; absent leaves the binding as it is. */
  readonly priorBinding?: SeatBindingExact | null;
  /** The rolled-back launch's row: excluded from the SEAT-INV-2 check when the prior binding is put back (replaceBinding's documented
   *  rollback exemption, kept by workspaces-bfhvm so a regrown seat gets its prior binding back on the new node). */
  readonly rolledBackSessionId?: string;
}

export type LaunchAttemptRollbackOutcome =
  | { readonly kind: "no-seat" }
  /** The supersede was refused: nothing was written. */
  | { readonly kind: "refused"; readonly reason: string }
  /** Written in one transaction. Rows that could not be put back are named; a prior binding SEAT-INV-2 refuses was cleared instead. */
  | { readonly kind: "done"; readonly sessionRefusals: readonly string[]; readonly bindingRefusal: string | null };

/** A verified no-op can record an attempt, but cannot claim a state change. */
export function seatWriteAllowsEvent(outcome: SeatWriteOutcome, meaning: "change" | "attempt"): boolean {
  return outcome.kind === "done" || (meaning === "attempt" && outcome.kind === "noop");
}

export type SeatLaunchOutcome =
  | { readonly kind: "launched"; readonly sessionId: string; readonly superseded: readonly string[] }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "no-seat" };

export type SeatSupersedeOutcome =
  | { readonly kind: "done"; readonly superseded: readonly string[] }
  | { readonly kind: "noop"; readonly superseded: readonly [] }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "no-seat" };

/** A new occupant row (workspaces-3lrr). `launched`: a node launch's row, moved to running in the same write, after the seat's parked rows are
 *  superseded (workspaces-5rq6). `claimed`: a handover's successor, registered after the handover superseded the live and parked rows. */
export type OccupantRegistration =
  | { readonly kind: "launched"; readonly sessionName: SessionName; readonly options: RegisterSessionOptions }
  | { readonly kind: "claimed"; readonly sessionName: string; readonly options: RegisterClaimedOptions };

export type SeatRegisterOutcome =
  | { readonly kind: "registered"; readonly session: Session }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "no-seat" };

export interface ReconcileClaimedSeatInput {
  readonly sessionName: SessionName;
  readonly binding: SeatBindingUpdate;
  readonly origin?: "launched" | "claimed";
  readonly launchedClaudeHome?: string | null;
  readonly launchedCodeMode?: boolean;
  readonly identityVerdict?: SeatIdentity | null;
  readonly event?: RigEvent | null;
}

export type SeatReconcileOutcome =
  | { readonly kind: "reconciled"; readonly sessionId: string; readonly superseded: readonly string[]; readonly persistedEvent: PersistedEvent | null }
  | { readonly kind: "refused"; readonly reason: string }
  | { readonly kind: "no-seat" };

export interface MarkStartupOptions {
  readonly completedAt?: Instant;
  readonly onlyFrom?: readonly StartupStatus[];
}

/** A lifecycle command's write: the event it appended in the same transaction, or nothing written because the row it would change could not
 *  take the value (the base path that answered false), or a seat that is no longer there (nothing written; the caller refuses). */
export type SeatCommandOutcome =
  | { readonly kind: "written"; readonly event: PersistedEvent }
  | { readonly kind: "not-written" }
  | { readonly kind: "no-seat" };

/** The retained spec fields apply-spec writes, by the seat's runtime; `none` writes no field (a surge or kernel seat: its own fields stand). */
export interface ClaudeRetainedFields {
  remoteControl: boolean;
  chrome?: boolean;
  askInModal: boolean;
  /** Tri-state `nodes.code_mode`: `true` -> 1, `false` -> 0 (explicit opt-out), `null` -> NULL (undeclared / default-on). */
  codeMode: boolean | null;
}

export interface PiRetainedFields {
  envPassthrough: string[];
  modelOverrides: PiModelOverrides | undefined;
  piLinkOperatorModels: boolean;
  piSkills?: readonly PiSkillOverride[] | undefined;
}

export type DeclaredRetainedFields =
  | { readonly runtime: "claude-code"; readonly fields: ClaudeRetainedFields }
  | { readonly runtime: "pi"; readonly fields: PiRetainedFields }
  | { readonly runtime: "pi-env-only"; readonly envPassthrough: string[] }
  | { readonly runtime: "none" };

/** The managed-launch check a permission selection re-runs inside its transaction, just before it reads and writes (CoS 02:25Z): the launch it
 *  prepared must still be the current one. It throws a typed refusal when it is not; nothing is written. */
export interface ManagedLaunchValidation {
  assertCurrent(): void;
}

/** What a permission selection decided inside its transaction: the stored selection it found, whether it changed, and the event when it did. */
export interface PermissionSelectionResult {
  readonly from: StoredNativePermissionSelection | null;
  readonly changed: boolean;
  readonly event: PersistedEvent | null;
}

/** One planned row of ending a seat's older live sessions: stopped (recorded on purpose, with its session.stopped event) or stale (exited). */
export type OlderSessionEnd =
  | { readonly sessionId: string; readonly outcome: "stopped"; readonly event: RigEvent }
  | { readonly sessionId: string; readonly outcome: "stale" };

/** A fresh launch's record, in the order the base wrote it. The event is complete except its native session id, which the adapter reads from the
 *  new row inside the transaction (`freshLaunchedEvent` in seat-lifecycle-decisions.ts); the drift input decides the skills-drift event the same way. */
export interface FreshLaunchRecord {
  readonly sessionId: string;
  readonly previousOccupant: string | null;
  readonly launchedAt: Instant;
  readonly event: Omit<Extract<RigEvent, { type: "seat.fresh_launched" }>, "nativeSessionId" | "nativeSessionIdReason">;
  readonly skills: { readonly seat: { rigId: RigId; nodeId: NodeId; logicalId: LogicalId; sessionName: SessionName }; readonly after: SkillsAfterLaunch };
}

/** What a launch from the spec records on the seat (workspaces-43k2.34): the resolved spec, the spec's authored effort (null clears a
 *  previously stored one), the four Claude Code declarations as the member states them now, and, when the domain decided the refresh
 *  clears the seat's saved effort choice (effortPrecedence.specRefreshChoice), that clear's `node.effort_changed` event. */
export interface SpecLaunchConfig {
  readonly resolvedSpec: ResolvedSeatSpec;
  readonly authoredEffort: string | null;
  readonly clearSavedChoice: RigEvent | null;
  readonly declarations: { readonly remoteControl: boolean; readonly chrome: boolean; readonly askInModal: boolean; readonly codeMode?: boolean | null | undefined };
}

/** The launch config written: the saved-choice clear's event when one was stored, for the caller to notify after the commit. */
export type SpecLaunchConfigOutcome =
  | { readonly kind: "written"; readonly event: PersistedEvent | null }
  | { readonly kind: "no-seat" };

export interface SeatWriter {
  /** SEAT-INV-3: supersede the live and parked rows, then register a new session under `sessionName`. */
  launchFreshSession(id: SeatId, sessionName: SessionName): SeatLaunchOutcome;
  /** SEAT-INV-3: supersede every live and parked row via `planFreshLaunch` (plus any just-stopped `exited` rows named in `alsoSupersede`), optionally clearing the seat's binding in the same tx. */
  supersedeForFreshLaunch(id: SeatId, opts?: { readonly clearBinding?: boolean; readonly alsoSupersede?: readonly string[] }): SeatSupersedeOutcome;
  /** SEAT-INV-3 + SEAT-INV-2: atomically supersede live/parked rows via `planFreshLaunch`, register a claimed running/ready session, bind it, and optionally record verdict + event. */
  reconcileClaimedSeat(id: SeatId, input: ReconcileClaimedSeatInput): SeatReconcileOutcome;
  /** SEAT-INV-4: end the current occupant; `on-purpose` records the intent. */
  recordStop(id: SeatId, intent: StopIntent): SeatWriteOutcome;
  /** SEAT-INV-4: detach the current occupant (refuses closed rows), optionally clearing the binding in the same tx. */
  recordDetached(id: SeatId, opts?: { readonly clearBinding?: boolean }): SeatWriteOutcome;
  /** SEAT-INV-1 (+ SEAT-INV-3 for a claimed successor): register a new occupant row, by `planOccupantRegistration`. A refusal writes nothing. */
  registerOccupant(id: SeatId, registration: OccupantRegistration): SeatRegisterOutcome;
  /** One named row of the seat leaves it without ending its process (status `detached`, by the status table): the reconciler's, rig
   *  lifecycle's and teardown's detach. The root refuses a row that is not the seat's. */
  detachSessionRow(id: SeatId, sessionId: string): SeatWriteOutcome;
  /** SEAT-INV-4: one named row of the seat ended on purpose (`exited`, stop intent recorded): teardown's stop of a seat's row, older or duplicate. */
  stopSessionRow(id: SeatId, sessionId: string): SeatWriteOutcome;
  /** SEAT-INV-1 + SEAT-INV-4: the one backward write, a compensation: one named row of the seat back to `status`, stop intent cleared
   *  (restore's rollback). Refuses restoring to a live status when the seat already holds another live session. */
  restoreSessionRow(id: SeatId, sessionId: string, status: string): SeatWriteOutcome;
  /** OF-68 F8 narrow teardown compensation: restore a duplicate live row that `rig down` ended early for snapshot readability after
   *  its tmux kill failed. Still enforces seat-row ownership, valid status, and same-sessionName duplication only. */
  restoreDuplicateAfterFailedKill(id: SeatId, sessionId: string, status: string): SeatWriteOutcome;
  /** Retire the current occupant without a successor. */
  supersedeCurrent(id: SeatId): SeatWriteOutcome;
  /** SEAT-INV-5: move the current occupant's startup status along StartupStatus's table. */
  markStartup(id: SeatId, to: StartupStatus, opts?: MarkStartupOptions): SeatWriteOutcome;
  /** SEAT-INV-2: attach the seat (merging fields onto any stored binding; omitting `attachmentKind` preserves the stored kind). */
  bindTo(id: SeatId, binding: SeatBindingUpdate): SeatWriteOutcome;
  /** SEAT-INV-2: clear the seat's binding row; `noop` when already unbound. */
  clearBinding(id: SeatId): SeatWriteOutcome;
  /** SEAT-INV-2: replace the seat's binding row exactly (no field merging), or clear it when `binding` is null.
   *  When rolling back a failed launch attempt (`rollbackOfSessionId`), the aborted session row itself is excluded from SEAT-INV-2 closure checks. */
  replaceBinding(id: SeatId, binding: SeatBindingExact | null, opts?: { readonly rollbackOfSessionId?: string }): SeatWriteOutcome;
  /** workspaces-bfhvm (SEAT-INV-2, SEAT-INV-1, SEAT-INV-4): roll a launch attempt back in ONE transaction: supersede the current occupant
   *  (a refusal writes nothing), put each prior row back to its status (refusals are reported, the rest still land), then put the prior
   *  binding back (rolledBackSessionId exempt from SEAT-INV-2, as replaceBinding documents), or clear it when SEAT-INV-2 still refuses
   *  it. A fault anywhere rolls all of it back, so the seat is never left bound to the superseded launch. */
  rollbackLaunchAttempt(id: SeatId, rollback: LaunchAttemptRollback): LaunchAttemptRollbackOutcome;
  /** Record what the identity reconciler observed about the seat; the last observation wins. `no-seat` when the rig has no such seat: nothing is
   *  written (workspaces-pocg.10.5: the store this replaces inserted a verdict for a node row that was gone, which no reader could see). A stored
   *  table that is absent is the caller's failure, not a silent skip: the write throws, as the store's did. */
  recordIdentityVerdict(id: SeatId, verdict: SeatIdentity): SeatWriteOutcome;
  /** Overwrite only the verdict and its reason of the seat's stored observation, every other part as stored. `noop` when the seat has none, or when the
   *  table that would hold it is absent: nothing is written (restore's proof of a mismatch, which never invents an observation). */
  recordIdentityMismatch(id: SeatId, reason: NonNullable<SeatIdentity["reason"]>): SeatWriteOutcome;
  /** Drop every stored observation whose seat is not in `live`, across all rigs, including observations of seats that no longer exist. The
   *  store's prune was global and so is this. An absent table has nothing to drop. */
  keepIdentityVerdictsOnly(live: readonly SeatId[]): void;

  // --- The seat lifecycle's audited commands (workspaces-pocg.9.25b2). Each is ONE transaction in the adapter: the write the base made, then the
  // event the core built, appended in the same transaction. The caller notifies after commit. A seat no longer there writes nothing.
  /** setModel: the seat's model, and node.model_changed. The base ignored a 0-row write; so does this (`written` with the event). */
  changeModel(id: SeatId, model: string, event: RigEvent): SeatCommandOutcome;
  /** setClaudeHome: the seat's Claude home (`not-written` on a database without the column), and node.claude_home_changed. */
  changeClaudeHome(id: SeatId, dir: string | null, event: RigEvent): SeatCommandOutcome;
  /** setCodeMode: the seat's Code Mode declaration for its next fresh launch (`not-written` without the column), and node.code_mode_changed. Never touches live sessions. */
  changeCodeMode(id: SeatId, codeMode: boolean, event: RigEvent): SeatCommandOutcome;
  /** setEnvPassthrough: a Pi seat's extra environment variable names (`not-written` on a missing row), and node.env_passthrough_changed. */
  changeEnvPassthrough(id: SeatId, envPassthrough: readonly string[], event: RigEvent): SeatCommandOutcome;
  /** setEffort: the seat's saved effort choice (`not-written` without the column), and node.effort_changed. */
  changeEffort(id: SeatId, choice: string | null, event: RigEvent): SeatCommandOutcome;
  /** setMcpServer: the seat's MCP selection (`not-written` without the column), and node.mcp_server_changed. */
  changeMcpServer(id: SeatId, server: string, entry: StoredSeatMcpServer | null, event: RigEvent): SeatCommandOutcome;
  /** applySpec: the retained fields, then the identity refs when given; either one that could not be stored writes nothing (`not-written`).
   *  A failure inside a write throws, as the base's did. */
  applyDeclaredFields(id: SeatId, retained: DeclaredRetainedFields | null, identityRefs: { agentRef: string | null; profile: string | null } | null, event: RigEvent): SeatCommandOutcome;
  /** setPermissions: inside one transaction, the managed-launch validation (when given), the runtime re-check, the stored selection and, when it
   *  changed, the new selection and node.permissions_changed. A refusal throws, and nothing is written. */
  selectPermissions(id: SeatId, input: { runtime: string; to: NativePermissionSelection | null; actor: string; reason: string; validation: ManagedLaunchValidation | null }): PermissionSelectionResult;
  /** endOlderLiveSessions: each planned row ended as planned, in order, then the one session.cleaned event for the stale rows (when given). */
  recordOlderSessionEnds(id: SeatId, ends: readonly OlderSessionEnd[], cleaned: RigEvent | null): PersistedEvent[];
  /** cleanSeat: the rows exited, the binding cleared, session.cleaned. */
  cleanStaleOccupants(id: SeatId, sessionIds: readonly string[], event: RigEvent): PersistedEvent;
  /** launchFreshFrom's final commit: the node active and fresh with the previous occupant and the launch moment, seat.fresh_launched with the new
   *  row's native session id, and the skills-drift event when the launch changes what `rig seat status` shows. */
  recordFreshLaunch(id: SeatId, record: FreshLaunchRecord): { launched: PersistedEvent; drift: PersistedEvent | null };
  /** stopManagedTmuxSeat: the row stopped on purpose or exited, the binding cleared, session.stopped. */
  recordManagedStop(id: SeatId, sessionId: string, onPurpose: boolean, event: RigEvent): PersistedEvent;
  /** compensateFailedFreshLaunch: stopped, the row exits, the binding clears and the node is unknown/failed; otherwise the row needs attention and
   *  the node stays active/fresh. Then seat.fresh_launch_failed. */
  recordFailedFreshLaunch(id: SeatId, sessionId: string, outcome: "stopped" | "attention", event: RigEvent): PersistedEvent;
  /** A launch from the spec (workspaces-43k2.34): the resolved spec, the authored effort set or cleared, the saved-choice clear with its event
   *  when the domain decided one, and the four declarations, in ONE transaction. A write that fails throws and nothing is written; a column an
   *  older database lacks is skipped as each per-column write skipped it, except a declared Chrome opt-in that cannot be stored, which throws. */
  recordSpecLaunchConfig(id: SeatId, config: SpecLaunchConfig): SpecLaunchConfigOutcome;
}
