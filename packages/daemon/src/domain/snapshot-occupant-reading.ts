/** How a snapshot capture reads a seat's occupant from the saved session rows.
 *
 *  - "lost-occupants": the OF-255 rule. A row the host or daemon lost (detached by the startup reconcile, or by a restore
 *    that found its terminal gone) is still the seat's occupant, so a restore from the capture resumes it. A seat stopped
 *    on purpose (the stop mark) stays without an occupant.
 *  - "running-only": only a running row is the occupant; every other seat is recorded with none.
 */
export type OccupantReading = "lost-occupants" | "running-only";

/** Every snapshot kind the daemon captures (census: test/snapshot-kind-occupant-reading-census.test.ts). */
export type DecidedSnapshotKind = "auto-rehydrate" | "auto-pre-down" | "auto-periodic" | "manual" | "pre_restore";

/** One decision per snapshot kind. */
export const OCCUPANT_READING_BY_KIND: Readonly<Record<DecidedSnapshotKind, OccupantReading>> = {
  // OF-255: the capture after a host loss, taken while the startup reconcile has left lost seats detached.
  "auto-rehydrate": "lost-occupants",
  // OF-255: the capture of a rig being stopped, which after a reboot can be part detached.
  "auto-pre-down": "lost-occupants",
  // workspaces-xdac4: a crash-insurance restore source, captured every few minutes and so also minutes after a reboot,
  // while lost seats are detached. Running-only, it recorded those seats with no occupant and became the freshest restore
  // source, and the restore stopped them at absent_history without checking their tokens.
  "auto-periodic": "lost-occupants",
  // The operator's "rig snapshot" (and the route's default kind): the stopped-seat restore contract pins a manual capture
  // of a seat with only detached history to "ask before resuming".
  "manual": "running-only",
  // The rollback record a restore takes before it touches the rig. Never preferred over a crash-insurance capture as an
  // automatic source; left as it was.
  "pre_restore": "running-only",
};

function isDecidedKind(kind: string): kind is DecidedSnapshotKind {
  return Object.prototype.hasOwnProperty.call(OCCUPANT_READING_BY_KIND, kind);
}

/** The reading for a capture of the given kind. A kind with no decision (an operator may name any kind through the
 *  snapshot route) reads as the route's default, "manual", does. */
export function occupantReadingOf(kind: string): OccupantReading {
  return isDecidedKind(kind) ? OCCUPANT_READING_BY_KIND[kind] : OCCUPANT_READING_BY_KIND.manual;
}
