// workspaces-pocg.9 U7a: the rig event log behind a port, EventBus over it, and the transitional seam's censuses.
// The bus's own rules (what a readable payload is, the quarantine of a damaged row, who is told after a commit) run over an in-memory log; one
// contract table runs the SAME rows over the fake and the SQLite adapter; appendEventInTransaction is proved to ride the caller's transaction; a
// placement census pins where the SQL lives; and the seam's census pins that no NEW caller of eventBus.persistWithinTransaction appears (build-arch).

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { appendEventInTransaction, SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { EventBus, NotifyEnvelopeError } from "../src/domain/event-bus.js";
import type { RigEventLog, StoredEvent } from "../src/domain/rig-event-log.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import type { PersistedEvent, RigEvent } from "../src/domain/types.js";

const sqliteDb = (): Database.Database => { const db = createDb(); migrate(db, [coreSchema, eventsSchema]); return db; };
const RIG = mintRigId("rig-1");
const archived = (rigId = RIG): RigEvent => ({ type: "rig.archived", rigId });
const nodeEvent = (rigId = RIG, nodeId = mintNodeId("node-1")): RigEvent => ({ type: "node.removed", rigId, nodeId });

/** An in-memory log in the domain's words: the rows it holds are the ones the bus reads back. */
class FakeLog implements RigEventLog {
  readonly rows: StoredEvent[] = [];
  constructor(private readonly handle: object = {}) {}
  append(event: RigEvent): PersistedEvent {
    const seq = this.rows.length + 1;
    const rigId = "rigId" in event ? (event as { rigId: typeof RIG }).rigId : null;
    const nodeId = "nodeId" in event ? event.nodeId : null;
    const createdAt = `2026-05-04T00:00:${String(seq).padStart(2, "0")}Z`;
    this.rows.push({ seq, rigId, nodeId, type: event.type, payload: JSON.stringify(event), createdAt });
    return { ...event, seq, createdAt };
  }
  eventsAfter(seq: number): StoredEvent[] { return this.rows.filter((row) => row.seq > seq); }
  eventsForRigAfter(rigId: typeof RIG, seq: number): StoredEvent[] { return this.rows.filter((row) => row.seq > seq && row.rigId === rigId); }
  latestSeq(): number { return this.rows.at(-1)?.seq ?? 0; }
  sharesConnectionWith(handle: object): boolean { return handle === this.handle; }
}

describe("EventBus over a fake log (the bus's rules, no SQL)", () => {
  const bus = (log: FakeLog) => new EventBus(createDb(), Object.assign(log, { sharesConnectionWith: () => true }));
  it("a standalone emit is appended through the log and told to subscribers", () => {
    const log = new FakeLog();
    const b = bus(log);
    const heard: PersistedEvent[] = [];
    b.subscribe((event) => heard.push(event));
    const persisted = b.emit(archived());
    expect(log.rows).toHaveLength(1);
    expect(persisted.seq).toBe(1);
    expect(heard).toEqual([persisted]);
  });
  it("replay serves the readable rows in order, per rig or for all, and leaves out a damaged payload (OF-51)", () => {
    const log = new FakeLog();
    const b = bus(log);
    b.emit(archived(RIG));
    b.emit(archived(mintRigId("rig-2")));
    log.rows.push({ seq: 3, rigId: RIG, nodeId: null, type: "x", payload: "{not json", createdAt: "t" });
    log.rows.push({ seq: 4, rigId: RIG, nodeId: null, type: "x", payload: JSON.stringify({ no: "type" }), createdAt: "t" });
    b.emit(archived(RIG));
    expect(b.replaySince(0, RIG).map((event) => event.seq)).toEqual([1, 5]);
    expect(b.replayAll(0).map((event) => event.seq)).toEqual([1, 2, 5]);
    expect(b.replayAll(1).map((event) => event.seq)).toEqual([2, 5]);
  });
  it("latestSeq is the log's newest seq (0 when empty)", () => {
    const log = new FakeLog();
    const b = bus(log);
    expect(b.latestSeq()).toBe(0);
    b.emit(archived());
    expect(b.latestSeq()).toBe(1);
  });
  it("refuses a log that writes through another connection than the bus's own, at construction", () => {
    const own = sqliteDb(); const other = sqliteDb();
    expect(() => new EventBus(own, new SqliteRigEventLog(other))).toThrow(/same database connection/);
    expect(() => new EventBus(own, new SqliteRigEventLog(own))).not.toThrow();
    own.close(); other.close();
  });
});

describe("the notify envelope still requires every event persisted inside it to be registered (verify-screen2 N1)", () => {
  it("an emit inside withNotifyEnvelope that is not registered throws notify_registration_mismatch, and rolls the transaction back; a registered one commits", () => {
    const db = sqliteDb();
    const log = new SqliteRigEventLog(db);
    const bus = new EventBus(db, log);
    let refusal: unknown;
    try { bus.withNotifyEnvelope(() => { bus.emit(archived()); }); } catch (error) { refusal = error; }
    expect(refusal).toBeInstanceOf(NotifyEnvelopeError);
    expect(refusal).toMatchObject({ code: "notify_registration_mismatch" });
    expect(log.eventsAfter(0), "the unregistered emit rolled back with the envelope").toEqual([]);
    bus.withNotifyEnvelope((register) => { register(bus.emit(archived())); });
    expect(log.eventsAfter(0)).toHaveLength(1);
    db.close();
  });
});

describe("one contract table over the fake and the SQLite log", () => {
  const makers: Array<[string, () => RigEventLog]> = [["fake", () => new FakeLog()], ["sqlite", () => new SqliteRigEventLog(sqliteDb())]];
  for (const [name, make] of makers) {
    it(`${name}: append returns the stored seq and time; reads are oldest first, by rig and for all; latestSeq tracks`, () => {
      const log = make();
      expect(log.latestSeq()).toBe(0);
      const a = log.append(archived(RIG));
      const b = log.append(nodeEvent(mintRigId("rig-2")));
      const c = log.append(archived(RIG));
      expect([a.seq, b.seq, c.seq]).toEqual([1, 2, 3]);
      expect(typeof a.createdAt).toBe("string");
      expect(log.latestSeq()).toBe(3);
      expect(log.eventsAfter(0).map((row) => row.seq)).toEqual([1, 2, 3]);
      expect(log.eventsAfter(1).map((row) => row.seq)).toEqual([2, 3]);
      expect(log.eventsForRigAfter(RIG, 0).map((row) => row.seq)).toEqual([1, 3]);
      expect(log.eventsForRigAfter(RIG, 1).map((row) => row.seq)).toEqual([3]);
      const stored = log.eventsAfter(1)[0]!;
      expect(stored.createdAt, "the time a read row carries is the time the append returned").toBe(b.createdAt);
      expect(stored).toMatchObject({ seq: 2, rigId: mintRigId("rig-2"), nodeId: "node-1", type: "node.removed" });
      expect(JSON.parse(stored.payload)).toMatchObject({ type: "node.removed", nodeId: "node-1" });
    });
  }
});

describe("appendEventInTransaction rides the caller's transaction (adapter to adapter)", () => {
  it("commits with the caller's write and vanishes with its rollback; the caller tells subscribers after the commit", () => {
    const db = sqliteDb();
    const log = new SqliteRigEventLog(db);
    const bus = new EventBus(db, log);
    const heard: PersistedEvent[] = [];
    bus.subscribe((event) => heard.push(event));
    const committed = db.transaction(() => appendEventInTransaction(db, archived()))();
    expect(log.eventsAfter(0)).toHaveLength(1);
    expect(heard, "nothing is told until the caller does").toEqual([]);
    bus.notifySubscribers(committed);
    expect(heard).toEqual([committed]);
    expect(() => db.transaction(() => { appendEventInTransaction(db, archived()); throw new Error("rolled back"); })()).toThrow("rolled back");
    expect(log.eventsAfter(0), "the rolled-back append left no row").toHaveLength(1);
    db.close();
  });
  it("writes the same row the bus's own transitional path writes (one shape, two writers)", () => {
    const db = sqliteDb();
    const log = new SqliteRigEventLog(db);
    const bus = new EventBus(db, log);
    const viaBus = bus.persistWithinTransaction(nodeEvent());
    const viaAdapter = appendEventInTransaction(db, nodeEvent());
    const rows = log.eventsAfter(0);
    expect(rows.map((row) => [row.rigId, row.nodeId, row.type, row.payload])).toEqual([
      [RIG, "node-1", "node.removed", JSON.stringify(nodeEvent())], [RIG, "node-1", "node.removed", JSON.stringify(nodeEvent())],
    ]);
    expect([viaBus.seq, viaAdapter.seq]).toEqual([1, 2]);
    db.close();
  });
});

// ---- placement and the seam's censuses: every daemon source file, by a positional predicate -----------------------------------------
const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? walk(path) : /\.ts$/.test(name) ? [path] : [];
});
const SOURCES = walk(SRC).map((path) => ({ path: relative(SRC, path), text: readFileSync(path, "utf8") }));
const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("placement and the transitional seam", () => {
  it("the population is the daemon's whole source (positive control for every zero below)", () => {
    expect(SOURCES.length).toBeGreaterThan(500);
  });
  it("the SELECTs and the standalone INSERT of the log are in the adapter; the bus's reads are not SQL any more", () => {
    const adapter = code(SOURCES.find((file) => file.path === join("adapters", "sqlite-rig-event-log.ts"))!.text);
    expect(adapter).toMatch(/INSERT INTO events/);
    expect(adapter).toMatch(/FROM events WHERE seq > \?/);
    expect(adapter).toMatch(/SELECT MAX\(seq\)/);
    const bus = code(SOURCES.find((file) => file.path === join("domain", "event-bus.ts"))!.text);
    expect(/\bSELECT\b/.test(bus.replace(/SELECT created_at FROM events WHERE seq = \?/, "")), "no SELECT left in the bus except the transitional INSERT's read-back").toBe(false);
    expect(bus).toMatch(/INSERT INTO events/);
  });
  it("startup builds the bus over a log on the same connection", () => {
    expect(SOURCES.find((file) => file.path === "startup.ts")!.text).toMatch(/new EventBus\(db, new SqliteRigEventLog\(db\)\)/);
  });
  // TRANSITIONAL SEAM, ONLY-FALLS (build-arch, 2026-11-23): eventBus.persistWithinTransaction is the in-transaction path for domain files that open their
  // own transaction and are not ported yet. It converges only if callers move OFF it and none is added. A new caller fails here; a caller that moved
  // off must be deleted from this list (a stale entry fails too), so the list is the live census, falling to empty at U12d.
  // Each pinned caller names the pocg.9 unit that ports it (build-impl5's plan, units.json; the two files the plan did not list, rig-record-lifecycle and
  // rig-spec-source-service, are assigned to U12a by the CoS, 2026-11-23). The last unit is U12d: a caller with no unit, or a unit after U12d, would make
  // the census that the seam is gone by then unsatisfiable, so every entry must name one of the units below.
  // U5 has landed since the first pin: its two ADAPTERS now hold the calls the domain files held (adapter to domain, still the bus's path); they move to
  // appendEventInTransaction when the bus path goes, so they stay on this list as callers, not as additions.
  const SEAM_CALLERS: Record<string, string> = {
    "adapters/sqlite-classifier-leases.ts": "U5", "adapters/sqlite-project-classifications.ts": "U5", "domain/snapshot-capture.ts": "U4",
    "domain/stream-store.ts": "U7", "domain/inbox-handler.ts": "U11", "domain/queue-repository.ts": "U11", "domain/view-projector.ts": "U11",
    "domain/mission-control/mission-control-write-contract.ts": "U13", "domain/workflow-projector.ts": "U9", "domain/workflow-reconciliation.ts": "U9",
    "domain/workflow-runtime.ts": "U9", "domain/rigspec-instantiator.ts": "U10", "domain/session-reconciler.ts": "U12b",
    "domain/rig-edge-service.ts": "U12a", "domain/rig-lifecycle-service.ts": "U12a", "domain/rig-record-lifecycle.ts": "U12a", "domain/rig-spec-source-service.ts": "U12a",
    "domain/node-launcher.ts": "U12d", "domain/reconciler.ts": "U12d", "domain/seat-handover-service.ts": "U12d", "domain/seat-lifecycle-service.ts": "U12d",
    "domain/seat-restart-in-place.ts": "U12d",
  };
  const UNITS_BEFORE_OR_AT_U12D = ["U4", "U5", "U7", "U9", "U10", "U11", "U12a", "U12b", "U12d", "U13"];
  it("no file outside the pinned list calls persistWithinTransaction, and every pinned file still does (the list only falls)", () => {
    const callers = SOURCES.filter((file) => file.path !== join("domain", "event-bus.ts") && /persistWithinTransaction\(/.test(code(file.text))).map((file) => file.path.split("\\").join("/")).sort();
    const pinned = Object.keys(SEAM_CALLERS);
    expect(callers.filter((path) => !pinned.includes(path)), "a NEW caller of the transitional seam").toEqual([]);
    expect(pinned.filter((path) => !callers.includes(path)), "a pinned file no longer calls it: delete it from the list").toEqual([]);
    expect(callers).toHaveLength(pinned.length);
  });
  it("every pinned caller is assigned to a unit that lands by U12d (the census that the seam is gone is satisfiable), and both previously unlisted files are U12a", () => {
    for (const [path, unit] of Object.entries(SEAM_CALLERS)) expect(UNITS_BEFORE_OR_AT_U12D, path).toContain(unit);
    expect(SEAM_CALLERS["domain/rig-record-lifecycle.ts"]).toBe("U12a");
    expect(SEAM_CALLERS["domain/rig-spec-source-service.ts"]).toBe("U12a");
  });
});
