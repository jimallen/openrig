import { expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { OutboxHandler, MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { instantOf } from "../src/domain/time-values.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { must } from "./helpers/must.js";

// 58ol's portable grouped-rollback capture, after removal of its unreachable direct-proof seeding API.
// A pump-owned row cannot take direct custody; the aborted group remains atomic and its delivered path stays unknown.
it("an aborted grouped claim leaves its first pump row unchanged and cannot seed direct proof", () => {
  const db = createDb(); migrate(db, ALL_MIGRATIONS);
  try {
    const store = new MessageStore(db), outbox = new OutboxHandler(db), first = messageId("first"), second = messageId("second");
    for (const [outboxId, body] of [[first, "one"], [second, "two"]] as const) outbox.record({ messageClass: "content", outboxId, senderSession: "sender@rig", destinationSession: "seat@rig", body }, targetNode.noLocalNode());
    store.adoptClaimed([first, second]);
    expect(db.prepare("SELECT delivery_state, message_state, message_pump_owned FROM outbox_entries WHERE outbox_id = ?").get(first))
      .toEqual({ delivery_state: "pending", message_state: "accepted", message_pump_owned: 1 });
    expect(outbox.claimDelivery([first])).toBeNull();
    const head = store.headOf("seat@rig"); expect(head).not.toBeNull(); const group = store.groupOf(must(head)); expect(group).toHaveLength(2);
    expect(store.cancel(second, "test cancellation", instantOf(new Date()))).toBe(true);
    expect(store.claimAttempts(group, Date.now() + 1000)).toBeNull();
    expect(outbox.getById(first)?.attempts).toBe(0);
    expect(outbox.markDelivered(first, { path: "tmux", evidence: "render_verified" }).deliveryPath).toBeNull();
  } finally { db.close(); }
});

it("a real direct claim on a non-pump row retains its delivered path", () => {
  const db = createDb(); migrate(db, ALL_MIGRATIONS);
  try {
    const outbox = new OutboxHandler(db), id = messageId("direct-control");
    outbox.record({ messageClass: "content", outboxId: id, senderSession: "sender@rig", destinationSession: "seat@rig", body: "body" }, targetNode.noLocalNode());
    const custody = outbox.claimDelivery([id]);
    expect(custody).not.toBeNull();
    expect(outbox.finalizeClaimed(must(custody), id, "delivered", { path: "tmux", evidence: "render_verified" }).deliveryPath).toBe("tmux");
  } finally { db.close(); }
});

it("an outer rollback leaves the pump-owned row and its delivered path unchanged", () => {
  const db = createDb(); migrate(db, ALL_MIGRATIONS);
  try {
    const store = new MessageStore(db), outbox = new OutboxHandler(db), id = messageId("outer");
    outbox.record({ messageClass: "content", outboxId: id, senderSession: "sender@rig", destinationSession: "seat@rig", body: "body" }, targetNode.noLocalNode()); store.adoptClaimed([id]);
    const head = must(store.headOf("seat@rig"));
    expect(() => db.transaction(() => { expect(store.claimAttempts([head], Date.now() + 1000)).not.toBeNull(); throw new Error("rollback outer"); })()).toThrow("rollback outer");
    expect(outbox.getById(id)?.attempts).toBe(0);
    expect(outbox.markDelivered(id, { path: "tmux", evidence: "render_verified" }).deliveryPath).toBeNull();
  } finally { db.close(); }
});

it("a returned group claim cannot produce direct-delivery proof", () => {
  const db = createDb(); migrate(db, ALL_MIGRATIONS);
  try {
    const store = new MessageStore(db), outbox = new OutboxHandler(db), id = messageId("committed");
    outbox.record({ messageClass: "content", outboxId: id, senderSession: "sender@rig", destinationSession: "seat@rig", body: "body" }, targetNode.noLocalNode()); store.adoptClaimed([id]);
    expect(store.claimAttempts([must(store.headOf("seat@rig"))], Date.now() + 1000)).not.toBeNull(); store.releaseClaim(id);
    expect(outbox.claimDelivery([id])).toBeNull();
    expect(outbox.markDelivered(id, { path: "tmux", evidence: "render_verified" }).deliveryPath).toBeNull();
  } finally { db.close(); }
});
