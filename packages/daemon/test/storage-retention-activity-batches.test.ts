// workspaces-8uxot. One retention batch of old agent.activity events read every recent event of every node again, to find each too young to delete, and did
// so at each batch of the sweep: with a million recent events the daemon answered nobody for a second at a time. A batch now visits old events only.
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteStorageRetentionAdapter } from "../src/adapters/sqlite-storage-retention.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { eventsNodeTypeIndexSchema } from "../src/db/migrations/047_events_node_type_index.js";
import { planRetentionCutoffs, RetentionPolicy } from "../src/domain/retention/retention-policy.js";
import { RetentionSweepService } from "../src/domain/retention/retention-sweep-service.js";
import type { RetentionPruneBatchResult } from "../src/domain/retention/storage-retention-port.js";

const NOW = "2031-06-15T12:00:00.000Z";
const RECENT = "2031-06-15 06:00:00";
const oldAt = (n: number): string => new Date(Date.parse("2031-06-01T00:00:00.000Z") + n * 1000).toISOString().slice(0, 19).replace("T", " ");

const open: Database.Database[] = [];
afterEach(() => { for (const db of open.splice(0)) db.close(); });

function eventsDb(): Database.Database {
  const db = new Database(":memory:");
  open.push(db);
  db.exec(eventsSchema.sql);
  db.exec(eventsNodeTypeIndexSchema.sql);
  db.exec("CREATE INDEX idx_events_type_created_at ON events(type, created_at)");  // of migration 114, whose other index needs another table
  return db;
}
function add(db: Database.Database, node: string | null, count: number, at: (n: number) => string, type = "agent.activity"): void {
  const insert = db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES ('r', ?, ?, '{}', ?)");
  db.transaction(() => { for (let n = 0; n < count; n += 1) insert.run(node, type, at(n)); })();
}
/** The same database, counting each event a statement looks at while it tests an age: `seen` runs once per row the scan visits. */
function counting(db: Database.Database): { db: Database.Database; visits: () => number } {
  let visited = 0;
  db.function("seen", { deterministic: false, varargs: true }, () => { visited += 1; return 1; });
  const watched = new Proxy(db, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => target.prepare(sql.replace("created_at < datetime(?)", "seen(seq) AND created_at < datetime(?)"));
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { db: watched, visits: () => { const n = visited; visited = 0; return n; } };
}
const policyOf = (extra: Parameters<typeof RetentionPolicy.create>[0] = {}): RetentionPolicy => RetentionPolicy.create({ eventsLaneEnabled: true, batchSize: 100, ...extra });
/** The sweep over the events lanes alone. `around` runs each agent.activity batch. */
const sweepOf = (adapter: SqliteStorageRetentionAdapter, around: (batch: () => RetentionPruneBatchResult) => RetentionPruneBatchResult): RetentionSweepService => new RetentionSweepService({
  countPrunable: (plan) => adapter.countPrunable(plan),
  archiveTerminalTransitionsBatch: () => ({ archivedQitems: 0, archivedRows: 0 }),
  pruneWatchdogHistoryBatch: () => ({ deletedRows: 0 }),
  pruneWatchdogQuietSkipsBatch: () => ({ deletedRows: 0 }),
  pruneUsageSamplesBatch: () => ({ deletedRows: 0 }),
  pruneAgentActivityEventsBatch: (...args) => around(() => adapter.pruneAgentActivityEventsBatch(...args)),
  pruneOtherEphemeralEventsBatch: (...args) => adapter.pruneOtherEphemeralEventsBatch(...args),
});
const count = (db: Database.Database, where: string): number => (db.prepare(`SELECT count(*) AS c FROM events WHERE ${where}`).get() as { c: number }).c;

describe("a batch of old agent.activity events", () => {
  it("visits no recent event, however many there are", async () => {
    const db = eventsDb();
    for (const node of ["a", "b", "c"]) { add(db, node, 300, oldAt); add(db, node, 5000, () => RECENT); }
    const { db: watched, visits } = counting(db);
    const adapter = new SqliteStorageRetentionAdapter(watched);
    const perBatch: number[] = [];
    const summary = await sweepOf(adapter, (batch) => { visits(); const result = batch(); perBatch.push(visits()); return result; }).runSweep(policyOf(), NOW);
    expect(summary.eventsAgentActivityDeleted).toBe(900);
    expect(count(db, "1")).toBe(15_000);
    expect(perBatch.reduce((a, b) => a + b, 0), `events visited, batch by batch: ${perBatch.join(", ")}`).toBeLessThanOrEqual(900 + perBatch.length);  // one more each, to know whether there are more
    expect(Math.max(...perBatch)).toBe(101);
    visits();
    expect(adapter.pruneAgentActivityEventsBatch(planRetentionCutoffs(policyOf(), NOW)).deletedRows).toBe(0);
    expect(visits(), "events visited when none is old").toBe(0);
  });

  it("looks at an old event it keeps once in a sweep, and at no more than its budget in a batch", async () => {
    const db = eventsDb();
    for (let n = 0; n < 5; n += 1) add(db, `parked-${String(n)}`, 150, () => "2031-05-01 00:00:00");  // under 200 each: all kept, all of one second, all before the rest
    add(db, "busy", 450, oldAt);
    const batches: RetentionPruneBatchResult[] = [];
    const summary = await sweepOf(new SqliteStorageRetentionAdapter(db), (batch) => { const result = batch(); batches.push(result); return result; })
      .runSweep(policyOf({ agentActivityScanBudgetPerBatch: 200 }), NOW);
    expect(batches.map((b) => [b.scannedRows, b.deletedRows])).toEqual([[200, 0], [200, 0], [200, 0], [200, 50], [100, 100], [100, 100], [200, 0]]);
    expect(batches.at(-1)?.nextCursor).toBeNull();
    expect(summary).toMatchObject({ eventsAgentActivityDeleted: 250, eventsAgentActivityBatches: 3 });
    expect([count(db, "node_id = 'busy'"), count(db, "node_id LIKE 'parked-%'")]).toEqual([200, 750]);
  });

  it("goes by each event's own date and place, not by the order they were written in", async () => {
    const db = eventsDb();
    add(db, "a", 1, () => "2099-01-01 00:00:00");  // a clock that ran ahead: not old, and it holds nothing back
    add(db, "a", 30, oldAt);
    add(db, "a", 30, () => RECENT);
    add(db, "a", 30, oldAt);  // old, and older than the newest 200 below
    add(db, "a", 100, () => RECENT);
    add(db, "a", 100, oldAt);  // old, but among the newest 200
    add(db, null, 300, oldAt);  // of no node: never pruned
    const plan = planRetentionCutoffs(policyOf(), NOW);
    const adapter = new SqliteStorageRetentionAdapter(db);
    expect(adapter.countPrunable(plan).eventsAgentActivity.prunable).toBe(60);
    const kept = db.prepare("SELECT seq FROM events WHERE seq = 1 OR seq BETWEEN 32 AND 61 OR seq > 91 ORDER BY seq").all();
    const summary = await sweepOf(adapter, (batch) => batch()).runSweep(policyOf({ batchSize: 7 }), NOW);
    expect(summary.eventsAgentActivityDeleted).toBe(60);
    expect(db.prepare("SELECT seq FROM events ORDER BY seq").all()).toEqual(kept);
  });

  it("its batches and those of the other events share one limit", async () => {
    const db = eventsDb();
    add(db, "a", 350, oldAt);
    add(db, "a", 500, oldAt, "view.changed");
    const summary = await sweepOf(new SqliteStorageRetentionAdapter(db), (batch) => batch()).runSweep(policyOf({ maxBatchesPerTable: 4 }), NOW);
    expect(summary).toMatchObject({ eventsAgentActivityBatches: 2, eventsAgentActivityDeleted: 150, eventsOtherEphemeralBatches: 2, eventsOtherEphemeralDeleted: 200 });
  });

  // review-371 F1: the old events that are kept come first, and are at least as many as a whole sweep of batches looks at.
  for (const [name, keptNodes, limits] of [
    ["2 batches of 1", 1, { batchSize: 1, agentActivityScanBudgetPerBatch: 1, maxBatchesPerTable: 2 }],
    ["200 batches of 20", 20, { batchSize: 1, agentActivityScanBudgetPerBatch: 20, maxBatchesPerTable: 200 }],
  ] as const) {
    it("kept events do not use up the sweep: what lies behind them goes, and so do the other events, " + name, async () => {
      const db = eventsDb();
      for (let n = 0; n < keptNodes; n += 1) add(db, "kept-" + String(n), 200, () => "2031-05-01 00:00:00");
      add(db, "later", 201, oldAt);
      add(db, "later", 1, oldAt, "view.changed");
      const deleted: number[] = [];
      for (let sweep = 0; sweep < 3; sweep += 1) {
        const summary = await sweepOf(new SqliteStorageRetentionAdapter(db), (batch) => batch()).runSweep(policyOf(limits), NOW);
        expect(summary.eventsAgentActivityBatches + summary.eventsOtherEphemeralBatches).toBeLessThanOrEqual(limits.maxBatchesPerTable);
        deleted.push(summary.eventsAgentActivityDeleted);
      }
      expect(deleted).toEqual([1, 0, 0]);
      expect([count(db, "node_id = 'later' AND type = 'agent.activity'"), count(db, "type = 'view.changed'")]).toEqual([200, 0]);
    });
  }

  it("alone it deletes no more than the limit in a sweep, with a cursor or without, and the next sweep goes on", async () => {
    const db = eventsDb();
    add(db, "a", 1200, oldAt);
    add(db, "a", 10, oldAt, "view.changed");
    const adapter = new SqliteStorageRetentionAdapter(db);
    const sweeps = [];
    for (let n = 0; n < 3; n += 1) sweeps.push(await sweepOf(adapter, (batch) => batch()).runSweep(policyOf({ maxBatchesPerTable: 4 }), NOW));
    expect(sweeps.map((s) => [s.eventsAgentActivityBatches, s.eventsAgentActivityDeleted, s.eventsOtherEphemeralDeleted])).toEqual([[4, 400, 0], [4, 400, 0], [2, 200, 10]]);
    const without = await sweepOf(adapter, () => ({ deletedRows: 100 })).runSweep(policyOf({ maxBatchesPerTable: 4 }), NOW);
    expect([without.eventsAgentActivityBatches, without.eventsAgentActivityDeleted]).toEqual([4, 400]);
  });

  it("ends when a port gives the same cursor again and deletes nothing", async () => {
    const db = eventsDb();
    add(db, "a", 250, oldAt, "view.changed");
    let calls = 0;
    const stuck = (): RetentionPruneBatchResult => { calls += 1; if (calls > 50) throw new Error("the sweep does not end"); return { deletedRows: 0, nextCursor: "here" }; };
    const summary = await sweepOf(new SqliteStorageRetentionAdapter(db), stuck).runSweep(policyOf(), NOW);
    expect([calls, summary.eventsAgentActivityBatches, summary.eventsOtherEphemeralDeleted]).toEqual([2, 0, 250]);
  });

  it("refuses a budget smaller than a batch", () => {
    expect(() => policyOf({ agentActivityScanBudgetPerBatch: 99 })).toThrow(/agentActivityScanBudgetPerBatch must be an integer >= batchSize \(100\)/);
  });
});

describe("a batch of the other ephemeral events", () => {
  it("visits only the events it deletes", () => {
    const db = eventsDb();
    add(db, "a", 250, oldAt, "view.changed");
    add(db, "a", 5000, () => RECENT, "view.changed");
    const { db: watched, visits } = counting(db);
    const adapter = new SqliteStorageRetentionAdapter(watched);
    const plan = planRetentionCutoffs(policyOf(), NOW);
    const seen: [number, number][] = [];
    for (let i = 0; i < 4; i += 1) { const { deletedRows } = adapter.pruneOtherEphemeralEventsBatch(plan); seen.push([deletedRows, visits()]); }
    expect(seen).toEqual([[100, 100], [100, 100], [50, 50], [0, 0]]);
  });
});
