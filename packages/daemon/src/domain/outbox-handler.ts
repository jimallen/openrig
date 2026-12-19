import type { NativeClaim, NativeClaimRequest } from "./native-custody.js";

import type { MessageId, SeatMessageClass, SeatMessageLane, MessagePauseReason, MessageWaitReason, TargetNode, MessageLedger } from "./seat-messaging/ports.js";
import { nodeId, type NodeId } from "./node-id.js";
import type { Instant, StoredTime } from "./time-values.js";

/**
 * The EXECUTABLE wake-intent namespace. A durable wake intent is written by the
 * daemon (QueueRepository.stageWakeIntent) with an id under this prefix, and the
 * startup drain EXECUTES every pending row under it as a real wake.
 *
 * Single source of truth for the drain query. History: the W4-era MF5 route guard was unbuilt
 * (founder ruling, over-engineering audit), so `/outbox/record` accepted ids under this prefix.
 * u16 review N1 (coordinator decision, 2026-10-27) restored a narrow refusal: see
 * DAEMON_OUTBOX_ID_PREFIXES, which the route enforces.
 */
export const WAKE_INTENT_PREFIX = "wake-intent-";

/** Ids the daemon mints for a seat message (see domain/seat-messaging/message-ledger.ts). */
export const SEAT_MESSAGE_ID_PREFIX = "seat-msg-";

/**
 * Outbox id prefixes the daemon itself writes (wake intents; guard-claim-, guard-nudge-,
 * guard-watchdog-, guard-send-, guard-model- deliveries). `POST /outbox/record` refuses a caller
 * outboxId under any of them: otherwise a caller could pre-record a predictable daemon id and get
 * the later daemon row returned unchanged, carrying the manual-record origin marker that hides it
 * from RSI D8 (OF-77, u16 review N1).
 */
export const DAEMON_OUTBOX_ID_PREFIXES: readonly [typeof WAKE_INTENT_PREFIX, "guard-", typeof SEAT_MESSAGE_ID_PREFIX] = [WAKE_INTENT_PREFIX, "guard-", SEAT_MESSAGE_ID_PREFIX] as const;

/** Names the daemon itself may mint and later execute or settle (workspaces-43k2.77 F226). */
export function admitCallerOutboxId(id: string, origin: "local" | "remote" = "local"): "reserved" | null {
  return DAEMON_OUTBOX_ID_PREFIXES.some((prefix) => (origin !== "remote" || prefix !== SEAT_MESSAGE_ID_PREFIX) && id.startsWith(prefix)) ? "reserved" : null;
}

/** Unforgeable runtime token authorizing a daemon-internal outbox/delivery ID (wake intents,
 *  guard deliveries, pump/ledger internal IDs). Bound to the exact ID string so a plain string
 *  from an external/HTTP caller cannot bypass `admitCallerOutboxId` (F226). */
const daemonOutboxIdBrand: unique symbol = Symbol("daemonOutboxId");
export interface DaemonOutboxIdAuthority {
  readonly id: string;
  readonly [daemonOutboxIdBrand]: true;
}

/** Mints a typed daemon-internal authority token bound to one exact outbox/delivery ID. */
export function daemonOutboxIdAuthority(id: string): DaemonOutboxIdAuthority {
  return { id, [daemonOutboxIdBrand]: true };
}

/** Runtime check that `authority` is a branded daemon-internal token minted for `id`. */
export function isDaemonOutboxIdAuthorized(id: string, authority: unknown): authority is DaemonOutboxIdAuthority {
  return typeof authority === "object"
    && authority !== null
    && daemonOutboxIdBrand in authority
    && "id" in authority
    && authority.id === id;
}

/** Validates an outbox ID at the OutboxCustody boundary (F226).
 *  Plain strings starting with a daemon-reserved prefix are refused with `OutboxHandlerError("reserved_outbox_id")`
 *  unless accompanied by a branded `DaemonOutboxIdAuthority` minted for that exact ID. */
export function assertAdmittedOutboxId(id: string | undefined, authority?: DaemonOutboxIdAuthority): void {
  if (id === undefined) return;
  if (isDaemonOutboxIdAuthorized(id, authority)) return;
  if (admitCallerOutboxId(id) === "reserved") {
    throw new OutboxHandlerError(
      "reserved_outbox_id",
      `outboxId may not start with a daemon-reserved prefix (${DAEMON_OUTBOX_ID_PREFIXES.join(", ")})`,
    );
  }
}

// `delivered` has TWO meanings in this table, keyed on the id prefix (OF-74 / review F1):
//  - `wake-intent-*` rows (drained by QueueRepository): `delivered` = the render was CONFIRMED;
//    ok-but-unverified becomes `indeterminate` (the W1 rule below).
//  - `/send` and `/broadcast` auto-recorded rows (`outbox-*`, transport:v1): `delivered` = the text
//    and Enter landed in the pane (transport result.ok), UNVERIFIED by default — a plain `rig send`
//    without --verify, or a rendered-unconfirmed outcome, still settles `delivered`.
// The W1 rule below therefore describes the wake-intent drain, not every writer of this table.
// W1 (transactional closure): `indeterminate` is the ambiguous-delivery outcome —
// a send that landed on the wire but whose render could not be CONFIRMED (transport
// res.ok && !verified). It is never silently promoted to `delivered` (unconfirmed)
// nor demoted to `failed` (it may have landed); the CAS transitions gate on 'pending',
// so an indeterminate row is TERMINAL-BY-CAS (reconciliation is an out-of-scope
// follow-on, not a W1 transition).
// `sending` (MF3) is a transient CLAIM state: a drainer atomically moves a wake
// intent pending→sending BEFORE the external send, so an overlapping drainer finds
// nothing to claim and cannot double-send. A crash mid-send leaves the row visibly
// `sending`; the recovery boundary (`reconcileAbandonedSending`, run once at
// startup) reconciles it to `indeterminate` — the send is never blindly re-driven.
export const OUTBOX_DELIVERY_STATES = ["pending", "sending", "delivered", "failed", "indeterminate", "retained", "retired"] as const;
export type OutboxDeliveryState = (typeof OUTBOX_DELIVERY_STATES)[number];

/**
 * Validate a raw `delivery_state` cell against the closed union before it is typed
 * as an {@link OutboxDeliveryState}. Replaces the prior unchecked `as` cast: a cast
 * never fails, so a stray DB value (corruption, a newer daemon's state read by an
 * older one) would silently masquerade as a typed value and make every downstream
 * narrowing unsound. We control every writer, so an unknown value is a real defect —
 * fail loud rather than fabricate a type.
 */
/** An entry as a route may show it (the nonce never leaves: it is what lets a gate tell a real message from a forged one). A free-form record, since each time is the row's stored text under the field's old name (the port's Instant and its text twin are not the wire's shape). */
export type PublicOutboxEntry = Readonly<Record<string, unknown>>;

const NOT_ON_THE_WIRE = new Set(["nativeNonce", "deliveredAt", "deliveredAtText", "retiredAt", "retiredAtText", "nativeWrittenAt", "nativeWrittenAtText", "targetNode", "previousOccupant"]);

export function publicOutboxEntry(entry: OutboxEntry): PublicOutboxEntry {
  return {
    ...Object.fromEntries(Object.entries(entry).filter(([key]) => !NOT_ON_THE_WIRE.has(key))),
    deliveredAt: entry.deliveredAtText,
    ...(entry.retiredAtText !== undefined ? { retiredAt: entry.retiredAtText } : {}),
    ...(entry.nativeWrittenAtText !== undefined ? { nativeWrittenAt: entry.nativeWrittenAtText } : {}),
  };
}

export function parseDeliveryState(raw: string): OutboxDeliveryState {
  if ((OUTBOX_DELIVERY_STATES as readonly string[]).includes(raw)) {
    return raw as OutboxDeliveryState;
  }
  throw new OutboxHandlerError(
    "invalid_delivery_state",
    `outbox row has unknown delivery_state ${JSON.stringify(raw)} (expected one of ${OUTBOX_DELIVERY_STATES.join(", ")})`,
  );
}

/** Native comms step 1: the last hop that carried (or would have carried) a settled row's text. `native` has no writer
 *  yet; `none` means nothing was sent (see migration 117). `hc` (hc cutover): a seat on herdr-core. Rows settled before
 *  the cutover keep `tmux`, which stays true of them; a daemon that predates `hc` reads the new value as an unreadable
 *  label (null, flagged) and never refuses the row. */
export const OUTBOX_DELIVERY_PATHS = ["tmux", "native", "gateway", "none", "hc"] as const;
export type OutboxDeliveryPath = (typeof OUTBOX_DELIVERY_PATHS)[number];

/** What a settled row's outcome rests on. The tmux values mirror SendResult's outcome vocabulary and the wake drain's
 *  classification; `crash_reconciled` is a `sending` claim a restarted daemon found (it may or may not have landed). */
export const OUTBOX_ACK_EVIDENCE = [
  "render_verified", "render_unconfirmed", "send_ok", "send_timeout", "send_failed", "retained",
  "gateway_owned", "local_inbox", "unroutable", "no_qitem", "superseded", "crash_reconciled",
  // Native comms step 3: written to the seat's inbox socket, awaiting its UserPromptSubmit ack; acked by that hook;
  // found in the seat's transcript after the ack was lost; not taken (or not confirmable) by the deadline.
  "native_written", "native_hook_delivered", "native_transcript", "native_unconfirmed",
  // hc cutover: the core accepted the send and a person is typing, or the reply was lost; neither is a failure. Both rows
  // are `indeterminate` and hold the pending record in `ack_detail`; a sweep settles them (`verified_after_wait` when the
  // evidence arrived). Never resent from here.
  "waiting_on_person", "outcome_unknown", "verified_after_wait",
  // hc cutover: the sweep proved the queued send was lost with a core restart (the program never took it, its screen is as it was).
  // The row stays `indeterminate` and listed, for a person to send again by hand: nothing resends it, and `failed` would have left
  // the list and `rig health` with no retry behind it.
  "send_gone",
  // Seat Messaging S3: the seat's gate recorded the id (the only thing that makes a Message `received`); the seat is gone for good.
  "gate_seen", "retired_receipt", "seat_gone", "target_replaced", "far_unbound", "retired_unverifiable",
  // Seat Messaging, decision 36: the far daemon's row is `received`, by that seat's own gate.
  "far_received",
] as const;
export type OutboxAckEvidence = (typeof OUTBOX_ACK_EVIDENCE)[number];

/** How a row was settled. `detail` is the transport's own reason code, when it gave one. */
export interface OutboxOutcomeLabel {
  path: OutboxDeliveryPath;
  evidence: OutboxAckEvidence;
  detail?: string | null;
}

/** The label for a tmux send's result, from SendResult's own vocabulary (structural, so this module does not import the
 *  transport). An ok send that reports neither `outcome` nor `verified` is `send_ok`: it landed, with no render claim. */
/** An hc send with no confirmation yet: not a failure, and never to be resent by a caller (a queued send outlives its client). */
export function isUnconfirmedHcSend<T extends { ok: boolean; reason?: string }>(res: T): res is T & { ok: false; reason: "waiting_on_person" | "delivery_outcome_unknown" } {
  return !res.ok && (res.reason === "waiting_on_person" || res.reason === "delivery_outcome_unknown");
}

export function labelForTmuxSend(res: { ok: boolean; sent?: boolean; verified?: boolean; outcome?: string; reason?: string; path?: string | undefined; hcPending?: unknown }): OutboxOutcomeLabel {
  if (res.path === "hc") return labelForHcSend(res);
  if (res.outcome === "retained") return { path: "tmux", evidence: "retained", detail: res.reason ?? null };
  // workspaces-hkrk: the text was pasted and only its Enter failed, so it is in the pane. That is not a failed send (which
  // the same-id guard and the wake ladder may resend): resending would paste it a second time.
  if (res.reason === "submit_failed") return { path: "tmux", evidence: "render_unconfirmed", detail: "submit_failed" };
  // workspaces-msug: a failure the transport reports after its paste (`sent: true`, e.g. the recipient changed before Enter)
  // also left the text in the pane, whatever the reason.
  if (!res.ok && res.sent === true) return { path: "tmux", evidence: "render_unconfirmed", detail: res.reason ?? null };
  if (!res.ok || res.outcome === "failed") return { path: "tmux", evidence: "send_failed", detail: res.reason ?? null };
  if (res.outcome === "delivered" || res.verified === true) return { path: "tmux", evidence: "render_verified" };
  if (res.outcome === "rendered-unconfirmed" || res.verified === false) return { path: "tmux", evidence: "render_unconfirmed" };
  return { path: "tmux", evidence: "send_ok" };
}

/** The label for a send to a seat on hc. A send the core may still deliver is neither delivered nor failed: it is labelled
 *  with its pending record, which a later check needs to settle it. Anything else is labelled as a tmux send is, on the
 *  `hc` path. */
function labelForHcSend(res: { ok: boolean; verified?: boolean; outcome?: string; reason?: string; hcPending?: unknown }): OutboxOutcomeLabel {
  if (!res.ok && (res.reason === "waiting_on_person" || res.reason === "delivery_outcome_unknown")) {
    return {
      path: "hc", evidence: res.reason === "waiting_on_person" ? "waiting_on_person" : "outcome_unknown",
      detail: res.hcPending === undefined ? res.reason : JSON.stringify(res.hcPending),
    };
  }
  const label = labelForTmuxSend({ ...res, path: undefined });
  return { ...label, path: "hc" };
}

/** How a row's message is carried and what a repeat of it costs (design part 2, "Content versus nudge"). */
export const SEAT_MESSAGE_CLASSES: readonly ["content", "nudge", "lifecycle", "command"] = ["content", "nudge", "lifecycle", "command"] as const satisfies readonly SeatMessageClass[];
export type { SeatMessageClass, SeatMessageLane };

/** A message's own state (migration 122). Separate from `delivery_state`, whose vocabulary an older build must be able to read. */
export const SEAT_MESSAGE_STATES = ["accepted", "attempting", "received", "undeliverable", "unverifiable"] as const;
export type SeatMessageState = (typeof SEAT_MESSAGE_STATES)[number];

export interface OutboxEntry {
  farBindingMode?: "far_unbound";
  farRequestedSeat?: string;
  outboxId: string;
  senderSession: string;
  destinationSession: string;
  body: string;
  tags: string[] | null;
  urgency: string;
  tsDispatched: string;
  deliveryState: OutboxDeliveryState;
  /** When it was delivered, minted at the adapter from the stored text; null when unset or when the text is no moment (then `deliveredAtText` still holds it). */
  deliveredAt: Instant | null;
  /** The stored text as written: what a route prints, and all there is when the Instant is null. */
  deliveredAtText: string | null;
  auditPointer: string | null;
  guardBinding?: { nodeId: NodeId; session: string; occupant: string | null; pane: string | null } | null;
  /** OF-117: set on an entry served by a listing when its saved `tags` / `guard_binding` are not readable (they read as null
   *  BECAUSE of that). A read a decision rests on refuses instead (UnreadableRowError). */
  unreadable?: string[];
  retiredAt?: Instant | null;
  retiredAtText?: string | null;
  retiredBy?: string | null;
  retirementReason?: string | null;
  /** workspaces-eb1z.2: the message that superseded this one under its sender's replace key (the Supersession). Absent on any other row. */
  supersededBy?: MessageId;
  /** Native comms step 1 (migration 117): present only on a database that has the columns; null = settled unlabelled. */
  deliveryPath?: OutboxDeliveryPath | null | undefined;
  ackEvidence?: OutboxAckEvidence | null;
  ackDetail?: string | null;
  /** Native comms step 3 (migration 118). The nonce is internal: routes must not return it. */
  nativeNonce?: string | null | undefined;
  nativeWrittenAt?: Instant | null | undefined;
  nativeWrittenAtText?: string | null | undefined;
  nativeTranscriptPath?: string | null;
  /** Seat Messaging (migration 122): the id every attempt of this message carries. Differs from `outboxId` only on a native
   *  repeat's per-attempt row (`<id>.r<n>`). Older rows have none: their `outboxId` is their message id. */
  messageId?: string;
  messageClass?: SeatMessageClass | null;
  lane?: SeatMessageLane | null;
  attempts?: number;
  occupantGeneration?: string | null;
  targetNode: import("./seat-messaging/ports.js").TargetNode;
  previousOccupant: string | null;
  /** Null: a row the pump never touches (legacy, settled, a wake row, a Command). Never written into `delivery_state`. */
  messageState?: SeatMessageState | null;
  /** Seat Messaging (migration 123 / workspaces-tvpn): direct pause reason recorded on this row when open. */
  pauseReason?: MessagePauseReason;
  /** Seat Messaging (workspaces-tvpn): domain value naming why an open pump-carried row is waiting. */
  waitReason?: MessageWaitReason;
  /** Present when the message ended with a recorded reason. */
  messageClosedReason?: string;
}

/**
 * Daemon-written origin marker (OF-77, RSI D8). A row recorded through the manual audit route
 * (`POST /outbox/record`) carries this tag; the send path never does, so the D8 "outbox never
 * settles" detector can tell an audit row (which has no delivery to settle) from a send row.
 * Callers cannot forge or fake it: `record` strips any caller-supplied copy of the tag and adds
 * it only when the route passes `origin: "manual-record"`.
 */
export const OUTBOX_ORIGIN_MANUAL_RECORD_TAG = "origin:manual-record";

export interface OutboxRecordInput {
  /** Refuse admission if the schema cannot persist the bound node. */
  requireTargetNode?: boolean | undefined;
  /** Internal: this row deliberately uses the mixed-version unbound compatibility path. */
  farBindingMode?: "far_unbound" | undefined;
  farRequestedSeat?: string | undefined;
  outboxId?: string | undefined;
  /** Internal daemon-only authority token for reserved outbox ID prefixes (F226); never client-supplied. */
  daemonIdAuthority?: DaemonOutboxIdAuthority | undefined;
  senderSession: string;
  destinationSession: string;
  body: string;
  tags?: string[] | undefined;
  urgency?: string | undefined;
  auditPointer?: string | undefined;
  /** P21 §4 era-stamp: the route passes `transport:v1` (senderSession derived from the transport
   *  header chokepoint). Written onto the outbox row; absence = claimed-era. */
  identityProvenance?: string | null | undefined;
  /** Set only by the manual audit route; stamps OUTBOX_ORIGIN_MANUAL_RECORD_TAG onto the row. */
  origin?: "manual-record";
  /** Seat Messaging (migration 122). `messageId` defaults to the row's id. All are dropped on a database before 122. A row with a
   *  `messageState` is one the pump may carry: only the message ledger sets it. */
  messageId?: string;
  /** workspaces-865n: always declared, so a stored row says what it is and the idempotency rule never guesses. */
  messageClass: SeatMessageClass;
  lane?: SeatMessageLane | null;
  occupantGeneration?: string | null;
  messageState?: SeatMessageState | undefined;
}

export class OutboxHandlerError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** One page of the guard's held messages for a node, with the rig-wide ids of held rows whose binding cannot be read. */
export interface HeldMessagesPage {
  items: OutboxEntry[];
  total: number;
  limit: number;
  offset: number;
  truncated: boolean;
  unreadableHeld: string[];
}

/** A delivery attempt's in-process authority over the named rows. Issued only after the row claim succeeds.
 * This relies on one daemon owning each database file; the alias-owner hole is tracked as workspaces-ipzz. */
const deliveryCustodyBrand: unique symbol = Symbol("deliveryCustody");
export interface DeliveryCustody {
  readonly ids: readonly string[];
  readonly previous: readonly { readonly id: string; readonly state: Exclude<OutboxDeliveryState, "sending">;
    readonly path: string | null; readonly evidence: string | null; readonly detail: string | null;
    readonly messageState: string | null }[];
  nativeFallback?: boolean;
  readonly [deliveryCustodyBrand]: true;
}

/** Issues a branded DeliveryCustody token; called only by OutboxCustody adapters after claiming rows atomically. */
export function issueDeliveryCustody(ids: readonly string[], previous: DeliveryCustody["previous"]): DeliveryCustody {
  return { ids: [...ids], previous, [deliveryCustodyBrand]: true };
}

/**
 * workspaces-pocg.9 U11a-1: what the daemon asks of the outbox's custody lifecycle (`delivery_state`), in the domain's words. Consumers that can
 * hold a port hold THIS, not the class: the class below is its SQLite implementation until the unit that moves it into an adapter (U11a-3, after the
 * orchestrator chain is injected). Every method is one atomic question; `retain` reads, decides and writes inside its own transaction.
 */
export interface OutboxCustody {
  /** Group custody operations into one atomic write. */
  atomically<T>(work: () => T): T;
  /** A fresh ledger on this custody connection, constructed at send time. */
  messageLedger(): MessageLedger;
  record(input: OutboxRecordInput, target: TargetNode): OutboxEntry;
  /** Atomically take every row for one delivery attempt; no holder means no write. */
  claimDelivery(ids: readonly string[], mode?: "direct" | "wake"): DeliveryCustody | null;
  /** Release only when the holder has proved no input was written. */
  releaseDelivery(custody: DeliveryCustody, keepAttempting?: boolean): void;
  /** At boot, no in-process holder survives for a direct non-native, non-pump claim. */
  reconcileAbandonedDirect(path: "tmux" | "hc"): number;
  /** A committed wake row's attempt: counted only. The drain owns the row, so it takes no message state. */
  countAttempt(outboxId: string): void;
  /** The row is no longer the pump's to carry: today's paths settled it, or a native sweep owns it. `received` is never set here. */
  closeMessageState(outboxId: string): void;
  /** A native claim released with nothing written leaves an adopted row `sending` with no label. A message row not owned by a drain
   *  goes back to `pending`: the tmux attempt that follows settles it, and a crash before that leaves it open, not claimed. */
  returnToPending(outboxId: string): void;
  /** Retention shares the existing outbox ID. Committed wakes preserve each member,
   * even if guard activation happened after staging and quota is now exhausted. */
  retain(input: OutboxRecordInput & { outboxId: string }, binding: NonNullable<OutboxEntry["guardBinding"]>, precommitted?: boolean): OutboxEntry;
  assertRetentionCapacity(nodeId: string, body: string): void;
  /** OF-179 F2 & workspaces-d8uw2 (F513): retiring verifies node ownership inside the write transaction and leaves the
   *  outcome label as retain() wrote it (tmux / retained): the label records the delivery attempt, and the retired_* columns
   *  record the operator's act. Nothing is sent, so there is no new path to record. */
  retire(outboxId: string, nodeId: NodeId, actor: string, reason: string): OutboxEntry;
  heldForNode(nodeId: string, limit?: number, offset?: number): HeldMessagesPage;
  markDelivered(outboxId: string, label?: OutboxOutcomeLabel): OutboxEntry;
  /** Claim all native rows atomically, or refuse the whole group. */
  claimNativeGroup(request: NativeClaimRequest): NativeClaim[];
  /** Release a group when no bytes were written. */
  releaseNativeClaims(claims: readonly { id: string; created: boolean }[]): void;
  /** Complete every native write in the group atomically. */
  completeNativeWrites(ids: readonly string[]): void;
  /** Review F2: whether a row is a native write still awaiting its ack (a repeat of its id coalesces onto it). */
  isNativePending(outboxId: string): boolean;
  /** The receiver's UserPromptSubmit echoed the row's marker (id, nonce, at the row's destination seat). Outcomes:
   *  - `acked`: the row was awaiting this ack and is now delivered (native_hook_delivered); or it was settled without a
   *    delivery (indeterminate after the hard deadline or a partial write: review F1; failed after a fallback that did not
   *    land), so this late copy IS the delivery; or the same prompt's hook ran again (same prompt id): one delivery;
   *  - `already_delivered`: the row was delivered by an earlier prompt, or failed over with its tmux copy in flight, so
   *    this copy is a duplicate and the hook blocks it (R4 blocks only these);
   *  - `no_match`: nothing here (wrong nonce or seat, unknown row, or a database without migration 118). */
  ackNative(outboxId: string, nonce: string, destinationSession: string, promptId?: string | null): "acked" | "already_delivered" | "no_match";
  /** Settles a native row the sweeper or a partial write decided; only a row still awaiting its ack moves. */
  settleNative(outboxId: string, state: "delivered" | "failed" | "indeterminate", label: OutboxOutcomeLabel): boolean;
  /** Records the fallback outcome, or restores a no-write refusal to native sending (native / native_written). */
  settleFallback(outboxId: string, state: "sending" | "delivered" | "failed" | "indeterminate" | "retained", label: OutboxOutcomeLabel): boolean;
  /** Native rows still awaiting their ack, oldest first. Within one write time the order is staging order (OF-190): a
   *  coalesced wake group is written in that order, so a tmux resend rebuilt from these rows reads the same. The outbox id
   *  is no order ("blocker-10" sorts before "blocker-9"). */
  listNativePending(): OutboxEntry[];
  /** OF-190: the entries in the order they were staged (insertion order, the table's rowid), the one order a wake group is
   *  written in and can be rebuilt in. */
  inStagingOrder(entries: OutboxEntry[]): OutboxEntry[];
  /** hc cutover: rows left `indeterminate` because the core may still deliver them (`waiting_on_person`) or the reply was
   *  lost (`outcome_unknown`), oldest first. Their `ackDetail` is the pending record. Also the claims a crashed daemon left
   *  on an hc host (`crash_reconciled`, labelled `hc` by reconcileAbandonedSending), which carry no record: the text may
   *  or may not have landed, nothing can verify it, and without them here the crash left no trace in `rig health`.
   *  Empty before migration 117. */
  listHcUnsettled(limit?: number): OutboxEntry[];
  /** The rows the sweep can settle by reading (`waiting_on_person`, `outcome_unknown`), oldest first, a window of `limit` after `offset`.
   *  Not the rows nothing can settle (`crash_reconciled`, `send_gone`): they would sit at the head of a plain oldest-first list and
   *  starve every newer row. The sweep walks the window along the list pass by pass, so rows that never settle cannot hide a new one. */
  listHcSweepable(limit?: number, offset?: number): OutboxEntry[];
  /**
   * The operator's close of an unsettled hc send, for a seat with no token to settle it by (a plain terminal), or any row the
   * evidence cannot settle: the person has looked at the seat (rig capture) and decided. The row leaves the unsettled list as
   * `retired`, with who, when and why recorded in the retired_* columns and its label and pending record kept as evidence.
   * It asserts nothing about delivery and never sends or queues a resend.
   *
   * Refused, with the row untouched: a row that is not an unsettled hc send (already delivered, failed, retired by another
   * verb, or another transport's), a row that names another seat than the one given, and a row not yet past the escalation
   * age (the sweep may still settle it, and the health notice has not named it yet). Closing a row twice is the same answer.
   * The policy is decideHcRetirement (domain/terminal/hc-unsettled-retirement.ts); an implementation applies its verdict and
   * retires only by a compare-and-set on the same unsettled label set (workspaces-xvp1).
   */
  retireHcUnsettled(outboxId: string, seat: string, actor: string, reason: string, nowMs?: number): OutboxEntry;
  /** Settles one of those rows once the evidence is in: delivered, or failed because the send is proved gone (the only
   *  state a retry may follow). Only a row still waiting moves; a second settle finds nothing. */
  settleHcUnsettled(outboxId: string, state: "delivered" | "failed", label: OutboxOutcomeLabel): boolean;
  /** The sweep proved a waiting row's send lost. Only a row still waiting moves; it stays `indeterminate` (see `send_gone`). */
  markHcSendGone(outboxId: string): boolean;
  /** Labels a row another writer has just settled (the queue's superseded wake). No-op before migration 117. */
  labelOutcome(outboxId: string, label: OutboxOutcomeLabel): void;
  markFailed(outboxId: string, label?: OutboxOutcomeLabel): OutboxEntry;
  /**
   * W1 (transactional closure): record an AMBIGUOUS delivery outcome — the send
   * landed but its render could not be confirmed (transport res.ok && !verified).
   * Same compare-and-set shape as markFailed/markDelivered (guards on 'pending'),
   * so it is idempotent and NEVER clobbers a row that already resolved. An
   * indeterminate row is terminal-by-CAS: it is never silently promoted to
   * delivered nor demoted to failed by the drain.
   */
  markIndeterminate(outboxId: string, label?: OutboxOutcomeLabel): OutboxEntry;
  /**
   * MF3: atomically CLAIM a pending wake intent for delivery (pending→sending)
   * BEFORE the external send. Returns true iff this caller won the claim. An
   * overlapping drainer's claim finds the row no longer `pending` and returns
   * false, so exactly one caller performs the external send.
   */
  claimForDelivery(outboxId: string): boolean;
  /**
   * MF3: finalize a CLAIMED wake intent (sending→delivered|indeterminate|failed)
   * after its external send resolved. CAS-guarded on `sending` so it only ever
   * finalizes a row this drainer claimed. `delivered_at` is stamped only for a
   * confirmed delivery.
   */
  finalizeDelivery(outboxId: string, state: "delivered" | "indeterminate" | "failed" | "retained", label?: OutboxOutcomeLabel): OutboxEntry;
  finalizeClaimed(custody: DeliveryCustody, outboxId: string, state: "delivered" | "indeterminate" | "failed" | "retained", label?: OutboxOutcomeLabel): OutboxEntry;
  getById(outboxId: string): OutboxEntry | null;
  /** Most recent settled pane-typing outcome for a node; refused and unsettled rows do not supersede it. */
  lastTypedOutcome(nodeId: NodeId): { readonly detail: string | null } | null;
  listForSender(senderSession: string, limit?: number): OutboxEntry[];
  /**
   * W1 (transactional closure): list still-`pending` rows whose outbox_id begins
   * with `idPrefix`, oldest first. The drain uses this to recover intents a crash
   * left committed-but-undelivered. `idPrefix` is a trusted compile-time constant
   * (e.g. "wake-intent-") with no LIKE wildcards. Oldest-first + bounded `limit`
   * so a caller can page and terminate on a served short batch (never a silent cap).
   * `offset` (OF-136): a caller that leaves some pending rows in place on purpose (the drain skips damaged intents) pages past
   * them, so they cannot fill the head of every batch and starve the intents behind them.
   */
  listPending(idPrefix: string, limit?: number, offset?: number): OutboxEntry[];
  /**
   * BLOCKING 1 (guard re-seal): at a process/recovery boundary, atomically
   * reconcile ABANDONED claims — rows a crashed process left in the transient
   * `sending` state — to `indeterminate` WITHOUT re-sending. A `sending` row is
   * ambiguous (the external send may or may not have landed after the claim), so
   * it records `indeterminate`, never a forever-transient claim and never a blind
   * re-send. EXACT-CASE prefix, matching the executable selector. Returns the
   * count reconciled.
   */
  reconcileAbandonedSending(idPrefix: string, path?: "tmux" | "hc"): number;
  /**
   * QUESTIONS (workspaces-pocg.20): what the queue repository, the watchdog and the RSI health read ask about the outbox's rows, so none of them
   * holds the table's SQL. Each is one read; the caller's transaction (the same connection, `sharesConnectionWith`) decides what it sees.
   */
  /** The nudge rows a queue item's wake left in the pump's hands or retained, oldest first. */
  pumpedNudgesFor(qitemId: string): PumpedNudge[];
  openWakeIdsForTarget(qitemId: string, nodeId: string, excluding: string): string[];
  /** Whether the message pump carries this row (it has a message state). */
  isCarriedByPump(outboxId: string): boolean;
  /** The pending wake intents of one destination that share a wake group's correlation tag (`carrying`, by id) and the ones whose saved tags are not
   *  JSON but name it (`unreadableTags`, by id), each ordered by id. `excludePumpCarried` leaves out the rows the pump carries. */
  pendingWakePeers(destinationSession: string, idPrefix: string, correlation: string, excludePumpCarried: boolean): { carrying: string[]; unreadableTags: string[] };
  /** The wake intents a crash left `sending` that the native path did not take: id and destination, in row order. */
  abandonedWakeClaims(idPrefix: string): { id: string; seat: string }[];
  /** Bind a row to the guard binding of the seat's occupant at record time, only while it has none. */
  bindGuardIfUnbound(outboxId: string, binding: object): void;
  /** A pending wake intent the queue replaced with a newer one ends `failed`, tagged with why; true when it was still `pending` and so changed. */
  failSupersededWake(outboxId: string, tags: readonly string[]): boolean;
  /** Whether a newer watchdog wake of the same job (`auditPointer`) than this row is still open with the pump. */
  hasNewerOpenWatchdogWake(outboxId: string, auditPointer: string): boolean;
}

/** One nudge row as the wake's state is read from it. */
export interface PumpedNudge { state: string | null; delivery: string; seat: string; at: StoredTime; reason: string | null; evidence: string | null }

/** One group of the outbox-unsettled read (RSI D8): un-retired rows of one provenance, delivery state and age band. */
export interface OutboxUnsettledGroup { prov: string; state: string; band: string; n: number; firstId: number; lastId: number; firstSeen: string; lastSeen: string; damaged: number }

/** What the RSI outbox-unsettled detector asks of the outbox, in the domain's words. */
export interface OutboxUnsettledQuestions {
  /** Un-retired, non-manual rows with no message state, grouped by provenance, state and band (window = dispatched before `staleBefore` and since `lookbackFrom`). */
  unsettledGroups(lookbackFrom: string, staleBefore: string): OutboxUnsettledGroup[];
  /** The un-retired rows whose tags are not readable JSON, by id, in row order. */
  unreadableTagRows(): string[];
}

function isPlainGuardObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Decode a stored `guard_binding` JSON value; returns `null` when shape does not match `OutboxEntry["guardBinding"]`. */
export function decodeGuardBinding(value: unknown): NonNullable<OutboxEntry["guardBinding"]> | null {
  if (!isPlainGuardObject(value)) return null;
  const rawNodeId = value["nodeId"];
  const session = value["session"];
  const occupant = value["occupant"];
  const pane = value["pane"];
  if (typeof rawNodeId !== "string" || rawNodeId.length === 0) return null;
  if (typeof session !== "string") return null;
  if (occupant !== null && typeof occupant !== "string") return null;
  if (pane !== null && typeof pane !== "string") return null;
  return { nodeId: nodeId(rawNodeId), session, occupant, pane };
}
