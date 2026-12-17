import { expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { gateRecordAt } from "./helpers/gate-record.js";
import { must } from "./helpers/must.js";

it.each(["attempts", "message_parts", "message_parts_done"] as const)("refuses an invalid stored message %s", (column) => {
  const db = createDb();
  try {
    migrate(db, ALL_MIGRATIONS);
    const store = new MessageStore(db);
    store.accept({ messageClass: "content", id: messageId("numeric-test"), seat: "dev@rig", sender: "lead@rig", body: "test" }, targetNode.noLocalNode());
    db.prepare(`UPDATE outbox_entries SET ${column} = ? WHERE outbox_id = 'numeric-test'`).run(Buffer.from([1]));
    expect(() => store.headOf("dev@rig")).toThrow("stored_numeric_unavailable");
  } finally { db.close(); }
});

it.each([Buffer.from([1]), 9007199254740991n])("does not claim or increment an invalid or overflowing outbox attempt", (bad) => {
  const db = createDb();
  try {
    migrate(db, ALL_MIGRATIONS);
    const outbox = new OutboxHandler(db);
    outbox.record({ messageClass: "content", outboxId: "numeric-test", senderSession: "lead@rig", destinationSession: "dev@rig", body: "test" }, targetNode.noLocalNode());
    db.prepare("UPDATE outbox_entries SET attempts = ? WHERE outbox_id = 'numeric-test'").run(bad);
    expect(() => outbox.claimDelivery(["numeric-test"])).toThrow("stored_numeric_unavailable");
    expect(() => { outbox.countAttempt("numeric-test"); }).toThrow("stored_numeric_unavailable");
    expect(db.prepare("SELECT delivery_state FROM outbox_entries WHERE outbox_id = 'numeric-test'").get()).toEqual({ delivery_state: "pending" });
  } finally { db.close(); }
});

it("refuses damaged part count and socket timestamps at their direct readers", () => {
  const db = createDb();
  try {
    migrate(db, ALL_MIGRATIONS);
    const store = new MessageStore(db);
    const id = messageId("numeric-test");
    store.accept({ messageClass: "content", id, seat: "dev@rig", sender: "lead@rig", body: "test" }, targetNode.noLocalNode());
    db.prepare("UPDATE outbox_entries SET message_parts = ?, message_socket_written_ms = ?, message_no_socket_since_ms = ? WHERE outbox_id = ?")
      .run(Buffer.from([1]), Buffer.from([1]), Buffer.from([1]), id);
    expect(() => store.partsOf(id)).toThrow("stored_numeric_unavailable");
    expect(() => store.lastSocketWriteMs(id)).toThrow("stored_numeric_unavailable");
    expect(() => store.startNoSocketWait(id, 1)).toThrow("stored_numeric_unavailable");
  } finally { db.close(); }
});

it("does not increment a maximum-safe pump attempt count", () => {
  const db = createDb();
  try {
    migrate(db, ALL_MIGRATIONS);
    const store = new MessageStore(db);
    const id = messageId("numeric-test");
    store.accept({ messageClass: "content", id, seat: "dev@rig", sender: "lead@rig", body: "test" }, targetNode.noLocalNode());
    db.prepare("UPDATE outbox_entries SET attempts = ? WHERE outbox_id = ?").run(9007199254740991n, id);
    const head = store.headOf("dev@rig");
    expect(head).not.toBeNull();
    expect(() => store.claimAttempts([must(head)], 1)).toThrow("stored_numeric_unavailable");
    expect(db.prepare("SELECT attempts FROM outbox_entries WHERE outbox_id = ?").get(id)).toEqual({ attempts: Number.MAX_SAFE_INTEGER });
  } finally { db.close(); }
});

it.each(["attempts", "message_parts"] as const)("refuses a corrupt %s in retired receipt lookup", (column) => {
  const db = createDb();
  try {
    migrate(db, ALL_MIGRATIONS);
    const store = new MessageStore(db);
    const id = messageId("numeric-test");
    store.accept({ messageClass: "content", id, seat: "dev@rig", sender: "lead@rig", body: "test" }, targetNode.noLocalNode());
    db.prepare(`UPDATE outbox_entries SET ${column} = ? WHERE outbox_id = ?`).run(Buffer.from([1]), id);
    expect(() => store.retiredReceiptQuery(id)).toThrow("stored_numeric_unavailable");
  } finally { db.close(); }
});

it.each(["attempts", "message_parts", "message_parts_done"] as const)("does not settle a receipt with corrupt %s", (column) => {
  const db = createDb();
  try {
    migrate(db, ALL_MIGRATIONS);
    const store = new MessageStore(db);
    const id = messageId("numeric-test");
    store.accept({ messageClass: "content", id, seat: "dev@rig", sender: "lead@rig", body: "test" }, targetNode.noLocalNode());
    db.prepare(`UPDATE outbox_entries SET ${column} = ? WHERE outbox_id = ?`).run(Buffer.from([1]), id);
    expect(() => store.recordReceived(gateRecordAt(id, "2026-01-01T00:00:00.000Z"), 1)).toThrow("stored_numeric_unavailable");
    expect(db.prepare("SELECT delivery_state FROM outbox_entries WHERE outbox_id = ?").get(id)).toEqual({ delivery_state: "pending" });
  } finally { db.close(); }
});
