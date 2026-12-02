import type { MessageId } from "./ports.js";
import type { ReplaceKey } from "./replace-key.js";

/**
 * workspaces-eb1z.1, the Supersession policy. Accepting a message with a replace key closes every earlier open message from the same sender to
 * the same seat with the same key that has not departed and is not in an attempt now. The decision is `decideSupersession`, over facts the store
 * reads inside the accept's own transaction (`SupersessionCandidate`); the store then closes exactly the rows it names in that transaction, so the
 * supersede and a delivery claim are serialised: whichever commits first wins, and the other is reported, never retried.
 *
 * The rule, in the domain's words:
 * - Scope: (sender, seat, key), compared exactly, on this daemon only. The key never travels to a far daemon.
 * - Earlier only: a row accepted after the new one is never closed by it, so repeating an accept changes nothing.
 * - Not in an attempt: the row is `accepted`, or its last attempt paused and gave its claim back.
 * - Not departed: none of the DEPARTURE_MARKERS is set. Every write that records bytes leaving this daemon sets one of them. `hop_attempted` is
 *   judged here from the attempt count; the store maps each other marker to its evidence (`RecordedDeparture`), and a test sets each marker alone
 *   and requires the row to survive (the departure census).
 * - The closed row is kept: it is undeliverable, names the message that superseded it, and reads `supersededReason`.
 */
export const DEPARTURE_MARKERS = [
  /** An attempt that sent or was refused keeps its claim; only a pause or an uncarried group row gives it back. A paste writes no other column. */
  "hop_attempted",
  /** A socket write, recorded before the write. */
  "socket_write",
  /** The seat's gate recorded the message. */
  "gate_record",
  /** A long message was cut into parts: the cut is committed before the spool or the first part. */
  "long_message_parts",
  /** The native inbox was written, or its prompt claimed. */
  "native_inbox_write",
  "native_inbox_claim",
  /** The row was settled by any path. */
  "settled",
  /** A relaunch's carry of a message the seat already received. */
  "relaunch_carry",
] as const;
export type DepartureMarker = (typeof DEPARTURE_MARKERS)[number];

/** The markers the store finds as evidence on a row. `hop_attempted` is not one: it is judged from the attempt count (decideSupersession). */
export type RecordedDeparture = Exclude<DepartureMarker, "hop_attempted">;

/** What the store holds on an earlier open message in the key's scope: the facts the decision needs, in the domain's words. */
export interface SupersessionCandidate {
  readonly id: MessageId;
  readonly state: "accepted" | "attempting";
  /** Its last attempt paused and gave the claim back. */
  readonly paused: boolean;
  /** Attempts recorded, an attempt that holds the row now included. */
  readonly attempts: number;
  readonly evidence: readonly RecordedDeparture[];
}

export type NotSupersededReason = "departed" | "in_attempt";

export interface NotSuperseded {
  readonly id: MessageId;
  readonly reason: NotSupersededReason;
  /** The markers found set; empty when the row is in an attempt and has not departed. */
  readonly markers: readonly DepartureMarker[];
}

/** What accepting a message with a replace key did to the earlier ones in its scope. */
export interface Supersession {
  readonly key: ReplaceKey;
  /** Closed by this accept. */
  readonly superseded: readonly MessageId[];
  /** Still open in the scope and left alone, each with why. */
  readonly notSuperseded: readonly NotSuperseded[];
}

/**
 * The Supersession over the earlier open messages in a key's scope, in the order the store gives them. A row is superseded when no attempt holds
 * it (it is accepted, or its attempt paused) and no departure marker is set. An attempt that holds a row now counts once in `attempts`, and that
 * claim is why it is left, not a departure, so `hop_attempted` is any attempt beyond it.
 */
export function decideSupersession(key: ReplaceKey, candidates: readonly SupersessionCandidate[]): Supersession {
  const superseded: MessageId[] = [];
  const notSuperseded: NotSuperseded[] = [];
  for (const candidate of candidates) {
    const inAttempt = candidate.state === "attempting" && !candidate.paused;
    const hopAttempted = candidate.attempts > (inAttempt ? 1 : 0);
    const markers = DEPARTURE_MARKERS.filter((marker) => marker === "hop_attempted" ? hopAttempted : candidate.evidence.includes(marker));
    if (!inAttempt && markers.length === 0) superseded.push(candidate.id);
    else notSuperseded.push(whyNotSuperseded(candidate.id, markers));
  }
  return { key, superseded, notSuperseded };
}

/** The closed reason a superseded row carries (message_closed_reason). */
export function supersededReason(by: MessageId, key: ReplaceKey): string {
  return `superseded by ${by} (replace key ${key})`;
}

/**
 * Why an open row in scope was left alone: any marker means some of its bytes left; none means an attempt holds it now. An attempt that pasted
 * and was told `sent` keeps its claim and writes no other column, so until its gate records it, it reads exactly like a claim whose hop has
 * not run yet: `in_attempt` says the row is held, not that nothing left. The decision is the same either way (it is never superseded).
 */
export function whyNotSuperseded(id: MessageId, markers: readonly DepartureMarker[]): NotSuperseded {
  return { id, reason: markers.length > 0 ? "departed" : "in_attempt", markers };
}

/** The sender's line for a row left alone. */
export function describeNotSuperseded(row: NotSuperseded): string {
  return `not superseded: ${row.id} ${row.reason === "departed" ? "departed" : "is in an attempt (it may already have been sent)"}`;
}
