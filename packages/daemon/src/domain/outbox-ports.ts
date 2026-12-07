// workspaces-pocg.9 U11a-3 / U11 Slice 2: the outbox row's two lifecycles travel as ONE injected bundle, so no domain class builds the
// concrete OutboxHandler / MessageStore from a raw database. SQLite same-connection checks live at the adapter edge (adapters/sqlite-outbox-ports.ts).
import type { OutboxCustody } from "./outbox-handler.js";
import type { SeatMessages } from "./seat-messaging/message-store.js";
import type { SeatDirectory } from "./seat-messaging/pump-ports.js";

export interface OutboxPorts {
  /** The delivery lifecycle (delivery_state, attempts, wake intents): OutboxCustody. */
  readonly outbox: OutboxCustody;
  /** The seat-message lifecycle (message_state, the per-seat queue): SeatMessages. */
  readonly seatMessages: SeatMessages;
  readonly seatDirectory: SeatDirectory;
}
