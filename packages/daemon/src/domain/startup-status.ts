// StartupStatus: the value object that owns the legal moves of a session row's startup_status (workspaces-pocg.11; build-arch D2, table
// approved 2026-11-23). Pure domain: no I/O. SessionRegistry is its sole enforcer (session-registry.ts transitionStartup). Sibling of
// session-status.ts, and deliberately a separate object: a session's liveness and its startup progress are two state fields with two
// lifecycles.
//
// The table was MEASURED, not assumed. An instrumented copy logged every change of sessions.startup_status with its calling frame across
// the whole daemon suite (5073 changes in 1530 of 1554 test files; the other 24 need a built CLI). The bead's first guess ("pending ->
// ready, attention_required or failed, never backward") is not what the code does: a seat recovers and a seat is started again.
//
//   pending            -> ready | attention_required | failed      (a startup attempt in flight ends one of three ways)
//   ready              -> attention_required | pending             (a later fault; a new attempt on a seat that was ready)
//   attention_required -> ready | pending                          (the operator or the monitor cleared it; a new attempt)
//   failed             -> ready | attention_required | pending     (recovery; a new attempt)
//   same status        -> a no-op (nothing is written)
//   ready -> failed and attention_required -> failed are REFUSED: no writer produces them, and `failed` means a startup ATTEMPT failed,
//   so it is reachable only from `pending`. A seat that was ready or needs attention goes to attention_required, it does not "fail its startup".
//
// `pending` is also the column default, and a claimed (adopted) session is inserted `ready`: an insert is not a move.

export const STARTUP_STATUSES = ["pending", "ready", "attention_required", "failed"] as const;
export type StartupStatus = (typeof STARTUP_STATUSES)[number];

export function isStartupStatus(value: string): value is StartupStatus {
  return (STARTUP_STATUSES as readonly string[]).includes(value);
}

/** What a move from `from` to `to` is: written, an explicit no-op, or refused (with the reason). */
export type StartupVerdict = { kind: "allowed" } | { kind: "noop" } | { kind: "refused"; reason: string };

const FORWARD: Readonly<Record<StartupStatus, readonly StartupStatus[]>> = {
  pending: ["ready", "attention_required", "failed"],
  ready: ["attention_required", "pending"],
  attention_required: ["ready", "pending"],
  failed: ["ready", "attention_required", "pending"],
};

/** The verdict for moving a row stored as `from` (any string a row can hold) to `to`. */
export function canTransitionStartup(from: string, to: StartupStatus): StartupVerdict {
  if (!isStartupStatus(from)) return { kind: "refused", reason: `the stored startup status "${from}" is not a startup status, so ${from} -> ${to} is not a move the table knows` };
  if (from === to) return { kind: "noop" };
  if (FORWARD[from].includes(to)) return { kind: "allowed" };
  return { kind: "refused", reason: `${from} -> ${to} is not a legal startup status move` };
}
