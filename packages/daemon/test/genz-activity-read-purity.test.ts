import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createFullTestDb } from "./helpers/test-app.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { nodeId } from "../src/domain/node-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { queueRoutes } from "../src/routes/queue.js";
import type { PersistedEvent } from "../src/domain/rig-event-types.js";
import { must } from "./helpers/must.js";

const SEAT = nodeId("genz-seat");
const SESSION = sessionName("owner@rig");
const T0 = 1_000_000; // 1970, deliberately far from wall time.

function fixture(snapshot?: () => Promise<never>) {
  const db = createFullTestDb();
  const log = new SqliteRigEventLog(db);
  const bus = new EventBus(log);
  const clock = { now: T0 };
  const seen: PersistedEvent[] = [];
  const tmux = { readPaneLastActivity: () => Promise.resolve(null), ...(snapshot ? { readSessionWindowSnapshot: snapshot } : {}) };
  const svc = new SeatActivityService({ tmux, defaultWindowSeconds: 3, eventBus: bus, clock: { now: () => c1InstantOf((() => new Date(clock.now))()) } });
  svc.declareRungInventory({ seatNodeId: SEAT, sessionName: SESSION }, {
    adapterId: "genz-fixture", runtime: "tmux-generic", rungs: [{ rung: "lifecycle-hooks", lifecycleCoverage: "full", initialTrust: "authoritative" }],
  });
  svc.reportEvidence({ seatNodeId: SEAT, sessionName: SESSION, rung: "lifecycle-hooks", sourceId: "fixture-hook", seq: 1,
    observedAt: new Date(clock.now).toISOString(), activity: "working", staleAfterMs: 1_500 });
  const before = must(svc.getSeatState(SEAT));
  expect(before.activity).toBe("working");
  bus.subscribe((event) => seen.push(event));
  const seats = { activitySamplingSeats: () => [{ nodeId: SEAT, sessionName: SESSION, runtime: "fixture", attachmentType: "fixture" }] };
  return { db, log, bus, clock, seen, svc, before, seats };
}

const fixtures: ReturnType<typeof fixture>[] = [];
function makeFixture(snapshot?: () => Promise<never>) { const f = fixture(snapshot); fixtures.push(f); return f; }
afterEach(() => { for (const f of fixtures.splice(0)) { f.svc.stop(); f.db.close(); } vi.useRealTimers(); });

describe("genz: reads project activity; the timer decides elapsed time", () => {
  it.each(["node", "session"] as const)("an expired hook is not re-arbitrated by a %s read", (path) => {
    const f = makeFixture(); f.clock.now += 2_000;
    const result = path === "node" ? f.svc.getSeatState(SEAT) : f.svc.getSeatStateBySession(SESSION);
    expect(result).toMatchObject({ activity: "working", seq: f.before.seq });
    expect(f.seen).toEqual([]);
  });

  it("the aggregate time pass publishes the expiry and resolves the waiting observer", async () => {
    const f = makeFixture();
    const waiter = f.svc.waitForSeatState(SEAT, { afterSeq: f.before.seq, timeoutMs: 2_000 });
    f.clock.now += 2_000;
    f.svc.reArbitrateAllSeats();
    expect(await waiter).toMatchObject({ activity: "unknown", seq: f.before.seq + 1 });
    expect(f.seen.filter((event) => event.type === "seat.activity_changed")).toHaveLength(1);
  });

  it("a timer tick expires a non-terminal seat within one interval", async () => {
    vi.useFakeTimers(); const f = makeFixture(); f.svc.start(f.seats);
    f.clock.now += 1_000; await vi.advanceTimersByTimeAsync(1_000);
    expect(f.seen.filter((event) => event.type === "seat.activity_changed")).toHaveLength(0);
    f.clock.now += 1_000; await vi.advanceTimersByTimeAsync(1_000);
    expect(f.seen.filter((event) => event.type === "seat.activity_changed")).toHaveLength(1);
    expect(f.svc.getSeatState(SEAT)).toMatchObject({ activity: "unknown", seq: f.before.seq + 1 });
  });

  it("a tick refreshes the deciding rung even when activity stays working", async () => {
    vi.useFakeTimers(); const f = makeFixture();
    f.svc.declareRungInventory({ seatNodeId: SEAT, sessionName: SESSION }, {
      adapterId: "genz-fixture", runtime: "tmux-generic", rungs: [
        { rung: "lifecycle-hooks", lifecycleCoverage: "full", initialTrust: "authoritative" },
        { rung: "window-sampling", lifecycleCoverage: "full", initialTrust: "authoritative" },
      ],
    });
    f.svc.reportEvidence({ seatNodeId: SEAT, sessionName: SESSION, rung: "window-sampling", sourceId: "fixture-window", seq: 1,
      observedAt: new Date(f.clock.now).toISOString(), activity: "working", staleAfterMs: 10_000 });
    expect(f.svc.getSeatState(SEAT)).toMatchObject({ activity: "working", decidedBy: "lifecycle-hooks", seq: f.before.seq });
    f.svc.start(f.seats); f.clock.now += 2_000; await vi.advanceTimersByTimeAsync(1_000);
    expect(f.svc.getSeatState(SEAT)).toMatchObject({ activity: "working", decidedBy: "window-sampling", seq: f.before.seq });
    expect(f.seen.filter((event) => event.type === "seat.activity_changed")).toHaveLength(0);
  });

  it("a held tmux sweep cannot stall another seat's timer expiry", async () => {
    vi.useFakeTimers(); const never = vi.fn(() => new Promise<never>(() => { return; })); const f = makeFixture(never);
    const seats = { activitySamplingSeats: () => [...f.seats.activitySamplingSeats(), { nodeId: nodeId("tmux-seat"), sessionName: sessionName("term@rig"), runtime: "fixture", attachmentType: "tmux" }] };
    f.svc.start(seats); f.clock.now += 1_000; await vi.advanceTimersByTimeAsync(1_000);
    expect(never).toHaveBeenCalledTimes(1); f.seen.length = 0;
    f.clock.now += 1_000; await vi.advanceTimersByTimeAsync(1_000);
    expect(f.seen.filter((event) => event.type === "seat.activity_changed" && Reflect.get(event, "seatNodeId") === SEAT)).toHaveLength(1);
    expect(f.svc.getSeatState(SEAT)).toMatchObject({ activity: "unknown", seq: f.before.seq + 1 });
  });

  it("a rolled-back queue read cannot advance in-memory activity or persist its event", async () => {
    const f = makeFixture(); const queue = composeQueueRepository(f.db, f.bus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const item = await queue.create({ sourceSession: "source@rig", destinationSession: SESSION, body: "work", nudge: false });
    queue.attachActivityReader(() => f.svc.getSeatState(SEAT)); const eventSeq = f.log.latestSeq(); f.seen.length = 0; f.clock.now += 2_000;
    expect(() => f.db.transaction(() => { queue.getById(item.qitemId); throw new Error("rollback"); })()).toThrow("rollback");
    expect(f.svc.getSeatState(SEAT)).toMatchObject({ activity: "working", seq: f.before.seq });
    expect(f.log.eventsAfter(eventSeq)).toEqual([]);
    expect(f.seen).toEqual([]);
  });

  it("queue GET does not emit activity events before or after the timer's transition", async () => {
    vi.useFakeTimers(); const f = makeFixture(); const queue = composeQueueRepository(f.db, f.bus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const item = await queue.create({ sourceSession: "source@rig", destinationSession: SESSION, body: "work", nudge: false });
    queue.attachActivityReader(() => f.svc.getSeatState(SEAT));
    const app: Hono<{ Variables: { queueRepo: QueueRepository } }> = new Hono();
    app.use("*", async (c, next) => { c.set("queueRepo", queue); await next(); }); app.route("/api/queue", queueRoutes());
    f.svc.start(f.seats); f.seen.length = 0; f.clock.now += 2_000;
    expect((await app.request(`/api/queue/${item.qitemId}`)).status).toBe(200);
    expect(f.seen.filter((event) => event.type === "seat.activity_changed")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.seen.filter((event) => event.type === "seat.activity_changed")).toHaveLength(1);
    expect((await app.request(`/api/queue/${item.qitemId}`)).status).toBe(200);
    expect(f.seen.filter((event) => event.type === "seat.activity_changed")).toHaveLength(1);
  });
});
