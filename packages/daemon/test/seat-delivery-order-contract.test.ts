// workspaces-pocg.40 (F614): domain delivery-order comparator and SQLite contract test.
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { SqliteQueuedMessages } from "../src/adapters/sqlite-queued-messages.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
import { messageId, type SeatMessageLane, type SeatMessageUrgency } from "../src/domain/seat-messaging/ports.js";
import {
  compareDeliveryOrder,
  DEFAULT_DELIVERY_LANE,
  DELIVERY_PRIORITY_RANK,
  deliveryHeadOf,
  deliveryOrderKey,
  deliveryPriorityRankOf,
  sortByDeliveryOrder,
  type DeliveryOrderSubject,
} from "../src/domain/seat-messaging/delivery-order.js";
import { must } from "./helpers/must.js";

describe("domain delivery-order comparator (Invariant 5, F614)", () => {
  it("orders strictly by lane (0 < 1 < 2 = null), then attempted < urgent < routine, then ascending sequence", () => {
    const items: (DeliveryOrderSubject & { readonly id: string })[] = [
      { id: "lane2-routine-1", lane: 2, attempts: 0, urgency: "routine", sequence: 1 },
      { id: "laneNull-routine-2", lane: null, attempts: 0, urgency: "routine", sequence: 2 },
      { id: "lane2-urgent-3", lane: 2, attempts: 0, urgency: "urgent", sequence: 3 },
      { id: "lane2-attempted-routine-4", lane: 2, attempts: 1, urgency: "routine", sequence: 4 },
      { id: "lane2-attempted-urgent-5", lane: 2, attempts: 2, urgency: "urgent", sequence: 5 },
      { id: "lane1-routine-6", lane: 1, attempts: 0, urgency: "routine", sequence: 6 },
      { id: "lane1-urgent-7", lane: 1, attempts: 0, urgency: "urgent", sequence: 7 },
      { id: "lane0-routine-8", lane: 0, attempts: 0, urgency: "routine", sequence: 8 },
      { id: "lane2-urgent-9", lane: 2, attempts: 0, urgency: "urgent", sequence: 9 },
    ];

    expect(DEFAULT_DELIVERY_LANE).toBe(2);
    expect(DELIVERY_PRIORITY_RANK).toEqual({ attempted: 0, urgent: 1, routine: 2 });
    expect(deliveryPriorityRankOf({ attempts: 1, urgency: "routine" })).toBe(0);
    expect(deliveryPriorityRankOf({ attempts: 0, urgency: "urgent" })).toBe(1);
    expect(deliveryPriorityRankOf({ attempts: 0, urgency: "routine" })).toBe(2);
    expect(deliveryOrderKey(must(items[1]))).toEqual({ lane: 2, priority: 2, sequence: 2 });

    const sorted = sortByDeliveryOrder(items);
    expect(sorted.map((item) => item.id)).toEqual([
      "lane0-routine-8",
      "lane1-urgent-7",
      "lane1-routine-6",
      "lane2-attempted-routine-4",
      "lane2-attempted-urgent-5",
      "lane2-urgent-3",
      "lane2-urgent-9",
      "lane2-routine-1",
      "laneNull-routine-2",
    ]);
    expect(deliveryHeadOf(items)?.id).toBe("lane0-routine-8");
    expect(deliveryHeadOf([])).toBeNull();
  });

  it("is antisymmetric and transitive on mixed pairs", () => {
    const a: DeliveryOrderSubject = { lane: 2, attempts: 1, urgency: "routine", sequence: 10 };
    const b: DeliveryOrderSubject = { lane: 2, attempts: 0, urgency: "urgent", sequence: 2 };
    const c: DeliveryOrderSubject = { lane: 2, attempts: 0, urgency: "routine", sequence: 1 };
    expect(compareDeliveryOrder(a, b)).toBeLessThan(0);
    expect(compareDeliveryOrder(b, a)).toBeGreaterThan(0);
    expect(compareDeliveryOrder(b, c)).toBeLessThan(0);
    expect(compareDeliveryOrder(a, c)).toBeLessThan(0);
    expect(compareDeliveryOrder(a, a)).toBe(0);
  });
});

describe("SQLite DELIVERY_ORDER contract matches domain comparator (F614)", () => {
  let db: Database.Database;
  let store: MessageStore;
  let queued: SqliteQueuedMessages;
  const seat = "worker@test";

  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db, ALL_MIGRATIONS);
    db.exec(`INSERT INTO rigs(id,name) VALUES ('rig','test');
      INSERT INTO nodes(id,rig_id,logical_id) VALUES ('a','rig','worker'), ('b','rig','lead');
      INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('ba','a','worker@test','%1');
      INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('ga','a',1,'g1','fresh');
      INSERT INTO sessions(id,node_id,session_name,status) VALUES ('sa','a','worker@test','running'), ('sb','b','lead@test','running');`);
    store = new MessageStore(db);
    queued = new SqliteQueuedMessages(db);
  });

  afterEach(() => {
    db.close();
  });

  it("MessageStore.headOf and SqliteQueuedMessages.openRowsFor match compareDeliveryOrder on mixed lane/urgency/attempt/rowid rows", () => {
    const target = targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), seat);

    const specs: { id: string; lane: SeatMessageLane | null; urgency: SeatMessageUrgency; attempts: number }[] = [
      { id: "m-l2-r-a0-first", lane: 2, urgency: "routine", attempts: 0 },
      { id: "m-null-r-a0", lane: null, urgency: "routine", attempts: 0 },
      { id: "m-l2-u-a0-first", lane: 2, urgency: "urgent", attempts: 0 },
      { id: "m-l2-r-a1", lane: 2, urgency: "routine", attempts: 1 },
      { id: "m-l2-u-a2", lane: 2, urgency: "urgent", attempts: 2 },
      { id: "m-l1-r-a0", lane: 1, urgency: "routine", attempts: 0 },
      { id: "m-l1-u-a0", lane: 1, urgency: "urgent", attempts: 0 },
      { id: "m-l1-r-a1", lane: 1, urgency: "routine", attempts: 1 },
      { id: "m-l0-r-a0", lane: 0, urgency: "routine", attempts: 0 },
      { id: "m-l0-u-a0", lane: 0, urgency: "urgent", attempts: 0 },
      { id: "m-l2-u-a0-second", lane: 2, urgency: "urgent", attempts: 0 },
      { id: "m-l2-r-a0-second", lane: 2, urgency: "routine", attempts: 0 },
    ];

    for (const spec of specs) {
      store.accept(
        {
          id: messageId(spec.id),
          seat,
          sender: "lead@test",
          body: `body-${spec.id}`,
          messageClass: "content",
          lane: spec.lane ?? 2,
          urgency: spec.urgency,
        },
        target,
      );
      if (spec.lane === null) {
        db.prepare("UPDATE outbox_entries SET lane = NULL WHERE outbox_id = ?").run(spec.id);
      }
      if (spec.attempts > 0) {
        db.prepare("UPDATE outbox_entries SET attempts = ?, message_state = 'attempting' WHERE outbox_id = ?").run(spec.attempts, spec.id);
      }
    }

    const dbRows = db
      .prepare<[string], { outbox_id: string; lane: number | null; urgency: string; attempts: number; rowid: number }>(
        "SELECT outbox_id, lane, urgency, attempts, rowid FROM outbox_entries WHERE destination_session = ?",
      )
      .all(seat)
      .map((row) => ({
        id: row.outbox_id,
        lane: row.lane as SeatMessageLane | null,
        urgency: row.urgency as SeatMessageUrgency,
        attempts: row.attempts,
        sequence: row.rowid,
      }));

    const expectedOrder = sortByDeliveryOrder(dbRows).map((r) => r.id);

    // 1. SqliteQueuedMessages lists every open row in exact domain comparator order.
    const listed = queued.openRowsFor(seat, 100);
    expect(listed.total).toBe(specs.length);
    expect(listed.rows.map((r) => r.id)).toEqual(expectedOrder);

    // 2. Draining MessageStore.headOf step by step matches deliveryHeadOf(remaining) at every step.
    const remaining = [...dbRows];
    const observedHeads: string[] = [];
    while (remaining.length > 0) {
      const domainHead = deliveryHeadOf(remaining);
      const sqlHead = store.headOf(seat);
      expect(sqlHead).not.toBeNull();
      expect(must(sqlHead).id).toBe(must(domainHead).id);
      observedHeads.push(must(sqlHead).id);

      db.prepare("UPDATE outbox_entries SET message_state = 'received', delivery_state = 'delivered' WHERE outbox_id = ?").run(must(sqlHead).id);
      const idx = remaining.findIndex((r) => r.id === must(sqlHead).id);
      remaining.splice(idx, 1);
    }

    expect(observedHeads).toEqual(expectedOrder);
    expect(store.headOf(seat)).toBeNull();
  });
});
