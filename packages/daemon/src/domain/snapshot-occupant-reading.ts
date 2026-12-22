/** How a snapshot capture reads a seat's occupant from the saved session rows.
 *
 *  - "lost-occupants": the OF-255 rule. A row the host or daemon lost (detached by the startup reconcile, or by a restore
 *    that found its terminal gone) is still the seat's occupant, so a restore from the capture resumes it. A seat stopped
 *    on purpose (the stop mark) stays without an occupant.
 *  - "running-only": only a running row is the occupant; every other seat is recorded with none.
 */
export type OccupantReading = "lost-occupants" | "running-only";

/** Every snapshot kind the daemon captures, closed: a capture of any other kind does not compile, and the Record below
 *  makes each kind carry a decision (workspaces-xdac4, review-272 F1). */
export type SnapshotCaptureKind = "auto-rehydrate" | "auto-pre-down" | "auto-periodic" | "manual" | "pre_restore";

/** One decision per snapshot kind. */
export const OCCUPANT_READING_BY_KIND: Readonly<Record<SnapshotCaptureKind, OccupantReading>> = {
  // OF-255: the capture after a host loss, taken while the startup reconcile has left lost seats detached.
  "auto-rehydrate": "lost-occupants",
  // OF-255: the capture of a rig being stopped, which after a reboot can be part detached.
  "auto-pre-down": "lost-occupants",
  // workspaces-xdac4: a crash-insurance restore source, captured every few minutes and so also minutes after a reboot,
  // while lost seats are detached. Running-only, it recorded those seats with no occupant and became the freshest restore
  // source, and the restore stopped them at absent_history without checking their tokens.
  "auto-periodic": "lost-occupants",
  // The operator's "rig snapshot" (the route's default kind): the stopped-seat restore contract pins a manual capture
  // of a seat with only detached history to "ask before resuming". Kept running-only on purpose (workspaces-8e9p2):
  // reading lost occupants here would reverse that decided contract, which is Jim's call.
  "manual": "running-only",
  // The rollback record a restore takes before it touches the rig. workspaces-8e9p2: taken right after a host loss it
  // recorded every detached seat with no occupant, so a rollback from it stopped them. It reads lost occupants like the
  // automatic kinds; its ranking is unchanged (never preferred over a crash-insurance capture as an automatic source).
  "pre_restore": "lost-occupants",
};

/** True for a kind the daemon captures. The snapshot route uses it to refuse a kind the client names that has no decision. */
export function isSnapshotCaptureKind(kind: string): kind is SnapshotCaptureKind {
  return Object.prototype.hasOwnProperty.call(OCCUPANT_READING_BY_KIND, kind);
}

/** A capture asked for a kind with no decision. The type keeps typed callers out; this keeps an untyped caller (JS, a cast) from
 *  capturing with an undecided occupant reading (workspaces-xdac4, review-272b F1b). */
export class UnknownSnapshotKindError extends Error {
  readonly kind: string;

  constructor(kind: string) {
    super(`Unknown snapshot kind '${kind}': no occupant-reading decision, so nothing was captured.`);
    this.name = "UnknownSnapshotKindError";
    this.kind = kind;
  }
}

/** The reading for a capture of the given kind. */
export function occupantReadingOf(kind: SnapshotCaptureKind): OccupantReading {
  return OCCUPANT_READING_BY_KIND[kind];
}
