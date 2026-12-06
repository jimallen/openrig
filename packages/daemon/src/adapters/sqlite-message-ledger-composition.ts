import type Database from "better-sqlite3";
import type { OutboxCustody } from "../domain/outbox-handler.js";
import { MessageLedger, type MessageLedgerStorage } from "../domain/seat-messaging/message-ledger.js";

export function composeMessageLedger(db: Database.Database, outbox: OutboxCustody): MessageLedger {
  // The accept transaction runs OutboxCustody calls inside THIS db's transaction: a custody on another connection would commit
  // outside it (a rolled-back accept would leave the row, or the row would land in the other database only). verify-sec2 F1.
  if (!outbox.sharesConnectionWith(db)) throw new Error("MessageLedger requires an OutboxCustody bound to the SAME database connection as its own db: a split DB breaks the atomic accept");
  const storage: MessageLedgerStorage = {
    hasTable: (db.prepare("PRAGMA table_info(outbox_entries)").all() as Array<{ name?: string }>).some((col) => col.name === "outbox_id"),
    runInTransaction: <T>(fn: () => T): T => db.transaction(fn)(),
  };
  return new MessageLedger(storage, outbox);
}
