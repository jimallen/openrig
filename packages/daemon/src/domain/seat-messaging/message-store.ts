
import type Database from "better-sqlite3";
import type { OutboxRecordInput } from "../outbox-handler.js";
import { messageId, type GateRecord, type LastHopResult, type MessageId, type SeatMessageClass, type SeatMessageLane, type SeatMessageUrgency, type PumpCustody } from "./ports.js";
import type { HeldBinding } from "./pump-ports.js";
import type { Instant, StoredTime } from "../time-values.js";
import type { TargetNode } from "./target-node.js";
import type { ReplaceKey } from "./replace-key.js";
import type { Supersession } from "./supersession.js";

/**
 * The `Message` aggregate's persistence (census-delivery-guarantees-20261101, part 2). It reuses the outbox row and owns the
 * `message_*` columns. Every move is a compare-and-set on those columns, so the database, not memory, says where a message is.
 *
 * Invariants held here: (2) id and body are never rewritten; (3) only `recordReceived`, which takes a gate record, makes a row
 * `received`; (5) `headOf` is the oldest open row of a seat's first open lane: FIFO per seat per lane, by rowid, the one order every writer shares.
 * Within a lane, one exception (workspaces-mn5k): an `urgent` row goes ahead of the rows not yet attempted, so the routine rows keep their order
 * among themselves and urgent rows keep theirs. A row already attempted stays ahead of it, since its text may be on the seat's screen and only
 * its own attempt finishes it (an Enter for a staged copy). workspaces-xzle: the pump may still ATTEMPT the first urgent row behind such a routine
 * head, once a pass, when the head has nothing in the seat's spool and the hop says the urgent text puts nothing there; the order is unchanged.
 *
 * `delivery_state` stays what old readers expect: an accepted row is `pending`, and a held row that rejoins stays `retained` until
 * it is received, so `rig seat held-messages`, `retire`, the quota and a rolled-back daemon all keep seeing a held message as held.
 * A retired row leaves the pump, because `OPEN` does not admit it.
 */
export const MESSAGE_STATES = ["accepted", "attempting", "received", "undeliverable"] as const;
export type MessageState = (typeof MESSAGE_STATES)[number];

export type HopPause = Extract<LastHopResult, { kind: "paused" }>["reason"];
/** Why the pump is not attempting now. Two are the pump's own: `gate_unavailable`, the gate cannot be read, which proves nothing; `lane_held`,
 *  the seat's startup or another lifecycle sequence has the content lane. */
export type MessagePauseReason = HopPause | "gate_unavailable" | "lane_held" | "far_held" | "far_no_state";

/** FIFO's unit (S4 design, N4). The lowest open lane goes first, so nothing lands between restore stages or ahead of a startup packet. */
export const MESSAGE_LANES = { startup: 0, compaction: 1, content: 2 } as const satisfies Record<string, SeatMessageLane>;

/** A message's lane when its caller named none. The compaction enforcer names its own. */
export function defaultLane(messageClass: SeatMessageClass | undefined): SeatMessageLane {
  return messageClass === "lifecycle" ? MESSAGE_LANES.startup : MESSAGE_LANES.content;
}

export interface StoredMessage {
  readonly id: MessageId;
  readonly seat: string;
  readonly body: string;
  readonly occupantGeneration: string | null;
  /** The identity recorded when this message was admitted. */
  readonly targetNode: TargetNode;
  readonly farBindingMode?: "far_unbound";
  /** An older typing-guard binding may identify a legacy row's node. */
  readonly guardNodeId: import("../node-id.js").NodeId | null;
  /** The queue item or job this message stands for, when it has one. */
  readonly auditPointer: string | null;
  /** The wake group this row went out with. Null: a message on its own. */
  readonly group: string | null;
  /** Set when a held row went to a new occupant: the occupant that held it. Every attempt then carries the label. */
  readonly previousOccupant: string | null;
  /** Set when this row is a relaunch's re-delivery: the id of the message it re-delivers. Read from the column only the carry path writes
   *  (message_redelivery_of, migration 134), never from the id. */
  readonly redeliveryOf: string | null;
  /** The pump took this row. Otherwise it is S1's bookkeeping on a seat the pump does not serve. */
  readonly pumpOwned: boolean;
  readonly sender: string;
  readonly lane: SeatMessageLane;
  readonly messageClass: SeatMessageClass;
  /** The sender's class (workspaces-mn5k): a row stored as `urgent` is urgent, and any other stored word reads as routine. */
  readonly urgency: SeatMessageUrgency;
  readonly state: "accepted" | "attempting";
  readonly attempts: number;
  /** Null: never attempted, so it is due now. */
  readonly nextAttemptAtMs: number | null;
  readonly pauseReason: MessagePauseReason | null;
  readonly lastRefusal: string | null;
  /** When it was accepted, minted at the adapter; null when the stored text is no moment (then `acceptedAtText` still holds it). */
  readonly acceptedAt: Instant | null;
  readonly acceptedAtText: string;
  /** How many numbered parts it goes in, or null when it goes as one. */
  readonly parts: number | null;
  /** How many of them have arrived, as far as the pump has seen. */
  readonly partsDone: number;
}

export interface MessageAcceptInput extends Pick<OutboxRecordInput, "tags" | "auditPointer" | "identityProvenance" | "farBindingMode" | "farRequestedSeat" | "requireTargetNode"> {
  /** Absent: routine. Only the sender names it (workspaces-mn5k). */
  urgency?: SeatMessageUrgency;
  id: MessageId;
  seat: string;
  sender: string;
  body: string;
  occupantGeneration?: string | null;
  lane?: SeatMessageLane;
  /** Absent reads as content. A `command` is refused here: it stays with its owner (`/compact` with the compaction enforcer). */
  messageClass?: SeatMessageClass;
  /** Null or absent: at once. */
  firstAttemptAtMs?: number | null;
  /** workspaces-eb1z.1: accepting this message supersedes the sender's earlier ones to this seat with the same key (Supersession). */
  replaceKey?: ReplaceKey;
}

/** An accepted message, and what its replace key superseded (null when it carried none). */
export type AcceptedMessage = StoredMessage & { readonly supersession: Supersession | null };

/** How a wait on a message ended. `timeout` says nothing about the message: it is still open and the pump is still on it. */
export type MessageOutcome = "received" | "undeliverable" | "open" | "unknown";

export interface OpenSeatSummary {
  /** Open rows accepted without a remote node binding, including rows behind the head. */
  farUnboundCount: number;
  farBindingMode?: "far_unbound";
  seat: string;
  open: number;
  /** The seat's head: the message the pump attempts next, which the pause, refusal and attempt fields describe. */
  headId: string;
  /** When the current head itself was accepted. */
  headAcceptedAt: Instant | null;
  headAcceptedAtText: string;
  /** When the oldest open message was accepted: how long the seat has been waiting, whichever message is at the head (workspaces-mn5k). */
  oldestAcceptedAt: Instant | null;
  oldestAcceptedAtText: string;
  attempts: number;
  pauseReason: string | null;
  lastRefusal: string | null;
  state: string;
}

/** Open and the pump's. A `retained` row is the guard's until its hold is released; a `retired` or settled row is nobody's. */
export const OPEN = "message_state IN ('accepted', 'attempting') AND (delivery_state = 'pending' OR (delivery_state = 'retained' AND message_hold_released_at IS NOT NULL))";

/** workspaces-o9o.7: what a fresh launch handed from the occupant it stopped to the fresh one. */
export interface RetiringOccupantHandOver {
  /** New rows, one per message the old occupant received from the hand-over time on. */
  readonly carried: ReadonlyArray<{ readonly id: MessageId; readonly original: MessageId; readonly gateRecordedAt: StoredTime }>;
  /** Open rows already attempted on the old occupant: each goes again under a new nonce. */
  readonly reissued: readonly MessageId[];
}

/** A carry row's id: the original's, then `.relaunch-` and a tag (the first 8 characters of the retiring occupant's generation). The one home of
 *  this shape, and it only names an id: whether a row IS a re-delivery is the persisted column (`message_redelivery_of`), never this shape, since a caller
 *  may mint any id. */
const CARRY_ID = /^(.+)\.relaunch-([0-9A-Za-z-]{1,8})$/;
export function carryIdOf(originalId: string, retiringTag: string): MessageId {
  return messageId(`${originalId}.relaunch-${retiringTag}`);
}
/** The original id a carry row re-delivers, or null when `id` is not a carry row's. */
export function carryOriginOf(id: string): string | null {
  return CARRY_ID.exec(id)?.[1] ?? null;
}

/** The first line of a re-delivered message: what it is, its original id and when the previous occupant's gate recorded it. */
export function redeliveryLabel(originalId: string, gateRecordedAt: string): string {
  return `[OpenRig re-delivery: the previous occupant of this seat took message ${originalId} at ${gateRecordedAt}, just before this seat was relaunched. It may already have been acted on: check before doing the work again.]`;
}

/** The ids of the open messages (those the pump still owes a delivery) addressed to any of these seat names, oldest first. */
export function openMessageIdsFor(db: Database.Database, seats: readonly string[]): string[] {
  if (seats.length === 0) return [];
  const marks = seats.map(() => "?").join(", ");
  try {
    return (db.prepare(`SELECT outbox_id AS id FROM outbox_entries WHERE destination_session IN (${marks}) AND ${OPEN} ORDER BY rowid`).all(...seats) as Array<{ id: string }>).map((r) => r.id);
  } catch (error) {
    // A curated schema with no outbox has no messages to report (as currentConversationOfSeat reads a missing table); anything else is a real fault.
    if ((error as Error).message.includes("no such table: outbox_entries")) return [];
    throw error;
  }
}

/** The ids of the messages the typing guard still holds for these seat names (retained, hold not released; commands are the guard's own), oldest first. */
export function heldMessageIdsFor(db: Database.Database, seats: readonly string[]): string[] {
  if (seats.length === 0) return [];
  const marks = seats.map(() => "?").join(", ");
  try {
    return (db.prepare(`SELECT outbox_id AS id FROM outbox_entries WHERE destination_session IN (${marks}) AND delivery_state = 'retained' AND message_hold_released_at IS NULL AND class IS NOT 'command' ORDER BY rowid`).all(...seats) as Array<{ id: string }>).map((r) => r.id);
  } catch (error) {
    if ((error as Error).message.includes("no such table: outbox_entries")) return [];
    throw error;
  }
}

/**
 * workspaces-pocg.9 U11a-1: what the daemon asks of the seat-message lane (`message_state`), in the domain's words. A second state machine on the same
 * row as OutboxCustody, with its own invariants (see the class note above), so a second port. Consumers that can hold a port hold THIS; the class below is
 * its SQLite implementation until U11a-3 moves it into an adapter. `openMessageIdsFor` and `heldMessageIdsFor` stay free db-taking helpers above
 * until U12d (rig-lifecycle-service calls them with its own handle).
 */
export interface SeatMessages {
  /** False once the daemon has closed its database: nothing here can run again (the pump stops on it). */
  readonly isOpen: boolean;
  /** Commits the row before any attempt (invariant 1). Accepting an id again is the same answer, so a sender may repeat it free. A
   *  row the send path already wrote and has not settled is adopted; one it settled is refused, since accepting it would send it again.
   *  With a replace key, the Supersession runs in the same transaction; an id accepted again with a different key is a conflict. */
  accept(input: MessageAcceptInput & { freezeBody?: boolean }, target: TargetNode): AcceptedMessage;
  /** Every seat with an open message, each once. */
  seatsWithOpenMessages(): string[];
  /** The seat's oldest open message: the only one the pump may attempt (invariant 5), but for the one exception `urgentBehind` names. */
  headOf(seat: string): StoredMessage | null;
  /** workspaces-xzle: the oldest open urgent row of `head`'s seat and lane, other than `head`, attempted or not, or null. The pump attempts it
   *  past a routine head that is waiting for its record (invariant 5's exception) only when it was never attempted; the head stays the head.
   *  An urgent row already attempted (typed and waiting for its record, or refused) is returned too, so it holds every later urgent row
   *  (verify-sec F1: urgent rows keep their order). */
  urgentBehind(head: StoredMessage): StoredMessage | null;
  /** `message` and the rows that go out with it, in staging order, which is rowid. Only rows that can be one text: still open, and for the same
   *  seat, lane and occupant. A member that left any of those goes on its own when its turn comes. */
  groupOf(message: StoredMessage): StoredMessage[];
  /** Write-ahead for an attempt: the count and the next time are committed before a byte leaves, so a crash mid-attempt resumes from
   *  here on the same schedule. The CAS on `attempts` means one claim per attempt. Leaves `accepted`. */
  claimAttempt(message: StoredMessage, nextAttemptAtMs: number): boolean;
  /** One attempt of one text: every row claims it, or none does. A claimed row remains pump-owned through retries until settled. */
  claimAttempts(messages: readonly StoredMessage[], nextAttemptAtMs: number): PumpCustody | null;
  /** The nonce every attempt of this message carries, or null before its first. A gate's record is this message's only under it. */
  nonceOf(id: MessageId): string | null;
  /** workspaces-ulss: true when `id` is a relaunch's re-delivery to `seat`, by the provenance only the carry path writes
   *  (message_redelivery_of, migration 134). Never by the id: a caller can shape its own id like a carry id. */
  isRedeliveryTo(id: MessageId, seat: string): boolean;
  /** workspaces-pocg.9 U11a-1 (verify-sec2 F4-R1): true when `actor` and `seat` are seats of one known rig, as THIS store's own connection records it. The cancel
   *  routes' rig-membership question is asked of the connection the message lane lives on (the base asked the outbox's), never of the app's: the two are one in
   *  production, and a split composition must not get the other database's answer. TRANSITIONAL: it reads the sessions table through a domain helper; it goes with
   *  the lane's own move to an adapter (U11a-3), where the adapter's own connection answers it. */
  actorSharesRigWith(actor: string, seat: string): boolean;
  /** TRANSITIONAL (build-arch 03:33Z, like OutboxCustody.sharesConnectionWith; deleted with the guards by U12d): true when this lane reads and writes on the given database
   *  connection. A class that runs the lane's calls beside its own transaction asks it at construction. */
  sharesConnectionWith(handle: object): boolean;
  /** workspaces-ulss: the open re-deliveries to `seat` (isRedeliveryTo), oldest first. */
  openRedeliveries(seat: string): MessageId[];
  senderOf(id: MessageId): string | null;
  /** Recorded before the write, so a crash after it still waits (M1). */
  recordSocketWrite(id: MessageId, atMs: number): void;
  /** Committed before the paste: from here the row is `received` when all its numbered parts are. */
  markParts(id: MessageId, parts: number): void;
  partsOf(id: MessageId): number | null;
  /** A part arrived, so the next is due at once, on a backoff of its own. Compare-and-set: a restart that sees the same record changes nothing. */
  recordPartsDone(message: StoredMessage, done: number): boolean;
  lastSocketWriteMs(id: MessageId): number | null;
  /** Reconcile cleared this (id, nonce), a part's id naming its message: the hook recorded it and the agent died before persisting it (M5), so the message did not
   *  arrive, whatever the row says. It opens again, keeping its id, nonce, body and place in the queue. The one way out of `received`, and
   *  only for the nonce the gate cleared. A row that is still open needs nothing: its next attempt now passes the gate. */
  reopenCleared(id: MessageId, nonce: string): boolean;
  /** The hop did not send, so the claim gives its attempt back: a pause spends no step of the backoff. */
  recordHopPause(id: MessageId, reason: HopPause, nextAttemptAtMs: number): void;
  /** The gate cannot be read, or says to wait: no attempt was claimed, so there is none to give back. */
  recordGateUnavailable(id: MessageId, nextAttemptAtMs: number, reason?: "gate_unavailable" | "far_held" | "far_no_state" | "target_ambiguous"): void;
  /** A row of a group that this attempt did not carry: its claim goes back, so it owes no backoff for bytes that never left. */
  releaseClaim(id: MessageId): void;
  seatOf(id: MessageId): string | null;
  /** Waiting its lane's turn: nothing is claimed and nothing is rescheduled, so it goes on the first pass after the hold lifts. */
  recordLaneHeld(id: MessageId): void;
  recordRefusal(id: MessageId, reason: string): void;
  /** An unknown write may remain held by its transport until the supplied deadline. */
  recordUnknown(id: MessageId, deadlineMs: number): void;
  /** At the deadline, retain an unconfirmed outcome without retrying it. */
  expireUnknown(id: MessageId, nowMs: number, detail: string): boolean;
  recordSent(id: MessageId, delivery?: { readonly path: "native" | "hc"; readonly fallback?: string }, firstClaim?: boolean): void;
  markPathUncertain(id: MessageId): void;
  /** The only way to `received` (invariant 3). A row that is no longer open is left as it is. */
  recordReceived(record: GateRecord, gateVersion: number): boolean;
  /** Terminal. `returnQitem` is the sender's queue item, when one could be made. */
  recordUndeliverable(id: MessageId, reason: string, returnQitem: string | null, atIso: string, evidence?: "seat_gone" | "target_replaced" | "far_unbound"): boolean;
  /** S4: ends a row nobody should still deliver (an unwound handover, a superseded reminder, an operator's cancel), with no notice to the
   *  sender. A record that arrives later changes nothing. `actor` is whoever asked for it by hand; it is written to the same columns a
   *  hand-retired row uses (`retired_by`, `retired_at`, `retirement_reason`), so no schema moves. The daemon's own cancels pass none. */
  cancel(id: MessageId, reason: string, atIso: string, actor?: string | null): boolean;
  /** Where a message stands now. A retired held row is not open and never arrived, so it reads `undeliverable`. */
  outcomeOf(id: MessageId): MessageOutcome;
  /** Jim's rule: only lifecycle text stays with its occupant. Other text bound to one (a watchdog's fire) goes on to the new occupant,
   *  labelled as sent to the previous one. */
  rebindToNewOccupant(id: MessageId, previousOccupant: string): boolean;
  /** Decision 1: the same id and body, now for the successor. Attempt history stays with the message. */
  moveToSuccessor(id: MessageId, successor: string, target: TargetNode): boolean;
  /**
   * workspaces-o9o.7: a fresh launch stopped the seat's occupant, and what that occupant took from `sinceIso` on, or may have taken, now goes to the
   * fresh one. Called once the old session is gone and before the new one starts, so no record can follow. Content and nudges only: lifecycle text
   * stays with the occupant it was for (Jim's rule), and the pump never carries a command.
   *
   * - A row the old occupant RECEIVED at or after `sinceIso` stays received, a true record of what that session took. A new row carries it: same
   *   sender, the body under a label that names it a re-delivery, with the original id and its gate time (duplicates are by design: the old
   *   session may have acted on it). Its id is the original's plus `.relaunch-<tag>`, so a repeat of this hand-over is the same row, and the
   *   original's id prefix (which names its obligation check) stays. Bound to no occupant, so the pump adds no second label.
   * - A row still OPEN that has been attempted gets a new nonce: a record the dying session wrote on disk is of the old (id, nonce), so it no
   *   longer reads as arrival, and the next attempt goes to the fresh occupant. Its id and body never change (invariant 2).
   */
  handOverFromRetiringOccupant(seat: string, sinceIso: string, retiringTag: string, target: TargetNode): RetiringOccupantHandOver;
  /** workspaces-ulss: how many messages a hand-over from `sinceIso` would carry, without carrying them. SELECT only. */
  countTakenSince(seat: string, sinceIso: string): number;
  /** What a seat with no pump was delivered from `sinceIso` on: nothing here can carry it, so the launch names it. Content and nudges, SELECT only. */
  deliveredSinceUnpumped(seat: string, sinceIso: string): MessageId[];
  /** Held rows still the guard's, oldest first. A binding that is not JSON reads as null: the seat is on the row. A command is not a
   *  message, so it stays with its owner. */
  listHeld(): Array<{ id: MessageId; seat: string; binding: HeldBinding | null }>;
  /** Decision 4: a held message rejoins its seat's queue when the guard lifts. It keeps its rowid, so it stays ahead of anything
   *  newer, and stays `retained` until received (see the class note). `previousOccupant`: the seat changed hands, so it goes labelled. */
  adoptHeld(id: MessageId, atIso: string, previousOccupant: string | null): boolean;
  /** Rows a drain claimed or still holds move to the pump, whole and together. A nudge in the content lane, unless the row says otherwise.
   *  More than one row is a wake group, named after its first: it goes out as one text. One row is no group, whatever an earlier run left. */
  adoptClaimed(ids: readonly MessageId[]): void;
  /** The seat's open messages: how many, and when the oldest was accepted (by time, not by lane). One query; SELECT only. */
  openFor(seat: string): { open: number; oldestAcceptedAt: Instant | null; oldestAcceptedAtText: string } | null;
  /** One line per seat with an open message: how many, and the oldest. SELECT only. */
  openBySeat(): OpenSeatSummary[];
  /** Who sent the seat's open messages, each once, oldest first (workspaces-7w59: who is told when the seat is blocked). SELECT only. */
  sendersWaiting(seat: string): string[];
  /** How many messages reached each end since `sinceIso`. SELECT only. */
  endedSince(sinceIso: string): { received: number; returned: number };
  /** Messages that ended with nobody told, oldest first: their seat is gone, and no queue can reach their sender. Their text stays on the row. SELECT only. */
  unreturnedSince(sinceIso: string): Array<{ id: string; seat: string; reason: string | null }>;
  /** Legacy unbound remote heads returned since the given instant. */
  unboundRemoteClosedSince(sinceIso: string): number;
}
