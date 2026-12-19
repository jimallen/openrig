import type Database from "better-sqlite3";
import { daemonOutboxIdAuthority, type OutboxCustody } from "../domain/outbox-handler.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";
import {
  MessageLedger,
  type AcceptDecision,
  type AcceptOutcome,
  type MessageLedgerStorage,
  type PriorAcceptedMessage,
} from "../domain/seat-messaging/message-ledger.js";

export function composeMessageLedger(db: Database.Database, outbox: OutboxCustody): MessageLedger {
  // The accept transaction runs OutboxCustody calls inside THIS db's transaction: a custody on another connection would commit
  // outside it (a rolled-back accept would leave the row, or the row would land in the other database only). verify-sec2 F1.
  if (!sqliteConnectionOf(outbox).sharesConnectionWith(db)) throw new Error("MessageLedger requires an OutboxCustody bound to the SAME database connection as its own db: a split DB breaks the atomic accept");
  const storage: MessageLedgerStorage = {
    hasTable: db.prepare<[], { name?: string }>("PRAGMA table_info(outbox_entries)").all().some((col) => col.name === "outbox_id"),
    acceptMessage: (id: string, decide: (prior: PriorAcceptedMessage | undefined) => AcceptDecision): AcceptOutcome =>
      db.transaction((): AcceptOutcome => {
        const decision = decide(outbox.getById(id) ?? undefined);
        if (decision.kind === "record") {
          const entry = decision.entry.outboxId !== undefined
            ? { ...decision.entry, daemonIdAuthority: daemonOutboxIdAuthority(decision.entry.outboxId) }
            : decision.entry;
          outbox.record(entry, decision.target);
        }
        return decision.outcome;
      }).immediate(),
  };
  return new MessageLedger(storage, outbox);
}
