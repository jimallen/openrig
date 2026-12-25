// workspaces-bh7w0, review 377 F1. The newest usage sample of every seat ever seen is kept for good. One retention batch looked at all of those at once
// when it found nothing to delete, so it held the daemon longer with every seat that had ever run. A batch now looks at a bounded number of samples.
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteStorageRetentionAdapter } from "../src/adapters/sqlite-storage-retention.js";
import { planRetentionCutoffs, RetentionPolicy } from "../src/domain/retention/retention-policy.js";
import { RetentionSweepService } from "../src/domain/retention/retention-sweep-service.js";
import type { RetentionPruneBatchResult } from "../src/domain/retention/storage-retention-port.js";

const NOW = "2031-06-15T12:00:00.000Z";
const RECENT = "2031-06-15T06:00:00.000Z";
const PARKED = "2031-05-01T00:00:00.000Z";  // before every date of oldAt
const oldAt = (n: number): string => new Date(Date.parse("2031-05-10T00:00:00.000Z") + n * 1000).toISOString();

const open: Database.Database[] = [];
afterEach(() => { for (const db of open.splice(0)) db.close(); });
function usageDb(): Database.Database { const db = createDb(); open.push(db); migrate(db, ALL_MIGRATIONS); return db; }

interface Sample { readonly seat: string; readonly at: string; readonly window?: string; readonly source?: string | null }
function add(db: Database.Database, samples: readonly Sample[]): void {
  const insert = db.prepare("INSERT INTO usage_samples (lane, seat_session, window, source, captured_at) VALUES (?, ?, ?, ?, ?)");
  db.transaction(() => { for (const s of samples) insert.run(s.window === undefined ? "context" : "provider_window", s.seat, s.window ?? null, s.source ?? null, s.at); })();
}
const times = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));
const ids = (db: Database.Database): number[] => db.prepare<[], number>("SELECT id FROM usage_samples ORDER BY id").pluck().all();
/** The same database, counting each sample a statement looks at while it tests an age: seen runs once for each row the scan visits. */
function counting(db: Database.Database): { db: Database.Database; visits: () => number } {
  let visited = 0;
  db.function("seen", { deterministic: false, varargs: true }, () => { visited += 1; return 1; });
  const watched = new Proxy(db, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => target.prepare(sql.replace("captured_at < ?", "seen(id) AND captured_at < ?"));
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { db: watched, visits: () => { const n = visited; visited = 0; return n; } };
}
const policyOf = (extra: Parameters<typeof RetentionPolicy.create>[0] = {}): RetentionPolicy => RetentionPolicy.create({ usageKeepLatestPerLane: true, batchSize: 10, usageSamplesScanBudgetPerBatch: 100, ...extra });
/** The sweep over the usage lane alone. around runs each batch. */
const sweepOf = (adapter: SqliteStorageRetentionAdapter, around: (batch: () => RetentionPruneBatchResult) => RetentionPruneBatchResult = (batch) => batch()): RetentionSweepService => new RetentionSweepService({
  countPrunable: (plan) => adapter.countPrunable(plan),
  archiveTerminalTransitionsBatch: () => ({ archivedQitems: 0, archivedRows: 0 }),
  pruneWatchdogHistoryBatch: () => ({ deletedRows: 0 }),
  pruneWatchdogQuietSkipsBatch: () => ({ deletedRows: 0 }),
  pruneUsageSamplesBatch: (...args) => around(() => adapter.pruneUsageSamplesBatch(...args)),
  pruneAgentActivityEventsBatch: () => ({ deletedRows: 0 }),
  pruneOtherEphemeralEventsBatch: () => ({ deletedRows: 0 }),
});

describe("a batch of old usage samples, with the newest of each series kept", () => {
  it("looks at no more than its budget when many seats each leave one sample that is kept, gives the loop its turn, and still reaches what lies behind them", async () => {
    const db = usageDb();
    add(db, times(1000, (i) => ({ seat: "gone-" + String(i), at: PARKED })));
    add(db, times(25, (i) => ({ seat: "busy", at: oldAt(i) })));
    add(db, [{ seat: "busy", at: RECENT }]);
    const { db: watched, visits } = counting(db);
    let turns = 0;
    let running = true;
    const turn = (): void => { turns += 1; if (running) setImmediate(turn); };
    setImmediate(turn);
    const batches: { visited: number; deleted: number; turn: number }[] = [];
    const summary = await sweepOf(new SqliteStorageRetentionAdapter(watched), (batch) => {
      visits();
      const result = batch();
      batches.push({ visited: visits(), deleted: result.deletedRows, turn: turns });
      return result;
    }).runSweep(policyOf(), NOW);
    running = false;
    expect(summary).toMatchObject({ usageSamplesDeleted: 25, usageSamplesBatches: 3 });
    expect(ids(db), "every kept sample is still there").toEqual([...times(1000, (i) => i + 1), 1026]);
    expect(batches.map((b) => b.deleted)).toEqual([...times(10, () => 0), 10, 10, 5]);
    expect(Math.max(...batches.map((b) => b.visited)), "samples looked at in one batch: the budget, and one more to know whether there are more").toBe(101);
    expect(batches.reduce((sum, b) => sum + b.visited, 0), "no sample is looked at again in a later batch").toBeLessThanOrEqual(1025 + batches.length);
    expect(new Set(batches.map((b) => b.turn)).size, "the loop had a turn between every two batches").toBe(batches.length);
  });

  // Samples of one instant, both lanes, a window without a source and one of no window: whatever the batch, the same samples stay.
  for (const [batchSize, budget] of [[1, 1], [1, 3], [7, 7], [500, 2000]] as const) {
    it("keeps the same samples whatever the batch: " + String(batchSize) + " deleted, " + String(budget) + " looked at", async () => {
      const db = usageDb();
      const samples: Sample[] = times(240, (i) => ({
        seat: "seat-" + String(i % 7), at: i % 11 === 0 ? RECENT : oldAt(i % 5),
        ...(i % 2 === 0 ? {} : { window: i % 3 === 0 ? "weekly" : "five_hour", source: i % 4 === 1 ? null : "s" + String(i % 3) }),
      }));
      add(db, samples);
      db.prepare("INSERT INTO usage_samples (lane, seat_session, captured_at) VALUES ('provider_window', 'seat-0', ?)").run(oldAt(1));  // of no window: in no series, not kept
      const seriesOf = (s: Sample): string => JSON.stringify([s.seat, s.window, s.source]);
      const newest = new Map(samples.map((s, i) => [seriesOf(s), i + 1]));
      const kept = samples.flatMap((s, i) => (s.at === RECENT || newest.get(seriesOf(s)) === i + 1 ? [i + 1] : []));
      expect(kept.filter((id) => samples[id - 1]?.at !== RECENT).length, "control: some old samples are kept").toBeGreaterThan(5);
      const summary = await sweepOf(new SqliteStorageRetentionAdapter(db)).runSweep(policyOf({ batchSize, usageSamplesScanBudgetPerBatch: budget }), NOW);
      expect(ids(db)).toEqual(kept);
      expect(summary.usageSamplesDeleted).toBe(241 - kept.length);
    });
  }

  it("kept samples do not use up the sweep: what lies behind them goes, and no more than the limit of batches", async () => {
    const db = usageDb();
    add(db, times(50, (i) => ({ seat: "gone-" + String(i), at: PARKED })));
    add(db, times(4, (i) => ({ seat: "busy", at: oldAt(i) })));
    const adapter = new SqliteStorageRetentionAdapter(db);
    const deleted: number[] = [];
    for (let sweep = 0; sweep < 3; sweep += 1) {
      const summary = await sweepOf(adapter).runSweep(policyOf({ batchSize: 1, usageSamplesScanBudgetPerBatch: 1, maxBatchesPerTable: 2 }), NOW);
      deleted.push(summary.usageSamplesDeleted);
    }
    expect(deleted).toEqual([2, 1, 0]);
  });

  it("refuses a budget smaller than a batch, and a cursor that is not its own", () => {
    expect(() => policyOf({ usageSamplesScanBudgetPerBatch: 9 })).toThrow(/usageSamplesScanBudgetPerBatch must be an integer >= batchSize \(10\)/);
    const adapter = new SqliteStorageRetentionAdapter(usageDb());
    const plan = planRetentionCutoffs(policyOf(), NOW);
    for (const cursor of ["[]", JSON.stringify({ lane: "agent_activity", at: PARKED, seq: 1 }), JSON.stringify({ lane: "usage_samples", usageLane: "context", at: PARKED, id: 1.5 })]) {
      expect(() => adapter.pruneUsageSamplesBatch(plan, cursor)).toThrow("malformed usage sample cursor");
    }
  });
});
