// workspaces-ay9ya: the parked-owner watchdog and GET /api/activity/parked read a seat's open obligations (id, state, summary, target)
// on every pass. They used the full queue listing, which derives each row's waiting view and pickup receipt from its history, so a
// seat with a long history cost hundreds of milliseconds per pass. The narrow read answers the same rows without the history.
// The full listing keeps the waiting view, and reads a seat's recent wake attempts once per listing, not once per row.
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSeatLookup } from "../src/adapters/sqlite-seat-lookup.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { diagnoseRigParked } from "../src/domain/parked-query.js";
import { openParkedOwnerIds } from "../src/domain/policies/parked-owner-consumer.js";
import { listingWakeAttempts } from "../src/domain/queue-wake-ladder.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { instantOf, parseInstant, type Instant } from "../src/domain/time-values.js";
import { activityRoutes } from "../src/routes/activity.js";
import { setContextValue } from "./helpers/context.js";
import { must } from "./helpers/must.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";

const NOW = Date.parse("2026-12-24T00:02:00.000Z");
const at = (secondsAgo: number): Instant => instantOf(new Date(NOW - secondsAgo * 1000));
const RIG = "ay9ya";
const SEAT = `dev-impl@${RIG}`;
const OTHER = `dev-other@${RIG}`;
const OPEN: ("pending" | "in-progress" | "blocked")[] = ["pending", "in-progress", "blocked"];

let db: Database.Database;
let repo: ComposedQueueRepository;
let historyReads: number;

beforeEach(() => {
  db = createDb();
  migrate(db, ALL_MIGRATIONS);
  db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', ?)").run(RIG);
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('node-1', 'rig-1', 'dev.impl', 'claude-code')").run();
  db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('session-1', 'node-1', ?, 'running')").run(SEAT);
  repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: { now: () => at(0) }, monotonicClock: nodeMonotonicClock, validateRig: () => true });
  const outbox = testOutboxPorts(db);
  repo.attachOutbox(outbox.outbox, outbox.seatDirectory);
  historyReads = 0;
  const prepare = db.prepare.bind(db);
  vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
    if (sql.includes("queue_transitions")) historyReads++;
    return prepare(sql);
  });
});
afterEach(() => { vi.restoreAllMocks(); db.close(); });

interface Seed { id: string; seat?: string; state?: string; created?: string; summary?: string | null; node?: string | null; recorded?: boolean; failedWake?: boolean }
function item(seed: Seed): void {
  const created = seed.created ?? at(86_400);
  db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body, summary, handed_off_from,
      last_nudge_attempt, last_nudge_result, destination_node_id, destination_node_recorded) VALUES (?, ?, ?, ?, ?, ?, 'body', ?, ?, ?, ?, ?, ?)`)
    .run(seed.id, created, created, `lead@${RIG}`, seed.seat ?? SEAT, seed.state ?? "pending", seed.summary ?? null, seed.failedWake ? "qitem-parent" : null,
      seed.failedWake ? at(60) : null, seed.failedWake ? "failed:prompt_open" : null, seed.node ?? null, seed.recorded ? 1 : 0);
}
function transition(id: string, ts: string, note: string): void {
  db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, actor_session, transition_note) VALUES (?, ?, 'pending', 'wake-ladder@system', ?)").run(id, ts, note);
}

/** Every shape the listing orders, filters or labels: ties, both stored time forms, an unreadable time, a prior node, a closed row, another seat. */
function seedObligations(): void {
  item({ id: "qitem-old", created: "2026-12-01 08:00:00", summary: "sqlite time" });
  item({ id: "qitem-tie-a", created: "2026-12-02T08:00:00.000Z", state: "in-progress" });
  item({ id: "qitem-tie-b", created: "2026-12-02T08:00:00.000Z", state: "blocked", summary: "held" });
  item({ id: "qitem-noon", created: "2026-12-01T12:00:00Z", summary: "no milliseconds" });
  item({ id: "qitem-damaged", created: "not a time" });
  item({ id: "qitem-current", created: "2026-12-03T08:00:00.000Z", node: "node-1", recorded: true });
  item({ id: "qitem-prior", created: "2026-12-04T08:00:00.000Z", node: "node-gone", recorded: true });
  item({ id: "qitem-closed", created: "2026-12-05T08:00:00.000Z", state: "done" });
  item({ id: "qitem-elsewhere", created: "2026-12-05T08:00:00.000Z", seat: OTHER });
}

function oracle(): SeatActivityService {
  const service = new SeatActivityService({ tmux: { readPaneLastActivity: () => Promise.resolve(null) }, defaultWindowSeconds: 3, clock: { now: () => at(0) } });
  const seat = { seatNodeId: mintNodeId("node-1"), sessionName: mintSessionName(SEAT) };
  service.declareRungInventory(seat, { adapterId: "claude-code-adapter", runtime: "claude-code", rungs: [{ rung: "window-sampling", lifecycleCoverage: "full", initialTrust: "authoritative" }] });
  service.reportEvidence({ ...seat, rung: "window-sampling", sourceId: "tmux:window-activity", seq: 1, observedAt: at(0), activity: "idle-at-prompt" });
  return service;
}

/** The obligation read both callers had before: the full listing plus the recorded targets. */
function fromFullListing(limit: number) {
  const listed = repo.list({ destinationSession: SEAT, state: OPEN, limit });
  const targets = repo.destinationTargetsByIds(listed.map((row) => row.qitemId));
  return listed.map((row) => ({ qitemId: row.qitemId, state: row.state, summary: row.summary, destinationTarget: targets.get(row.qitemId) }));
}

describe("workspaces-ay9ya B1: the parked reads take a seat's open obligations without their history", () => {
  it("GET /parked answers the same diagnosis as the full listing and reads no history of a row that waits on nothing", async () => {
    seedObligations();
    db.prepare("DELETE FROM queue_items WHERE state = 'blocked'").run(); // a held row reads its own park wake, which is not this read
    const service = oracle();
    const app = new Hono();
    app.use("*", async (c, next) => {
      setContextValue(c, "seatActivityService", service);
      setContextValue(c, "queueRepo", repo);
      setContextValue(c, "seatLookup", new SqliteSeatLookup(db));
      await next();
    });
    app.route("/api/activity", activityRoutes);
    const expected = diagnoseRigParked({
      getSeatState: (id) => service.getSeatState(id),
      getStructuralActivity: () => null,
      listOpenObligations: (_destination, limit) => ({ rows: fromFullListing(limit).map((row) => ({ ...row, state: row.state === "in-progress" ? "in-progress" : "pending" })), limit }),
      getParkWake: (id) => repo.getParkWakeStatus(id),
    }, [{ seatNodeId: mintNodeId("node-1"), sessionName: mintSessionName(SEAT) }]);
    expect(expected.seats[0]?.obligations.items.length).toBe(5);

    historyReads = 0;
    const response = await app.request(`/api/activity/parked?rig=${RIG}`);
    expect(response.status).toBe(200);
    const body = await response.json() as { rig: { seats: unknown } };
    expect(historyReads).toBe(0);
    expect(body.rig.seats).toEqual(JSON.parse(JSON.stringify(expected.seats)));
  });

  it("takes the first rows of the listing order, up to the limit", () => {
    seedObligations();
    expect(repo.openObligations(SEAT, 3)).toEqual(fromFullListing(3));
    expect(repo.openObligations(SEAT, 3).map((row) => row.qitemId)).toEqual(["qitem-prior", "qitem-current", "qitem-tie-b"]);
  });

  it("the send-boundary recheck lists the same current obligations and reads no history", () => {
    seedObligations();
    historyReads = 0;
    expect(openParkedOwnerIds(repo, SEAT)).toEqual(["qitem-current", "qitem-tie-b", "qitem-tie-a", "qitem-noon", "qitem-old", "qitem-damaged"]);
    expect(historyReads).toBe(0);
  });
});

describe("workspaces-ay9ya B2: a full listing reads a seat's recent wake attempts once", () => {
  function seedFailedWakes(seat: string, prefix: string, rows: number): void {
    for (let i = 0; i < rows; i++) item({ id: `${prefix}-${String(i)}`, seat, failedWake: true });
  }

  it("reads the attempts once per seat, however many rows wait for a retry, and each row shows what it shows alone", () => {
    seedFailedWakes(SEAT, "qitem-a", 4);
    seedFailedWakes(OTHER, "qitem-b", 3);
    // The seat's attempts sit on closed rows too: three in the window hold every row of the seat back; the other seat has one.
    item({ id: "qitem-a-closed", state: "done" });
    transition("qitem-a-closed", at(50), "wake-attempt: 1");
    transition("qitem-a-closed", at(45), "wake-attempt: 2");
    transition("qitem-a-closed", "2026-12-24 00:01:20", "wake-attempt: 3");
    item({ id: "qitem-b-closed", seat: OTHER, state: "done" });
    transition("qitem-b-closed", at(100), "wake-attempt: 1");
    const alone = new Map(repo.list({ rig: RIG, state: ["pending"], limit: 100 }).map((row) => [row.qitemId, repo.waitingView(row.qitemId)]));

    const attempts = vi.spyOn(repo.transitionLog, "transitionTimesForDestination");
    const listed = repo.list({ rig: RIG, state: ["pending"], limit: 100 });
    expect(attempts.mock.calls.map(([seat]) => seat).sort()).toEqual([SEAT, OTHER].sort());
    expect(listed).toHaveLength(7);
    for (const row of listed) expect(row.waiting).toEqual(alone.get(row.qitemId));
    const due = (id: string) => listed.find((row) => row.qitemId === id)?.waiting?.nextBackstop;
    // Held back by the seat's budget: the third newest attempt (50 s ago) leaves the 300 s window 250 s from now, plus one millisecond.
    expect(due("qitem-a-0")).toMatchObject({ mechanism: "queue-wake-ladder:retry", dueAt: new Date(NOW + 250_001).toISOString() });
    // Not held back: one interval after its own last attempt, 60 s ago.
    expect(due("qitem-b-0")).toMatchObject({ mechanism: "queue-wake-ladder:retry", dueAt: new Date(NOW + 240_000).toISOString() });
  });

  it("the store returns only attempts at or after the asked moment, in every stored time form", () => {
    item({ id: "qitem-x", state: "done" });
    const since = Date.parse("2026-12-23T23:59:00.000Z");
    for (const ts of ["2026-12-23T23:58:59.999Z", "2026-12-23 23:58:59", "2026-11-01T00:00:00.000Z", "bad-time", "+bad"]) transition("qitem-x", ts, "wake-attempt: before");
    for (const ts of ["2026-12-23T23:59:00.000Z", "2026-12-23 23:59:00", "2026-12-23T23:59:30Z", "2026-12-24 00:00:01", "+010000-01-01T00:00:00.000Z"]) transition("qitem-x", ts, "wake-attempt: in the window");
    transition("qitem-x", "2026-12-24T00:01:00.000Z", "claimed");
    const times = new SqliteQueueTransitions(db).transitionTimesForDestination(SEAT, "wake-attempt:", since);
    expect([...times].sort()).toEqual([
      "+010000-01-01T00:00:00.000Z", "2026-12-23T23:59:00.000Z", "2026-12-23T23:59:00.000Z", "2026-12-23T23:59:30.000Z", "2026-12-24T00:00:01.000Z",
    ].map((text) => parseInstant(text)));
  });

  it("a window that starts before every stored day, or at no writable date, holds every readable attempt", () => {
    item({ id: "qitem-x", state: "done" });
    for (const ts of ["-000002-06-01T00:00:00.000Z", "-000001-06-01T00:00:00.000Z", "0001-01-01T00:00:00.000Z", "2026-12-24T00:00:00.000Z", "bad-time"]) transition("qitem-x", ts, "wake-attempt: 1");
    const log = new SqliteQueueTransitions(db);
    const count = (since: number) => log.transitionTimesForDestination(SEAT, "wake-attempt:", since).length;
    expect(count(Date.parse("-000001-01-01T00:00:00.000Z"))).toBe(3);
    expect(count(Date.parse("-000002-01-01T00:00:00.000Z"))).toBe(4);
    expect(count(-1e20)).toBe(4);
    expect(count(Date.parse("0001-01-01T00:00:00.000Z"))).toBe(2);
  });

  it("rows of one listing ask from later moments out of one read; an earlier moment is read again", () => {
    const read = vi.fn((seat: string, since: number) => (seat === SEAT ? [100, 200, 300] : [250]).filter((moment) => moment >= since));
    const shared = listingWakeAttempts(read);
    expect(shared(SEAT, 100)).toEqual([100, 200, 300]);
    expect(shared(SEAT, 100)).toEqual([100, 200, 300]);
    expect(shared(SEAT, 200)).toEqual([200, 300]);
    expect(shared(OTHER, 200)).toEqual([250]);
    expect(read.mock.calls).toEqual([[SEAT, 100], [OTHER, 200]]);
    expect(shared(SEAT, 50)).toEqual([100, 200, 300]);
    expect(shared(SEAT, 60)).toEqual([100, 200, 300]);
    expect(read.mock.calls.slice(2)).toEqual([[SEAT, 50]]);
  });

  it("the store seeks the window in the row's time index and does not walk the history of closed rows", () => {
    item({ id: "qitem-x", state: "done" });
    const statements = vi.spyOn(db, "prepare");
    statements.mockClear();
    new SqliteQueueTransitions(db).transitionTimesForDestination(SEAT, "wake-attempt:", NOW);
    const sql = must(statements.mock.calls.map(([text]) => text).find((text) => text.includes("transition_note LIKE")));
    const parameters = (sql.match(/\?/g) ?? []).map(() => "x");
    const plan = db.prepare<string[], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`).all(...parameters).map((step) => step.detail);
    const history = plan.filter((step) => /\bt\b/.test(step));
    expect(history.length).toBeGreaterThan(0);
    for (const step of history) expect(step).toMatch(/idx_queue_transitions_qitem \(qitem_id=\? AND ts[<>]/);
  });
});
