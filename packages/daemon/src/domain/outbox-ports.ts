// workspaces-pocg.9 U11a-3 (build-arch O1, CoS 06:51Z): the outbox row's two lifecycles travel as ONE injected bundle, so no domain class builds the
// concrete OutboxHandler / MessageStore from a raw database (the two classes move to adapters/, and a domain -> adapter import is the edge Jim's ratchet forbids).
// The chain: startup.ts -> RestoreOrchestrator -> StartupOrchestrator -> SessionTransport. The bundle is REQUIRED on each: an optional one with a
// default that built the adapter inside the domain would be that import again.
import type { OutboxCustody } from "./outbox-handler.js";
import type { SeatMessages } from "./seat-messaging/message-store.js";
import type { SeatDirectory } from "./seat-messaging/pump-ports.js";
import type { MessageLedger } from "./seat-messaging/message-ledger.js";

export interface OutboxPorts {
  /** The delivery lifecycle (delivery_state, attempts, wake intents): OutboxCustody. */
  readonly outbox: OutboxCustody;
  /** The seat-message lifecycle (message_state, the per-seat queue): SeatMessages. */
  readonly seatMessages: SeatMessages;
  readonly seatDirectory: SeatDirectory;
  /** A fresh ledger for each send; construction checks the store at that moment. */
  messageLedger(): MessageLedger;
}

/** A class that runs the bundle's calls inside its OWN database's transaction must refuse a bundle on another connection (the guard U11a-1 put on
 *  MessageLedger and ClaudeNativeInbox, here for the three orchestrators): "startup passes the same db" is never a guard. TRANSITIONAL with
 *  sharesConnectionWith itself (deleted with the guards at U12d). */
export function assertOutboxPortsShare(db: object, ports: OutboxPorts, owner: string): void {
  if (!ports.outbox.sharesConnectionWith(db) || !ports.seatMessages.sharesConnectionWith(db)) {
    throw new Error(`${owner} requires outboxPorts bound to the SAME database connection as its own db: a split DB breaks the atomic outbox writes`);
  }
}
