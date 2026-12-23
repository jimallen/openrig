import type { NodeId } from "../node-id.js";
/**
 * Seat Messaging's two anti-corruption ports (design: census-delivery-guarantees-20261101, part 2). The `Message` aggregate
 * talks to a seat only through these. hc, the Claude socket and the runners stay behind them: nothing here names a turn, a
 * status, a screen or a pane, and an implementation must not leak one back.
 *
 * Types only. No implementation lives here, and nothing in S1 calls them: gates arrive in S2, the pump that consumes both in S3.
 */
import type { Instant } from "../time-values.js";

/** A message's identity: it never changes across attempts, and every attempt carries it (invariant 2). */
export type MessageId = string & { readonly __messageId: unique symbol };

/** Issued after every row of a pump attempt has been claimed. */
const pumpCustodyBrand: unique symbol = Symbol("pumpCustody");
export interface PumpCustody {
  readonly ids: readonly MessageId[];
  readonly [pumpCustodyBrand]: true;
}

/** Issues a branded PumpCustody token; called only by SeatMessages adapters after claiming every row atomically. */
export function issuePumpCustody(ids: readonly MessageId[]): PumpCustody {
  return { ids: [...ids], [pumpCustodyBrand]: true };
}

/** Mints the brand. Validity of the id's shape is the caller's rule, not this function's. */
export function messageId(id: string): MessageId {
  return id as MessageId;
}

/** Free text inside an id the daemon builds (a session name, a caller's qitem id), put into the alphabet a gate marker carries
 *  (`[A-Za-z0-9._:-]`, `NATIVE_MARKER_RE`). An id outside it can carry no marker, so the transport sends it past the pump (workspaces-d7l:
 *  `dev@rig` in a model-monitor id). Letters, digits, `.`, `:` and `-` stand; every other UTF-8 byte, `_` included, becomes `_` and two hex
 *  digits: `dev@rig` is `dev_40rig`. A part already in the alphabet without `_` keeps its bytes. It is injective over the inputs it receives:
 *  session names, which the daemon validates to ASCII, and queue item ids, which SQLite stores canonicalised. It is not injective over every
 *  JavaScript string: UTF-8 has no lone surrogate, so the encoder writes each one as U+FFFD and `\uD800`, `\uDC00` and `\uFFFD` encode alike. */
export function markableIdPart(text: string): string {
  let out = "";
  for (const byte of new TextEncoder().encode(text)) {
    const ch = String.fromCharCode(byte);
    out += /[A-Za-z0-9.:-]/.test(ch) ? ch : `_${byte.toString(16).padStart(2, "0")}`;
  }
  return out;
}

/** Content and nudges take an id gate and the pump. A Command (`/compact`, `/clear`) has no marker, is confirmed by its effect and
 *  never by `SeatGate.lookup`, and its retry stays with the enforcer, so the pump never carries one. */
export type SeatMessageClass = "content" | "nudge" | "lifecycle" | "command";

/** Invariant 5: delivery is FIFO per seat per lane. 0 startup and handover, 1 compaction prompts, 2 content and nudges. Lane 2 waits while
 *  a seat's startup is open. */
export type SeatMessageLane = 0 | 1 | 2;

/** What a seat needs to take a message: the ids and body never change between attempts. `ids` holds one id, or a wake group's: N rows
 *  go out as one text, each carrying its own marker, so a group is one attempt and each id has its own gate record. Never empty, and
 *  in staging order. `occupantGeneration` binds a message to one occupant, so it never reaches a successor (a lifecycle message, a
 *  watchdog fire). The body never holds a marker: the last hop adds it at the attempt. */
/** The sender's delivery priority. Urgent messages may go ahead of routine messages not yet attempted; both retain their own order.
 *  The Codex hop may deliver either while working, subject to the same blocked, draft and unreadable guards. */
export type SeatMessageUrgency = "routine" | "urgent";

export interface SeatMessage {
  readonly ids: readonly [MessageId, ...MessageId[]];
  readonly seat: string;
  readonly body: string;
  /** Each row's own text, label included, in `ids` order; `body` is these joined. A last hop that cannot send a long group as one paste sends the
   *  first row alone. Absent: the rows are not known apart. */
  readonly bodies?: readonly string[];
  readonly messageClass: SeatMessageClass;
  readonly lane: SeatMessageLane;
  /** Absent reads as routine. */
  readonly urgency?: SeatMessageUrgency;
  readonly occupantGeneration?: string | null;
  readonly expectedNodeId?: NodeId;
  /** The admission record names this node; older rows still resolve by name. */
  readonly nodeAddressed?: boolean;
  readonly farBindingMode?: "far_unbound";
  /** A long message goes one numbered part per turn: the first (from 1) still to arrive. Absent: the first. */
  readonly part?: number;
}

/** The seat's record that an id arrived, written before the agent saw the text. Only this moves a row to `received`
 *  (invariant 3). `nonce` lets the daemon reject a forged marker: a gate that has none leaves it null. */
export interface GateRecord {
  readonly id: MessageId;
  /** When the seat recorded it, minted by the gate that read it; null when the record's time is no moment (then `recordedAtText` is what is stored). */
  readonly recordedAt: Instant | null;
  readonly recordedAtText: string;
  readonly nonce: string | null;
  /** What the record rests on, when it is not this daemon's gate: `far_received`, the far daemon's row is `received` (decision 36). */
  readonly evidence?: "far_received" | "retired_receipt";
}

/** `unavailable`: the gate could not be read now (the seat is down, a file is missing), which proves nothing either way. */
export type GateLookup =
  | { readonly kind: "seen"; readonly record: GateRecord }
  | { readonly kind: "not_seen" }
  | { readonly kind: "unavailable"; readonly cause: string }
  /** It has gone as far as this daemon can take it, and the next hop has it: nothing to attempt, nothing arrived yet. */
  | { readonly kind: "waiting"; readonly reason: "far_held" | "far_no_state" }
  | { readonly kind: "unverifiable"; readonly reason: string }
  /** The next hop ended it: it will never arrive. */
  | { readonly kind: "ended"; readonly reason: string };

/** How thorough a gate lookup should be.
 *  - `"full"` (default): authoritative check across every source the gate owns, including any
 *    crash-open fallback scan. Required before a new delivery attempt or terminal state change.
 *  - `"record_only"`: O(1) check of the gate's own arrival record only, skipping expensive
 *    fallback scans while a message waits in backoff or pause recheck. */
export type GateLookupMode = "full" | "record_only";

/** One per runtime: did this id arrive? The gate itself drops a repeat, before the agent sees it. This port is the daemon's
 *  read of that gate's record. */
export interface SeatGate {
  /** Receipt storage family, persisted while the original target is resolvable. */
  readonly family?: "hook" | "pi";
  /** The gate version the seat declared at launch. A seat that declared none has no gate. */
  readonly version: number;
  /** `row`: the message `id` belongs to, when `id` is one of its numbered parts. Its nonce is the row's.
   *  `mode`: defaults to `"full"`. */
  lookup(seat: string, id: MessageId, row?: MessageId, mode?: GateLookupMode): Promise<GateLookup>;
}

/** Bytes left, or did not. Neither says the seat took the message; only the gate does. `paused` is a reason to come back, never
 *  a failure: the seat is busy, blocked on a dialog, held by the typing guard, or stopped, or its composer holds text that may be a person's
 *  (`draft`, Jim's rule: never touched, and the message goes the moment it clears), or the process in its terminal is not its agent
 *  (`agent_absent`: a paste into a login shell runs each line as a command, so nothing is typed until the agent is back), or its screen shows no composer at all, such as a picker (`screen_unreadable`), or the message is too long to paste and the seat has no socket
 *  (`long_no_socket`: decision 35; it goes by socket if one comes back, else in inline parts after the wait, workspaces-7w59 a), or a Pi or OMP runner already holds every id of the text (`runner_held`, OF-214:
 *  its gate log has the intent and no record yet, so a copy would only print in the pane and be dropped), or the runner in the terminal is not
 *  yet reading its input (`runner_starting`, workspaces-d7l: text typed before its pane editor takes bracketed pastes arrives split, the body
 *  without its marker, and the gate cannot stop a copy), or the seat's native queue already holds the message waiting to be dequeued
 *  (`native_queued`, workspaces-e3915: nothing is sent again and routine messages are not steered). */
export type LastHopResult =
  /** `carried`: the ids this attempt put in the text, when that is fewer than it was given. The rest were not attempted.
   *  `delivery` names a complete write by this attempt, never a marker found already present.
   *  `pauseReason`: when the write succeeded directly into a native queue wait (`native_queued`), recorded on the row immediately. */
  | { readonly kind: "sent"; readonly carried?: readonly MessageId[]; readonly delivery?: { readonly path: "native" | "hc"; readonly fallback?: string }; readonly pauseReason?: "native_queued" }
  | { readonly kind: "paused"; readonly reason: "busy" | "blocked" | "guard_held" | "seat_stopped" | "draft" | "agent_absent" | "screen_unreadable" | "long_no_socket" | "far_not_gated" | "far_unbound" | "runner_held" | "runner_starting" | "native_queued" | "target_ambiguous";
      /** `long_no_socket` only: why the socket did not take it (an eligibility refusal, or `socket_wrote_nothing`), kept on the row (workspaces-7w59). */
      readonly socketRefusal?: string;
      /** A write may have happened even though no reply proves it. */
      readonly writeUncertain?: boolean }
  /** The seat is gone for good, by the word of whoever owns it. */
  | { readonly kind: "gone"; readonly reason: string }
  | { readonly kind: "target_replaced"; readonly reason: string }
  | { readonly kind: "refused"; readonly reason: string };

/** How bytes reach a seat: the socket, a paste, a runner. Safe to repeat, because the gate drops a repeat. */
export interface LastHop {
  attempt(message: SeatMessage, custody: PumpCustody): Promise<LastHopResult>;
  /** Whether a legacy unbound remote receiver now requires a captured node. */
  legacyReceiverNowBound?(seat: string): Promise<boolean>;
  /** The gate recorded the id after more than one attempt: a blocked repeat may sit in a composer. Best effort, and it changes no row. */
  afterReceived?(message: SeatMessage): Promise<void>;
  /** The seat's oldest message left: anything of its text held on disk for the seat goes. Best effort. */
  forget?(seat: string): void;
  /** workspaces-xzle: true when this text would go to the seat with nothing written to the seat's spool, which holds one message's text, so an
   *  urgent row may go past a head waiting for its record without touching that head's text. A hop that does not answer is never passed. */
  goesWithoutSpool?: ((message: SeatMessage) => boolean) | undefined;
}

// The seat-messaging context's published offering to the other domain contexts: every name another domain folder imports from
// it (workspaces-43k2.18, under Jim's Q001 rule that ports.ts is a context's contract). Re-exports only; the code lives where it
// did. A new cross-context import of seat-messaging goes through this file.
export { absentTargetWasReplaced, recordedTargetWasRemoved, TargetNodeAdmissionError, targetNode, targetNodeAtAdmission } from "./target-node.js";
export type { TargetNode } from "./target-node.js";

// The domain root's (core's) imports of seat-messaging come through here too (workspaces-43k2.37; the kernel-core-boundary census enforces
// it). A name is here because callers in two or more contexts use it, or because it is a named operation of this context: minting its
// message ids, and wording the notice that returns messages after a target replacement. A runtime name is re-exported only from a module
// that does not load this file at runtime, so publishing it opens no load cycle; message-ids.ts and pump-timing.ts exist for that.
export { formatHeldAge, HELD_NOTICE_AFTER_MS, heldMessagesOf } from "./held-messages.js";
export type { HeldMessages } from "./held-messages.js";
export { handoverTextId, mintMessageId, startupTextId } from "./message-ids.js";
export { isSameMessage, storedIdentityOf } from "./message-identity.js";
export { formatNonSeatSender, isNonSeatSender, nonSeatEnvelopeLines } from "./non-seat-sender.js";
export { PUMP_PAUSE_RECHECK_MS } from "./pump-timing.js";
export { envelopeLabelFromEnveloped, frameSendArrival } from "./reply-path.js";
export type { HostDirectory, RawArrivalOrigin } from "./reply-path.js";
export { settleRetiredTarget } from "./retired-target-settlement.js";
export { replacementReturnFields } from "./sender-notice-fields.js";
export { cancelSeatMessage, cancelSeatRedeliveries, UNATTRIBUTED_OPERATOR } from "./cancel-seat-message.js";
export type {
  CancelSeatMessageInput,
  CancelSeatMessagePorts,
  CancelSeatMessageResult,
  CancelSeatRedeliveriesInput,
  CancelSeatRedeliveriesPorts,
  CancelSeatRedeliveriesResult,
} from "./cancel-seat-message.js";
export type { MessageHandOff } from "./hand-off.js";
export type { MessageLedger } from "./message-ledger.js";
export type { MessagePauseReason, SeatMessages } from "./message-store.js";
export type { MessageWaitReason } from "./message-wait-reason.js";
export type { MessageObligations, ObligationCheck, ObligedMessage, SeatDirectory } from "./pump-ports.js";
export type { ReplaceKey } from "./replace-key.js";
export type { ReplacementReturnItem, ReplacementReturns } from "./replacement-returns.js";
export type { SeatHistory } from "./seat-history-port.js";
export type { Supersession } from "./supersession.js";

export { admitRemoteMessage, admitRemoteMessageArrival } from "./remote-acceptance.js";
export type { AdmitRemoteArrivalDecision, AdmitRemoteArrivalInput, FramedRemoteDelivery } from "./remote-acceptance.js";
export { MESSAGE_MAX_BYTES, admitCallerOutboxId, admitReplaceKeySender, admitSteeredWake } from "./message-admission.js";
