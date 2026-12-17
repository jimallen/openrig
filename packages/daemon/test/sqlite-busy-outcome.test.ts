import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { SqliteInboxEntries } from "../src/adapters/sqlite-inbox-entries.js";
// workspaces-lchi: a write that meets another connection's write lock past busy_timeout answers a named, retryable 503, decided once at
// the HTTP edge. RED schedule: verify-qa2's held lock from the zppa round-2 review (connection A in BEGIN IMMEDIATE, connection B posts),
// through two route files whose own catch-alls answer 500 (queue.ts and watchdog.ts), plus the rows that bound the rule.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { makeOwnedTemp, removeOwnedTemp } from "../src/adapters/owned-temp.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { streamItemsSchema } from "../src/db/migrations/023_stream_items.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { inboxEntriesSchema } from "../src/db/migrations/026_inbox_entries.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { outboxTargetNodeSchema } from "../src/db/migrations/135_outbox_target_node.js";
import { watchdogJobsSchema } from "../src/db/migrations/031_watchdog_jobs.js";
import { watchdogHistorySchema } from "../src/db/migrations/032_watchdog_history.js";
import { queueTargetRepoSchema } from "../src/db/migrations/039_queue_target_repo.js";
import { i3IdentityProvenanceSchema } from "../src/db/migrations/067_i3_identity_provenance.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { InboxHandler } from "../src/domain/inbox-handler.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";

import { SqliteWatchdogJobs as WatchdogJobsRepository } from "../src/adapters/sqlite-watchdog-jobs.js";
import { SqliteWatchdogHistory as WatchdogHistoryLog } from "../src/adapters/sqlite-watchdog-history.js";
import { queueRoutes } from "../src/routes/queue.js";
import { watchdogRoutes } from "../src/routes/watchdog.js";
import { createTestApp, migrationsForFullTestDb } from "./helpers/test-app.js";
import { isSqliteBusyError } from "../src/db/connection.js";
import { types } from "node:util";
import { jsonBodyErrorHandler } from "../src/middleware/json-body-error.js";
import { upgradeBusyToRetryable } from "../src/middleware/sqlite-busy.js";

const schemas = [coreSchema, eventsSchema, streamItemsSchema, queueItemsSchema, queueTransitionsSchema, watchdogJobsSchema, watchdogHistorySchema, inboxEntriesSchema, outboxEntriesSchema, outboxTargetNodeSchema, queueTargetRepoSchema, i3IdentityProvenanceSchema];

interface RouteDeps {
  eventBus: EventBus;
  queueRepo: ComposedQueueRepository;
  inboxHandler: InboxHandler;
  outboxHandler: OutboxHandler;
  watchdogJobsRepo: WatchdogJobsRepository;
  watchdogHistoryLog: WatchdogHistoryLog;
}

interface Body { error?: string; retryable?: boolean; message?: string }

describe("a write blocked by another connection's lock answers a retryable 503, decided at the edge", () => {
  let dir: string;
  let holder: Database.Database;
  let writer: Database.Database;
  let app: Hono<{ Variables: RouteDeps }>;

  beforeEach(() => {
    dir = makeOwnedTemp(join(tmpdir(), "lchi-busy-"));
    const file = join(dir, "db.sqlite");
    holder = createDb(file);
    migrate(holder, schemas);
    // The production shape: the daemon's one writable connection observes busy errors (startup.ts passes the same option).
    writer = createDb(file, { observeBusy: true });
    // The lock below is held for the whole request, so any wait is "past the timeout"; a short one only keeps the run fast.
    writer.pragma("busy_timeout = 100");
    const bus = new EventBus(new SqliteRigEventLog(writer));
    const repo = composeQueueRepository(writer, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const inbox = new InboxHandler(new SqliteInboxEntries(writer, bus, repo), systemClock);
    app = new Hono<{ Variables: RouteDeps }>();
    app.onError(jsonBodyErrorHandler);
    app.use("*", upgradeBusyToRetryable);
    app.use("*", async (c, next) => {
      c.set("eventBus", bus);
      c.set("queueRepo", repo);
      c.set("inboxHandler", inbox);
      c.set("outboxHandler", new OutboxHandler(writer));
      c.set("watchdogJobsRepo", new WatchdogJobsRepository(writer, systemClock));
      c.set("watchdogHistoryLog", new WatchdogHistoryLog(writer));
      await next();
    });
    app.route("/api/queue", queueRoutes());
    app.route("/api/watchdog", watchdogRoutes());
    // Rows that bound the rule: a non-busy failure, a route that meets the busy error and answers on purpose, an uncaught busy error.
    app.post("/t/non-busy-500", (c) => c.json({ error: "boom" }, 500));
    app.post("/t/non-busy-throw", () => { throw new Error("not a lock"); });
    app.post("/t/busy-answered-409", (c) => {
      try { writer.exec("BEGIN IMMEDIATE"); } catch { /* the route chooses its own answer */ }
      return c.json({ error: "conflict_on_purpose" }, 409);
    });
    app.post("/t/busy-answered-200", (c) => {
      try { writer.exec("BEGIN IMMEDIATE"); } catch { /* answered below */ }
      return c.json({ ok: true }, 200);
    });
    app.post("/t/busy-uncaught", () => { writer.exec("BEGIN IMMEDIATE"); return new Response("never"); });
    app.post("/t/busy-in-transaction", (c) => {
      writer.transaction(() => { writer.prepare("DELETE FROM events").run(); }).immediate();
      return c.json({ ok: true });
    });
    app.post("/t/busy-prepared-write", (c) => {
      writer.prepare("DELETE FROM events").run();
      return c.json({ ok: true });
    });
    app.post("/t/busy-chained-write", (c) => {
      writer.prepare("DELETE FROM events").safeIntegers().run();
      return c.json({ ok: true });
    });
    app.post("/t/busy-async-after-await", async (c) => {
      await Promise.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      try { writer.exec("BEGIN IMMEDIATE"); } catch { return c.json({ error: "swallowed" }, 500); }
      return c.json({ ok: true });
    });
  });

  afterEach(() => {
    writer.close();
    holder.close();
    removeOwnedTemp(dir);
  });

  const post = async (path: string, body: object = {}, headers: Record<string, string> = {}): Promise<Response> =>
    app.request(path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

  const expectBusy = async (response: Response) => {
    const body = await response.json() as Body;
    expect(response.status).toBe(503);
    expect(body).toMatchObject({ error: "database_busy", retryable: true });
    expect(typeof body.message).toBe("string");
    expect(body.message).not.toMatch(/changed nothing/i); // a retried busy error can commit before a later error, so the answer must not claim no effect
    expect(body.message).toMatch(/may or may not have taken effect/);
    expect(response.headers.get("Retry-After")).toBe("1");
  };

  const heldLock = async <T>(run: () => Promise<T>): Promise<T> => {
    holder.exec("BEGIN IMMEDIATE");
    try { return await run(); } finally { holder.exec("ROLLBACK"); }
  };

  const drop = (inboxId: string) => post("/api/queue/inbox/drop", { inboxId, destinationSession: "bob@rig", body: "x" }, { "X-OpenRig-Session": "alice@rig" });
  const register = () => post("/api/watchdog/register", {
    policy: "periodic-reminder",
    specYaml: "policy: periodic-reminder\ntarget: alice@rig\ninterval_seconds: 60\ncontext:\n  target:\n    session: alice@rig\n  message: ping\n",
    targetSession: "alice@rig", intervalSeconds: 60, registeredBySession: "ops@kernel",
  });

  it("queue: an inbox drop under the held lock is 503 database_busy (verify-qa2's schedule)", async () => {
    await expectBusy(await heldLock(() => drop("inbox-lchi-1")));
  });

  it("watchdog: a registration under the held lock is 503 database_busy (a second route file with its own catch-all)", async () => {
    await expectBusy(await heldLock(() => register()));
  });

  it("control: both requests without the lock are not 503 (the schedule, not the route, causes the answer)", async () => {
    expect((await drop("inbox-lchi-2")).status).not.toBe(503);
    expect((await register()).status).not.toBe(503);
  });

  it("retryable means a retry works: the same drop succeeds once the lock is released", async () => {
    const blocked = await heldLock(() => drop("inbox-lchi-3"));
    expect(blocked.status).toBe(503);
    expect([200, 201]).toContain((await drop("inbox-lchi-3")).status);
  });

  it("a 5xx that saw no busy error stays as the route answered it, returned or thrown", async () => {
    const returned = await heldLock(() => post("/t/non-busy-500"));
    expect(returned.status).toBe(500);
    expect(await returned.json()).toEqual({ error: "boom" });
    const thrown = await heldLock(() => post("/t/non-busy-throw"));
    expect(thrown.status).toBe(500);
  });

  it("a 2xx/4xx the route chose after meeting the busy error is never touched", async () => {
    const four = await heldLock(() => post("/t/busy-answered-409"));
    expect(four.status).toBe(409);
    expect(await four.json()).toEqual({ error: "conflict_on_purpose" });
    const two = await heldLock(() => post("/t/busy-answered-200"));
    expect(two.status).toBe(200);
  });

  it("an uncaught busy error (the app-level handler's case) is 503 database_busy too", async () => {
    await expectBusy(await heldLock(() => post("/t/busy-uncaught")));
  });

  it("a busy error from a prepared write is observed", async () => {
    await expectBusy(await heldLock(() => post("/t/busy-prepared-write")));
  });

  it("a busy error from a transaction's .immediate() is observed", async () => {
    await expectBusy(await heldLock(() => post("/t/busy-in-transaction")));
  });

  it("a busy error after an await is attributed to its own request, not lost", async () => {
    await expectBusy(await heldLock(() => post("/t/busy-async-after-await")));
  });

  it("a busy error in one request does not mark a concurrent request that never met one", async () => {
    const [slow, fast] = await heldLock(() => Promise.all([post("/t/busy-answered-409"), post("/t/non-busy-500")]));
    expect(slow.status).toBe(409);
    expect(fast.status).toBe(500);
  });

  it("a chained statement (safeIntegers() returns the same statement) stays observed", async () => {
    await expectBusy(await heldLock(() => post("/t/busy-chained-write")));
  });

  it("the real createApp wiring: a snapshot capture under the held lock is 503 database_busy through the production middleware order", async () => {
    const wiredDir = makeOwnedTemp(join(tmpdir(), "lchi-busy-wired-"));
    const wiredFile = join(wiredDir, "db.sqlite");
    const wiredHolder = createDb(wiredFile);
    migrate(wiredHolder, migrationsForFullTestDb);
    const wiredWriter = createDb(wiredFile, { observeBusy: true });
    wiredWriter.pragma("busy_timeout = 100");
    try {
      const wired = createTestApp(wiredWriter);
      const rig = wired.rigRepo.createRig("lchi-wired");
      const request = async () => wired.app.request(`/api/rigs/${rig.id}/snapshots`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "manual" }),
      });
      expect((await request()).status).toBe(201);
      wiredHolder.exec("BEGIN IMMEDIATE");
      try { await expectBusy(await request()); } finally { wiredHolder.exec("ROLLBACK"); }
    } finally {
      wiredWriter.close();
      wiredHolder.close();
      removeOwnedTemp(wiredDir);
    }
  });

  it("no observer, no wrapper: createDb without observeBusy returns the raw connection, and the option wraps it", () => {
    const plain = createDb();
    const observing = createDb(undefined, { observeBusy: true });
    expect(types.isProxy(plain)).toBe(false);
    expect(types.isProxy(observing)).toBe(true);
    plain.close();
    observing.close();
  });

  it("isSqliteBusyError: SQLITE_BUSY and its extended codes are busy; other codes, plain errors and non-errors are not", () => {
    const withCode = (code: string) => Object.assign(new Error("x"), { code });
    expect(isSqliteBusyError(withCode("SQLITE_BUSY"))).toBe(true);
    expect(isSqliteBusyError(withCode("SQLITE_BUSY_SNAPSHOT"))).toBe(true);
    expect(isSqliteBusyError(withCode("SQLITE_BUSY_TIMEOUT"))).toBe(true);
    expect(isSqliteBusyError(withCode("SQLITE_LOCKED"))).toBe(false);
    expect(isSqliteBusyError(withCode("SQLITE_CONSTRAINT_PRIMARYKEY"))).toBe(false);
    expect(isSqliteBusyError(new Error("database is locked"))).toBe(false);
    expect(isSqliteBusyError({ code: "SQLITE_BUSY" })).toBe(false);
    expect(isSqliteBusyError("SQLITE_BUSY")).toBe(false);
  });
});
