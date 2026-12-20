import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { ComposedRetiredTargetHandler } from "../src/adapters/retired-target-handler.js";
import { SqliteReplacementReturns } from "../src/adapters/sqlite-replacement-returns.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { nodeId } from "../src/domain/node-id.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { parseInstant } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

describe("retired target integration", () => {
  it("settles a retired row when its sender's rig is unknown", () => {
    const db = createDb(); databases.push(db); migrate(db, ALL_MIGRATIONS);
    const store = new MessageStore(db);
    const queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: (seat) => seat.endsWith("@live") });
    queue.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
    const handler = new ComposedRetiredTargetHandler(store, { receiptOf: () => ({ kind: "absent" }) }, new SqliteReplacementReturns(db), queue);
    store.accept({ id: messageId("archived-sender"), seat: "sec@live", sender: "lead@archived", body: "text", messageClass: "content" }, targetNode.node(nodeId("old-node")));
    expect(handler.settle(must(store.headOf("sec@live")), null, { kind: "removed", reason: "replaced" })).toBe("settled");
    expect(store.outcomeOf(messageId("archived-sender"))).not.toBe("open");
    expect(db.prepare("SELECT state, qitem_id FROM replacement_returns").get()).toEqual({ state: "sealed", qitem_id: null });
  });
  it("sweeps past an unroutable sender and seals later cohorts", () => {
    const db = createDb(); databases.push(db); migrate(db, ALL_MIGRATIONS);
    const store = new MessageStore(db);
    const queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: (seat) => seat.endsWith("@live") });
    queue.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
    const handler = new ComposedRetiredTargetHandler(store, { receiptOf: () => ({ kind: "absent" }) }, new SqliteReplacementReturns(db), queue);
    for (const [seat, sender] of [["a@live", "lead@archived"], ["z@live", "lead@live"]] as const) {
      for (const suffix of ["first", "last"]) store.accept({ id: messageId(`${seat}-${suffix}`), seat, sender, body: suffix, messageClass: "content" }, targetNode.node(nodeId(seat)));
      expect(handler.settle(must(store.headOf(seat)), null, { kind: "removed", reason: "replaced" })).toBe("settled");
      expect(store.recordUndeliverable(messageId(`${seat}-last`), "ended", null, parseInstant("2026-12-12T00:00:00.000Z"), "target_replaced")).toBe(true);
    }
    handler.sweep();
    expect(db.prepare("SELECT sender, state, qitem_id FROM replacement_returns ORDER BY sender").all()).toMatchObject([
      { sender: "lead@archived", state: "sealed", qitem_id: null },
      { sender: "lead@live", state: "sealed" },
    ]);
    expect(db.prepare("SELECT count(*) AS n FROM queue_items WHERE destination_session = 'lead@live'").get()).toEqual({ n: 1 });
  });
  it("retains uncertainty after an ambiguous pause and after a crash during an earlier claim", () => {
    const db = createDb(); databases.push(db); migrate(db, ALL_MIGRATIONS);
    const store = new MessageStore(db);
    for (const id of ["paused", "crashed"]) store.accept({ id: messageId(id), seat: `${id}@rig`, sender: "lead@rig", body: "text", messageClass: "content" }, targetNode.node(nodeId("old-node")));
    for (const id of ["paused", "crashed"]) {
      store.recordGateFamily(messageId(id), "hook");
      expect(store.claimAttempts([must(store.headOf(`${id}@rig`))], Date.now())).not.toBeNull();
    }
    store.markPathUncertain(messageId("paused"));
    store.recordHopPause(messageId("paused"), "busy", Date.now());
    expect(store.retiredReceiptQuery(messageId("paused"))).toMatchObject({ attempted: true, writeUncertain: true });
    expect(store.retiredReceiptQuery(messageId("crashed"))).toMatchObject({ attempted: true, writeUncertain: true });
    expect(store.claimAttempts([must(store.headOf("crashed@rig"))], Date.now())).not.toBeNull();
    store.recordSent(messageId("crashed"));
    expect(store.retiredReceiptQuery(messageId("crashed"))).toMatchObject({ attempted: true, writeUncertain: true });
  });
  it("refuses a return aggregate on a different SQLite connection", () => {
    const first = createDb(); const second = createDb(); databases.push(first, second);
    migrate(first, ALL_MIGRATIONS); migrate(second, ALL_MIGRATIONS);
    const queue = composeQueueRepository(first, new EventBus(new SqliteRigEventLog(first)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    const returns = new SqliteReplacementReturns(second);
    expect(() => { queue.attachReplacementReturns(returns); }).toThrow(/same|share/i);
    expect(() => new ComposedRetiredTargetHandler(new MessageStore(first), { receiptOf: () => ({ kind: "unknown", cause: "test" }) }, returns, queue)).toThrow(/shared database/);
  });
  it("records unknown without calling it undelivered and creates one durable return with both texts", () => {
    const db = createDb(); databases.push(db); migrate(db, ALL_MIGRATIONS);
    const store = new MessageStore(db);
    const queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    queue.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
    const handler = new ComposedRetiredTargetHandler(store, { receiptOf: (row) => row.id === "maybe" ? { kind: "unknown", cause: "no proof" } : { kind: "absent" } }, new SqliteReplacementReturns(db), queue);
    for (const [id, body] of [["maybe", "uncertain text"], ["absent", "absent text"]] as const) {
      store.accept({ id: messageId(id), seat: "old@rig", sender: "lead@rig", body, messageClass: "content" }, targetNode.node(nodeId("old-node")));
    }
    for (let i = 0; i < 2; i += 1) {
      const message = store.headOf("old@rig"); expect(message).not.toBeNull();
      expect(handler.settle(must(message), null, { kind: "removed", reason: "replaced" })).toBe("settled");
    }
    expect(store.outcomeOf(messageId("maybe"))).toBe("unverifiable");
    expect(store.outcomeOf(messageId("absent"))).toBe("undeliverable");
    const items = db.prepare("SELECT qitem_id, body FROM queue_items WHERE destination_session = 'lead@rig'").all() as { qitem_id: string; body: string }[];
    expect(items).toHaveLength(1);
    expect(must(items[0]).body).toContain("May have arrived (no evidence either way):\nmaybe:\nuncertain text");
    expect(must(items[0]).body).toContain("Not delivered:\nabsent:\nabsent text");
    expect(db.prepare("SELECT count(*) AS n FROM outbox_entries WHERE audit_pointer = ?").get(must(items[0]).qitem_id)).toEqual({ n: 1 });
    expect(db.prepare("SELECT ack_detail FROM outbox_entries WHERE outbox_id = 'maybe'").get()).toEqual({ ack_detail: must(items[0]).qitem_id });
  });

  it("keeps unknown evidence unknown for a foreign sender", () => {
    const db = createDb(); databases.push(db); migrate(db, ALL_MIGRATIONS);
    const store = new MessageStore(db);
    const queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    store.accept({ id: messageId("foreign"), seat: "old@rig", sender: "lead@other@host", body: "text", messageClass: "content" }, targetNode.node(nodeId("old-node")));
    const handler = new ComposedRetiredTargetHandler(store, { receiptOf: () => ({ kind: "unknown", cause: "no proof" }) }, new SqliteReplacementReturns(db), queue);
    expect(handler.settle(must(store.headOf("old@rig")), null, { kind: "removed", reason: "replaced" })).toBe("settled");
    expect(store.outcomeOf(messageId("foreign"))).toBe("unverifiable");
    expect(db.prepare("SELECT count(*) AS n FROM queue_items").get()).toEqual({ n: 0 });
  });

  it("seals with the last received row and rolls that receipt back if item creation fails", () => {
    const db = createDb(); databases.push(db); migrate(db, ALL_MIGRATIONS);
    const store = new MessageStore(db);
    const queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    queue.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
    const handler = new ComposedRetiredTargetHandler(store, { receiptOf: (row) => row.id === "received"
      ? { kind: "received", family: "hook", record: { id: row.id, nonce: row.nonce, recordedAt: null, recordedAtText: "2026-12-12T00:00:00Z" } }
      : { kind: "absent" } }, new SqliteReplacementReturns(db), queue);
    for (const id of ["absent", "received"]) store.accept({ id: messageId(id), seat: "old@rig", sender: "lead@rig", body: id, messageClass: "content" }, targetNode.node(nodeId("old-node")));
    const fate = { kind: "removed" as const, reason: "replaced" };
    expect(handler.settle(must(store.headOf("old@rig")), null, fate)).toBe("settled");
    expect(db.prepare("SELECT count(*) AS n FROM queue_items").get()).toEqual({ n: 0 });
    db.exec("CREATE TRIGGER reject_return BEFORE INSERT ON queue_items BEGIN SELECT RAISE(ABORT, 'queue unavailable'); END");
    expect(() => handler.settle(must(store.headOf("old@rig")), null, fate)).toThrow("queue unavailable");
    expect(store.outcomeOf(messageId("received"))).toBe("open");
    db.exec("DROP TRIGGER reject_return");
    expect(handler.settle(must(store.headOf("old@rig")), null, fate)).toBe("settled");
    expect(store.outcomeOf(messageId("received"))).toBe("received");
    expect(db.prepare("SELECT count(*) AS n FROM queue_items").get()).toEqual({ n: 1 });
  });

  it("publishes the committed wake event on EventBus when superseding a retired wake intent (workspaces-39r49 L756)", async () => {
    const db = createDb(); databases.push(db); migrate(db, ALL_MIGRATIONS);
    const store = new MessageStore(db);
    const bus = new EventBus(new SqliteRigEventLog(db));
    const published: string[] = [];
    bus.subscribe((ev) => { published.push(ev.type); });
    const queue = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    queue.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
    const item = await queue.create({ nudge: false, sourceSession: "lead@rig@host", destinationSession: "old@rig", body: "task" });
    const wakeId = messageId(`wake-intent-${item.qitemId}`);
    store.accept({ id: wakeId, seat: "old@rig", sender: "lead@rig@host", body: "wake", messageClass: "content", auditPointer: item.qitemId }, targetNode.node(nodeId("old-node")));
    published.length = 0;

    const handler = new ComposedRetiredTargetHandler(store, { receiptOf: () => ({ kind: "absent" }) }, new SqliteReplacementReturns(db), queue);
    expect(handler.settle(must(store.headOf("old@rig")), null, { kind: "removed", reason: "replaced" })).toBe("settled");
    expect(published).toContain("queue.updated");
  });
});
