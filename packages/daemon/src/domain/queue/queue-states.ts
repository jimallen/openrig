// workspaces-xmly: the queue's state vocabulary and its terminal set, named ONCE, in a module that imports nothing: the CLI reads it through the published
// surface (@openrig/daemon/queue-states) without loading the repository, and queue-repository re-exports it so every existing importer is unchanged.

export const QUEUE_STATES = [
  "pending",
  "in-progress",
  "done",
  "blocked",
  "failed",
  "denied",
  "canceled",
  "handed-off",
] as const;
export type QueueState = (typeof QUEUE_STATES)[number];

/** OPR.0.4.6.FS-1 (W2 P1): the queue's terminal state set, named ONCE. The
 *  archiver (queue-retention.ts) AND the inline closure guards below all consume
 *  THIS predicate, so a future terminal-state addition can never silently
 *  diverge the archiver from the queue (arch D3-REFINEMENT P1; widen-never-sibling).
 *  `['done','handed-off']` is the full terminal set — workflow step closures exit
 *  `handoff -> state=handed-off`, the highest-volume terminal class. The `satisfies`
 *  clause is the compile guard: removing a state from QUEUE_STATES fails here. */
export const TERMINAL_QUEUE_STATES: readonly ["done", "handed-off"] = ["done", "handed-off"] as const satisfies readonly QueueState[];
export function isTerminalState(state: string): boolean {
  return (TERMINAL_QUEUE_STATES as readonly string[]).includes(state);
}

/** workspaces-yet9: the states in which an item is still open work, so a reroute may move it. Every other state (done, failed, denied,
 *  canceled, handed-off, and any state added later) is closed and never rerouted: the open set is named, so a new state is closed until it is
 *  named here. (The closed set is wider than TERMINAL_QUEUE_STATES, the archiver's set, which leaves out failed, denied and canceled.) */
export const OPEN_QUEUE_STATES: readonly ["pending", "in-progress", "blocked"] = ["pending", "in-progress", "blocked"] as const satisfies readonly QueueState[];
export function isOpenState(state: string): boolean {
  return (OPEN_QUEUE_STATES as readonly string[]).includes(state);
}

/** Single-owner closed-state predicate (workspaces-q0ygw.3.3): exact complement of `isOpenState` (done, failed, denied, canceled, handed-off). */
export function isClosedState(state: string): boolean {
  return !isOpenState(state);
}
