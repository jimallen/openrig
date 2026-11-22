// SessionStatus: the value object that owns the legal moves of a session row's status (workspaces-pocg.6; build-arch D1, table agreed
// 2026-11-22). Pure domain: no I/O. SessionRegistry is its sole enforcer (session-registry.ts transition / restoreStatus).
//
// It is the VALUE OBJECT that owns the rule, not a Session aggregate: there is no Session root yet (behaviour lives on the seat,
// persistence on the node). When a Session root is minted, canTransition moves onto it unchanged. A sibling StartupStatus (D2) follows
// the same shape.
//
// The vocabulary is the six words something writes or can find stored: `unknown` (the column default, a row registered and not yet
// launched), `running`, `idle` (read by the live-row queries; nothing writes it today, but a stored row can carry it), and the three
// inactive words `exited`, `detached`, `superseded`. Tiers: LIVE {unknown, running, idle}; PARKED {detached}; CLOSED {exited, superseded}
// (ended for good: a relaunch leaves them alone). `superseded` is the only word nothing leaves; `exited` and `detached` can still be replaced
// (-> superseded). No inactive row goes back to a live word.
//
// The table only has edges a real writer produces, plus the source states a stored row can already be in:
//   unknown -> running | exited | detached | superseded      running -> exited | detached | superseded
//   idle    -> running | exited | detached | superseded      detached -> superseded (restore relaunches a seat whose old row was
//   exited  -> superseded (a fresh launch stops its           detached: clearStaleState supersedes it, so the row reads "replaced")
//     predecessor, then supersedes that row)                  superseded -> (nothing)
//   with a stop intent: detached -> exited, and exited -> exited sets the mark (`rig down` of an already-parked or exited seat)
// A write onto a row that is already at the target, or already inactive and not on that one edge (a stop racing a supersede, an
// unclaim of an ended row), is a NO-OP, not an error.
// Anything else is refused. The one backward move, a compensation that restores a captured status, is not a transition: it is
// SessionRegistry.restoreStatus, named so a reviewer sees it.

export const SESSION_STATUSES = ["unknown", "running", "idle", "exited", "detached", "superseded"] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

/** A row that can still end: the status words a running, adopted or not-yet-launched session carries. */
export const LIVE_SESSION_STATUSES: readonly SessionStatus[] = ["running", "idle", "unknown"];
/** A row that is not live: it has ended or been parked. `detached` is in this set but NOT in the closed one (see below). */
export const INACTIVE_SESSION_STATUSES: readonly SessionStatus[] = ["superseded", "detached", "exited"];
/** A row that has ended for good: `exited` and `superseded`. A relaunch leaves it alone (restore's captureNodeState and clearStaleState, the
 *  occupant candidates), unlike `detached`, a parked session a relaunch replaces. It is NOT "nothing leaves": an `exited` row can still be
 *  relabelled `superseded` (a fresh launch stops its predecessor, then supersedes that same row), so only `superseded` is absorbing. */
export const CLOSED_SESSION_STATUSES: readonly SessionStatus[] = ["superseded", "exited"];

export function isSessionStatus(value: string): value is SessionStatus {
  return (SESSION_STATUSES as readonly string[]).includes(value);
}
export function isLiveSessionStatus(value: string): boolean {
  return (LIVE_SESSION_STATUSES as readonly string[]).includes(value);
}
export function isInactiveSessionStatus(value: string): boolean {
  return (INACTIVE_SESSION_STATUSES as readonly string[]).includes(value);
}
/** `null` (a row with no status) is not closed, as the hand-written `!== "superseded" && !== "exited"` it replaces read it. */
export function isClosedSessionStatus(value: string | null): boolean {
  return value !== null && (CLOSED_SESSION_STATUSES as readonly string[]).includes(value);
}

/** What a move from `from` to `to` is: written, an explicit no-op, or refused (with the reason). */
export type TransitionVerdict = { kind: "allowed" } | { kind: "noop" } | { kind: "refused"; reason: string };

const FORWARD: Readonly<Record<string, readonly SessionStatus[]>> = {
  unknown: ["running", "exited", "detached", "superseded"],
  running: ["exited", "detached", "superseded"],
  idle: ["running", "exited", "detached", "superseded"],
  detached: ["superseded"],
  exited: ["superseded"],
};

/** The verdict for moving a row stored as `from` (any string a row can hold) to `to`. `stopIntent` is the move that ENDS a seat on purpose
 *  (markIntentionallyStopped): `rig down` records that stop on the latest row of an already-parked (detached) or already-exited seat too
 *  (rig-teardown recordAlreadyStoppedIntent), so a stop onto exited is allowed from detached and from exited (it sets the mark); a
 *  superseded row is replaced history and stays as it is. */
export function canTransition(from: string, to: SessionStatus, opts?: { stopIntent?: boolean }): TransitionVerdict {
  if (!isSessionStatus(from)) return { kind: "refused", reason: `the stored status "${from}" is not a session status, so ${from} -> ${to} is not a move the table knows` };
  if (opts?.stopIntent === true && to === "exited" && (from === "detached" || from === "exited")) return { kind: "allowed" };
  if (from === to) return { kind: "noop" };
  if (FORWARD[from]?.includes(to)) return { kind: "allowed" };
  if (isInactiveSessionStatus(from) && isInactiveSessionStatus(to)) return { kind: "noop" }; // a stop racing a supersede, an unclaim of an ended row
  return { kind: "refused", reason: `${from} -> ${to} is not a legal session status move` };
}

/** A set of statuses as an SQL list body: `'running', 'idle', 'unknown'`. The words are this module's own constants, never input. */
export function sqlStatusList(statuses: readonly SessionStatus[]): string {
  return statuses.map((status) => `'${status}'`).join(", ");
}
