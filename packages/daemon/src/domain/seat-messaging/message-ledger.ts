import { randomUUID } from "node:crypto";
import {
  isUnconfirmedHcSend, labelForTmuxSend, type OutboxCustody, type OutboxEntry, type OutboxRecordInput, SEAT_MESSAGE_ID_PREFIX,
  type OutboxDeliveryPath, type SeatMessageClass, type SeatMessageLane,
  type DeliveryCustody,
} from "../outbox-handler.js";
import { defaultLane } from "./message-store.js";
import type { TargetNode } from "./target-node.js";
import { isSameMessage, storedIdentityOf } from "./message-identity.js";

/**
 * The `Message` aggregate's write seam (Seat Messaging; design: census-delivery-guarantees-20261101, part 2). Two invariants live here:
 *  1. The row commits before anything is written to the seat, so a crash at any later point leaves it.
 *  2. The id and the body never change: a repeat under an id is one more attempt at the same row, never a second row.
 *
 * Text written past SessionTransport (startup, handover, the resume probe) is not here: those 8 sites move in S4 and keep their own loops.
 * Delivery itself is not this module's business, and S1 changes none of it: nothing here retries, gates or reads a seat.
 */

/** A new message's id, when its caller named none. */
export function mintMessageId(): string {
  return `${SEAT_MESSAGE_ID_PREFIX}${randomUUID()}`;
}

export interface AcceptInput {
  id: string;
  seat: string;
  body: string;
  sender: string;
  identityProvenance: string;
  auditPointer?: string | undefined;
  /** workspaces-865n: always declared (see isSameMessage). */
  messageClass: SeatMessageClass;
  lane?: SeatMessageLane | undefined;
  occupantGeneration?: string | null;
  /** The row's body wins over `body`: for a caller that rebuilds its text per attempt from a stamp or a clock. Off, a different body
   *  under the same id is a conflict. */
  freezeBody?: boolean | undefined;
}

export type AcceptOutcome =
  | { kind: "accepted"; id: string; body: string }
  | { kind: "conflict"; id: string }
  /** A database with no outbox table (a curated test schema): there is nothing to commit to. */
  | { kind: "no_table"; id: string; body: string };

/** Enough of a send's result to settle its row. */
export interface AttemptResult {
  ok: boolean;
  sent?: boolean;
  path?: string;
  outcome?: string;
  verified?: boolean;
  reason?: string;
  hcPending?: unknown;
}

/** Minimal facts the acceptance decider reads from a prior outbox row. */
export type PriorAcceptedMessage = Pick<OutboxEntry, "body" | "destinationSession" | "senderSession" | "messageClass">
  & Partial<Pick<OutboxEntry, "targetNode" | "farRequestedSeat" | "farBindingMode" | "guardBinding">>;

/** Pure decision returned by `decideMessageAcceptance` inside the adapter's atomic transaction. */
export type AcceptDecision =
  | {
      readonly kind: "record";
      readonly entry: OutboxRecordInput;
      readonly target: TargetNode;
      readonly outcome: { kind: "accepted"; id: string; body: string };
    }
  | { readonly kind: "unchanged"; readonly outcome: AcceptOutcome };

/** Pure domain decider: commits a new row when absent, returns conflict on mismatch (unless freezeBody), or reuses the prior body. */
export function decideMessageAcceptance(
  prior: PriorAcceptedMessage | undefined,
  input: AcceptInput,
  target: TargetNode,
): AcceptDecision {
  if (!prior) {
    return {
      kind: "record",
      entry: {
        outboxId: input.id, senderSession: input.sender, destinationSession: input.seat, body: input.body,
        identityProvenance: input.identityProvenance,
        ...(input.auditPointer ? { auditPointer: input.auditPointer } : {}),
        messageClass: input.messageClass,
        lane: input.lane ?? (input.messageClass === "command" ? null : defaultLane(input.messageClass)),
        ...(input.occupantGeneration ? { occupantGeneration: input.occupantGeneration } : {}),
        // A Command is confirmed by effect and retried by its owner, so it is never the pump's.
        ...(input.messageClass === "command" ? {} : { messageState: "accepted" as const }),
      },
      target,
      outcome: { kind: "accepted", id: input.id, body: input.body },
    };
  }
  // workspaces-865n: the Message aggregate's one idempotency rule. A frozen id still has to come from the same sender with the same class.
  const stored = storedIdentityOf(prior);
  if (!stored || !isSameMessage(stored, {
    sender: input.sender, destination: { kind: "seat", seat: input.seat }, body: input.body, messageClass: input.messageClass, frozen: input.freezeBody === true,
  })) {
    return { kind: "unchanged", outcome: { kind: "conflict", id: input.id } };
  }
  return { kind: "unchanged", outcome: { kind: "accepted", id: input.id, body: prior.body } };
}

export interface MessageLedgerStorage {
  readonly hasTable: boolean;
  acceptMessage(id: string, decide: (prior: PriorAcceptedMessage | undefined) => AcceptDecision): AcceptOutcome;
}

/** Minimal outbox custody operations MessageLedger invokes outside the atomic accept transaction. */
export type MessageLedgerOutbox = Pick<
  OutboxCustody,
  | "getById"
  | "claimDelivery"
  | "finalizeClaimed"
  | "releaseDelivery"
  | "returnToPending"
  | "markDelivered"
  | "markIndeterminate"
  | "markFailed"
  | "closeMessageState"
>;

export class MessageLedger {
  private readonly storage: MessageLedgerStorage;
  private readonly outbox: MessageLedgerOutbox;
  private readonly hasTable: boolean;

  constructor(storage: MessageLedgerStorage, outbox: MessageLedgerOutbox) {
    this.storage = storage;
    this.outbox = outbox;
    this.hasTable = storage.hasTable;
  }

  /** Read an admitted row when this ledger has durable storage. */
  recorded(id: string): OutboxEntry | null | undefined { return this.hasTable ? this.outbox.getById(id) : undefined; }

  /** A known no-write ambiguity leaves an admitted node's message open, never a possibly landed write. */
  retainAmbiguous(id: string, result: AttemptResult, ambiguous: boolean): boolean {
    if (!ambiguous || result.reason !== "guard_target_unknown" || result.sent !== false) return false;
    const row = this.recorded(id);
    if (row?.targetNode.kind !== "node" || row.deliveryState !== "pending" || row.ackEvidence) return false;
    this.settle(id, result, { keepOpenOnRefusal: true });
    return true;
  }

  /** Commits the row, or counts one more attempt on it. Throws when the row cannot be written: the caller must not send. */
  accept(input: AcceptInput, target: TargetNode): AcceptOutcome {
    if (!this.hasTable) return { kind: "no_table", id: input.id, body: input.body };
    return this.storage.acceptMessage(input.id, (prior) => decideMessageAcceptance(prior, input, target));
  }

  /** Take the message row before any attempt waits or writes. */
  claim(id: string): DeliveryCustody | null {
    return this.hasTable ? this.outbox.claimDelivery([id]) : null;
  }

  /** Settle only the attempt that holds custody. */
  settleClaimed(custody: DeliveryCustody, result: AttemptResult, opts?: { keepOpenOnRefusal?: boolean | undefined }): void {
    const id = custody.ids[0]!;
    // At base, a sequential reattempt can write again, but a terminal row's
    // recorded outcome does not move. The claim is temporary in that case.
    const prior = custody.previous.find(row => row.id === id);
    if (prior && ["delivered", "indeterminate", "retained", "retired"].includes(prior.state)) {
      this.outbox.releaseDelivery(custody);
      return;
    }
    if (result.outcome === "retained") return;
    if (result.path === "native") { this.outbox.closeMessageState(id); return; }
    if (result.ok) {
      this.outbox.finalizeClaimed(custody, id, "delivered", labelForTmuxSend(result));
      this.outbox.closeMessageState(id);
    } else if (isUnconfirmedHcSend(result) || result.sent === true || result.reason === "submit_failed") {
      this.outbox.finalizeClaimed(custody, id, "indeterminate", labelForTmuxSend(result));
      this.outbox.closeMessageState(id);
    } else if (opts?.keepOpenOnRefusal || custody.nativeFallback) {
      this.outbox.releaseDelivery(custody, true);
    } else {
      this.outbox.finalizeClaimed(custody, id, "failed", labelForTmuxSend(result));
      this.outbox.closeMessageState(id);
    }
  }

  /** The outcome of one attempt. Only a row still open moves, so a retained, native or already settled row is left as it is. */
  settle(id: string, result: AttemptResult, opts?: { keepOpenOnRefusal?: boolean | undefined }): void {
    if (!this.hasTable || result.outcome === "retained") return;
    if (result.path === "native") { this.outbox.closeMessageState(id); return; }
    this.outbox.returnToPending(id);
    if (result.ok) this.outbox.markDelivered(id, labelForTmuxSend(result));
    else if (isUnconfirmedHcSend(result)) this.outbox.markIndeterminate(id, labelForTmuxSend(result));
    else if (opts?.keepOpenOnRefusal) return;
    else this.outbox.markFailed(id, labelForTmuxSend(result));
  }

  /** An attempt that threw: bytes may have left, so the row is neither delivered nor failed. */
  settleThrown(id: string, path: OutboxDeliveryPath): void {
    if (!this.hasTable) return;
    this.outbox.returnToPending(id);
    this.outbox.markIndeterminate(id, { path, evidence: "send_failed", detail: "thrown" });
  }
}
