// workspaces-pocg.9 U7a: the rig event log behind a port, EventBus over it, and the transitional seam's censuses.
// The bus's own rules (what a readable payload is, the quarantine of a damaged row, who is told after a commit) run over an in-memory log; one
// contract table runs the SAME rows over the fake and the SQLite adapter; appendEventInTransaction is proved to ride the caller's transaction; a
// placement census pins where the SQL lives; and the seam's census pins that no NEW caller of eventBus.persistWithinTransaction appears (build-arch).

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { appendEventInTransaction, sqliteConnectionForEventBus, sqliteConnectionForEventLog, SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { sqliteConnectionOf } from "../src/adapters/sqlite-connection-identity.js";
import { sqliteConnectionForSeatStartupFacts, SqliteSeatStartupFacts } from "../src/adapters/sqlite-seat-startup-facts.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { RigEventLog, StoredEvent } from "../src/domain/rig-event-log.js";
import type { SeatStartupFacts } from "../src/domain/seat-startup-facts.js";
import { UNAVAILABLE_SESSION_RECORDS } from "../src/domain/session-records.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId, type NodeId } from "../src/domain/node-id.js";
import type { PersistedEvent, RigEvent } from "../src/domain/rig-event-types.js";
import { parseInstant, storedTimeOf, type Instant, type StoredTime } from "../src/domain/time-values.js";
import { readSeatSkillDrift } from "../src/domain/seat-skill-drift.js";
import { must } from "./helpers/must.js";

const sqliteDb = (): Database.Database => { const db = createDb(); migrate(db, [coreSchema, eventsSchema]); return db; };
const RIG = mintRigId("rig-1");
const archived = (rigId = RIG): RigEvent => ({ type: "rig.archived", rigId });
const nodeEvent = (rigId = RIG, nodeId = mintNodeId("node-1")): RigEvent => ({ type: "node.removed", rigId, nodeId });

/** An in-memory log in the domain's words: the rows it holds are the ones the bus reads back. */
class FakeLog implements RigEventLog {
  readonly rows: StoredEvent[] = [];
  private closed = false;
  private writesFail = false;
  close(): void { this.closed = true; }
  failWrites(): void { this.writesFail = true; }
  append(event: RigEvent): PersistedEvent {
    if (this.closed) throw new Error("event log closed");
    if (this.writesFail) throw new Error("event write failed");
    const seq = this.rows.length + 1;
    const rigId = "rigId" in event ? (event as { rigId: typeof RIG }).rigId : null;
    const nodeId = "nodeId" in event ? event.nodeId : null;
    const createdAt = `2026-05-04T00:00:${String(seq).padStart(2, "0")}Z`;
    this.rows.push({ seq, rigId, nodeId, type: event.type, payload: JSON.stringify(event), createdAt: storedTimeOf(createdAt) });
    return { ...event, seq, createdAt };
  }
  eventsAfter(seq: number): StoredEvent[] { return this.rows.filter((row) => row.seq > seq); }
  eventsForRigAfter(rigId: typeof RIG, seq: number): StoredEvent[] { return this.rows.filter((row) => row.seq > seq && row.rigId === rigId); }
  latestSeq(): number { return this.rows.at(-1)?.seq ?? 0; }
  private ofType(type: string): StoredEvent[] { return this.rows.filter((row) => row.type === type); }
  private activity(nodeId: string): { row: StoredEvent; activity: { rawEvent?: string; eventAt?: string } }[] {
    return this.ofType("agent.activity").filter((row) => row.nodeId === nodeId).map((row) => ({ row, activity: (JSON.parse(row.payload) as { activity: { rawEvent?: string; eventAt?: string } }).activity }));
  }
  hasAgentBoundarySince(nodeId: string, since: Instant): boolean { return this.hasAgentActivityOfKindsSince(nodeId, ["Stop", "UserPromptSubmit"], since); }
  hasAgentActivityOfKindsSince(nodeId: string, rawEvents: readonly string[], since: Instant): boolean {
    return this.activity(nodeId).some(({ activity }) => rawEvents.includes(activity.rawEvent ?? "") && (activity.eventAt ?? "") > since);
  }
  recentAgentActivityPayloads(nodeId: string, limit: number): string[] { return this.activity(nodeId).map(({ row }) => row.payload).reverse().slice(0, limit); }
  latestSeatSkillsDriftObservation(nodeId: string): { payload: string; createdAt: StoredTime } | undefined {
    const row = this.ofType("seat.skills_drift_observed").filter((r) => r.nodeId === nodeId).at(-1);
    return row ? { payload: row.payload, createdAt: row.createdAt } : undefined;
  }
  freshLaunchEvents(rigId: typeof RIG): { nodeId: NodeId | null; payload: string }[] { return this.ofType("seat.fresh_launched").filter((r) => r.rigId === rigId).map((r) => ({ nodeId: r.nodeId, payload: r.payload })); }
  restoreStartedEvent(seq: number): StoredEvent | undefined { return this.ofType("restore.started").find((r) => r.seq === seq); }
  nextRestoreStartedSeq(rigId: typeof RIG, afterSeq: number): number | undefined { return this.ofType("restore.started").find((r) => r.rigId === rigId && r.seq > afterSeq)?.seq; }
  firstRestoreCompletedBetween(rigId: typeof RIG, afterSeq: number, beforeSeq: number | undefined): StoredEvent | undefined {
    return this.ofType("restore.completed").find((r) => r.rigId === rigId && r.seq > afterSeq && (beforeSeq === undefined || r.seq < beforeSeq));
  }
  restoreReconciliationsOfAttempt(rigId: typeof RIG, attemptId: number): StoredEvent[] {
    return this.ofType("restore.outcome_reconciled").filter((r) => { try { return r.rigId === rigId && (JSON.parse(r.payload) as { attemptId?: number }).attemptId === attemptId; } catch { return false; } });
  }
  damagedRestoreReconciliationSeqs(rigId: typeof RIG, afterSeq: number, beforeSeq: number | undefined): number[] {
    return this.ofType("restore.outcome_reconciled").filter((r) => { if (r.rigId !== rigId || r.seq <= afterSeq || (beforeSeq !== undefined && r.seq >= beforeSeq)) return false; try { JSON.parse(r.payload); return false; } catch { return true; } }).map((r) => r.seq);
  }
  private newestFirst(rows: StoredEvent[], limit?: number): StoredEvent[] { const out = [...rows].reverse(); return limit === undefined ? out : out.slice(0, limit); }
  nodeEventsNewestFirst(nodeId: string, types: readonly string[], limit?: number): StoredEvent[] { return this.newestFirst(this.rows.filter((r) => r.nodeId === nodeId && types.includes(r.type)), limit); }
  rigEventsNewestFirst(rigId: typeof RIG, types: readonly string[], limit?: number): StoredEvent[] { return this.newestFirst(this.rows.filter((r) => r.rigId === rigId && types.includes(r.type)), limit); }
  eventsNewestFirst(types: readonly string[], limit?: number): StoredEvent[] { return this.newestFirst(this.rows.filter((r) => types.includes(r.type)), limit); }
  eventsOfTypesByNode(types: readonly string[]): StoredEvent[] {
    return this.newestFirst(this.rows.filter((r) => types.includes(r.type))).sort((a, b) => (a.nodeId ?? "") < (b.nodeId ?? "") ? -1 : (a.nodeId ?? "") > (b.nodeId ?? "") ? 1 : b.seq - a.seq);
  }
  latestRestoreCompletedAfter(rigId: typeof RIG, afterSeq: number): StoredEvent | undefined { return this.ofType("restore.completed").filter((r) => r.rigId === rigId && r.seq > afterSeq).at(-1); }
  private readable(payload: string): { attemptId?: unknown } | undefined { try { return JSON.parse(payload) as { attemptId?: unknown }; } catch { return undefined; } }
  latestNodeReconciliationOfAttempt(rigId: typeof RIG, nodeId: string, attemptId: number): StoredEvent | undefined {
    return this.ofType("restore.outcome_reconciled").filter((r) => r.rigId === rigId && r.nodeId === nodeId && this.readable(r.payload)?.attemptId === attemptId).at(-1);
  }
  latestDamagedNodeReconciliationSeqAfter(rigId: typeof RIG, nodeId: string, afterSeq: number): number | undefined {
    return this.ofType("restore.outcome_reconciled").filter((r) => r.rigId === rigId && r.nodeId === nodeId && r.seq > afterSeq && this.readable(r.payload) === undefined).at(-1)?.seq;
  }
}

describe("EventBus over a fake log (the bus's rules, no SQL)", () => {
  const bus = (log: FakeLog) => new EventBus(log);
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
    log.rows.push({ seq: 3, rigId: RIG, nodeId: null, type: "x", payload: "{not json", createdAt: storedTimeOf("t") });
    log.rows.push({ seq: 4, rigId: RIG, nodeId: null, type: "x", payload: JSON.stringify({ no: "type" }), createdAt: storedTimeOf("t") });
    b.emit(archived(RIG));
    expect(b.replaySince(0, RIG).map((event) => event.seq)).toEqual([1, 5]);
    expect(b.replayAll(0).map((event) => event.seq)).toEqual([1, 2, 5, 6, 7]);
    expect(b.replayAll(1).map((event) => event.seq)).toEqual([2, 5, 6, 7]);
  });
  it("latestSeq is the log's newest seq (0 when empty)", () => {
    const log = new FakeLog();
    const b = bus(log);
    expect(b.latestSeq()).toBe(0);
    b.emit(archived());
    expect(b.latestSeq()).toBe(1);
  });
  it("identifies SQLite connection ownership at the adapter edge (EventBus and RigEventLog carry no connection identity methods)", () => {
    const own = sqliteDb(); const other = sqliteDb();
    const log = new SqliteRigEventLog(own);
    const b = new EventBus(log);
    expect(sqliteConnectionForEventLog(log).sharesConnectionWith(own)).toBe(true);
    expect(sqliteConnectionForEventLog(log).sharesConnectionWith(other)).toBe(false);
    expect(sqliteConnectionForEventBus(b).sharesConnectionWith(own)).toBe(true);
    expect(sqliteConnectionForEventBus(b).sharesConnectionWith(other)).toBe(false);
    expect(sqliteConnectionForEventBus(b).isConnectionSharedBy(sqliteConnectionForEventLog(new SqliteRigEventLog(own)))).toBe(true);
    expect(sqliteConnectionForEventBus(b).isConnectionSharedBy(sqliteConnectionForEventLog(new SqliteRigEventLog(other)))).toBe(false);
    const fakeLogA = new FakeLog();
    const fakeLogB = new FakeLog();
    const fakeBusA = new EventBus(fakeLogA);
    const fakeBusB = new EventBus(fakeLogB);
    expect(sqliteConnectionForEventLog(fakeLogA).sharesConnectionWith(own)).toBe(false);
    expect(sqliteConnectionForEventLog(fakeLogA).sharesConnectionWith(undefined)).toBe(false);
    expect(sqliteConnectionForEventLog(fakeLogA).sharesConnectionWith(null)).toBe(false);
    expect(sqliteConnectionForEventBus(fakeBusA).sharesConnectionWith(own)).toBe(false);
    expect(sqliteConnectionForEventBus(fakeBusA).isConnectionSharedBy(sqliteConnectionForEventLog(log))).toBe(false);
    // F2 negative pins: unknown logs never match each other, UNAVAILABLE_SESSION_RECORDS, or any always-true peer.
    expect(sqliteConnectionForEventLog(fakeLogA).isConnectionSharedBy(sqliteConnectionForEventLog(fakeLogB))).toBe(false);
    expect(sqliteConnectionForEventLog(fakeLogB).isConnectionSharedBy(sqliteConnectionForEventLog(fakeLogA))).toBe(false);
    expect(sqliteConnectionForEventBus(fakeBusA).isConnectionSharedBy(sqliteConnectionForEventBus(fakeBusB))).toBe(false);
    expect(sqliteConnectionForEventLog(fakeLogA).isConnectionSharedBy(sqliteConnectionOf(UNAVAILABLE_SESSION_RECORDS))).toBe(false);
    expect(sqliteConnectionForEventBus(fakeBusA).isConnectionSharedBy(sqliteConnectionOf(UNAVAILABLE_SESSION_RECORDS))).toBe(false);
    expect(sqliteConnectionOf(UNAVAILABLE_SESSION_RECORDS).isConnectionSharedBy(sqliteConnectionForEventLog(fakeLogA))).toBe(false);
    expect(sqliteConnectionOf(UNAVAILABLE_SESSION_RECORDS).isConnectionSharedBy(sqliteConnectionForEventBus(fakeBusA))).toBe(false);
    expect(sqliteConnectionForEventLog(fakeLogA).isConnectionSharedBy({ sharesConnectionWith: () => true })).toBe(false);
    // Same fail-closed rule for SqliteSeatStartupFacts.
    const ownFacts = new SqliteSeatStartupFacts(own);
    const fakeFacts: SeatStartupFacts = { contextPollingCandidates: () => [], latestSessionNamed: () => undefined };
    expect(sqliteConnectionForSeatStartupFacts(ownFacts).sharesConnectionWith(own)).toBe(true);
    expect(sqliteConnectionForSeatStartupFacts(ownFacts).sharesConnectionWith(other)).toBe(false);
    expect(sqliteConnectionForSeatStartupFacts(ownFacts).sharesConnectionWith(undefined)).toBe(false);
    expect(sqliteConnectionForSeatStartupFacts(fakeFacts).sharesConnectionWith(own)).toBe(false);
    expect(sqliteConnectionForSeatStartupFacts(fakeFacts).sharesConnectionWith(undefined)).toBe(false);
    own.close(); other.close();
  });
});

describe("one contract table over the fake and the SQLite log", () => {
  const makers: [string, () => RigEventLog][] = [["fake", () => new FakeLog()], ["sqlite", () => new SqliteRigEventLog(sqliteDb())]];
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
      const stored = must(log.eventsAfter(1)[0]);
      expect(stored.createdAt, "the time a read row carries is the time the append returned").toEqual(storedTimeOf(b.createdAt));
      expect(stored).toMatchObject({ seq: 2, rigId: mintRigId("rig-2"), nodeId: "node-1", type: "node.removed" });
      expect(JSON.parse(stored.payload)).toMatchObject({ type: "node.removed", nodeId: "node-1" });
    });
  }
});

// ---- the question methods (workspaces-pocg.9 U7b): one table over the fake and the SQLite log; rows are seeded as raw stored events --------------
interface Seed { rigId: string | null; nodeId: string | null; type: string; payload: string; createdAt: string }
describe("the question methods answer what the SQL they replaced answered (one table over the fake and the SQLite log)", () => {
  const N1 = mintNodeId("n1"); const N2 = mintNodeId("n2"); const R2 = mintRigId("rig-2");
  const makers: [string, () => { log: RigEventLog; seed: (row: Seed) => void }][] = [
    ["fake", () => { const log = new FakeLog(); return { log, seed: (row) => { log.rows.push({ seq: log.rows.length + 1, rigId: row.rigId === null ? null : mintRigId(row.rigId), nodeId: row.nodeId === null ? null : mintNodeId(row.nodeId), type: row.type, payload: row.payload, createdAt: storedTimeOf(row.createdAt) }); } }; }],
    ["sqlite", () => { const db = sqliteDb(); return { log: new SqliteRigEventLog(db), seed: (row) => { db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)").run(row.rigId, row.nodeId, row.type, row.payload, row.createdAt); } }; }],
  ];
  const activity = (nodeId: string, rawEvent: string, eventAt: string, state = "idle"): Seed => ({ rigId: "rig-1", nodeId, type: "agent.activity", payload: JSON.stringify({ type: "agent.activity", activity: { state, rawEvent, eventAt } }), createdAt: eventAt });
  for (const [name, make] of makers) {
    it(`${name}: the agent-activity questions are per node, by hook and by eventAt, and the recent payloads are newest first and limited`, () => {
      const { log, seed } = make();
      seed(activity("n1", "PostToolUse", "2026-05-04T10:00:00.000Z", "running"));
      seed(activity("n1", "Stop", "2026-05-04T10:05:00.000Z"));
      seed(activity("n2", "UserPromptSubmit", "2026-05-04T11:00:00.000Z"));
      seed(activity("n1", "Notification", "2026-05-04T12:00:00.000Z", "needs_input"));
      expect(log.hasAgentBoundarySince(N1, parseInstant("2026-05-04T10:04:00.000Z"))).toBe(true);
      expect(log.hasAgentBoundarySince(N1, parseInstant("2026-05-04T10:05:00.000Z")), "strictly after").toBe(false);
      expect(log.hasAgentBoundarySince(N1, parseInstant("2026-05-04T09:00:00.000Z")), "a Stop exists after 09:00").toBe(true);
      expect(log.hasAgentBoundarySince(N2, parseInstant("2026-05-04T10:59:00.000Z")), "another node's own boundary").toBe(true);
      expect(log.hasAgentActivityOfKindsSince(N1, ["PostToolUse"], parseInstant("2026-05-04T09:00:00.000Z"))).toBe(true);
      expect(log.hasAgentActivityOfKindsSince(N1, ["PostToolUse"], parseInstant("2026-05-04T10:00:00.000Z"))).toBe(false);
      expect(log.hasAgentActivityOfKindsSince(N1, ["Notification"], parseInstant("2026-05-04T11:59:00.000Z")), "a hook outside the boundary pair").toBe(true);
      expect(log.hasAgentActivityOfKindsSince(N1, ["SessionStart"], parseInstant("2026-05-04T00:00:00.000Z")), "no such hook").toBe(false);
      const recent = log.recentAgentActivityPayloads(N1, 2).map((payload) => (JSON.parse(payload) as { activity: { rawEvent: string } }).activity.rawEvent);
      expect(recent).toEqual(["Notification", "Stop"]);
      expect(log.recentAgentActivityPayloads(N2, 5)).toHaveLength(1);
    });
    it(`${name}: the newest skills-drift observation of a node, with its recorded time; nothing for another node`, () => {
      const { log, seed } = make();
      seed({ rigId: "rig-1", nodeId: "n1", type: "seat.skills_drift_observed", payload: '{"first":true}', createdAt: "2026-05-04T10:00:00.000Z" });
      seed({ rigId: "rig-1", nodeId: "n1", type: "seat.skills_drift_observed", payload: '{"second":true}', createdAt: "2026-05-04T11:00:00.000Z" });
      expect(log.latestSeatSkillsDriftObservation(N1)).toEqual({ payload: '{"second":true}', createdAt: { at: "2026-05-04T11:00:00.000Z", text: "2026-05-04T11:00:00.000Z" } });
      expect(log.latestSeatSkillsDriftObservation(N2)).toBeUndefined();
    });
    it(`${name}: a drift's observedAt is the text the log holds, read as a StoredTime (workspaces-pocg.15)`, () => {
      const { log, seed } = make();
      const payload = JSON.stringify({ extra: ["x"], missing: [], specSource: "rig.yaml", startupSource: "stored", fix: "rig seat restart" });
      seed({ rigId: "rig-1", nodeId: "n1", type: "seat.skills_drift_observed", payload, createdAt: "2026-05-04 11:00:00" });
      expect(log.latestSeatSkillsDriftObservation(N1)?.createdAt).toEqual({ at: "2026-05-04T11:00:00.000Z", text: "2026-05-04 11:00:00" });
      expect(readSeatSkillDrift(log, N1)?.observedAt).toBe("2026-05-04 11:00:00");
    });
    it(`${name}: the fresh launches of a rig, oldest first, with the node column and the payload as stored`, () => {
      const { log, seed } = make();
      seed({ rigId: "rig-1", nodeId: "n1", type: "seat.fresh_launched", payload: '{"a":1}', createdAt: "2026-05-04T10:00:00.000Z" });
      seed({ rigId: "rig-2", nodeId: "n2", type: "seat.fresh_launched", payload: '{"b":2}', createdAt: "2026-05-04T10:01:00.000Z" });
      seed({ rigId: "rig-1", nodeId: null, type: "seat.fresh_launched", payload: "{damaged", createdAt: "2026-05-04T10:02:00.000Z" });
      expect(log.freshLaunchEvents(RIG)).toEqual([{ nodeId: N1, payload: '{"a":1}' }, { nodeId: null, payload: "{damaged" }]);
      expect(log.freshLaunchEvents(R2)).toEqual([{ nodeId: N2, payload: '{"b":2}' }]);
    });
    it(`${name}: the restore questions find an attempt, the next attempt, its completion inside the window, its reconciliations and its damaged ones`, () => {
      const { log, seed } = make();
      const at = (n: number) => `2026-05-04T10:0${String(n)}:00.000Z`;
      seed({ rigId: "rig-1", nodeId: null, type: "restore.started", payload: '{"attempt":1}', createdAt: at(0) });                  // seq 1
      seed({ rigId: "rig-1", nodeId: null, type: "restore.completed", payload: '{"result":"one"}', createdAt: at(1) });              // seq 2
      seed({ rigId: "rig-1", nodeId: "n1", type: "restore.outcome_reconciled", payload: '{"attemptId":1,"nodeId":"n1"}', createdAt: at(2) }); // seq 3
      seed({ rigId: "rig-1", nodeId: "n1", type: "restore.outcome_reconciled", payload: "{damaged", createdAt: at(3) });             // seq 4
      seed({ rigId: "rig-1", nodeId: null, type: "restore.started", payload: '{"attempt":2}', createdAt: at(4) });                  // seq 5
      seed({ rigId: "rig-1", nodeId: "n1", type: "restore.outcome_reconciled", payload: '{"attemptId":2,"nodeId":"n1"}', createdAt: at(5) }); // seq 6
      seed({ rigId: "rig-1", nodeId: null, type: "restore.completed", payload: '{"result":"two"}', createdAt: at(6) });              // seq 7
      seed({ rigId: "rig-2", nodeId: null, type: "restore.started", payload: '{"other":true}', createdAt: at(7) });                 // seq 8
      expect(log.restoreStartedEvent(1)).toMatchObject({ seq: 1, rigId: RIG, type: "restore.started", payload: '{"attempt":1}', createdAt: storedTimeOf(at(0)) });
      expect(log.restoreStartedEvent(2), "a seq that is not a restore.started").toBeUndefined();
      expect(log.restoreStartedEvent(99)).toBeUndefined();
      expect(log.nextRestoreStartedSeq(RIG, 1)).toBe(5);
      expect(log.nextRestoreStartedSeq(RIG, 5), "the other rig's attempt is not this rig's next").toBeUndefined();
      expect(log.firstRestoreCompletedBetween(RIG, 1, 5)?.seq).toBe(2);
      expect(log.firstRestoreCompletedBetween(RIG, 1, undefined)?.seq).toBe(2);
      expect(log.firstRestoreCompletedBetween(RIG, 5, undefined)?.seq).toBe(7);
      expect(log.firstRestoreCompletedBetween(RIG, 2, 5), "none inside the window").toBeUndefined();
      expect(log.restoreReconciliationsOfAttempt(RIG, 1).map((row) => row.seq)).toEqual([3]);
      expect(log.restoreReconciliationsOfAttempt(RIG, 2).map((row) => row.seq)).toEqual([6]);
      expect(log.damagedRestoreReconciliationSeqs(RIG, 1, 5)).toEqual([4]);
      expect(log.damagedRestoreReconciliationSeqs(RIG, 1, undefined)).toEqual([4]);
      expect(log.damagedRestoreReconciliationSeqs(RIG, 4, undefined), "strictly after").toEqual([]);
      expect(log.damagedRestoreReconciliationSeqs(RIG, 1, 4), "strictly before").toEqual([]);
    });
    // ---- workspaces-4h0f E1: the questions the nine remaining single-table readers ask ------------------------------------------------------------
    it(`${name}: newest-first reads of a node's, a rig's and every rig's events of the named types, limited when asked`, () => {
      const { log, seed } = make();
      const at = (n: number) => `2026-05-04T11:0${String(n)}:00.000Z`;
      seed({ rigId: "rig-1", nodeId: "n1", type: "node.startup_pending", payload: '{"a":1}', createdAt: at(0) }); // seq 1
      seed({ rigId: "rig-1", nodeId: "n2", type: "node.startup_ready", payload: '{"b":2}', createdAt: at(1) });   // seq 2
      seed({ rigId: "rig-1", nodeId: "n1", type: "node.startup_failed", payload: "{damaged", createdAt: at(2) });  // seq 3
      seed({ rigId: "rig-2", nodeId: "n1", type: "node.startup_ready", payload: '{"c":3}', createdAt: at(3) });   // seq 4
      seed({ rigId: "rig-1", nodeId: "n1", type: "agent.activity", payload: '{"d":4}', createdAt: at(4) });       // seq 5
      seed({ rigId: "rig-1", nodeId: null, type: "restore.completed", payload: '{"e":5}', createdAt: at(5) });    // seq 6
      const STARTUP = ["node.startup_pending", "node.startup_ready", "node.startup_failed"];
      const seqs = (rows: StoredEvent[]) => rows.map((row) => row.seq);
      expect(seqs(log.nodeEventsNewestFirst(N1, STARTUP)), "this node only, these types only, newest first").toEqual([4, 3, 1]);
      expect(seqs(log.nodeEventsNewestFirst(N1, STARTUP, 1))).toEqual([4]);
      expect(seqs(log.nodeEventsNewestFirst(N1, ["node.startup_ready"], 2))).toEqual([4]);
      expect(log.nodeEventsNewestFirst(mintNodeId("n9"), STARTUP)).toEqual([]);
      expect(log.nodeEventsNewestFirst(N1, STARTUP, 1)[0]).toMatchObject({ seq: 4, rigId: R2, nodeId: N1, type: "node.startup_ready", payload: '{"c":3}', createdAt: storedTimeOf(at(3)) });
      expect(seqs(log.rigEventsNewestFirst(RIG, STARTUP)), "this rig only").toEqual([3, 2, 1]);
      expect(seqs(log.rigEventsNewestFirst(RIG, ["restore.completed", "node.startup_ready"], 1))).toEqual([6]);
      expect(seqs(log.eventsNewestFirst(["node.startup_ready"]))).toEqual([4, 2]);
      expect(seqs(log.eventsNewestFirst(["node.startup_ready", "agent.activity"], 2))).toEqual([5, 4]);
      expect(seqs(log.eventsOfTypesByNode(STARTUP)), "grouped by node id, newest first inside each node").toEqual([4, 3, 1, 2]);
    });
    it(`${name}: the newest completion after an attempt, and a node's own reconciliation of it, readable or damaged`, () => {
      const { log, seed } = make();
      const at = (n: number) => `2026-05-04T12:0${String(n)}:00.000Z`;
      seed({ rigId: "rig-1", nodeId: null, type: "restore.started", payload: '{"attempt":1}', createdAt: at(0) });                    // seq 1
      seed({ rigId: "rig-1", nodeId: null, type: "restore.completed", payload: '{"result":"first"}', createdAt: at(1) });              // seq 2
      seed({ rigId: "rig-1", nodeId: "n1", type: "restore.outcome_reconciled", payload: '{"attemptId":1,"n":"a"}', createdAt: at(2) }); // seq 3
      seed({ rigId: "rig-1", nodeId: "n2", type: "restore.outcome_reconciled", payload: '{"attemptId":1,"n":"b"}', createdAt: at(3) }); // seq 4
      seed({ rigId: "rig-1", nodeId: "n1", type: "restore.outcome_reconciled", payload: '{"attemptId":1,"n":"c"}', createdAt: at(4) }); // seq 5
      seed({ rigId: "rig-1", nodeId: "n1", type: "restore.outcome_reconciled", payload: "{damaged", createdAt: at(5) });               // seq 6
      seed({ rigId: "rig-1", nodeId: null, type: "restore.completed", payload: '{"result":"second"}', createdAt: at(6) });             // seq 7
      seed({ rigId: "rig-2", nodeId: null, type: "restore.completed", payload: '{"result":"other"}', createdAt: at(7) });              // seq 8
      seed({ rigId: "rig-2", nodeId: "n1", type: "restore.outcome_reconciled", payload: "{damaged", createdAt: at(8) });               // seq 9
      expect(log.latestRestoreCompletedAfter(RIG, 1)?.seq, "the newest, not the first").toBe(7);
      expect(log.latestRestoreCompletedAfter(RIG, 7), "strictly after").toBeUndefined();
      expect(log.latestRestoreCompletedAfter(R2, 0)?.payload).toBe('{"result":"other"}');
      expect(log.latestNodeReconciliationOfAttempt(RIG, N1, 1)?.seq, "this node's newest readable one").toBe(5);
      expect(log.latestNodeReconciliationOfAttempt(RIG, N2, 1)?.seq).toBe(4);
      expect(log.latestNodeReconciliationOfAttempt(RIG, N1, 2)).toBeUndefined();
      expect(log.latestDamagedNodeReconciliationSeqAfter(RIG, N1, 1)).toBe(6);
      expect(log.latestDamagedNodeReconciliationSeqAfter(RIG, N1, 6), "strictly after").toBeUndefined();
      expect(log.latestDamagedNodeReconciliationSeqAfter(RIG, N2, 0), "another node's damage is not this node's").toBeUndefined();
      expect(log.latestDamagedNodeReconciliationSeqAfter(R2, N1, 0), "another rig's damage is not this rig's").toBe(9);
    });
  }
});

// ---- workspaces-4h0f E1: reads by type keep the 084 partial indexes (a bound parameter never matches a partial index's condition) ----------------
describe("the by-type reads name their types as SQL literals, so the partial event indexes still serve them", () => {
  /** The plan's steps as SQLite names them (the opcode ids move with the selected columns, so they are left out). */
  const details = (db: Database.Database, sql: string, args: unknown[]): string =>
    (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((step) => step.detail).join(" | ");
  const plansOf = (db: Database.Database, read: () => unknown): string[] => {
    const original = db.prepare.bind(db);
    const seen: { sql: string; args: unknown[] }[] = [];
    db.prepare = ((sql: string) => {
      const statement = original(sql);
      const all = statement.all.bind(statement);
      statement.all = (...args: unknown[]) => { seen.push({ sql, args }); return all(...args); };
      return statement;
    }) as typeof db.prepare;
    try { read(); } finally { db.prepare = original; }
    return seen.map(({ sql, args }) => details(db, sql, args));
  };
  it("the fleet proof read and the rig's restore-outcome read plan exactly as the literal SQL they replaced (084 partial indexes stay eligible)", () => {
    const db = createDb(); migrate(db, ALL_MIGRATIONS);
    const log = new SqliteRigEventLog(db);
    const plan = (sql: string, ...args: unknown[]) => details(db, sql, args);
    // The statements of buildOrientedMap and seat-attention-reconciler at release-7 9c932559c, verbatim.
    const [proof] = plansOf(db, () => log.eventsOfTypesByNode(["node.startup_challenged", "node.startup_proof_skipped", "node.startup_proof_verified", "node.startup_proof_rejected"]));
    expect(proof).toBe(plan("SELECT node_id, type, payload, seq FROM events WHERE type IN ('node.startup_challenged','node.startup_proof_skipped','node.startup_proof_verified','node.startup_proof_rejected') ORDER BY node_id, seq DESC"));
    const [restore] = plansOf(db, () => log.rigEventsNewestFirst(RIG, ["restore.completed", "restore.subset_completed", "restore.outcome_reconciled"]));
    expect(restore).toBe(plan("SELECT type, payload FROM events WHERE rig_id = ? AND type IN ('restore.completed', 'restore.subset_completed', 'restore.outcome_reconciled') ORDER BY seq DESC", RIG));
    db.close();
  });
  it("only event type names reach the SQL: anything else, and an empty list, is refused before a statement is prepared", () => {
    const log = new SqliteRigEventLog(sqliteDb());
    for (const bad of ["node.startup_ready') OR ('1'='1", "x", "Node.Ready", ""]) {
      expect(() => log.eventsNewestFirst([bad]), bad).toThrow(/not an event type name/);
    }
    expect(() => log.nodeEventsNewestFirst(mintNodeId("n1"), [])).toThrow(/at least one type/);
    expect(log.eventsNewestFirst(["node.startup_ready", "seat.restart_in_place_started"])).toEqual([]);
  });
});

describe("appendEventInTransaction rides the caller's transaction (adapter to adapter)", () => {
  const harnesses = [
    {
      name: "fake",
      make: () => {
        const log = new FakeLog();
        return {
          log,
          appendInTx: (event: RigEvent): PersistedEvent => log.append(event),
          run: <T>(fn: () => T): T => {
            const before = [...log.rows];
            try { return fn(); }
            catch (error) { log.rows.splice(0, log.rows.length, ...before); throw error; }
          },
          failWrites: () => { log.failWrites(); },
          close: () => { log.close(); },
        };
      },
    },
    {
      name: "SQLite",
      make: () => {
        const db = sqliteDb();
        return {
          log: new SqliteRigEventLog(db),
          appendInTx: (event: RigEvent): PersistedEvent => appendEventInTransaction(db, event),
          run: <T>(fn: () => T): T => db.transaction(fn)(),
          failWrites: () => { db.exec("DROP TABLE events"); },
          close: () => { if (db.open) db.close(); },
        };
      },
    },
  ];
  for (const { name, make } of harnesses) {
    it(`${name}: in-transaction append commits and rolls back with sequence and stored time`, () => {
      const { log, appendInTx, run, close } = make();
      try {
        const standalone = log.append(archived());
        expect(() => run(() => {
          appendInTx(nodeEvent());
          throw new Error("rollback caller");
        })).toThrow("rollback caller");
        expect(log.latestSeq()).toBe(standalone.seq);
        expect(log.eventsAfter(0)).toHaveLength(1);
        const committed = run(() => appendInTx(nodeEvent()));
        const row = log.eventsAfter(standalone.seq)[0];
        expect(committed.seq).toBe(standalone.seq + 1);
        expect(row?.createdAt).toEqual(storedTimeOf(committed.createdAt));
        expect(typeof committed.createdAt).toBe(typeof standalone.createdAt);
        expect(row).toMatchObject({ seq: committed.seq, type: committed.type });
      } finally { close(); }
    });
    it(`${name}: in-transaction append reports a failed write`, () => {
      const { appendInTx, run, failWrites, close } = make();
      try { failWrites(); expect(() => run(() => appendInTx(nodeEvent()))).toThrow(); }
      finally { close(); }
    });
    it(`${name}: in-transaction append reports a closed backend`, () => {
      const { appendInTx, close } = make();
      close();
      expect(() => appendInTx(nodeEvent())).toThrow();
    });
    it(`${name}: adapter append works outside an explicit transaction too`, () => {
      const { appendInTx, close } = make();
      try { expect(appendInTx(nodeEvent()).seq).toBe(1); }
      finally { close(); }
    });
  }
  it("commits with the caller's write and vanishes with its rollback; the caller tells subscribers after the commit", () => {
    const db = sqliteDb();
    const log = new SqliteRigEventLog(db);
    const bus = new EventBus(log);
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
  it("appendEventInTransaction writes the exact same row shape as SqliteRigEventLog.append", () => {
    const db = sqliteDb();
    const log = new SqliteRigEventLog(db);
    const viaLog = log.append(nodeEvent());
    const viaAdapter = appendEventInTransaction(db, nodeEvent());
    const rows = log.eventsAfter(0);
    expect(rows.map((row) => [row.rigId, row.nodeId, row.type, row.payload])).toEqual([
      [RIG, "node-1", "node.removed", JSON.stringify(nodeEvent())], [RIG, "node-1", "node.removed", JSON.stringify(nodeEvent())],
    ]);
    expect([viaLog.seq, viaAdapter.seq]).toEqual([1, 2]);
    db.close();
  });
});

// ---- placement and the seam's censuses: every daemon source file, by a positional predicate -----------------------------------------
const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? walk(path) : name.endsWith(".ts") ? [path] : [];
});
const SOURCES = walk(SRC).map((path) => ({ path: relative(SRC, path), text: readFileSync(path, "utf8") }));
const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("placement and the transitional seam", () => {
  it("the population is the daemon's whole source (positive control for every zero below)", () => {
    expect(SOURCES.length).toBeGreaterThan(500);
  });
  // ---- U7b: who still names the events table (workspaces-pocg.9). Two rows: the converted readers hold none, and the holders still left are an
  // ONLY-FALLS list, each with the unit that owns it, so none can be added and each leaves when its unit ports it.
  const EVENTS_TABLE = /\b(FROM|JOIN|INTO|UPDATE|DELETE\s+FROM)\s+events\b/i; // any case, any whitespace (a newline between the keyword and the table is still the table)
  const CONVERTED_READERS = ["domain/claude-native-inbox.ts", "domain/seat-skill-drift.ts", "domain/fresh-occupant-relation.ts", "domain/seat-messaging/input-point.ts", "domain/restore-attempt-receipt.ts",
    // workspaces-4h0f E1: the nine single-table readers now ask the log (eventBus.eventLog, or an explicit events parameter).
    "domain/agent-activity-store.ts", "domain/post-restart-wiring.ts", "domain/restore-orchestrator.ts", "domain/rigspec-instantiator.ts", "domain/seat-lifecycle-service.ts",
    "domain/seat-restart-in-place.ts", "domain/snapshot-capture.ts", "domain/startup-orchestrator.ts", "domain/startup-proof.ts",
    "domain/context-monitor.ts", "domain/seat-attention-reconciler.ts", "domain/crash/crash-cart-discovery.ts", "domain/finite-telemetry.ts",
    "domain/queue-repository.ts"];
  it("the events-table pattern reads SQL as SQL: any case, any whitespace, a newline between the keyword and the table (R6 of the U7b review), and nothing else", () => {
    for (const sql of ["SELECT 1 FROM events WHERE x", "select 1 from events", "SELECT 1\n  FROM\n    events e", "SELECT 1 FROM\tevents", "INSERT INTO events (a)", "UPDATE events SET a = 1", "DELETE\nFROM events", "x JOIN events y ON 1"]) {
      expect(EVENTS_TABLE.test(sql), sql).toBe(true);
    }
    for (const text of ["FROM events_archive", "SELECT 1 FROM eventsAfter", "the events table", "SELECT 1 FROM rigs", "hasEventsFrom(events)"]) expect(EVENTS_TABLE.test(text), text).toBe(false);
  });
  it.each(CONVERTED_READERS)("converted reader %s holds no events table name", (path) => {
    const file = SOURCES.find((candidate) => candidate.path === path.split("/").join(sep));
    expect(file, `${path} exists`).toBeDefined();
    expect(EVENTS_TABLE.test(code(must(file).text)), `${path} still names the events table`).toBe(false);
    expect(EVENTS_TABLE.test(code(must(SOURCES.find((file) => file.path === join("adapters", "sqlite-rig-event-log.ts"))).text))).toBe(true);
  });
  const EVENTS_TABLE_HOLDERS: Record<string, string> = {
    // workspaces-4h0f: the units that empty this list. R1a: the seat-startup read model; R1b: host telemetry and crash-cart facts (finite-telemetry keeps
    // its shared transaction); R1c: the RSI read models (event-class-source moved here from E1: the domain opens its read-only handle); U11: the queue port.
  };
  it("the domain files that still name the events table are exactly the pinned list, each owned by a unit (the list only falls)", () => {
    const holders = SOURCES.filter((file) => file.path.startsWith(`domain${sep}`) && file.path !== join("domain", "event-bus.ts") && EVENTS_TABLE.test(code(file.text))).map((file) => file.path.split(sep).join("/")).sort();
    const pinned = Object.keys(EVENTS_TABLE_HOLDERS).sort();
    expect(holders.filter((path) => !pinned.includes(path)), "a NEW domain file names the events table").toEqual([]);
    expect(pinned.filter((path) => !holders.includes(path)), "a pinned file no longer names it: delete it from the list").toEqual([]);
    for (const [path, owner] of Object.entries(EVENTS_TABLE_HOLDERS)) expect(owner, path).toMatch(/^U\d/);
  });
  it("the event bus contains no events SQL, while the SQLite event log contains the insert and timestamp read", () => {
    const adapter = code(must(SOURCES.find((file) => file.path === join("adapters", "sqlite-rig-event-log.ts"))).text);
    expect(adapter).toMatch(/INSERT INTO events/);
    expect(adapter).toMatch(/SELECT created_at FROM events WHERE seq = \?/);
    expect(adapter).toMatch(/FROM events WHERE seq > \?/);
    expect(adapter).toMatch(/SELECT MAX\(seq\)/);
    const bus = code(must(SOURCES.find((file) => file.path === join("domain", "event-bus.ts"))).text);
    expect(EVENTS_TABLE.test(bus), "the event bus has no events table SQL").toBe(false);
    expect(/\bSELECT\b/.test(bus), "the event bus has no SELECT SQL").toBe(false);
    expect(/\.prepare\s*\(/.test(bus), "the event bus prepares no SQL").toBe(false);
    expect(/\bINSERT\b/i.test(bus), "the event bus inserts no SQL").toBe(false);
  });
  it("startup builds the bus over a log on the same connection", () => {
    expect(must(SOURCES.find((file) => file.path === "startup.ts")).text).toMatch(/new EventBus\(new SqliteRigEventLog\(db\)\)/);
  });
  // TRANSITIONAL SEAM, ONLY-FALLS (build-arch, 2026-11-23): eventBus.persistWithinTransaction is the in-transaction path for domain files that open their
  // own transaction and are not ported yet. It converges only if callers move OFF it and none is added. A new caller fails here; a caller that moved
  // off must be deleted from this list (a stale entry fails too), so the list is the live census, falling to empty at U12d.
  // Each pinned caller names the pocg.9 unit that ports it (build-impl5's plan, units.json; the two files the plan did not list, rig-record-lifecycle and
  // rig-spec-source-service, are assigned to U12a by the CoS, 2026-11-23). The last unit is U12d: a caller with no unit, or a unit after U12d, would make
  // the census that the seam is gone by then unsatisfiable, so every entry must name one of the units below.
  // U5 has landed since the first pin: its two ADAPTERS now hold the calls the domain files held (adapter to domain, still the bus's path); they move to
  // appendEventInTransaction when the bus path goes, so they stay on this list as callers, not as additions. Same for pocg.18: the mission-control write contract's three calls moved into SqliteMissionControlWriteStore (unit U13 unchanged), so the entry names the adapter; the list's length is unchanged.
  // pocg.9.34: CoS 03:26Z rules that stream intake keeps the bus's transaction writer to preserve envelope refusal; its entry moves to the adapter.
  // pocg.9.53.3: topology materialization moved the U10 transaction writer to its SQLite adapter; the unused domain primitive was removed.
  // workspaces-uz3u (CoS 18:40Z): in-place restart moved out of domain/seat-restart-in-place.ts by 2521be497 to adapters/node-in-place-restart-io.ts and keeps persistWithinTransaction to preserve the notify envelope (unit U12d unchanged).
  // workspaces-pocg.9.55 (S12, U12d Slice 1): Reconciler moved its atomic detach transaction into SqliteReconcilerRecords (appendEventInTransaction).
  // workspaces-pocg.9.56 (S13, U12d Slice 2): RigLifecycleService moved its atomic detach transaction into SqliteRigLifecycleStorage (node-in-place-restart-io keeps persistWithinTransaction per uz3u R8 notify-envelope contract).
  // workspaces-pocg.9.57 (S14, U12d Slice 3): NodeLauncher moved its atomic launch transaction into SqliteNodeLauncherStorage (appendEventInTransaction).
  // workspaces-pocg.9.63 (S18, U9 Slice 1): workflow-reconciliation reviseGraph moved its atomic revision + event persistence into SqliteWorkflowInstances.commitLifecycleRevision.
  // workspaces-pocg.9.65 (S19, U9 Slice 2): WorkflowProjector moved its atomic projection transactions and event persistence into SqliteWorkflowProjectionCommitter.
  // workspaces-pocg.9 (U12b): SessionReconciler moved its atomic reconcile transaction + event persistence into SqliteSessionReconcilerStorage.commitReconciledSeat.
  // workspaces-pocg.9.66 (S20, U9 Slice 3): WorkflowRuntime moved its atomic transactions and event persistence into SqliteWorkflowRuntimeCommitter.
  // workspaces-pocg.9.59 (S15, U11 Slice 1): ViewProjector moved view.changed persistence into SqliteViewChangeEventSink (appendEventInTransaction).
  // workspaces-pocg.9.64 (U11 Slice 2): QueueRepository moved EventBus.persistWithinTransaction behind QueueEventJournal into adapters/sqlite-queue-ports.ts (SqliteQueueEventJournal) to preserve W2b notify-envelope parity until the planned final pocg.9 slice.
  // workspaces-pocg.9 (S25, U4): SqliteSnapshotCaptureStore moved snapshot.created persistence to appendEventInTransaction and SnapshotCaptureStore dropped EventBus.persistWithinTransaction.
  // workspaces-pocg.9 (S26, U5): SqliteClassifierLeases and SqliteProjectClassifications moved event persistence to appendEventInTransaction.
  // workspaces-pocg.9 (S27, U10): SqliteRigMaterializationStore moved topology event persistence to appendEventInTransaction.
  // workspaces-pocg.9 (S28, Path A): SqliteStreamItems (U7) and node-in-place-restart-io (U12d) moved to appendEventInTransaction with committed-before-heard & rollback invariant pins.
  // workspaces-pocg.9 (S29, Path A): SqliteMissionControlWriteStore (U13) moved to db.transaction + appendEventInTransaction + post-commit notifySubscribers with committed-before-heard, rollback, and seq-order invariant pins.
  // workspaces-pocg.9 (S30, Path A): SqliteQueueEventJournal (U11) moved to db.transaction + appendEventInTransaction + post-commit notifySubscribers with committed-before-heard, rollback, and seq-order invariant pins (SEAM_CALLERS reaches 0).
  const SEAM_CALLERS: Record<string, string> = {};
  const UNITS_BEFORE_OR_AT_U12D = ["U4", "U5", "U7", "U9", "U10", "U11", "U12a", "U12b", "U12d", "U13"];
  it("no file outside the pinned list calls persistWithinTransaction, and every pinned file still does (the list only falls)", () => {
    const callers = SOURCES.filter((file) => file.path !== join("domain", "event-bus.ts") && code(file.text).includes('persistWithinTransaction(')).map((file) => file.path.split("\\").join("/")).sort();
    const pinned = Object.keys(SEAM_CALLERS);
    expect(callers.filter((path) => !pinned.includes(path)), "a NEW caller of the transitional seam").toEqual([]);
    expect(pinned.filter((path) => !callers.includes(path)), "a pinned file no longer calls it: delete it from the list").toEqual([]);
    expect(callers).toHaveLength(pinned.length);
  });
  it("every pinned caller is assigned to a unit that lands by U12d (the census that the seam is gone is satisfiable)", () => {
    for (const [path, unit] of Object.entries(SEAM_CALLERS)) expect(UNITS_BEFORE_OR_AT_U12D, path).toContain(unit);
    expect(SEAM_CALLERS, "U12a-1b: archive, unarchive and delete all commit through RigRecords").not.toHaveProperty("domain/rig-record-lifecycle.ts");
    expect(SEAM_CALLERS, "U12a-1a: the spec source now commits through RigRecords").not.toHaveProperty("domain/rig-spec-source-service.ts");
    expect(SEAM_CALLERS, "U12a-2: add edge commits through RigRecords").not.toHaveProperty("domain/rig-edge-service.ts");
    expect(SEAM_CALLERS, "U12d Slice 1 (pocg.9.55): Reconciler commits through ReconcilerRecords").not.toHaveProperty("domain/reconciler.ts");
    expect(SEAM_CALLERS, "U12d Slice 2 (pocg.9.56): RigLifecycleService commits through RigLifecycleStorage").not.toHaveProperty("domain/rig-lifecycle-service.ts");
    expect(SEAM_CALLERS, "U12d (pocg.9 S28): node-in-place-restart-io commits via appendEventInTransaction").not.toHaveProperty("adapters/node-in-place-restart-io.ts");
    expect(SEAM_CALLERS, "U7 (pocg.9 S28): SqliteStreamItems commits via appendEventInTransaction").not.toHaveProperty("adapters/sqlite-stream-items.ts");
    expect(SEAM_CALLERS, "U13 (pocg.9 S29): SqliteMissionControlWriteStore commits via appendEventInTransaction").not.toHaveProperty("adapters/sqlite-mission-control-write-store.ts");
    expect(SEAM_CALLERS, "U11 (pocg.9 S30): SqliteQueueEventJournal commits via appendEventInTransaction").not.toHaveProperty("adapters/sqlite-queue-ports.ts");
    expect(SEAM_CALLERS, "U12d Slice 3 (pocg.9.57): NodeLauncher commits through NodeLauncherStorage").not.toHaveProperty("domain/node-launcher.ts");
    expect(SEAM_CALLERS, "U9 Slice 1 (pocg.9.63): reviseGraph commits through WorkflowInstances").not.toHaveProperty("domain/workflow/workflow-reconciliation.ts");
    expect(SEAM_CALLERS, "U9 Slice 2 (pocg.9.65): WorkflowProjector commits through WorkflowProjectionCommitter").not.toHaveProperty("domain/workflow/workflow-projector.ts");
    expect(SEAM_CALLERS, "U12b (workspaces-pocg.9): SessionReconciler commits through SessionReconcilerStorage").not.toHaveProperty("domain/session-reconciler.ts");
    expect(SEAM_CALLERS, "U9 Slice 3 (pocg.9.66): WorkflowRuntime commits through WorkflowRuntimeCommitter").not.toHaveProperty("domain/workflow/workflow-runtime.ts");
    expect(SEAM_CALLERS, "U4 (pocg.9 S25): SqliteSnapshotCaptureStore commits via appendEventInTransaction").not.toHaveProperty("adapters/sqlite-snapshot-capture-store.ts");
    expect(SEAM_CALLERS, "U5 (pocg.9 S26): SqliteClassifierLeases commits via appendEventInTransaction").not.toHaveProperty("adapters/sqlite-classifier-leases.ts");
    expect(SEAM_CALLERS, "U5 (pocg.9 S26): SqliteProjectClassifications commits via appendEventInTransaction").not.toHaveProperty("adapters/sqlite-project-classifications.ts");
    expect(SEAM_CALLERS, "U10 (pocg.9 S27): SqliteRigMaterializationStore commits via appendEventInTransaction").not.toHaveProperty("adapters/sqlite-rig-materialization-store.ts");
  });

  it("S31 (workspaces-pocg.9 Path A) zero-seam census: retired envelope and CallerTransactionEventLog APIs appear nowhere in packages/daemon/src/", () => {
    const retired = [
      "withNotifyEnvelope",
      "persistWithinTransaction",
      "registerPersistedWithinActiveEnvelope",
      "assertNotifyEnvelopeExercised",
      "NotifyEnvelopeError",
      "NotifyToken",
      "NotifyRegister",
      "CallerTransactionEventLog",
      "appendInCallerTransaction",
    ];
    const hits: string[] = [];
    for (const file of SOURCES) {
      const stripped = code(file.text);
      for (const symbol of retired) {
        if (new RegExp(`\\b${symbol}\\b`).test(stripped)) {
          hits.push(`${file.path.split("\\").join("/")}:${symbol}`);
        }
      }
    }
    expect(hits).toEqual([]);
    const eventLogFiles = SOURCES.filter(
      (f) => f.path === join("domain", "rig-event-log.ts") || f.path === join("adapters", "sqlite-rig-event-log.ts"),
    );
    expect(eventLogFiles).toHaveLength(2);
    for (const f of eventLogFiles) {
      expect(/\brunInTransaction\b/.test(code(f.text)), f.path).toBe(false);
    }
  });

  it("S32 (workspaces-pocg.9 F001 HEX-002) domain purity: EventBus, RigEventLog, LifecycleBroadcast, and SeatStartupFacts hold zero connection-identity predicates", () => {
    const cleanDomainFiles = [
      join("domain", "rig-event-log.ts"),
      join("domain", "event-bus.ts"),
      join("domain", "rig-record-lifecycle.ts"),
      join("domain", "seat-startup-facts.ts"),
    ];
    const forbidden = ["sharesConnectionWith", "isConnectionSharedBy", "readsSameEventsAs"];
    const hits: string[] = [];
    for (const rel of cleanDomainFiles) {
      const file = SOURCES.find((f) => f.path === rel);
      expect(file, `missing ${rel}`).toBeDefined();
      const stripped = code(must(file).text);
      for (const sym of forbidden) {
        if (new RegExp(`\\b${sym}\\b`).test(stripped)) {
          hits.push(`${rel.split("\\").join("/")}:${sym}`);
        }
      }
    }
    expect(hits).toEqual([]);
    expect("sharesConnectionWith" in EventBus.prototype).toBe(false);
    expect("isConnectionSharedBy" in EventBus.prototype).toBe(false);
  });

  it("S32 (workspaces-pocg.9) split-DB silent-deafness characterization: notifying an EventBus on another DB silently misses committed rows (justifying keeping the 21 adapter-edge guards)", () => {
    const dbA = sqliteDb();
    const dbB = sqliteDb();
    try {
      const busOnB = new EventBus(new SqliteRigEventLog(dbB));
      const heard: PersistedEvent[] = [];
      busOnB.subscribe((ev) => heard.push(ev));
      const committedOnA = dbA.transaction(() => appendEventInTransaction(dbA, archived()))();
      busOnB.notifySubscribers(committedOnA);
      expect(heard).toEqual([]);
      const busOnA = new EventBus(new SqliteRigEventLog(dbA));
      const heardOnA: PersistedEvent[] = [];
      busOnA.subscribe((ev) => heardOnA.push(ev));
      const secondOnA = dbA.transaction(() => appendEventInTransaction(dbA, archived()))();
      busOnA.notifySubscribers(secondOnA);
      expect(heardOnA).toEqual([secondOnA]);
    } finally {
      dbA.close();
      dbB.close();
    }
  });
});
