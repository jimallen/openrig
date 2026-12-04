import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { nodeId } from "../src/domain/node-id.js";
import { sessionName } from "../src/domain/session-name.js";
import type { PersistedEvent, RigEvent } from "../src/domain/types.js";

const event = (name: string): RigEvent => ({ type: "view.changed", viewName: name, cause: "9bks" });

describe("committed-before-heard", () => {
  let db: Database.Database;
  let bus: EventBus;
  let seen: Array<{ event: PersistedEvent; inTransaction: boolean; rows: number }>;
  beforeEach(() => {
    db = createFullTestDb();
    bus = new EventBus(db, new SqliteRigEventLog(db));
    seen = [];
    bus.subscribe(e => seen.push({ event: e, inTransaction: db.inTransaction,
      rows: (db.prepare("SELECT count(*) AS n FROM events WHERE seq = ?").get(e.seq) as { n: number }).n }));
  });
  afterEach(() => db.close());

  it("P1 delivers an emitted row only after commit", () => {
    bus.withNotifyEnvelope(register => register(bus.emit(event("one"))));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ inTransaction: false, rows: 1 });
  });
  it("P2 delivers two emissions and one registered row once in seq order after commit", () => {
    bus.withNotifyEnvelope(register => {
      register(bus.emit(event("one")));
      register(bus.persistWithinTransaction(event("two")));
      register(bus.emit(event("three")));
    });
    expect(seen.map(x => [x.event.type === "view.changed" && x.event.viewName, x.inTransaction])).toEqual([["one", false], ["two", false], ["three", false]]);
    expect(seen.map(x => x.event.seq)).toEqual([1, 2, 3]);
  });
  it("P3 rollback delivers prior committed rows but never the rolled-back row", () => {
    new SqliteRigEventLog(db).append(event("previously committed, not notified"));
    expect(() => bus.withNotifyEnvelope(register => { register(bus.emit(event("rolled back"))); throw new Error("rollback"); })).toThrow("rollback");
    expect(seen.map(x => [x.event.seq, x.inTransaction, x.rows])).toEqual([[1, false, 1]]);
    expect(bus.getNotifyDrainStatus().watermark).toBe(1);
    expect(bus.latestSeq()).toBe(1);
  });
  it("P4 delivers the committed event that reuses a rolled-back sequence", () => {
    expect(() => bus.withNotifyEnvelope(register => { register(bus.emit(event("rolled back"))); throw new Error("rollback"); })).toThrow("rollback");
    seen = [];
    bus.withNotifyEnvelope(register => register(bus.persistWithinTransaction(event("committed"))));
    expect(seen.map(x => [x.event.seq, x.event.type === "view.changed" && x.event.viewName])).toEqual([[1, "committed"]]);
  });
  it("P5 commits a write when an indirect emission was not explicitly registered", () => {
    db.exec("CREATE TABLE proof (value TEXT)");
    bus.withNotifyEnvelope(() => { db.prepare("INSERT INTO proof VALUES (?)").run("committed"); bus.emit(event("indirect")); });
    expect(db.prepare("SELECT value FROM proof").all()).toEqual([{ value: "committed" }]);
    expect(seen.map(x => x.inTransaction)).toEqual([false]);
  });
  it("P6a defers an explicit notification of an envelope token until commit", () => {
    bus.withNotifyEnvelope(register => { const token = bus.persistWithinTransaction(event("inside")); register(token); bus.notifySubscribers(token); });
    expect(seen.map(x => [x.event.seq, x.inTransaction])).toEqual([[1, false]]);
  });
  it.each([false, true])("P6b delivers an earlier committed notification after envelope ends (rollback=%s)", rollback => {
    const log = new SqliteRigEventLog(db);
    const first = log.append(event("first"));
    const second = log.append(event("second"));
    const run = () => bus.withNotifyEnvelope(register => {
      bus.notifySubscribers(second);
      bus.notifySubscribers(first);
      register(bus.persistWithinTransaction(event("envelope")));
      if (rollback) throw new Error("rollback");
    });
    if (rollback) expect(run).toThrow("rollback"); else run();
    expect(seen.map(x => [x.event.seq, x.inTransaction])).toEqual([
      [first.seq, false], [second.seq, false], ...(rollback ? [] : [[second.seq + 1, false]]),
    ]);
  });
  it("P7 queue foreign wake return commits when an injected activity report emits during the read", async () => {
    const queue = new QueueRepository(db, bus, sqliteQueuePorts(db));
    const item = await queue.create({ sourceSession: "source@rig", destinationSession: "owner@rig", body: "work", nudge: false });
    let now = 1_000_000;
    const seat = nodeId("activity-node");
    const activity = new SeatActivityService({ tmux: { readPaneLastActivity: () => Promise.resolve(null) }, defaultWindowSeconds: 3, now: () => new Date(now), eventBus: bus });
    activity.declareRungInventory({ seatNodeId: seat, sessionName: sessionName("owner@rig") }, { adapterId: "fixture", runtime: "tmux-generic", rungs: [
      { rung: "window-sampling", lifecycleCoverage: "full", initialTrust: "authoritative" },
      { rung: "lifecycle-hooks", lifecycleCoverage: "full", initialTrust: "authoritative" },
    ] });
    activity.reportEvidence({ seatNodeId: seat, sessionName: "owner@rig", rung: "window-sampling", sourceId: "fixture", seq: 1, observedAt: new Date(now).toISOString(), activity: "working", staleAfterMs: 1 });
    let reports = 0;
    queue.attachActivityReader(() => {
      reports += 1;
      activity.reportEvidence({ seatNodeId: seat, sessionName: "owner@rig", rung: "lifecycle-hooks", sourceId: "fixture-hook", seq: 1, observedAt: new Date(now).toISOString(), activity: "idle-at-prompt" });
      return activity.getSeatState(seat);
    });
    now += 10;
    seen = [];
    queue.recordForeignWakeReturn(item.qitemId, "wake", "replaced");
    expect(reports).toBeGreaterThan(0);
    expect(queue.listTransitions(item.qitemId).some(t => t.transitionNote?.includes("Wake target replaced"))).toBe(true);
    expect(seen.some(x => String(x.event.type) === "seat.activity_changed")).toBe(true);
    expect(seen.every(x => !x.inTransaction)).toBe(true);
  });
  it("P8 rejects an unregistered persistWithinTransaction token", () => {
    expect(() => bus.withNotifyEnvelope(() => { bus.persistWithinTransaction(event("unregistered")); })).toThrow(/notify envelope.*persisted.*registered/i);
    expect(bus.latestSeq()).toBe(0);
  });
  it("P9 refuses an envelope inside an open transaction before running its callback", () => {
    let calls = 0;
    let error: unknown;
    try {
      db.transaction(() => bus.withNotifyEnvelope(() => { calls++; bus.emit(event("must not run")); }))();
    } catch (caught) { error = caught; }
    expect(calls).toBe(0);
    expect(error).toMatchObject({ code: "envelope_inside_transaction" });
    expect(bus.latestSeq()).toBe(0);
    expect(seen).toEqual([]);
  });
  it("P11 delivers a queued committed row after rollback and advances its watermark", () => {
    const prior = new SqliteRigEventLog(db).append(event("prior"));
    expect(() => bus.withNotifyEnvelope(() => { bus.notifySubscribers(prior); throw new Error("rollback"); })).toThrow("rollback");
    expect(seen.map(x => [x.event.seq, x.inTransaction])).toEqual([[1, false]]);
    expect(bus.getNotifyDrainStatus().watermark).toBe(1);
  });
  it.each([false, true])("P12 drains earlier committed rows without losing them (rollback=%s)", rollback => {
    const log = new SqliteRigEventLog(db);
    log.append(event("one"));
    const second = log.append(event("two"));
    const run = () => bus.withNotifyEnvelope(() => { bus.notifySubscribers(second); if (rollback) throw new Error("rollback"); });
    if (rollback) expect(run).toThrow("rollback"); else run();
    const watermarkBeforeNext = bus.getNotifyDrainStatus().watermark;
    bus.withNotifyEnvelope(() => bus.emit(event("three")));
    expect(seen.map(x => [x.event.seq, x.inTransaction])).toEqual([[1, false], [2, false], [3, false]]);
    expect(watermarkBeforeNext).toBe(2);
    expect(bus.getNotifyDrainStatus().watermark).toBe(3);
    expect(log.eventsAfter(0).map(x => x.seq)).toEqual([1, 2, 3]);
  });
  it.each([false, true])("P13 delivers a queued row above the watermark exactly once (rollback=%s)", rollback => {
    const prior = new SqliteRigEventLog(db).append(event("prior"));
    const run = () => bus.withNotifyEnvelope(() => { bus.notifySubscribers(prior); if (rollback) throw new Error("rollback"); });
    if (rollback) expect(run).toThrow("rollback"); else run();
    expect(seen.map(x => [x.event.seq, x.inTransaction])).toEqual([[1, false]]);
  });
  it("characterizes the fan-out reentry notification drop tracked by workspaces-lw5b", () => {
    const prior = new SqliteRigEventLog(db).append(event("prior"));
    bus = new EventBus(db, new SqliteRigEventLog(db));
    const received: number[] = [];
    bus.subscribe(e => {
      received.push(e.seq);
      if (e.seq !== prior.seq) bus.withNotifyEnvelope(() => bus.notifySubscribers(prior));
    });
    bus.emit(event("parent"));
    expect(received).toEqual([2]);
  });
});
