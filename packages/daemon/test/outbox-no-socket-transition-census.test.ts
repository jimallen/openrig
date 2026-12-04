import { DeliveryAttributionLedger } from "../src/domain/seat-messaging/delivery-attribution.js";
// workspaces-umcb: every NULL -> message-state transition starts a new no-socket interval.
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";

const id = messageId("transition-1");
const seat = "dev@rig";
const input = { id, seat, sender: "lead@rig", body: "held" };
const stale = 12345;

describe("NULL message-state transition census", () => {
  function setup() {
    const db = createDb(); migrate(db, ALL_MIGRATIONS);
    const store = new MessageStore(db, new DeliveryAttributionLedger()); const outbox = new OutboxHandler(db, new DeliveryAttributionLedger());
    store.accept(input, targetNode.noLocalNode());
    db.prepare("UPDATE outbox_entries SET message_state = NULL, message_no_socket_since_ms = ?, delivery_state = 'retained' WHERE outbox_id = ?").run(stale, id);
    const wait = () => (db.prepare("SELECT message_no_socket_since_ms AS wait FROM outbox_entries WHERE outbox_id = ?").get(id) as { wait: number | null }).wait;
    return { db, store, outbox, wait };
  }
  it("record writes a newly inserted message with no inherited interval", () => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const outbox = new OutboxHandler(db, new DeliveryAttributionLedger());
      outbox.record({ outboxId: id, senderSession: input.sender, destinationSession: seat, body: input.body, messageState: "accepted" }, targetNode.noLocalNode());
      expect(db.prepare("SELECT message_state, message_no_socket_since_ms FROM outbox_entries WHERE outbox_id = ?").get(id)).toEqual({ message_state: "accepted", message_no_socket_since_ms: null });
    } finally { db.close(); }
  });
  it("an INSERT of an active message clears an inherited wait", () => {
    const f = setup(); try {
      const columns = (f.db.prepare("PRAGMA table_info(outbox_entries)").all() as Array<{ name: string }>).map((column) => column.name);
      const selected = columns.map((column) => column === "outbox_id" || column === "message_id" ? "'insert-active'" : column === "message_state" ? "'accepted'" : `"${column}"`);
      f.db.exec(`INSERT INTO outbox_entries (${columns.map((column) => `"${column}"`).join(",")}) SELECT ${selected.join(",")} FROM outbox_entries WHERE outbox_id = 'transition-1'`);
      expect(f.db.prepare("SELECT message_no_socket_since_ms AS wait FROM outbox_entries WHERE outbox_id = 'insert-active'").get()).toEqual({ wait: null });
    } finally { f.db.close(); }
  });
  it("an INSERT with NULL message state leaves its wait untouched", () => {
    const f = setup(); try {
      const columns = (f.db.prepare("PRAGMA table_info(outbox_entries)").all() as Array<{ name: string }>).map((column) => column.name);
      const selected = columns.map((column) => column === "outbox_id" || column === "message_id" ? "'insert-null'" : `"${column}"`);
      f.db.exec(`INSERT INTO outbox_entries (${columns.map((column) => `"${column}"`).join(",")}) SELECT ${selected.join(",")} FROM outbox_entries WHERE outbox_id = 'transition-1'`);
      expect(f.db.prepare("SELECT message_no_socket_since_ms AS wait FROM outbox_entries WHERE outbox_id = 'insert-null'").get()).toEqual({ wait: stale });
    } finally { f.db.close(); }
  });
  it("a non-NULL state transition preserves an active interval", () => {
    const f = setup(); try {
      f.db.prepare("UPDATE outbox_entries SET message_state = 'accepted' WHERE outbox_id = ?").run(id);
      f.db.prepare("UPDATE outbox_entries SET message_no_socket_since_ms = ?, message_state = 'attempting' WHERE outbox_id = ?").run(stale, id);
      expect(f.wait()).toBe(stale);
    } finally { f.db.close(); }
  });
  it("accept of a retained legacy row clears its old interval", () => {
    const f = setup(); try {
      f.store.accept(input, targetNode.noLocalNode());
      expect(f.wait()).toBeNull();
    } finally { f.db.close(); }
  });
  it("beginAttempt clears an old interval as it adopts a legacy row", () => {
    const f = setup(); try {
      f.outbox.beginAttempt(id);
      expect(f.wait()).toBeNull();
    } finally { f.db.close(); }
  });
  it("reopening a delivered legacy row clears its old interval", () => {
    const f = setup(); try {
      f.db.prepare("UPDATE outbox_entries SET delivery_state = 'delivered', native_nonce = ? WHERE outbox_id = ?").run("nonce", id);
      expect(f.store.reopenCleared(id, "nonce")).toBe(true);
      expect(f.wait()).toBeNull();
    } finally { f.db.close(); }
  });
  it("the database guard covers a new NULL-to-state writer without any adapter-specific reset", () => {
    const f = setup(); try {
      const trigger = f.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'outbox_no_socket_new_message'").get();
      expect(trigger).toBeDefined();
      f.db.prepare("UPDATE outbox_entries SET message_state = 'accepted' WHERE outbox_id = ?").run(id);
      expect(f.wait()).toBeNull();
    } finally { f.db.close(); }
  });
});
