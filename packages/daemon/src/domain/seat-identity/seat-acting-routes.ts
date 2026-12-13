// workspaces-8en0 §8.3: the routes that act as a seat (kzjz §3 A-rows, and the three that read a missing identity as the person at the shell),
// each by a stable id, and the daemon setting that names which of them enforce the seat credential (identity.seat_credential.enforce).
//
// On an enforcing route, a request whose X-OpenRig-Session names a seat of this host is refused unless its seat credential proves that seat
// (routes/require-sender-identity.ts unprovenSeatRefusal). It is refused, not read as "no identity": a seat's CLI sends this home's terminal
// token on every request (workspaces-1tob), so "no identity" would give a seat that misstates its name the plain shell's reading, the most
// privileged one. Without a session header, a live credential identifies its seat, an invalid credential is refused, and a request with
// no credential retains the plain-shell reading. A foreign-qualified sender is unchanged.

export const SEAT_ACTING_ROUTES = [
  "queue.claim", "queue.unclaim", "queue.update", "queue.handoff", "queue.handoff-and-complete", "queue.fallback",
  "inbox.absorb", "inbox.deny",
  "scope.approve", "proof.judge", "projects.classify",
  "transport.cancel-message", "transport.cancel-redeliveries", "seat.queued-body",
  "workflow.project", "workflow.route", "workflow.resume", "workflow.abort", "workflow.instantiate", "workflow.instantiate-lifecycle", "workflow.revision",
  "mission-control.action", "files.write", "review.freeze",
] as const;
export type SeatActingRoute = (typeof SEAT_ACTING_ROUTES)[number];

export function isSeatActingRoute(value: string): value is SeatActingRoute {
  return (SEAT_ACTING_ROUTES as readonly string[]).includes(value);
}

/** The setting's value (comma- or space-separated route ids) as the set of enforcing routes, and the ids that name no acting route (a typo
 *  enforces nothing and is reported, never guessed into a route). */
export function parseSeatCredentialEnforce(raw: string): { routes: ReadonlySet<SeatActingRoute>; unknown: string[] } {
  const routes: Set<SeatActingRoute> = new Set();
  const unknown: string[] = [];
  for (const id of raw.split(/[\s,]+/).map((part) => part.trim()).filter(Boolean)) {
    if (isSeatActingRoute(id)) routes.add(id);
    else unknown.push(id);
  }
  return { routes, unknown };
}
