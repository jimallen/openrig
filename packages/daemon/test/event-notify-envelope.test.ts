import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import type { PersistedEvent, RigEvent } from "../src/domain/rig-event-types.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { appendEventInTransaction, SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { must } from "./helpers/must.js";

describe("EventBus committed-before-heard, watermark drain, and poison isolation invariants", () => {
  let db: Database.Database;
  let bus: EventBus;

  beforeEach(() => {
    db = createFullTestDb();
    bus = new EventBus(new SqliteRigEventLog(db));
  });

  afterEach(() => db.close());

  function appendViewChanged(label: string): PersistedEvent {
    return appendEventInTransaction(db, {
      type: "view.changed",
      viewName: label,
      cause: "w2b-test",
    });
  }

  function triggerDrain(seq: number): void {
    bus.notifySubscribers({
      type: "view.changed",
      viewName: "drain-trigger",
      cause: "drain-trigger",
      seq,
      createdAt: "",
    });
  }

  it("defers delivery while the SQLite transaction is open, then delivers after commit in seq order", () => {
    const received: PersistedEvent[] = [];
    bus.subscribe((event) => {
      expect(db.inTransaction).toBe(false);
      received.push(event);
    });

    const committed = db.transaction(() => {
      const first = appendViewChanged("first");
      expect(received).toEqual([]);
      const second = appendViewChanged("second");
      expect(received).toEqual([]);
      return [first, second];
    })();
    for (const token of committed) bus.notifySubscribers(token);

    expect(received.map((event) => event.seq)).toEqual([
      must(received[0]).seq,
      must(received[1]).seq,
    ]);
    expect(must(received[0]).seq).toBeLessThan(must(received[1]).seq);
    expect(received.map((event) => event.type)).toEqual(["view.changed", "view.changed"]);
  });

  it("INVARIANT (committed-before-heard & atomic rollback with 0 notifications) for QueueRepository.updateWithinTransaction", async () => {
    const queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const item = await queueRepo.create({
      sourceSession: "source@w2b-rig",
      destinationSession: "owner@w2b-rig",
      body: "committed-before-heard rollback pin",
      nudge: false,
    });
    const seen: { type: string; inTransaction: boolean; visible: number }[] = [];
    bus.subscribe((event) => {
      const found = db.prepare<[number], { n: number }>("SELECT COUNT(*) AS n FROM events WHERE seq = ?").get(event.seq);
      seen.push({ type: event.type, inTransaction: db.inTransaction, visible: found?.n ?? 0 });
    });

    expect(() =>
      db.transaction(() => {
        const res = queueRepo.updateWithinTransaction({
          qitemId: item.qitemId,
          actorSession: "owner@w2b-rig",
          state: "in-progress",
          transitionNote: "rolled-back outer transaction",
        });
        bus.notifySubscribers(res.persistedEvent);
        throw new Error("forced-rollback");
      })(),
    ).toThrow("forced-rollback");
    await Promise.resolve();
    expect(seen).toEqual([]);
    expect(queueRepo.getById(item.qitemId)?.state).toBe("pending");

    const committed = db.transaction(() =>
      queueRepo.updateWithinTransaction({
        qitemId: item.qitemId,
        actorSession: "owner@w2b-rig",
        state: "in-progress",
        transitionNote: "committed outer transaction",
      }),
    )();
    bus.notifySubscribers(committed.persistedEvent);
    expect(seen).toEqual([{ type: "queue.updated", inTransaction: false, visible: 1 }]);
  });

  it("records malformed rows durably, advances the watermark, and reports unparseable", () => {
    const received: PersistedEvent[] = [];
    bus.subscribe((event) => received.push(event));
    const malformedSeq = Number(
      db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, ?, ?)")
        .run(null, null, "malformed.fixture", "{not-json")
        .lastInsertRowid,
    );
    triggerDrain(malformedSeq);

    const status = bus.getNotifyDrainStatus();
    expect(status.state).toBe("unparseable");
    expect(status.watermark).toBeGreaterThanOrEqual(malformedSeq);
    expect(status.lastPoison).toMatchObject({ seq: malformedSeq });
    expect(status.lastPoison?.payloadSha).toMatch(/^[a-f0-9]{64}$/);
    expect(status.lastPoison?.error).toBe("invalid event payload JSON");
    expect(received.map((event) => event.type)).not.toContain("malformed.fixture");
    expect(received.filter((event) => event.type === "event.delivery_poisoned")).toHaveLength(1);

    const poison = db.prepare<[], { payload: string }>("SELECT payload FROM events WHERE type = 'event.delivery_poisoned'").get();
    expect(poison).toBeDefined();
    expect(JSON.parse(must(poison).payload)).toMatchObject({
      type: "event.delivery_poisoned",
      poisonedSeq: malformedSeq,
      payloadSha: status.lastPoison?.payloadSha,
    });
  });

  it.each([
    ["null", "null"],
    ["array", "[]"],
    ["missing type", "{}"],
    ["non-string type", '{"type":17}'],
  ])("treats parseable-but-malformed %s payload as the unparseable third state", (_label, payload) => {
    const received: PersistedEvent[] = [];
    bus.subscribe((event) => received.push(event));

    const malformedSeq = Number(
      db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, ?, ?)")
        .run(null, null, "malformed.fixture", payload)
        .lastInsertRowid,
    );
    triggerDrain(malformedSeq);

    expect(bus.getNotifyDrainStatus()).toMatchObject({
      state: "unparseable",
      lastPoison: { error: "invalid event payload shape" },
    });
    expect(received.filter((event) => event.type === "event.delivery_poisoned")).toHaveLength(1);
    expect(received.some((event) => (event as { type?: unknown }).type === 17)).toBe(false);
  });

  it("starts at MAX(seq) so legacy malformed rows remain replay-only", () => {
    db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, ?, ?)")
      .run(null, null, "legacy.malformed", "{not-json");
    const freshBus = new EventBus(new SqliteRigEventLog(db));
    const received: PersistedEvent[] = [];
    freshBus.subscribe((event) => received.push(event));

    const committed = db.transaction(() =>
      appendEventInTransaction(db, {
        type: "view.changed",
        viewName: "fresh",
        cause: "post-boot",
      }),
    )();
    freshBus.notifySubscribers(committed);

    expect(freshBus.getNotifyDrainStatus().state).toBe("healthy");
    expect(received.map((event) => event.type)).toEqual(["view.changed"]);
  });

  it("delivers the row-derived value so live and replay payloads are identical", () => {
    const received: PersistedEvent[] = [];
    bus.subscribe((event) => received.push(event));

    const withTransient: RigEvent & { transient?: undefined } = {
      type: "view.changed",
      viewName: "parity",
      cause: "row-derived",
      transient: undefined,
    };
    const committed = db.transaction(() => appendEventInTransaction(db, withTransient))();
    bus.notifySubscribers(committed);

    expect(received).toEqual(bus.replayAll(0));
    expect(received[0]).not.toHaveProperty("transient");
  });

  it("delivers an orphan row normally without consulting live topology", () => {
    const received: PersistedEvent[] = [];
    bus.subscribe((event) => received.push(event));

    const committed = db.transaction(() =>
      appendEventInTransaction(db, {
        type: "rig.deleted",
        rigId: mintRigId("rig-that-does-not-exist"),
      }),
    )();
    bus.notifySubscribers(committed);

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ type: "rig.deleted", rigId: "rig-that-does-not-exist" });
  });
});
