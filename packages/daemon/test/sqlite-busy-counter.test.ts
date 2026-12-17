// workspaces-eebq (from the br14 analysis): the daemon counts the SQLITE_BUSY errors its writable connection raises and shows the count
// read-only on /healthz, so production write contention becomes measurable. Held-lock schedule: a second connection holds BEGIN IMMEDIATE
// and the observed connection writes with busy_timeout 0 (the same lock outcome as the 5 s wait, without the wait).
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { makeOwnedTemp, removeOwnedTemp } from "../src/adapters/owned-temp.js";
import { createDb, runInSqliteBusyScope, SqliteBusyCounter } from "../src/db/connection.js";
import { instantOf, parseInstant } from "../src/domain/time-values.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { createTestApp, migrationsForFullTestDb } from "./helpers/test-app.js";
import { migrate } from "../src/db/migrate.js";

describe("SqliteBusyCounter", () => {
  it("starts at zero with no time, then counts each record and stamps the last one from its clock", () => {
    const times = [new Date("2026-11-23T20:00:00.000Z"), new Date("2026-11-23T20:00:07.000Z")];
    const counter = new SqliteBusyCounter({ now: () => instantOf(times.shift() ?? new Date(0)) });
    expect(counter.snapshot()).toEqual({ count: 0, lastAt: null });
    counter.record();
    counter.record();
    expect(counter.snapshot()).toEqual({ count: 2, lastAt: "2026-11-23T20:00:07.000Z" });
  });
});

describe("the observed connection counts the busy errors it raises", () => {
  let dir: string;
  let file: string;
  let holder: Database.Database;
  let writer: Database.Database;
  let counter: SqliteBusyCounter;

  beforeEach(() => {
    dir = makeOwnedTemp(join(tmpdir(), "eebq-busy-"));
    file = join(dir, "db.sqlite");
    holder = createDb(file);
    migrate(holder, migrationsForFullTestDb);
    counter = new SqliteBusyCounter(systemClock);
    writer = createDb(file, { busyCounter: counter });
    writer.pragma("busy_timeout = 0");
  });

  afterEach(() => {
    writer.close();
    holder.close();
    removeOwnedTemp(dir);
  });

  const insertRig = () => writer.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(`r-${String(Math.random())}`, "x");

  it("a write with no lock held is not counted", () => {
    insertRig();
    expect(counter.snapshot().count).toBe(0);
  });

  it("a prepared write that meets the held lock is counted once, outside any request scope (a timer's write counts too)", () => {
    holder.exec("BEGIN IMMEDIATE");
    try {
      expect(() => insertRig()).toThrow(/database is locked/);
    } finally { holder.exec("ROLLBACK"); }
    expect(counter.snapshot().count).toBe(1);
    expect(counter.snapshot().lastAt).not.toBeNull();
  });

  it("a transaction's .immediate() that meets the held lock is counted", () => {
    holder.exec("BEGIN IMMEDIATE");
    try {
      const tx = writer.transaction(() => insertRig());
      expect(() => tx.immediate()).toThrow(/database is locked/);
    } finally { holder.exec("ROLLBACK"); }
    expect(counter.snapshot().count).toBe(1);
  });

  it("one error that crosses two observed layers (a statement inside a deferred transaction) counts once", () => {
    holder.exec("BEGIN IMMEDIATE");
    try {
      const tx = writer.transaction(() => insertRig()); // deferred: BEGIN succeeds, the INSERT meets the lock inside the function
      expect(() => tx()).toThrow(/database is locked/);
    } finally { holder.exec("ROLLBACK"); }
    expect(counter.snapshot().count).toBe(1);
  });

  it("every busy error counts, including ones the caller catches and retries (a retried claim is contention too)", () => {
    holder.exec("BEGIN IMMEDIATE");
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try { insertRig(); } catch { /* the domain's retry loop swallows it */ }
      }
    } finally { holder.exec("ROLLBACK"); }
    expect(counter.snapshot().count).toBe(3);
  });

  it("an error that is not busy (a constraint violation) is not counted", () => {
    expect(() => writer.prepare("INSERT INTO rigs (id, name) VALUES (NULL, NULL)").run()).toThrow();
    expect(counter.snapshot().count).toBe(0);
  });

  it("inside a request scope the error is both counted and marked on the scope", () => {
    const scope = { observed: false };
    holder.exec("BEGIN IMMEDIATE");
    try {
      runInSqliteBusyScope(scope, () => { expect(() => insertRig()).toThrow(); });
    } finally { holder.exec("ROLLBACK"); }
    expect(scope.observed).toBe(true);
    expect(counter.snapshot().count).toBe(1);
  });
});

describe("/healthz shows the count, read-only, and only when the daemon wired a counter", () => {
  it("carries sqliteBusy {count,lastAt} from the counter, in the plain body and in the event-loop body", async () => {
    const counter = new SqliteBusyCounter({ now: () => parseInstant("2026-11-23T20:00:00.000Z") });
    counter.record();
    const db = createDb();
    migrate(db, migrationsForFullTestDb);
    const { app } = createTestApp(db, { appDeps: { sqliteBusyCounter: counter } });
    const res = await app.request("/healthz");
    expect(res.status).toBe(200);
    const body = await res.json() as { status: string; sqliteBusy?: { count: number; lastAt: string | null } };
    expect(body.sqliteBusy).toEqual({ count: 1, lastAt: "2026-11-23T20:00:00.000Z" });
    counter.record();
    const again = await (await app.request("/healthz")).json() as { sqliteBusy?: { count: number } };
    expect(again.sqliteBusy?.count).toBe(2);
    db.close();
  });

  it("the event-loop body (the production one, with the monitor wired) carries it too", async () => {
    const { EventLoopMonitor } = await import("../src/domain/event-loop-monitor.js");
    const { createNodeEventLoopProbe } = await import("../src/adapters/node-event-loop-probe.js");
    const { nodeMonotonicClock } = await import("../src/adapters/node-monotonic-clock.js");
    const { systemClock } = await import("../src/adapters/system-clock.js");
    const counter = new SqliteBusyCounter({ now: () => parseInstant("2026-11-23T20:00:00.000Z") });
    counter.record();
    const db = createDb();
    migrate(db, migrationsForFullTestDb);
    const monitor = new EventLoopMonitor({ probe: createNodeEventLoopProbe(), monotonicClock: nodeMonotonicClock, clock: systemClock });
    try {
      const { app } = createTestApp(db, { eventLoopMonitor: monitor, appDeps: { sqliteBusyCounter: counter } });
      const body = await (await app.request("/healthz")).json() as { eventLoop?: unknown; sqliteBusy?: unknown };
      expect(body.eventLoop, "this is the monitor-wired body").toBeDefined();
      expect(body.sqliteBusy).toEqual({ count: 1, lastAt: "2026-11-23T20:00:00.000Z" });
    } finally {
      monitor.stop();
      db.close();
    }
  });

  it("with no counter wired the body is the legacy body: no sqliteBusy key", async () => {
    const db = createDb();
    migrate(db, migrationsForFullTestDb);
    const { app } = createTestApp(db);
    const body = await (await app.request("/healthz")).json() as Record<string, unknown>;
    expect(body["status"]).toBe("ok");
    expect("sqliteBusy" in body).toBe(false);
    db.close();
  });
});
