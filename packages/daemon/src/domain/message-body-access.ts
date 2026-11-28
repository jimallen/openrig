// workspaces-4lga — who may read the bodies a message-body listing carries (the queue's outbox and inbox lists).
//
// threat: in scope, a seat's own CLI or a cooperative peer reading another seat's message bodies through the outbox and inbox
// lists; out of scope, a forged X-OpenRig-Session header and any remote reader (reads stay open on the tailnet by Jim's design,
// 2026-11-26).
//
// The rule (exec-cos ruling (1), 2026-11-28): a listing about one seat carries that seat's bodies only to that exact seat. Every
// other caller, a seat of the same rig, the operator seat or a caller that names no seat, gets the same rows with the body
// withheld and an explicit marker, so a listing is never a silent blank. This is deliberately narrower than xfpt's
// `mayAccessSeatMessages` (redelivery-cancel.ts), which also admits the rig, the operator and a plain shell: that rule decides
// who may act on a seat's queued messages; this one decides who may read the whole text of a seat's mail.

/** The marker a withheld row carries in place of its body. */
export interface BodyWithheld {
  /** The one seat this listing's bodies are shown to. */
  shownOnlyTo: string;
}

/** Does the reader see the bodies of a listing about `seat`? Only when it is that exact seat. */
export function mayReadMessageBodiesOf(reader: string | undefined, seat: string): boolean {
  return reader !== undefined && reader === seat;
}

/** A listing's rows as `reader` may see them: unchanged for the seat they are about, else each with its body replaced by the marker. */
export function messageBodiesForReader<T extends object>(
  rows: readonly T[], reader: string | undefined, seat: string,
): Array<T | (Omit<T, "body"> & { bodyWithheld: BodyWithheld })> {
  if (mayReadMessageBodiesOf(reader, seat)) return [...rows];
  return rows.map((row) => {
    // The inbox serves its entries as they are and the outbox its wire projection (publicOutboxEntry): both carry `body`.
    const rest = Object.fromEntries(Object.entries(row).filter(([key]) => key !== "body")) as Omit<T, "body">;
    return { ...rest, bodyWithheld: { shownOnlyTo: seat } };
  });
}
