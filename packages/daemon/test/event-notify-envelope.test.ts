import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import type { PersistedEvent } from "../src/domain/types.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";

describe("W2b exact-set notify envelope", () => {
  let db: Database.Database;
  let bus: EventBus;

  beforeEach(() => {
    db = createFullTestDb();
    bus = new EventBus(new SqliteRigEventLog(db));
  });

  afterEach(() => db.close());

  function persisted(label: string) {
    return bus.persistWithinTransaction({
      type: "view.changed",
      viewName: label,
      cause: "w2b-test",
    });
  }

  it("registers inertly while the transaction is open, then delivers after commit in seq order", () => {
    const received: PersistedEvent[] = [];
    bus.subscribe((event) => {
      expect(db.inTransaction).toBe(false);
      received.push(event);
    });

    bus.withNotifyEnvelope((register) => {
      const first = persisted("first");
      register(first);
      expect(received).toEqual([]);
      const second = persisted("second");
      register(second);
      expect(received).toEqual([]);
    });

    expect(received.map((event) => event.seq)).toEqual([
      received[0]!.seq,
      received[1]!.seq,
    ]);
    expect(received[0]!.seq).toBeLessThan(received[1]!.seq);
    expect(received.map((event) => event.type)).toEqual(["view.changed", "view.changed"]);
  });

  it.each([
    [
      "overwritten result",
      () => {
        void persisted("overwritten-a");
        const token = persisted("overwritten-b");
        return [token];
      },
    ],
    [
      "switch-gated collection",
      () => {
        const token = persisted("switch");
        const registered: ReturnType<typeof persisted>[] = [];
        const branch: string = "other";
        switch (branch) {
          case "register":
            registered.push(token);
            break;
        }
        return registered;
      },
    ],
    [
      "loop continue bypass",
      () => {
        const registered: ReturnType<typeof persisted>[] = [];
        for (const label of ["skip", "keep"]) {
          const token = persisted(label);
          if (label === "skip") continue;
          registered.push(token);
        }
        return registered;
      },
    ],
    [
      "wider initializer transform",
      () => {
        const registered = [persisted("initializer-a"), persisted("initializer-b")]
          .filter((token) => token.type === "view.changed")
          .slice(1);
        return registered;
      },
    ],
  ])("rejects the %s discriminator by effect", (_name, build) => {
    expect(() =>
      bus.withNotifyEnvelope((register) => {
        for (const token of build()) register(token);
      }),
    ).toThrow(/notify envelope.*persisted.*registered/i);

    expect(db.prepare("SELECT COUNT(*) AS count FROM events").get()).toEqual({ count: 0 });
  });

  it("compares exact token identity, not cardinality", () => {
    expect(() =>
      bus.withNotifyEnvelope((register) => {
        const dropped = persisted("dropped");
        const duplicated = persisted("duplicated");
        void dropped;
        register(duplicated);
        register(duplicated);
      }),
    ).toThrow(/notify envelope.*persisted.*registered/i);

    expect(db.prepare("SELECT COUNT(*) AS count FROM events").get()).toEqual({ count: 0 });
  });

  it("preserves the current miss as a rollback-producing validation failure (and pins QueueRepository committed-before-heard & rollback)", async () => {
    // EventBus.withNotifyEnvelope unit invariant (kept until S31 retires the transitional API):
    db.exec("CREATE TEMP TABLE envelope_miss_probe (label TEXT NOT NULL)");
    expect(() =>
      bus.withNotifyEnvelope(() => {
        db.prepare("INSERT INTO envelope_miss_probe (label) VALUES (?)").run("rolled-back");
        persisted("intentionally-omitted-registration");
      }),
    ).toThrow(/notify envelope.*persisted.*registered/i);
    expect(db.prepare<[], { n: number }>("SELECT COUNT(*) AS n FROM envelope_miss_probe").get()?.n).toBe(0);

    // S30 replacement INVARIANT (committed-before-heard & atomic rollback with 0 notifications) for QueueRepository.updateWithinTransaction:
    const queueRepo = composeQueueRepository(db, bus);
    const item = await queueRepo.create({
      sourceSession: "source@w2b-rig",
      destinationSession: "owner@w2b-rig",
      body: "committed-before-heard rollback pin",
      nudge: false,
    });
    const seen: Array<{ type: string; inTransaction: boolean; visible: number }> = [];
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

  it("accepts a canonical registration loop and a zero-event transaction", () => {
    expect(() => bus.withNotifyEnvelope(() => undefined)).not.toThrow();

    const received: PersistedEvent[] = [];
    bus.subscribe((event) => received.push(event));
    bus.withNotifyEnvelope((register) => {
      const tokens = [persisted("a"), persisted("b")];
      for (const token of tokens) register(token);
    });

    expect(received.map((event) => (event as { viewName?: string }).viewName)).toEqual(["a", "b"]);
  });

  it("fails a validation that examined zero envelope transactions", () => {
    expect(() => bus.assertNotifyEnvelopeExercised()).toThrow(/zero notify envelope transactions/i);
    bus.withNotifyEnvelope(() => undefined);
    expect(() => bus.assertNotifyEnvelopeExercised()).not.toThrow();
  });

  it("records malformed rows durably, advances the watermark, and reports unparseable", () => {
    const received: PersistedEvent[] = [];
    bus.subscribe((event) => received.push(event));
    let malformedSeq = 0;

    bus.withNotifyEnvelope(() => {
      malformedSeq = Number(
        db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, ?, ?)")
          .run(null, null, "malformed.fixture", "{not-json")
          .lastInsertRowid,
      );
    });

    const status = bus.getNotifyDrainStatus();
    expect(status.state).toBe("unparseable");
    expect(status.watermark).toBeGreaterThanOrEqual(malformedSeq);
    expect(status.lastPoison).toMatchObject({ seq: malformedSeq });
    expect(status.lastPoison?.payloadSha).toMatch(/^[a-f0-9]{64}$/);
    expect(status.lastPoison?.error).toBe("invalid event payload JSON");
    expect(received.some((event) => String(event.type) === "malformed.fixture")).toBe(false);
    expect(received.filter((event) => event.type === "event.delivery_poisoned")).toHaveLength(1);

    const poison = db.prepare("SELECT payload FROM events WHERE type = 'event.delivery_poisoned'").get() as {
      payload: string;
    };
    expect(JSON.parse(poison.payload)).toMatchObject({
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

    bus.withNotifyEnvelope(() => {
      db.prepare("INSERT INTO events (rig_id, node_id, type, payload) VALUES (?, ?, ?, ?)")
        .run(null, null, "malformed.fixture", payload);
    });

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

    freshBus.withNotifyEnvelope((register) => {
      register(freshBus.persistWithinTransaction({
        type: "view.changed",
        viewName: "fresh",
        cause: "post-boot",
      }));
    });

    expect(freshBus.getNotifyDrainStatus().state).toBe("healthy");
    expect(received.map((event) => event.type)).toEqual(["view.changed"]);
  });

  it("delivers the row-derived value so live and replay payloads are identical", () => {
    const received: PersistedEvent[] = [];
    bus.subscribe((event) => received.push(event));

    bus.withNotifyEnvelope((register) => {
      register(bus.persistWithinTransaction({
        type: "view.changed",
        viewName: "parity",
        cause: "row-derived",
        transient: undefined,
      } as Parameters<EventBus["persistWithinTransaction"]>[0]));
    });

    expect(received).toEqual(bus.replayAll(0));
    expect(received[0]).not.toHaveProperty("transient");
  });

  it("delivers an orphan row normally without consulting live topology", () => {
    const received: PersistedEvent[] = [];
    bus.subscribe((event) => received.push(event));

    bus.withNotifyEnvelope((register) => {
      register(
        bus.persistWithinTransaction({
          type: "rig.deleted",
          rigId: mintRigId("rig-that-does-not-exist"),
        }),
      );
    });

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ type: "rig.deleted", rigId: "rig-that-does-not-exist" });
  });
});
