// Seat: the aggregate of a durable position in a rig (workspaces-pocg.23, D1 of build-arch's pocg.10 D0 design,
// .workspaces/build-arch/pocg10-D0-seat-aggregate-design.md). A seat is the thing addressed as <pod>-<member>@<rig>.
//
// Bounded context: the seat (placement, occupancy, binding). Persistence calls the same thing a node; that translation lives in the
// adapters (src/adapters/sqlite-seat-{reader,writer}.ts) and never here. This file is pure domain: no I/O, no framework, no adapter.
//
// A Seat value is an immutable SNAPSHOT, reconstituted from one node row, its session rows and its binding row. The rules that span
// them are named here, once:
//   SEAT-INV-1  single current session: at most one session row is LIVE; the current occupant is that row, else the most recent.
//               Applies to registration AND backward restoration (`planRestoreSessionRow`); the narrow OF-68 F8 failed-kill
//               rollback (`planRestoreDuplicateAfterFailedKill`) only permits restoring a duplicate of the SAME session name.
//   SEAT-INV-2  binding tracks the current session: the binding never names a closed (superseded/exited) session, and where it names one of
//               the seat's sessions at all, that one is the current occupant (a live row's binding is not left on a parked one).
//   SEAT-INV-3  supersede-before-launch: a fresh launch first supersedes the live and the parked (detached) rows, leaves closed rows alone.
//   SEAT-INV-4  stop intent is preserved: a row marked stopped on purpose is an exited row; only a restore (SeatWriter.restoreSessionRow, the
//               store's restoreStatus) rewrites it.
//   SEAT-INV-5  startup status follows its lifecycle: delegated to StartupStatus; this root never invents a move.
//   SEAT-INV-ROW-OWNERSHIP  every command naming one or more session rows checks ownership through `planSessionRowWrite` /
//               `planSessionRowsWrite` before mutating rows, bindings, nodes, or appending events.
// Per-field moves belong to the value objects (SessionStatus, StartupStatus); the Seat composes them and never re-implements them.

import type { RigId } from "../rig-id.js";
import type { LogicalId } from "../logical-id.js";
import type { SessionName } from "../session-name.js";
import type { Runtime } from "../runtime.js";
import { canTransition, isClosedSessionStatus, isLiveSessionStatus, isSessionStatus, type SessionStatus, type TransitionVerdict } from "../session-status.js";
import type { SeatIdentityVerdict } from "./seat-identity-verdict.js";
import { canTransitionStartup, type StartupStatus, type StartupVerdict } from "../startup-status.js";

/** A seat's identity: its rig and its logical id (pod.member). Unique and stable: a rig has at most one seat per logical id. */
export interface SeatId {
  readonly rig: RigId;
  readonly logicalId: LogicalId;
}

export function seatId(rig: RigId, logicalId: LogicalId): SeatId {
  return { rig, logicalId };
}

/** What the identity reconciler last observed about the seat: the verdict, in the seat's words. The persistence key (the node id the verdict
 *  row hangs from) is not part of it. */
export type SeatIdentity = Omit<SeatIdentityVerdict, "nodeId">;

/** The observation a reconciler computed for a node, as the seat's value: the same fields without the persistence key. */
export function identityOfVerdict(v: SeatIdentityVerdict): SeatIdentity {
  return { verdict: v.verdict, evidenceSource: v.evidenceSource, reason: v.reason, evidence: v.evidence, sessionName: v.sessionName, observedAt: v.observedAt };
}

/** One occupancy of the seat: a session row, in the seat's words. `sessionId` is the row's identifier; rows are ordered by it (monotonic ids). */
export interface SeatSession {
  readonly sessionId: string;
  readonly sessionName: SessionName;
  readonly status: SessionStatus;
  readonly startupStatus: StartupStatus;
  /** The row was ended by a supported stop, not by a lost host. */
  readonly stoppedOnPurpose: boolean;
}

/** How a seat is attached; unknown preserves an unrecognised stored kind without claiming it has a pane. */
export type SeatAttachmentKind = "tmux" | "hc" | "external_cli" | "unknown";

/** Explicit attachment kinds the domain may write to a seat binding. */
export type SeatBindingAttachmentKind = "tmux" | "hc" | "external_cli";

/** Where the seat's current session is attached. Absent fields are null, not undefined. */
export interface SeatBinding {
  readonly attachmentKind: SeatAttachmentKind;
  readonly tmuxSession: string | null;
  readonly tmuxWindow: string | null;
  readonly tmuxPane: string | null;
  readonly terminalAddress: string | null;
  readonly externalSessionName: string | null;
}

/** Exact non-merging binding snapshot accepted by replaceBinding (known attachment kinds only). */
export interface SeatBindingExact extends Omit<SeatBinding, "attachmentKind"> {
  readonly attachmentKind: SeatBindingAttachmentKind;
}

/** Partial/merging binding write accepted by bindTo. Omitting `attachmentKind` keeps the stored kind. */
export interface SeatBindingUpdate {
  readonly attachmentKind?: SeatBindingAttachmentKind | undefined;
  readonly tmuxSession: string | null;
  readonly tmuxWindow: string | null;
  readonly tmuxPane: string | null;
  readonly terminalAddress?: string | null;
  readonly externalSessionName?: string | null;
}

/** Merge a validated binding update onto the seat's stored binding, enforcing cross-transport field hygiene. */
export function mergeSeatBinding(old: SeatBinding | null, update: SeatBindingUpdate): SeatBinding {
  const kind: SeatAttachmentKind = update.attachmentKind ?? old?.attachmentKind ?? "tmux";
  const switching = update.attachmentKind !== undefined && old !== null && update.attachmentKind !== old.attachmentKind;
  if (switching) {
    if (kind === "hc") {
      return {
        attachmentKind: "hc",
        tmuxSession: update.tmuxSession ?? old.tmuxSession,
        tmuxWindow: null,
        tmuxPane: null,
        terminalAddress: update.terminalAddress ?? null,
        externalSessionName: update.externalSessionName ?? null,
      };
    }
    if (kind === "tmux") {
      return {
        attachmentKind: "tmux",
        tmuxSession: update.tmuxSession ?? old.tmuxSession,
        tmuxWindow: update.tmuxWindow,
        tmuxPane: update.tmuxPane,
        terminalAddress: null,
        externalSessionName: update.externalSessionName ?? null,
      };
    }
    return {
      attachmentKind: "external_cli",
      tmuxSession: update.tmuxSession ?? old.tmuxSession,
      tmuxWindow: null,
      tmuxPane: null,
      terminalAddress: null,
      externalSessionName: update.externalSessionName ?? null,
    };
  }
  return {
    attachmentKind: kind,
    tmuxSession: update.tmuxSession ?? old?.tmuxSession ?? null,
    tmuxWindow: kind === "hc" && update.attachmentKind === "hc" ? null : (update.tmuxWindow ?? old?.tmuxWindow ?? null),
    tmuxPane: kind === "hc" ? null : (update.tmuxPane ?? old?.tmuxPane ?? null),
    terminalAddress: kind === "tmux" ? null : (update.terminalAddress ?? old?.terminalAddress ?? null),
    externalSessionName: update.externalSessionName ?? old?.externalSessionName ?? null,
  };
}

/** A tmux or hc attachment carries a pane exactly when its session field is non-null. */
export function bindingCarriesPane(binding: Pick<SeatBinding, "attachmentKind" | "tmuxSession"> | null): boolean {
  return binding !== null && (binding.attachmentKind === "tmux" || binding.attachmentKind === "hc") && binding.tmuxSession !== null;
}

/** The seat as a value: consistent at the moment it was read, never a live handle. `sessions` is the full history, oldest first. */
export interface Seat {
  readonly id: SeatId;
  readonly runtime: Runtime | null;
  readonly sessions: readonly SeatSession[];
  readonly binding: SeatBinding | null;
}

export function seatKey(id: SeatId): string {
  return `${id.rig}\u0000${id.logicalId}`;
}

/** The rows that can still end: running, idle, or not yet launched. */
export function liveSessions(seat: Seat): readonly SeatSession[] {
  return seat.sessions.filter((s) => isLiveSessionStatus(s.status));
}

/** SEAT-INV-1: the one live row; with none, the most recent row of any status; with a seat that never ran, null. A (broken) seat with several
 *  live rows answers its newest, and `seatViolations` reports the breach. */
export function currentOccupant(seat: Seat): SeatSession | null {
  const live = liveSessions(seat);
  return live.at(-1) ?? seat.sessions.at(-1) ?? null;
}

/** SEAT-INV-2 over one tmux session name: why a binding to it breaks the invariant, or null. A name no session row of the seat carries is
 *  not judged (the binding may point at a terminal the registry never recorded). */
function bindingBreach(seat: Seat, tmuxSession: string): string | null {
  const named = seat.sessions.filter((s) => s.sessionName === tmuxSession);
  if (named.length === 0) return null;
  if (named.every((s) => isClosedSessionStatus(s.status))) return `names ${tmuxSession}, whose every session is closed`;
  const current = currentOccupant(seat);
  if (current !== null && !named.some((s) => s.sessionId === current.sessionId)) return `names ${tmuxSession}, which is not the current session (${current.sessionName})`;
  return null;
}

export type SeatInvariant = "SEAT-INV-1" | "SEAT-INV-2" | "SEAT-INV-4";
export interface SeatViolation {
  readonly invariant: SeatInvariant;
  readonly detail: string;
}

/** The state invariants a snapshot can break (INV-3 and INV-5 constrain moves, not states: see the plans below). Empty when sound. */
export function seatViolations(seat: Seat): SeatViolation[] {
  const out: SeatViolation[] = [];
  const live = liveSessions(seat);
  if (live.length > 1) out.push({ invariant: "SEAT-INV-1", detail: `${String(live.length)} live sessions: ${live.map((s) => s.sessionId).join(", ")}` });
  const bound = seat.binding?.tmuxSession ?? null;
  if (bound !== null) {
    const breach = bindingBreach(seat, bound);
    if (breach !== null) out.push({ invariant: "SEAT-INV-2", detail: `the binding ${breach}` });
  }
  for (const s of seat.sessions) {
    if (s.stoppedOnPurpose && s.status !== "exited") {
      out.push({ invariant: "SEAT-INV-4", detail: `session ${s.sessionId} is marked stopped on purpose but is ${s.status}, not exited` });
    }
  }
  return out;
}

/** SEAT-INV-3: a fresh launch supersedes every live row and every parked (detached) row; closed rows (exited, superseded) stay as they are,
 *  except any `exited` row in `alsoSupersede` (a predecessor this fresh launch just stopped before superseding its history). */
export function planFreshLaunch(
  seat: Seat,
  opts?: { readonly alsoSupersede?: readonly string[] },
): { readonly supersede: readonly string[] } {
  const extra = opts?.alsoSupersede && opts.alsoSupersede.length > 0 ? new Set(opts.alsoSupersede) : null;
  return {
    supersede: seat.sessions
      .filter((s) => isLiveSessionStatus(s.status) || s.status === "detached" || (extra !== null && s.status === "exited" && extra.has(s.sessionId)))
      .map((s) => s.sessionId),
  };
}

/** A stop ends the current occupant. `on-purpose` is the supported stop (`rig down`, `rig seat stop`) and records the intent (SEAT-INV-4);
 *  `observed` is an exit seen from outside and does not. */
export type StopIntent = "on-purpose" | "observed";

export type SeatMovePlan =
  | { readonly kind: "no-occupant" }
  | { readonly kind: "move"; readonly sessionId: string; readonly verdict: TransitionVerdict }
  | { readonly kind: "startup"; readonly sessionId: string; readonly verdict: StartupVerdict };

export function planStop(seat: Seat, intent: StopIntent): SeatMovePlan {
  const current = currentOccupant(seat);
  if (current === null) return { kind: "no-occupant" };
  return { kind: "move", sessionId: current.sessionId, verdict: canTransition(current.status, "exited", { stopIntent: intent === "on-purpose" }) };
}

/** Retire the current occupant without a successor: the row becomes superseded. */
export function planSupersedeCurrent(seat: Seat): SeatMovePlan {
  const current = currentOccupant(seat);
  if (current === null) return { kind: "no-occupant" };
  return { kind: "move", sessionId: current.sessionId, verdict: canTransition(current.status, "superseded") };
}

/** SEAT-INV-4: detach the current occupant without overwriting a closed (exited/superseded) row. */
export function planDetach(seat: Seat): SeatMovePlan {
  const current = currentOccupant(seat);
  if (current === null) return { kind: "no-occupant" };
  return { kind: "move", sessionId: current.sessionId, verdict: canTransition(current.status, "detached") };
}

/** A write to one NAMED session row (teardown ending an older or duplicate row, the reconciler detaching a row it found gone, restore putting
 *  a row back): the root refuses a row that is not this seat's. The move itself is SessionStatus's table, applied by the store (workspaces-3lrr). */
export type SeatRowPlan = { readonly kind: "row"; readonly sessionId: string } | { readonly kind: "refused"; readonly reason: string };

export function planSessionRowWrite(seat: Seat, sessionId: string): SeatRowPlan {
  return seat.sessions.some((s) => s.sessionId === sessionId)
    ? { kind: "row", sessionId }
    : { kind: "refused", reason: `session ${sessionId} is not a session of seat ${seat.id.logicalId}` };
}

export type SeatRowsPlan =
  | { readonly kind: "rows"; readonly sessionIds: readonly string[] }
  | { readonly kind: "refused"; readonly reason: string };

/** SEAT-INV-ROW-OWNERSHIP (workspaces-kf3p5, F260): every named session row targeted by a seat command must belong
 *  to this seat. Fails closed on the first foreign or unknown session id before any write occurs. */
export function planSessionRowsWrite(seat: Seat, sessionIds: readonly string[]): SeatRowsPlan {
  for (const sessionId of sessionIds) {
    const verdict = planSessionRowWrite(seat, sessionId);
    if (verdict.kind === "refused") return verdict;
  }
  return { kind: "rows", sessionIds };
}

export type SeatRestorePlan =
  | { readonly kind: "restore"; readonly sessionId: string; readonly status: SessionStatus }
  | { readonly kind: "refused"; readonly reason: string };

/** SEAT-INV-1 + SEAT-INV-4 (workspaces-kf3p5, F261): backward restoration of a named session row requires seat-row
 *  ownership, a valid SessionStatus, and — when restoring to a live status — refuses whenever another live session
 *  already exists on the seat. */
export function planRestoreSessionRow(seat: Seat, sessionId: string, status: string): SeatRestorePlan {
  const owned = planSessionRowWrite(seat, sessionId);
  if (owned.kind === "refused") return owned;
  if (!isSessionStatus(status)) {
    return { kind: "refused", reason: `"${status}" is not a session status` };
  }
  if (isLiveSessionStatus(status)) {
    const otherLive = liveSessions(seat).filter((s) => s.sessionId !== sessionId);
    if (otherLive.length > 0) {
      return {
        kind: "refused",
        reason: `SEAT-INV-1: cannot restore session ${sessionId} to ${status} while seat ${seat.id.logicalId} already has live session (${otherLive.map((s) => s.sessionId).join(", ")})`,
      };
    }
  }
  return { kind: "restore", sessionId, status };
}

/** OF-68 F8 narrow teardown compensation (workspaces-kf3p5, F261): restores a duplicate live row that `rig down`
 *  ended early for snapshot readability after its tmux kill failed. Still enforces seat-row ownership, valid status,
 *  and permits live-beside-live ONLY when an existing live row on the seat already shares the target's tmux session name. */
export function planRestoreDuplicateAfterFailedKill(seat: Seat, sessionId: string, status: string): SeatRestorePlan {
  const owned = planSessionRowWrite(seat, sessionId);
  if (owned.kind === "refused") return owned;
  if (!isSessionStatus(status)) {
    return { kind: "refused", reason: `"${status}" is not a session status` };
  }
  if (isLiveSessionStatus(status)) {
    const target = seat.sessions.find((s) => s.sessionId === sessionId);
    const otherLive = liveSessions(seat).filter((s) => s.sessionId !== sessionId);
    if (target && otherLive.length > 0 && !otherLive.some((s) => s.sessionName === target.sessionName)) {
      return {
        kind: "refused",
        reason: `SEAT-INV-1: cannot restore duplicate session ${sessionId} (${target.sessionName}) to ${status} while seat ${seat.id.logicalId} holds no live session of that name (${otherLive.map((s) => `${s.sessionId}:${s.sessionName}`).join(", ")})`,
      };
    }
  }
  return { kind: "restore", sessionId, status };
}

/** SEAT-INV-1 and SEAT-INV-3: a new occupant row is registered only on a seat with no live row, and with no parked (detached) row left
 *  behind it. A node launch (`supersedeParked`) supersedes the parked rows itself, in the same write; a handover's successor arrives after the
 *  handover superseded them, so a parked row still there refuses it. (workspaces-5rq6: node launch once kept parked rows, the one SEAT-INV-3
 *  exception of workspaces-3lrr; a parked row kept beside the launched one made a host-loss capture of the seat ambiguous.) */
export function planOccupantRegistration(
  seat: Seat,
  opts: { readonly supersedeParked: boolean },
): { readonly kind: "register"; readonly supersede: readonly string[] } | { readonly kind: "refused"; readonly reason: string } {
  const live = liveSessions(seat);
  if (live.length > 0) return { kind: "refused", reason: `seat ${seat.id.logicalId} already has a live session (${live.map((s) => s.sessionId).join(", ")})` };
  const parked = seat.sessions.filter((s) => s.status === "detached").map((s) => s.sessionId);
  if (parked.length > 0 && !opts.supersedeParked) {
    return { kind: "refused", reason: `seat ${seat.id.logicalId} still has a parked session (${parked.join(", ")}); supersede it before registering a new occupant` };
  }
  return { kind: "register", supersede: parked };
}

/** SEAT-INV-5: the current occupant's startup status moves only along StartupStatus's table (honoring `onlyFrom` when given). */
export function planStartup(
  seat: Seat,
  to: StartupStatus,
  opts?: { readonly onlyFrom?: readonly StartupStatus[] },
): SeatMovePlan {
  const current = currentOccupant(seat);
  if (current === null) return { kind: "no-occupant" };
  if (opts?.onlyFrom && !opts.onlyFrom.includes(current.startupStatus)) {
    return { kind: "startup", sessionId: current.sessionId, verdict: { kind: "noop" } };
  }
  return { kind: "startup", sessionId: current.sessionId, verdict: canTransitionStartup(current.startupStatus, to) };
}

/** SEAT-INV-2: a binding is refused when it names a closed/non-current session, or mixes hc terminalAddress with a tmux pane. */
export function planBinding(seat: Seat, binding: SeatBindingUpdate): { readonly kind: "bind" } | { readonly kind: "refused"; readonly reason: string } {
  if (binding.tmuxSession !== null) {
    const breach = bindingBreach(seat, binding.tmuxSession);
    if (breach !== null) return { kind: "refused", reason: `the binding would name ${binding.tmuxSession}: it ${breach}` };
  }
  const effectiveKind = binding.attachmentKind ?? seat.binding?.attachmentKind ?? "tmux";
  if (effectiveKind === "hc" && binding.tmuxPane !== null) {
    return { kind: "refused", reason: "an hc binding carries terminalAddress, never a tmux pane" };
  }
  if (effectiveKind === "tmux" && binding.terminalAddress !== undefined && binding.terminalAddress !== null) {
    return { kind: "refused", reason: "a tmux binding carries tmuxPane, never an hc terminalAddress" };
  }
  return { kind: "bind" };
}
