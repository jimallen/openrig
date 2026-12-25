import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { ACTIVITY_SCAN_ROWS } from "../src/domain/agent-activity-store.js";
import {
  AUDITED_WATCHDOG_SKIP_REASONS,
  EPHEMERAL_EVENT_TYPES,
  MIN_USAGE_SAMPLES_RETENTION_DAYS,
  RetentionPolicy,
  RetentionWindow,
  buildDaemonRetentionPolicy,
  planRetentionCutoffs,
  toSqliteUtcDatetime,
} from "../src/domain/retention/retention-policy.js";
import { RetentionSweepService } from "../src/domain/retention/retention-sweep-service.js";
import type {
  LanePrunableCount,
  RetentionArchiveBatchResult,
  RetentionPruneBatchResult,
  StoragePrunableCounts,
  StorageRetentionPort,
} from "../src/domain/retention/storage-retention-port.js";
import { QUIET_SKIP_REASONS } from "../src/domain/watchdog-policy-engine.js";
import { runQueueRetentionSweep, SqliteStorageRetentionAdapter } from "../src/adapters/sqlite-storage-retention.js";
import { NOOP_DIAGNOSTIC_SINK } from "../src/domain/diagnostic-sink.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { startQueueRetentionScheduler } from "../src/index.js";
import { dbPruneRoutes } from "../src/routes/db-prune.js";

const NOW = "2031-03-04T22:00:00.000Z";

function migratedDb() {
  const db = createDb(":memory:");
  migrate(db, ALL_MIGRATIONS);
  return db;
}

const ZERO_LANE: LanePrunableCount = {
  total: 0, prunable: 0, firstId: null, lastId: null, firstSeen: null, lastSeen: null,
};

class FakeStorageRetentionPort implements StorageRetentionPort {
  readonly calls: string[] = [];
  counts: StoragePrunableCounts = {
    queueTransitions: ZERO_LANE,
    watchdogHistory: ZERO_LANE,
    watchdogQuietSkips: ZERO_LANE,
    usageSamples: ZERO_LANE,
    eventsAgentActivity: ZERO_LANE,
    eventsOtherEphemeral: ZERO_LANE,
  };
  countPrunable(): StoragePrunableCounts { this.calls.push("countPrunable"); return this.counts; }
  archiveTerminalTransitionsBatch(): RetentionArchiveBatchResult { this.calls.push("archiveTerminalTransitionsBatch"); return { archivedQitems: 0, archivedRows: 0 }; }
  pruneWatchdogHistoryBatch(): RetentionPruneBatchResult { this.calls.push("pruneWatchdogHistoryBatch"); return { deletedRows: 0 }; }
  pruneWatchdogQuietSkipsBatch(): RetentionPruneBatchResult { this.calls.push("pruneWatchdogQuietSkipsBatch"); return { deletedRows: 0 }; }
  pruneUsageSamplesBatch(): RetentionPruneBatchResult { this.calls.push("pruneUsageSamplesBatch"); return { deletedRows: 0 }; }
  pruneAgentActivityEventsBatch(): RetentionPruneBatchResult { this.calls.push("pruneAgentActivityEventsBatch"); return { deletedRows: 0 }; }
  pruneOtherEphemeralEventsBatch(): RetentionPruneBatchResult { this.calls.push("pruneOtherEphemeralEventsBatch"); return { deletedRows: 0 }; }
}

describe("workspaces-vxhz Phase 1 — pure domain policy & service over in-memory fake port", () => {
  it("enforces domain invariants: usage >= 8d, agent.activity keep >= ACTIVITY_SCAN_ROWS, quiet skip <= general, positive windows", () => {
    expect(MIN_USAGE_SAMPLES_RETENTION_DAYS).toBe(8);
    expect(() => RetentionWindow.hours(0)).toThrow(/positive/);
    expect(() => RetentionWindow.days(-1)).toThrow(/positive/);
    expect(() => RetentionPolicy.create({ usageSamplesRetentionDays: 7 })).toThrow(/usageSamplesRetentionDays must be >= 8/);
    expect(() => RetentionPolicy.create({ agentActivityKeepPerNode: ACTIVITY_SCAN_ROWS - 1 })).toThrow(/ACTIVITY_SCAN_ROWS/);
    expect(() => RetentionPolicy.create({ watchdogRetentionDays: 1, watchdogQuietSkipHours: 48 })).toThrow(/watchdogQuietSkipHours/);
    expect(() => RetentionPolicy.create({ watchdogAuditedSkipReasons: [] })).toThrow(/AUDITED_WATCHDOG_SKIP_REASONS/);
    expect(() => RetentionPolicy.create({ watchdogAuditedSkipReasons: ["rsi_source_blind"] })).toThrow(/AUDITED_WATCHDOG_SKIP_REASONS/);

    // Stored legacy config.json value below 8 days falls back safely to default 14 instead of crashing startup.
    const legacyStore = new SettingsStore(
      {
        path: "/virtual/config.json",
        exists: () => true,
        read: () => ({ ok: true, content: JSON.stringify({ retention: { usageSamplesDays: 3 } }) }),
        write: () => undefined,
        remove: () => undefined,
      },
      "/virtual",
      {},
      NOOP_DIAGNOSTIC_SINK,
    );
    expect(legacyStore.resolveOne("retention.usage_samples_days")).toMatchObject({ value: 14, source: "default" });

    const policy = RetentionPolicy.create();
    expect(policy.eventsLaneEnabled).toBe(false);
    expect(policy.watchdogQuietSkipLaneEnabled).toBe(false);
    expect(policy.agentActivityKeepPerNode).toBe(200);
    expect(policy.ephemeralEventTypes).toEqual([...EPHEMERAL_EVENT_TYPES]);
    expect(policy.watchdogAuditedSkipReasons).toEqual([...AUDITED_WATCHDOG_SKIP_REASONS]);
  });

  it("Phase 1 default policy NEVER runs the new events or 24h watchdog quiet-skip lanes in runSweep", async () => {
    const fake = new FakeStorageRetentionPort();
    const service = new RetentionSweepService(fake);
    await service.runSweep(RetentionPolicy.create(), NOW);

    expect(fake.calls).toEqual([
      "archiveTerminalTransitionsBatch",
      "pruneWatchdogHistoryBatch",
      "pruneUsageSamplesBatch",
    ]);
    expect(fake.calls).not.toContain("pruneAgentActivityEventsBatch");
    expect(fake.calls).not.toContain("pruneOtherEphemeralEventsBatch");
    expect(fake.calls).not.toContain("pruneWatchdogQuietSkipsBatch");
  });

  it("dryRun invokes countPrunable only and never calls any mutating batch method", () => {
    const fake = new FakeStorageRetentionPort();
    const service = new RetentionSweepService(fake);
    const report = service.dryRun(RetentionPolicy.create(), NOW);

    expect(fake.calls).toEqual(["countPrunable"]);
    expect(report.dryRun).toBe(true);
    expect(report.lanesEnabled.events).toBe(false);
    expect(report.lanesEnabled.watchdogQuietSkips).toBe(false);
    expect(report.cutoffs.eventsSqlite).toBe("2031-03-02 22:00:00");
    expect(toSqliteUtcDatetime(planRetentionCutoffs(RetentionPolicy.create(), NOW).ephemeralEventsCutoffIso)).toBe("2031-03-02 22:00:00");
  });
});

describe("workspaces-vxhz Phase 1 — SQLite adapter rules & query plans", () => {
  it("boundary-hour cutoff format: SQLite-stored events within 48h on the cutoff day survive (no ISO-T vs space over-delete)", async () => {
    const db = migratedDb();
    try {
      // NOW = 2031-03-04T22:00:00.000Z -> 48h cutoff = 2031-03-02 22:00:00 UTC.
      // '2031-03-02 23:00:00' is 47h old (INSIDE 48h window) — raw ISO text comparison
      // `'2031-03-02 23:00:00' < '2031-03-02T22:00:00.000Z'` is TRUE and would over-delete it!
      const ins = db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (NULL, NULL, ?, '{}', ?)");
      ins.run("view.changed", "2031-03-02 21:59:59"); // 48h + 1s old -> prunable
      ins.run("view.changed", "2031-03-02 22:00:00"); // exact cutoff -> survives (< semantics)
      ins.run("view.changed", "2031-03-02 23:00:00"); // 47h old (boundary-hour trap!) -> survives
      ins.run("node.launched", "2030-01-01 00:00:00"); // durable lifecycle event -> NEVER pruned

      const adapter = new SqliteStorageRetentionAdapter(db);
      const service = new RetentionSweepService(adapter);
      const policy = RetentionPolicy.create({ eventsLaneEnabled: true });

      expect(service.dryRun(policy, NOW).counts.eventsOtherEphemeral.prunable).toBe(1);
      const summary = await service.runSweep(policy, NOW);
      expect(summary.eventsOtherEphemeralDeleted).toBe(1);

      const remaining = db.prepare("SELECT type, created_at FROM events ORDER BY seq").all() as { type: string; created_at: string }[];
      expect(remaining).toEqual([
        { type: "view.changed", created_at: "2031-03-02 22:00:00" },
        { type: "view.changed", created_at: "2031-03-02 23:00:00" },
        { type: "node.launched", created_at: "2030-01-01 00:00:00" },
      ]);
    } finally {
      db.close();
    }
  });

  it("does not prune an agent activity row when the retention boundary id is unsafe", async () => {
    const db = migratedDb();
    try {
      db.prepare("INSERT INTO rigs (id, name) VALUES ('r1', 'r1')").run();
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('n1', 'r1', 'build.impl')").run();
      const insert = db.prepare("INSERT INTO events (seq, rig_id, node_id, type, payload, created_at) VALUES (?, 'r1', 'n1', 'agent.activity', '{}', '2031-02-01 00:00:00')");
      db.transaction(() => { for (let i = 3n; i < 203n; i++) insert.run(9_007_199_254_740_992n + i); })();
      const before = db.prepare("SELECT CAST(seq AS TEXT) AS seq FROM events ORDER BY seq").all();
      const service = new RetentionSweepService(new SqliteStorageRetentionAdapter(db));
      expect(() => service.dryRun(RetentionPolicy.create({ eventsLaneEnabled: true }), NOW)).toThrow("stored_numeric_unavailable: events.seq");
      let refusal: unknown = null;
      try { await service.runSweep(RetentionPolicy.create({ eventsLaneEnabled: true }), NOW); } catch (error) { refusal = error; }
      expect(db.prepare("SELECT CAST(seq AS TEXT) AS seq FROM events ORDER BY seq").all()).toEqual(before);
      expect(refusal).toMatchObject({ code: "stored_numeric_unavailable" });
    } finally { db.close(); }
  });

  it("agent.activity keep-200-per-node rule: parked nodes keep their newest 200 rows past 48h; durable events untouched", async () => {
    const db = migratedDb();
    try {
      db.prepare("INSERT INTO rigs (id, name) VALUES ('r1', 'r1')").run();
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('n-busy', 'r1', 'build.impl'), ('n-parked', 'r1', 'exec.cos')").run();
      const ins = db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES ('r1', ?, ?, '{}', ?)");
      db.transaction(() => {
        for (let i = 0; i < 205; i++) ins.run("n-busy", "agent.activity", "2031-02-01 00:00:00");
        for (let i = 0; i < 50; i++) ins.run("n-parked", "agent.activity", "2031-02-01 00:00:00");
        ins.run("n-busy", "restore.completed", "2030-01-01 00:00:00");
      })();

      const service = new RetentionSweepService(new SqliteStorageRetentionAdapter(db));
      const policy = RetentionPolicy.create({ eventsLaneEnabled: true });

      expect(service.dryRun(policy, NOW).counts.eventsAgentActivity.prunable).toBe(5);
      const summary = await service.runSweep(policy, NOW);
      expect(summary.eventsAgentActivityDeleted).toBe(5);

      const busyCount = (db.prepare("SELECT count(*) c FROM events WHERE node_id='n-busy' AND type='agent.activity'").get() as { c: number }).c;
      const parkedCount = (db.prepare("SELECT count(*) c FROM events WHERE node_id='n-parked' AND type='agent.activity'").get() as { c: number }).c;
      const durableCount = (db.prepare("SELECT count(*) c FROM events WHERE type='restore.completed'").get() as { c: number }).c;
      expect(busyCount).toBe(ACTIVITY_SCAN_ROWS);
      expect(parkedCount).toBe(50);
      expect(durableCount).toBe(1);
    } finally {
      db.close();
    }
  });

  it("watchdog 24h quiet-skip lane keeps all AUDITED_WATCHDOG_SKIP_REASONS and any row with non-empty newlyBlind", async () => {
    const db = migratedDb();
    try {
      db.prepare(
        "INSERT INTO watchdog_jobs (job_id, policy, spec_yaml, target_session, interval_seconds, state, registered_by_session, registered_at) VALUES ('j1', 'periodic-reminder', 'y', 's@r', 60, 'active', 'd@k', '2031-01-01T00:00:00.000Z')",
      ).run();
      const ins = db.prepare(
        "INSERT INTO watchdog_history (history_id, job_id, evaluated_at, outcome, skip_reason, evaluation_notes) VALUES (?, 'j1', ?, 'skipped', ?, ?)",
      );
      const stale24h = "2031-03-02T10:00:00.000Z"; // >24h old, <14d old
      const fresh = "2031-03-04T21:00:00.000Z"; // <24h old: fills the 50/job quiet-skip keep floor
      db.transaction(() => {
        for (let i = 0; i < 50; i++) {
          ins.run(`h-fresh-${String(i).padStart(2, "0")}`, fresh, "all-parked-owners-deferred", null);
        }
        ins.run("h-quiet", stale24h, "all-parked-owners-deferred", null);
        ins.run("h-blind", stale24h, "rsi_source_blind", null);
        ins.run("h-budget", stale24h, "rsi_wake_budget_exhausted", null);
        ins.run("h-brake", stale24h, "rsi_budget_brake", null);
        ins.run("h-newly-blind", stale24h, "future_unknown_skip_reason", JSON.stringify({ newlyBlind: [{ source: "d1", reason: "err" }] }));
        ins.run("h-empty-newly-blind", stale24h, "all-parked-owners-deferred", JSON.stringify({ newlyBlind: [] }));
      })();

      const service = new RetentionSweepService(new SqliteStorageRetentionAdapter(db));
      const policy = RetentionPolicy.create({ watchdogKeepPerJob: 0, watchdogQuietSkipLaneEnabled: true });

      expect(service.dryRun(policy, NOW).counts.watchdogQuietSkips.prunable).toBe(2);
      const summary = await service.runSweep(policy, NOW);
      expect(summary.watchdogQuietSkipsDeleted).toBe(2);

      const remainingOld = (db.prepare("SELECT history_id FROM watchdog_history WHERE evaluated_at = ? ORDER BY history_id").all(stale24h) as { history_id: string }[]).map((r) => r.history_id);
      expect(remainingOld).toEqual(["h-blind", "h-brake", "h-budget", "h-newly-blind"]);
    } finally {
      db.close();
    }
  });

  it("F1 quiet-skip 50/job floor: even with retention.watchdog_keep_per_job=0, quiet-skip lane keeps at least 50 rows per job (workspaces-32np)", async () => {
    const db = migratedDb();
    try {
      db.prepare(
        "INSERT INTO watchdog_jobs (job_id, policy, spec_yaml, target_session, interval_seconds, state, registered_by_session, registered_at) VALUES ('j1', 'periodic-reminder', 'y', 's@r', 60, 'active', 'd@k', '2031-01-01T00:00:00.000Z')",
      ).run();
      const ins = db.prepare(
        "INSERT INTO watchdog_history (history_id, job_id, evaluated_at, outcome, skip_reason) VALUES (?, 'j1', ?, 'skipped', 'all-parked-owners-deferred')",
      );
      // 10 two-day-old quiet skips: MUST all survive even when watchdog_keep_per_job is 0 (repro from verify-qa).
      for (let i = 0; i < 10; i++) {
        ins.run(`s10-${String(i).padStart(2, "0")}`, `2031-03-02T10:00:${String(i).padStart(2, "0")}.000Z`);
      }
      const policy = buildDaemonRetentionPolicy((key, fallback) => (key === "retention.watchdog_keep_per_job" ? 0 : fallback));
      expect(policy.watchdogQuietSkipKeepPerJob).toBe(50);

      const service = new RetentionSweepService(new SqliteStorageRetentionAdapter(db));
      expect(service.dryRun(policy, NOW).counts.watchdogQuietSkips.prunable).toBe(0);
      const s1 = await service.runSweep(policy, NOW);
      expect(s1.watchdogQuietSkipsDeleted).toBe(0);
      expect((db.prepare("SELECT count(*) c FROM watchdog_history").get() as { c: number }).c).toBe(10);

      // Add 45 more (total 55 two-day-old quiet skips): exactly 5 pruned, 50 kept.
      db.transaction(() => {
        for (let i = 10; i < 55; i++) {
          ins.run(`s55-${String(i).padStart(2, "0")}`, `2031-03-02T10:01:${String(i - 10).padStart(2, "0")}.000Z`);
        }
      })();
      expect(service.dryRun(policy, NOW).counts.watchdogQuietSkips.prunable).toBe(5);
      const s2 = await service.runSweep(policy, NOW);
      expect(s2.watchdogQuietSkipsDeleted).toBe(5);
      expect((db.prepare("SELECT count(*) c FROM watchdog_history").get() as { c: number }).c).toBe(50);
    } finally {
      db.close();
    }
  });

  it("enforces an 8-day floor for audited watchdog skip reasons even when general watchdogRetentionDays is 1 (workspaces-oxsk F2)", async () => {
    const db = migratedDb();
    try {
      db.prepare(
        "INSERT INTO watchdog_jobs (job_id, policy, spec_yaml, target_session, interval_seconds, state, registered_by_session, registered_at) VALUES ('j1', 'periodic-reminder', 'y', 's@r', 60, 'active', 'd@k', '2031-01-01T00:00:00.000Z')",
      ).run();
      const ins = db.prepare(
        "INSERT INTO watchdog_history (history_id, job_id, evaluated_at, outcome, skip_reason, evaluation_notes) VALUES (?, 'j1', ?, 'skipped', ?, ?)",
      );
      const age3d = "2031-03-01T22:00:00.000Z"; // >1d general cutoff, <8d audited floor
      const age9d = "2031-02-23T22:00:00.000Z"; // >8d audited floor (eligible for pruning)
      ins.run("h-ordinary-3d", age3d, "all-parked-owners-deferred", null);
      ins.run("h-blind-3d", age3d, "rsi_source_blind", null);
      ins.run("h-budget-3d", age3d, "rsi_wake_budget_exhausted", null);
      ins.run("h-brake-3d", age3d, "rsi_budget_brake", null);
      ins.run("h-newly-blind-3d", age3d, "other_reason", JSON.stringify({ newlyBlind: [{ source: "s1", reason: "err" }] }));
      ins.run("h-brake-9d", age9d, "rsi_budget_brake", null);

      const service = new RetentionSweepService(new SqliteStorageRetentionAdapter(db));
      const policy = RetentionPolicy.create({
        watchdogRetentionDays: 1,
        watchdogKeepPerJob: 0,
        watchdogQuietSkipLaneEnabled: false,
      });
      expect(policy.watchdogAuditedRetention.hours).toBe(8 * 24);

      // Dry-run and real sweep agree: ordinary 3d row + 9d audited row are pruned (2), all four 3d audited rows survive.
      expect(service.dryRun(policy, NOW).counts.watchdogHistory.prunable).toBe(2);
      const summary = await service.runSweep(policy, NOW);
      expect(summary.watchdogDeleted).toBe(2);

      const remaining = (db.prepare("SELECT history_id FROM watchdog_history ORDER BY history_id").all() as { history_id: string }[]).map((r) => r.history_id);
      expect(remaining).toEqual(["h-blind-3d", "h-brake-3d", "h-budget-3d", "h-newly-blind-3d"]);
    } finally {
      db.close();
    }
  });

  it("fails closed on unreadable evaluation_notes (corrupt JSON, non-object JSON, non-array newlyBlind) and unreadable skip_reason/evaluated_at without aborting dry-run or sweep (workspaces-oxsk / workspaces-43k2.4.9)", async () => {
    const db = migratedDb();
    try {
      db.prepare(
        "INSERT INTO watchdog_jobs (job_id, policy, spec_yaml, target_session, interval_seconds, state, registered_by_session, registered_at) VALUES ('j1', 'periodic-reminder', 'y', 's@r', 60, 'active', 'd@k', '2031-01-01T00:00:00.000Z')",
      ).run();
      const ins = db.prepare(
        "INSERT INTO watchdog_history (history_id, job_id, evaluated_at, outcome, skip_reason, evaluation_notes) VALUES (?, 'j1', ?, 'skipped', ?, ?)",
      );
      const age3d = "2031-03-01T22:00:00.000Z"; // >1d general cutoff, <8d audited floor
      const age15d = "2031-02-17T22:00:00.000Z"; // >14d general cutoff AND >8d audited floor
      const fresh = "2031-03-04T21:00:00.000Z"; // <24h old: fills the 50/job quiet-skip floor so quiet-skip dryRun exercises every aged row too
      db.transaction(() => {
        for (let i = 0; i < 50; i++) {
          ins.run(`h-fresh-${String(i).padStart(2, "0")}`, fresh, "all-parked-owners-deferred", null);
        }
        // Valid ordinary rows (null notes & empty newlyBlind): MUST still be pruned.
        ins.run("h-valid-ordinary-null-3d", age3d, "all-parked-owners-deferred", null);
        ins.run("h-valid-ordinary-empty-3d", age3d, "all-parked-owners-deferred", JSON.stringify({ newlyBlind: [] }));
        // Unreadable evaluation_notes (corrupt JSON at 3d & 15d, non-object JSON, non-array newlyBlind): MUST be kept (fail closed).
        ins.run("h-damaged-ordinary-3d", age3d, "all-parked-owners-deferred", "{not valid json");
        ins.run("h-damaged-ordinary-15d", age15d, "all-parked-owners-deferred", "{not valid json");
        ins.run("h-damaged-audited-3d", age3d, "rsi_budget_brake", "{not valid json");
        ins.run("h-non-object-notes-3d", age3d, "all-parked-owners-deferred", "[]");
        ins.run("h-malformed-newly-blind-3d", age3d, "all-parked-owners-deferred", JSON.stringify({ newlyBlind: "corrupt" }));
        // Unreadable skip_reason (blank string, non-text BLOB stored in TEXT column): MUST be kept (fail closed).
        ins.run("h-blank-skip-reason-3d", age3d, "   ", null);
        ins.run("h-blob-skip-reason-3d", age3d, Buffer.from("corrupt-skip"), null);
        ins.run("h-blob-notes-3d", age3d, "all-parked-owners-deferred", Buffer.from("raw-bytes"));
        // Unreadable evaluated_at (empty string compares < cutoff in raw SQL): MUST be kept (fail closed, agents-qwj3v).
        ins.run("h-empty-evaluated-at", "", "all-parked-owners-deferred", null);
        // Valid audited newlyBlind row: MUST be kept until audited cutoff.
        ins.run("h-valid-newly-blind-3d", age3d, "other_reason", JSON.stringify({ newlyBlind: [{ source: "s1", reason: "err" }] }));
      })();

      const service = new RetentionSweepService(new SqliteStorageRetentionAdapter(db));
      const policy = RetentionPolicy.create({
        watchdogRetentionDays: 1,
        watchdogKeepPerJob: 0,
        watchdogQuietSkipLaneEnabled: true,
      });

      // Neither dryRun nor runSweep may throw on malformed JSON/types, and ONLY the 2 valid ordinary rows are prunable.
      const dry = service.dryRun(policy, NOW);
      expect(dry.counts.watchdogHistory.prunable).toBe(2);
      expect(dry.counts.watchdogQuietSkips.prunable).toBe(2);

      const summary = await service.runSweep(policy, NOW);
      expect(summary.watchdogDeleted).toBe(2);
      expect(summary.watchdogQuietSkipsDeleted).toBe(0);

      // Every unreadable row (at 3d, 15d, and empty evaluated_at) plus valid newlyBlind survived; only the 2 valid ordinary rows were deleted.
      const remainingNonFresh = (
        db.prepare("SELECT history_id FROM watchdog_history WHERE evaluated_at <> ? ORDER BY history_id").all(fresh) as { history_id: string }[]
      ).map((r) => r.history_id);
      expect(remainingNonFresh).toEqual([
        "h-blank-skip-reason-3d",
        "h-blob-notes-3d",
        "h-blob-skip-reason-3d",
        "h-damaged-audited-3d",
        "h-damaged-ordinary-15d",
        "h-damaged-ordinary-3d",
        "h-empty-evaluated-at",
        "h-malformed-newly-blind-3d",
        "h-non-object-notes-3d",
        "h-valid-newly-blind-3d",
      ]);

      // Quiet-skip lane alone (14d general cutoff so 3d rows are ONLY eligible in the 24h quiet-skip lane):
      // add one valid 3d ordinary quiet-skip and verify quiet-skip prunes ONLY that row while keeping every unreadable row.
      ins.run("h-valid-qskip-only-3d", age3d, "all-parked-owners-deferred", null);
      const quietOnlyPolicy = RetentionPolicy.create({
        watchdogRetentionDays: 14,
        watchdogKeepPerJob: 0,
        watchdogQuietSkipLaneEnabled: true,
      });
      const dryQuiet = service.dryRun(quietOnlyPolicy, NOW);
      expect(dryQuiet.counts.watchdogHistory.prunable).toBe(0);
      expect(dryQuiet.counts.watchdogQuietSkips.prunable).toBe(1);
      const quietSummary = await service.runSweep(quietOnlyPolicy, NOW);
      expect(quietSummary.watchdogDeleted).toBe(0);
      expect(quietSummary.watchdogQuietSkipsDeleted).toBe(1);
      const remainingAfterQuiet = (
        db.prepare("SELECT history_id FROM watchdog_history WHERE evaluated_at <> ? ORDER BY history_id").all(fresh) as { history_id: string }[]
      ).map((r) => r.history_id);
      expect(remainingAfterQuiet).toEqual(remainingNonFresh);
    } finally {
      db.close();
    }
  });

  it("does not delete any usage row when a retained-row id is outside the safe integer range", async () => {
    const db = migratedDb();
    try {
      const insert = db.prepare("INSERT INTO usage_samples (id, lane, seat_session, window, captured_at, used_percentage) VALUES (?, ?, ?, ?, ?, 10)");
      insert.run(9_007_199_254_740_992n, "provider_window", "other@r", "weekly", "2031-03-04T20:00:00.000Z");
      insert.run(9_007_199_254_740_993n, "context", "a@r", null, "2031-01-01T00:00:00.000Z");
      insert.run(9_007_199_254_740_995n, "context", "a@r", null, "2031-01-02T00:00:00.000Z");
      const before = db.prepare("SELECT CAST(id AS TEXT) AS id FROM usage_samples ORDER BY id").all();
      const service = new RetentionSweepService(new SqliteStorageRetentionAdapter(db));
      expect(() => service.dryRun(RetentionPolicy.create({ usageKeepLatestPerLane: true }), NOW)).toThrow("stored_numeric_unavailable: usage_samples.id");
      let refusal: unknown = null;
      try { await service.runSweep(RetentionPolicy.create({ usageKeepLatestPerLane: true }), NOW); } catch (error) { refusal = error; }
      expect(db.prepare("SELECT CAST(id AS TEXT) AS id FROM usage_samples ORDER BY id").all()).toEqual(before);
      expect(refusal).toMatchObject({ code: "stored_numeric_unavailable" });
    } finally { db.close(); }
  });

  it("usage_samples keep-latest per lane preserves MAX(id) per seat_session (context) and per (seat_session, window, source) (provider_window)", async () => {
    const db = migratedDb();
    try {
      const ins = db.prepare(
        "INSERT INTO usage_samples (lane, seat_session, window, source, captured_at, used_percentage) VALUES (?, ?, ?, ?, ?, 10)",
      );
      // Context lane: 2 seats, each with 3 old rows -> 1 kept per seat (2 kept, 4 pruned)
      const cA1 = Number(ins.run("context", "a@r", null, "claude", "2031-01-01T00:00:00.000Z").lastInsertRowid);
      const cA2 = Number(ins.run("context", "a@r", null, "claude", "2031-01-02T00:00:00.000Z").lastInsertRowid);
      const cB1 = Number(ins.run("context", "b@r", null, "claude", "2031-01-01T00:00:00.000Z").lastInsertRowid);
      const cB2 = Number(ins.run("context", "b@r", null, "claude", "2031-01-02T00:00:00.000Z").lastInsertRowid);
      // Provider window lane: (seat, window, source) -> newest per tuple kept
      const p1 = Number(ins.run("provider_window", "a@r", "weekly", "anthropic", "2031-01-01T00:00:00.000Z").lastInsertRowid);
      const p2 = Number(ins.run("provider_window", "a@r", "weekly", "anthropic", "2031-01-02T00:00:00.000Z").lastInsertRowid);
      const p3 = Number(ins.run("provider_window", "a@r", "weekly", "openai", "2031-01-01T00:00:00.000Z").lastInsertRowid);
      const p4 = Number(ins.run("provider_window", "a@r", "five_hour", "anthropic", "2031-01-01T00:00:00.000Z").lastInsertRowid);
      expect([cA1, cB1, p1].every((id) => id > 0)).toBe(true);

      const service = new RetentionSweepService(new SqliteStorageRetentionAdapter(db));
      const policy = RetentionPolicy.create({ usageKeepLatestPerLane: true });
      expect(service.dryRun(policy, NOW).counts.usageSamples.prunable).toBe(3);

      const summary = await service.runSweep(policy, NOW);
      expect(summary.usageSamplesDeleted).toBe(3);
      const remainingIds = (db.prepare("SELECT id FROM usage_samples ORDER BY id").all() as { id: number }[]).map((r) => r.id);
      expect(remainingIds).toEqual([cA2, cB2, p2, p3, p4].sort((a, b) => a - b));
    } finally {
      db.close();
    }
  });

  it("usage_samples keep-latest removes, over many mixed groups and batches, exactly the aged rows that have a newer one in their group, and the dry run counts the same", async () => {
    const db = migratedDb();
    try {
      interface Sample { readonly id: number; readonly lane: string; readonly seat: string; readonly window: string | null; readonly source: string | null; readonly at: string }
      const ins = db.prepare("INSERT INTO usage_samples (lane, seat_session, window, source, captured_at, used_percentage) VALUES (?, ?, ?, ?, ?, 10)");
      const samples: Sample[] = [];
      // A fixed sequence: the groups and ages differ in length, so they meet in every mix.
      for (let i = 0; i < 1_200; i++) {
        const lane = i % 2 === 0 ? "context" : "provider_window";
        const seat = `s${String((i * 7) % 11)}@r`;
        const window = lane === "context" || i % 13 === 0 ? null : (i % 3 === 0 ? "weekly" : "five_hour");
        const source = [null, "claude", "codex"][(i * 5 + Math.floor(i / 7)) % 3] ?? null;
        // Some seats have been silent past the window; the others also have aged rows with newer ones after.
        const at = (i * 7) % 11 < 5 || i < 700 ? "2031-01-01T00:00:00.000Z" : "2031-03-04T00:00:00.000Z";
        samples.push({ id: Number(ins.run(lane, seat, window, source, at).lastInsertRowid), lane, seat, window, source, at });
      }
      const groupOf = (row: Sample): string => JSON.stringify(row.lane === "context" ? [row.lane, row.seat] : [row.lane, row.seat, row.window, row.source]);
      const newest = new Map(samples.map((row) => [groupOf(row), row.id]));
      const aged = (row: Sample): boolean => row.at.startsWith("2031-01");
      // A provider sample without a window belongs to no series: it is not kept.
      const kept = samples.filter((row) => !aged(row) || (newest.get(groupOf(row)) === row.id && (row.lane === "context" || row.window !== null)));
      expect(kept.filter(aged).length).toBeGreaterThan(10);

      const service = new RetentionSweepService(new SqliteStorageRetentionAdapter(db));
      const policy = RetentionPolicy.create({ usageKeepLatestPerLane: true, batchSize: 7 });
      expect(service.dryRun(policy, NOW).counts.usageSamples.prunable).toBe(samples.length - kept.length);
      const summary = await service.runSweep(policy, NOW);
      expect(summary.usageSamplesDeleted).toBe(samples.length - kept.length);
      expect(db.prepare<[], number>("SELECT id FROM usage_samples ORDER BY id").pluck().all()).toEqual(kept.map(({ id }) => id));
    } finally {
      db.close();
    }
  });

  it("W1 skip-reason invariant: AUDITED_WATCHDOG_SKIP_REASONS is non-empty and disjoint from QUIET_SKIP_REASONS", () => {
    expect(AUDITED_WATCHDOG_SKIP_REASONS.length).toBeGreaterThanOrEqual(3);
    const overlap = AUDITED_WATCHDOG_SKIP_REASONS.filter((r) => QUIET_SKIP_REASONS.has(r));
    expect(overlap).toEqual([]);
  });

  it("existing-lanes parity: Phase 1 RetentionSweepService deletes/archives the exact same rows as legacy runQueueRetentionSweep and touches zero events", async () => {
    const seedFixture = (db: ReturnType<typeof migratedDb>) => {
      db.prepare("INSERT INTO rigs (id, name) VALUES ('r1', 'r1')").run();
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('n1', 'r1', 'build.impl')").run();
      db.prepare("INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body) VALUES ('q-done', '2030-01-01T00:00:00.000Z', '2030-01-01T00:00:00.000Z', 'a@r1', 'b@r1', 'done', 'b'), ('q-open', '2030-01-01T00:00:00.000Z', '2030-01-01T00:00:00.000Z', 'a@r1', 'b@r1', 'pending', 'b')").run();
      db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, actor_session) VALUES ('q-done', '2030-01-01T00:00:00.000Z', 'done', 'a@r1'), ('q-open', '2030-01-01T00:00:00.000Z', 'pending', 'a@r1')").run();
      db.prepare("INSERT INTO watchdog_jobs (job_id, policy, spec_yaml, target_session, interval_seconds, state, registered_by_session, registered_at) VALUES ('j1', 'periodic-reminder', 'y', 'a@r1', 60, 'active', 'd@k', '2030-01-01T00:00:00.000Z')").run();
      for (const [id, ts] of [
        ["w1", "2030-01-01T00:00:00.000Z"],
        ["w2", "2030-01-02T00:00:00.000Z"],
        ["w3", "2030-01-02T00:00:00.000Z"],
        ["w4", "2031-03-02T00:00:00.000Z"], // >24h old, <14d old: must survive Phase 1!
      ] as const) {
        db.prepare("INSERT INTO watchdog_history (history_id, job_id, evaluated_at, outcome, skip_reason) VALUES (?, 'j1', ?, 'skipped', 'all-parked-owners-deferred')").run(id, ts);
      }
      db.prepare("INSERT INTO usage_samples (lane, seat_session, captured_at, used_percentage) VALUES ('context', 'a@r1', '2031-01-01T00:00:00.000Z', 10), ('context', 'a@r1', '2031-03-03T00:00:00.000Z', 20)").run();
      db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES ('r1', 'n1', 'view.changed', '{}', '2030-01-01 00:00:00')").run();
    };

    const dbLegacy = migratedDb();
    const dbNew = migratedDb();
    try {
      seedFixture(dbLegacy);
      seedFixture(dbNew);

      await runQueueRetentionSweep(dbLegacy, { nowIso: NOW, watchdogKeepPerJob: 2, batchSize: 10 }, new SqliteQueueTransitions(dbLegacy));
      const summary = await new RetentionSweepService(new SqliteStorageRetentionAdapter(dbNew)).runSweep(
        RetentionPolicy.create({ watchdogKeepPerJob: 2, batchSize: 10 }),
        NOW,
      );

      expect(summary.eventsAgentActivityDeleted).toBe(0);
      expect(summary.eventsOtherEphemeralDeleted).toBe(0);
      expect(summary.watchdogQuietSkipsDeleted).toBe(0);

      const snap = (db: ReturnType<typeof migratedDb>) => ({
        transitions: db.prepare("SELECT qitem_id FROM queue_transitions ORDER BY transition_id").all(),
        archive: db.prepare("SELECT qitem_id FROM queue_transitions_archive ORDER BY transition_id").all(),
        watchdog: db.prepare("SELECT history_id FROM watchdog_history ORDER BY history_id").all(),
        usage: db.prepare("SELECT seat_session, captured_at FROM usage_samples ORDER BY id").all(),
        events: db.prepare("SELECT type, created_at FROM events ORDER BY seq").all(),
      });
      expect(snap(dbNew)).toEqual(snap(dbLegacy));
    } finally {
      dbLegacy.close();
      dbNew.close();
    }
  });

  it("EXPLAIN QUERY PLAN over real adapter statements: every executed query rides an index with ZERO TEMP B-TREE (verify-qa3 F2)", () => {
    const db = migratedDb();
    const explainDb = migratedDb();
    try {
      // Seed every lane so every code path inside SqliteStorageRetentionAdapter actually executes.
      db.prepare("INSERT INTO rigs (id, name) VALUES ('r1', 'r1')").run();
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('n1', 'r1', 'build.impl')").run();
      db.prepare("INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body) VALUES ('q-done', '2030-01-01T00:00:00.000Z', '2030-01-01T00:00:00.000Z', 'a@r1', 'b@r1', 'done', 'b')").run();
      db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, actor_session) VALUES ('q-done', '2030-01-01T00:00:00.000Z', 'done', 'a@r1')").run();
      db.prepare("INSERT INTO watchdog_jobs (job_id, policy, spec_yaml, target_session, interval_seconds, state, registered_by_session, registered_at) VALUES ('j1', 'periodic-reminder', 'y', 'a@r1', 60, 'active', 'd@k', '2030-01-01T00:00:00.000Z')").run();
      for (let i = 0; i < 6; i++) {
        db.prepare("INSERT INTO watchdog_history (history_id, job_id, evaluated_at, outcome, skip_reason) VALUES (?, 'j1', ?, 'skipped', 'all-parked-owners-deferred')")
          .run(`w${String(i)}`, `2030-01-0${String(i + 1)}T00:00:00.000Z`);
      }
      db.prepare("INSERT INTO usage_samples (lane, seat_session, window, source, captured_at, used_percentage) VALUES ('context', 'a@r1', NULL, 'claude', '2030-01-01T00:00:00.000Z', 10), ('context', 'a@r1', NULL, 'claude', '2030-01-02T00:00:00.000Z', 15), ('provider_window', 'a@r1', 'weekly', 'anthropic', '2030-01-01T00:00:00.000Z', 20), ('provider_window', 'a@r1', 'weekly', 'anthropic', '2030-01-02T00:00:00.000Z', 25)").run();
      db.transaction(() => {
        const insEv = db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES ('r1', 'n1', ?, '{}', '2030-01-01 00:00:00')");
        for (let i = 0; i < 205; i++) insEv.run("agent.activity");
        insEv.run("view.changed");
      })();

      // Intercept EVERY SQL statement SqliteStorageRetentionAdapter prepares and executes.
      const captured: Map<string, unknown[]> = new Map();
      const origPrepare = db.prepare.bind(db);
      const wrapStatement = <T extends object>(sql: string, stmt: T): T => {
        const rec = (args: unknown[]) => {
          const trimmed = sql.trim();
          if (/^(?:SELECT|DELETE|WITH)\b/i.test(trimmed) && !/sqlite_master/i.test(trimmed) && !captured.has(trimmed)) {
            captured.set(trimmed, args);
          }
        };
        const recordOn = (method: "all" | "get" | "run" | "iterate") => {
          const orig = Reflect.get(stmt, method) as ((...args: unknown[]) => unknown) | undefined;
          if (typeof orig !== "function") return;
          Reflect.set(stmt, method, (...args: unknown[]) => {
            rec(args);
            return orig.apply(stmt, args);
          });
        };
        recordOn("all");
        recordOn("get");
        recordOn("run");
        recordOn("iterate");
        return stmt;
      };
      db.prepare = (sql: string) => wrapStatement(sql, origPrepare(sql));

      const adapter = new SqliteStorageRetentionAdapter(db);
      const planKeepLatest = planRetentionCutoffs(
        RetentionPolicy.create({ watchdogKeepPerJob: 2, usageKeepLatestPerLane: true, eventsLaneEnabled: true, watchdogQuietSkipLaneEnabled: true }),
        NOW,
      );
      const planNoKeepLatest = planRetentionCutoffs(
        RetentionPolicy.create({ watchdogKeepPerJob: 2, usageKeepLatestPerLane: false, eventsLaneEnabled: true, watchdogQuietSkipLaneEnabled: true }),
        NOW,
      );
      const planSmallBatch = planRetentionCutoffs(
        RetentionPolicy.create({ watchdogKeepPerJob: 0, batchSize: 1, watchdogScanBudgetPerBatch: 1, watchdogQuietSkipLaneEnabled: true }),
        NOW,
      );
      const planSmallUsageBatch = planRetentionCutoffs(
        RetentionPolicy.create({ usageKeepLatestPerLane: true, batchSize: 1, usageSamplesScanBudgetPerBatch: 1 }),
        NOW,
      );
      adapter.countPrunable(planKeepLatest);
      adapter.countPrunable(planNoKeepLatest);
      const q1 = adapter.pruneWatchdogQuietSkipsBatch(planSmallBatch);
      if (q1.nextCursor) adapter.pruneWatchdogQuietSkipsBatch(planSmallBatch, q1.nextCursor);
      const g1 = adapter.pruneWatchdogHistoryBatch(planSmallBatch);
      if (g1.nextCursor) adapter.pruneWatchdogHistoryBatch(planSmallBatch, g1.nextCursor);
      adapter.pruneWatchdogQuietSkipsBatch(planKeepLatest);
      adapter.pruneWatchdogHistoryBatch(planKeepLatest);
      const keepLatestUsage = adapter.pruneUsageSamplesBatch(planKeepLatest);
      expect(keepLatestUsage.deletedRows).toBeGreaterThan(0);
      const u1 = adapter.pruneUsageSamplesBatch(planSmallUsageBatch);
      expect(u1.nextCursor).toEqual(expect.any(String));  // so that the statements that go on from a cursor are captured too
      if (u1.nextCursor) adapter.pruneUsageSamplesBatch(planSmallUsageBatch, u1.nextCursor);
      const noKeepLatestUsage = adapter.pruneUsageSamplesBatch(planNoKeepLatest);
      expect(noKeepLatestUsage.deletedRows).toBeGreaterThan(0);
      adapter.pruneAgentActivityEventsBatch(planKeepLatest);
      adapter.pruneOtherEphemeralEventsBatch(planKeepLatest);
      adapter.archiveTerminalTransitionsBatch(planKeepLatest);

      // Positive controls: captured real adapter statements including the watchdog kth lookup and keep-latest usage_samples DELETE.
      expect(captured.size).toBeGreaterThanOrEqual(36);
      for (const lane of ["context", "provider_window"]) {
        expect([...captured.keys()].some((sql) => sql.startsWith("SELECT id FROM usage_samples") && sql.includes("lane = '" + lane + "'") && sql.includes("ORDER BY id DESC LIMIT 1"))).toBe(true);
      }
      expect([...captured.keys()].some((sql) => /FROM watchdog_history WHERE job_id = \? ORDER BY/i.test(sql))).toBe(true);
      expect([...captured.keys()].filter((sql) => /^DELETE FROM usage_samples\b/i.test(sql)).length).toBeGreaterThanOrEqual(2);

      for (const [sql, params] of captured.entries()) {
        const plan = (explainDb.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[])
          .map((r) => r.detail)
          .join(" | ");
        expect(plan, `TEMP B-TREE in real adapter SQL:\n${sql}\nplan: ${plan}`).not.toMatch(/TEMP B-TREE/i);
        // The lane alone is half of the table: a search by nothing else reads all of it (6.8 s at a million rows, for every batch; workspaces-bh7w0).
        expect(plan, `a whole lane read by real adapter SQL:\n${sql}\nplan: ${plan}`).not.toMatch(/idx_usage_samples_lane_captured_at \(lane=\?\)/);
      }
    } finally {
      db.close();
      explainDb.close();
    }
  });

  it("Phase 2 scheduler factory pin: buildDaemonRetentionPolicy and startQueueRetentionScheduler prune ephemeral events, 24h quiet skips, and excess usage samples while protecting durable/audited rows", async () => {
    const db = migratedDb();
    try {
      db.prepare("INSERT INTO rigs (id, name) VALUES ('r1', 'r1')").run();
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('n1', 'r1', 'build.impl')").run();
      db.prepare("INSERT INTO watchdog_jobs (job_id, policy, spec_yaml, target_session, interval_seconds, state, registered_by_session, registered_at) VALUES ('j1', 'periodic-reminder', 'y', 'a@r1', 60, 'active', 'd@k', '2020-01-01T00:00:00.000Z')").run();
      // 50 fresh rows fill the 50/job quiet-skip floor, plus 3 three-day-old quiet skips (>24h, <14d),
      // 1 three-day-old audited row (survives >=8d floor), and 1 three-day-old newlyBlind row (survives).
      const fresh = new Date(Date.now() - 60_000).toISOString();
      const threeDaysAgo = new Date(Date.now() - 3 * 86_400_000).toISOString();
      db.transaction(() => {
        for (let i = 0; i < 50; i++) {
          db.prepare("INSERT INTO watchdog_history (history_id, job_id, evaluated_at, outcome, skip_reason) VALUES (?, 'j1', ?, 'skipped', 'all-parked-owners-deferred')")
            .run(`fresh-${String(i).padStart(2, "0")}`, fresh);
        }
        for (let i = 0; i < 3; i++) {
          db.prepare("INSERT INTO watchdog_history (history_id, job_id, evaluated_at, outcome, skip_reason) VALUES (?, 'j1', ?, 'skipped', 'all-parked-owners-deferred')")
            .run(`qskip-${String(i)}`, threeDaysAgo);
        }
      })();
      db.prepare("INSERT INTO watchdog_history (history_id, job_id, evaluated_at, outcome, skip_reason) VALUES ('audited-3d', 'j1', ?, 'skipped', 'rsi_budget_brake')").run(threeDaysAgo);
      db.prepare("INSERT INTO watchdog_history (history_id, job_id, evaluated_at, outcome, skip_reason, evaluation_notes) VALUES ('newly-blind-3d', 'j1', ?, 'skipped', 'other', ?)").run(
        threeDaysAgo,
        JSON.stringify({ newlyBlind: [{ source: "s1", reason: "err" }] }),
      );
      // >48h old ephemeral events (205 agent.activity + 3 view.changed) + 1 durable event (must survive forever).
      db.transaction(() => {
        const insEv = db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES ('r1', 'n1', ?, '{}', '2020-01-01 00:00:00')");
        for (let i = 0; i < 205; i++) insEv.run("agent.activity");
        for (let i = 0; i < 3; i++) insEv.run("view.changed");
        insEv.run("restore.completed");
      })();
      // Old usage_samples (>14d): 2 rows for same seat -> newest 1 kept per lane.
      db.prepare("INSERT INTO usage_samples (lane, seat_session, window, source, captured_at, used_percentage) VALUES ('context', 'a@r1', NULL, 'claude', '2020-01-01T00:00:00.000Z', 10), ('context', 'a@r1', NULL, 'claude', '2020-01-02T00:00:00.000Z', 20)").run();

      // 1. Direct factory verification: Phase 2 flags enabled and bounded by DEFAULT_DAEMON_MAX_BATCHES_PER_TABLE (200)
      const policy = buildDaemonRetentionPolicy((_key, fallback) => fallback);
      expect(policy.eventsLaneEnabled).toBe(true);
      expect(policy.watchdogQuietSkipLaneEnabled).toBe(true);
      expect(policy.usageKeepLatestPerLane).toBe(true);
      expect(policy.maxBatchesPerTable).toBe(200);
      expect(policy.watchdogQuietSkipKeepPerJob).toBe(50);

      // Dry-run counts agree with what the boot sweep will prune
      const dry = new RetentionSweepService(new SqliteStorageRetentionAdapter(db)).dryRun(policy, new Date().toISOString());
      expect(dry.lanesEnabled.events).toBe(true);
      expect(dry.lanesEnabled.watchdogQuietSkips).toBe(true);
      expect(dry.counts.eventsAgentActivity.prunable).toBe(5);
      expect(dry.counts.eventsOtherEphemeral.prunable).toBe(3);
      expect(dry.counts.watchdogQuietSkips.prunable).toBe(3);
      expect(dry.counts.usageSamples.prunable).toBe(1);

      // 2. Real composition entrypoint: startQueueRetentionScheduler boot sweep
      const handle = startQueueRetentionScheduler(db, {
        settingsStore: {
          resolveOne(key: string) {
            if (key === "retention.enabled") return { value: true };
            return { value: undefined };
          },
        },
      });
      if (handle) clearInterval(handle);
      // Let boot sweep's cooperative microtasks/setImmediate finish.
      await new Promise((r) => setTimeout(r, 80));

      const evActivity = (db.prepare("SELECT count(*) c FROM events WHERE type='agent.activity'").get() as { c: number }).c;
      const evView = (db.prepare("SELECT count(*) c FROM events WHERE type='view.changed'").get() as { c: number }).c;
      const evDurable = (db.prepare("SELECT count(*) c FROM events WHERE type='restore.completed'").get() as { c: number }).c;
      const wdRemainingOld = (db.prepare("SELECT history_id FROM watchdog_history WHERE evaluated_at = ? ORDER BY history_id").all(threeDaysAgo) as { history_id: string }[]).map((r) => r.history_id);
      const usageRemaining = (db.prepare("SELECT captured_at FROM usage_samples ORDER BY id").all() as { captured_at: string }[]).map((r) => r.captured_at);
      expect(evActivity).toBe(ACTIVITY_SCAN_ROWS);
      expect(evView).toBe(0);
      expect(evDurable).toBe(1);
      expect(wdRemainingOld).toEqual(["audited-3d", "newly-blind-3d"]);
      expect(usageRemaining).toEqual(["2020-01-02T00:00:00.000Z"]);
    } finally {
      db.close();
    }
  });

  it("F2 shared physical-table batch budget: watchdog_history and events each cap total batches across their paired lanes to maxBatchesPerTable (workspaces-e3hh)", async () => {
    const endlessPort: StorageRetentionPort = {
      countPrunable: () => ({
        queueTransitions: ZERO_LANE,
        watchdogHistory: ZERO_LANE,
        watchdogQuietSkips: ZERO_LANE,
        usageSamples: ZERO_LANE,
        eventsAgentActivity: ZERO_LANE,
        eventsOtherEphemeral: ZERO_LANE,
      }),
      archiveTerminalTransitionsBatch: () => ({ archivedQitems: 1, archivedRows: 1 }),
      pruneWatchdogHistoryBatch: () => ({ deletedRows: 1 }),
      pruneWatchdogQuietSkipsBatch: () => ({ deletedRows: 1 }),
      pruneUsageSamplesBatch: () => ({ deletedRows: 1 }),
      pruneAgentActivityEventsBatch: () => ({ deletedRows: 1 }),
      pruneOtherEphemeralEventsBatch: () => ({ deletedRows: 1 }),
    };

    const policy = buildDaemonRetentionPolicy((_key, fallback) => fallback);
    expect(policy.maxBatchesPerTable).toBe(200);
    const summary = await new RetentionSweepService(endlessPort).runSweep(policy, NOW);
    // Physical table budgets are strictly shared, NEVER 200+200=400!
    expect(summary.watchdogBatches + summary.watchdogQuietSkipsBatches).toBe(200);
    expect(summary.eventsAgentActivityBatches + summary.eventsOtherEphemeralBatches).toBe(200);
    expect(summary.transitionBatches).toBe(200);
    expect(summary.usageSamplesBatches).toBe(200);
  });

  it("Phase 2 bounded drain: maxBatchesPerTable caps per-tick deletions and drains remainder on the next tick", async () => {
    const db = migratedDb();
    try {
      db.prepare("INSERT INTO rigs (id, name) VALUES ('r1', 'r1')").run();
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('n1', 'r1', 'build.impl')").run();
      db.transaction(() => {
        const ins = db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES ('r1', 'n1', 'view.changed', '{}', '2030-01-01 00:00:00')");
        for (let i = 0; i < 10; i++) ins.run();
      })();
      const service = new RetentionSweepService(new SqliteStorageRetentionAdapter(db));
      const policy = RetentionPolicy.create({ eventsLaneEnabled: true, batchSize: 3, maxBatchesPerTable: 2 });

      const tick1 = await service.runSweep(policy, NOW);
      expect(tick1.eventsOtherEphemeralBatches).toBe(2);
      expect(tick1.eventsOtherEphemeralDeleted).toBe(6);
      expect((db.prepare("SELECT count(*) c FROM events WHERE type='view.changed'").get() as { c: number }).c).toBe(4);

      const tick2 = await service.runSweep(policy, NOW);
      expect(tick2.eventsOtherEphemeralDeleted).toBe(4);
      expect((db.prepare("SELECT count(*) c FROM events WHERE type='view.changed'").get() as { c: number }).c).toBe(0);
    } finally {
      db.close();
    }
  });

  it("GET /api/db/prune/dry-run returns counts without deleting rows, and 503 when unwired", async () => {
    const unwired = dbPruneRoutes({});
    const res503 = await unwired.request("/prune/dry-run");
    expect(res503.status).toBe(503);

    const db = migratedDb();
    try {
      db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (NULL, NULL, 'view.changed', '{}', '2030-01-01 00:00:00')").run();
      db.prepare("INSERT INTO watchdog_jobs (job_id, policy, spec_yaml, target_session, interval_seconds, state, registered_by_session, registered_at) VALUES ('j1', 'periodic-reminder', 'y', 'a@r1', 60, 'active', 'd@k', '2030-01-01T00:00:00.000Z')").run();
      db.prepare("INSERT INTO watchdog_history (history_id, job_id, evaluated_at, outcome, skip_reason, evaluation_notes) VALUES ('corrupt-1', 'j1', '2030-01-01T00:00:00.000Z', 'skipped', 'all-parked-owners-deferred', '{corrupt')").run();
      const service = new RetentionSweepService(new SqliteStorageRetentionAdapter(db));
      const app = dbPruneRoutes({ retentionDryRun: () => service.dryRun(RetentionPolicy.create({ watchdogKeepPerJob: 0 }), NOW) });
      const res = await app.request("/prune/dry-run");
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        ok: boolean;
        dryRun: boolean;
        counts: {
          eventsOtherEphemeral: { prunable: number };
          watchdogHistory: { total: number; prunable: number; unreadable: number };
          watchdogQuietSkips: { total: number; prunable: number; unreadable: number };
        };
      };
      expect(body.ok).toBe(true);
      expect(body.dryRun).toBe(true);
      expect(body.counts.eventsOtherEphemeral.prunable).toBe(1);
      expect(body.counts.watchdogHistory).toMatchObject({ total: 1, prunable: 0, unreadable: 1 });
      expect(body.counts.watchdogQuietSkips).toMatchObject({ total: 1, prunable: 0, unreadable: 0 }); // protected by 50/job quiet-skip floor
      // Confirm strictly read-only: row still exists.
      expect((db.prepare("SELECT count(*) c FROM events").get() as { c: number }).c).toBe(1);
    } finally {
      db.close();
    }
  });

  it("Phase 2 parity: shared buildDaemonRetentionPolicy makes dry-run counts equal exact rows deleted by scheduler across all enabled lanes (keeping newest usage row per seat)", async () => {
    const db = migratedDb();
    try {
      db.prepare("INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body) VALUES ('q-done', '2030-01-01T00:00:00.000Z', '2030-01-01T00:00:00.000Z', 'a@r1', 'b@r1', 'done', 'b')").run();
      db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, actor_session) VALUES ('q-done', '2030-01-01T00:00:00.000Z', 'done', 'a@r1')").run();
      db.prepare("INSERT INTO watchdog_jobs (job_id, policy, spec_yaml, target_session, interval_seconds, state, registered_by_session, registered_at) VALUES ('j1', 'periodic-reminder', 'y', 'a@r1', 60, 'active', 'd@k', '2030-01-01T00:00:00.000Z')").run();
      db.transaction(() => {
        for (let i = 0; i < 50; i++) {
          db.prepare("INSERT INTO watchdog_history (history_id, job_id, evaluated_at, outcome, skip_reason) VALUES (?, 'j1', '2031-03-04T21:00:00.000Z', 'skipped', 'all-parked-owners-deferred')").run(`wf-${String(i)}`);
        }
        db.prepare("INSERT INTO watchdog_history (history_id, job_id, evaluated_at, outcome, skip_reason) VALUES ('w1', 'j1', '2030-01-01T00:00:00.000Z', 'skipped', 'all-parked-owners-deferred')").run();
        db.prepare("INSERT INTO watchdog_history (history_id, job_id, evaluated_at, outcome, skip_reason) VALUES ('w2', 'j1', '2031-03-02T10:00:00.000Z', 'skipped', 'all-parked-owners-deferred')").run();
      })();
      // Single old context row for only-seat@r1 MUST be kept (keep-latest per lane); 2 old rows for two-rows@r1 -> 1 pruned, newest kept.
      db.prepare("INSERT INTO usage_samples (lane, seat_session, captured_at, used_percentage) VALUES ('context', 'only-seat@r1', '2030-01-01T00:00:00.000Z', 42)").run();
      db.prepare("INSERT INTO usage_samples (lane, seat_session, captured_at, used_percentage) VALUES ('context', 'two-rows@r1', '2030-01-01T00:00:00.000Z', 10), ('context', 'two-rows@r1', '2030-01-02T00:00:00.000Z', 20)").run();
      db.prepare("INSERT INTO events (rig_id, node_id, type, payload, created_at) VALUES (NULL, NULL, 'view.changed', '{}', '2030-01-01 00:00:00')").run();

      const policy = buildDaemonRetentionPolicy((_key, fallback) => fallback);
      const service = new RetentionSweepService(new SqliteStorageRetentionAdapter(db));
      const dry = service.dryRun(policy, NOW);
      expect(dry.counts.usageSamples.prunable).toBe(1);
      expect(dry.counts.watchdogHistory.prunable).toBe(1);
      expect(dry.counts.watchdogQuietSkips.prunable).toBe(2);
      expect(dry.counts.queueTransitions.prunable).toBe(1);
      expect(dry.counts.eventsOtherEphemeral.prunable).toBe(1);

      const swept = await service.runSweep(policy, NOW);
      expect(swept.usageSamplesDeleted).toBe(dry.counts.usageSamples.prunable);
      expect(swept.watchdogDeleted + swept.watchdogQuietSkipsDeleted).toBe(2);
      expect(swept.archivedRows).toBe(dry.counts.queueTransitions.prunable);
      expect(swept.eventsOtherEphemeralDeleted).toBe(dry.counts.eventsOtherEphemeral.prunable);
      // Confirm only-seat@r1 survived keep-latest protection.
      const remainingSeats = (db.prepare("SELECT seat_session FROM usage_samples ORDER BY seat_session").all() as { seat_session: string }[]).map((r) => r.seat_session);
      expect(remainingSeats).toEqual(["only-seat@r1", "two-rows@r1"]);
    } finally {
      db.close();
    }
  });

  it("bounded pruning cost: streaming watchdog candidates over indexes never loads fresh rows (workspaces-43k2.4.9)", () => {
    const db = migratedDb();
    try {
      db.prepare(
        "INSERT INTO watchdog_jobs (job_id, policy, spec_yaml, target_session, interval_seconds, state, registered_by_session, registered_at) VALUES ('j1', 'periodic-reminder', 'y', 'a@r1', 60, 'active', 'd@k', '2030-01-01T00:00:00.000Z')",
      ).run();
      const ins = db.prepare(
        "INSERT INTO watchdog_history (history_id, job_id, evaluated_at, outcome, skip_reason, evaluation_notes) VALUES (?, 'j1', ?, 'skipped', ?, ?)",
      );
      const fresh = "2031-03-04T21:00:00.000Z";
      const stale = "2031-01-01T00:00:00.000Z";
      db.transaction(() => {
        for (let i = 0; i < 5_000; i++) ins.run(`fresh-${String(i)}`, fresh, "all-parked-owners-deferred", null);
        for (let i = 0; i < 120; i++) ins.run(`stale-${String(i)}`, stale, "all-parked-owners-deferred", null);
        ins.run("corrupt-old", stale, "all-parked-owners-deferred", "{corrupt");
      })();

      // Count exact rows yielded from sqlite stmt.iterate() on watchdog_history candidate scans.
      let iteratedRows = 0;
      const origPrepare = db.prepare.bind(db);
      const wrapCounting = <T extends object>(sql: string, stmt: T): T => {
        if (/FROM watchdog_history/i.test(sql)) {
          const origIterate = Reflect.get(stmt, "iterate") as ((...args: unknown[]) => IterableIterator<unknown>) | undefined;
          if (typeof origIterate === "function") {
            Reflect.set(stmt, "iterate", (...args: unknown[]) => {
              const inner = origIterate.apply(stmt, args);
              return (function* counting(): IterableIterator<unknown> {
                try {
                  for (const row of inner) {
                    iteratedRows += 1;
                    yield row;
                  }
                } finally {
                  inner.return?.();
                }
              })();
            });
          }
        }
        return stmt;
      };
      db.prepare = (sql: string) => wrapCounting(sql, origPrepare(sql));

      const adapter = new SqliteStorageRetentionAdapter(db);
      const plan = planRetentionCutoffs(
        RetentionPolicy.create({ watchdogRetentionDays: 14, watchdogKeepPerJob: 50, batchSize: 50, watchdogQuietSkipLaneEnabled: true }),
        NOW,
      );

      // General batch of 50 out of 5,121 total rows: streams ONLY <= 51 stale rows (50 prunable + at most 1 corrupt), NEVER the 5,000 fresh rows.
      iteratedRows = 0;
      const generalBatch = adapter.pruneWatchdogHistoryBatch(plan);
      expect(generalBatch.deletedRows).toBe(50);
      expect(iteratedRows).toBeLessThanOrEqual(51);

      // Quiet-skip batch of 50 out of remaining 5,071 rows: streams ONLY <= 51 stale rows, NEVER the 5,000 fresh rows.
      iteratedRows = 0;
      const quietBatch = adapter.pruneWatchdogQuietSkipsBatch(plan);
      expect(quietBatch.deletedRows).toBe(50);
      expect(iteratedRows).toBeLessThanOrEqual(51);

      // Remaining prunable: 20 stale ordinary rows (corrupt-old survives).
      iteratedRows = 0;
      const counts = adapter.countPrunable(plan);
      expect(counts.watchdogHistory.total).toBe(5_021);
      expect(counts.watchdogHistory.prunable).toBe(20);
      expect(counts.watchdogQuietSkips.prunable).toBe(20);
      expect(iteratedRows).toBe(42); // 21 stale rows scanned in general + 21 in quiet-skip; 0 of 5,000 fresh rows scanned.
    } finally {
      db.close();
    }
  });

  it("F1 bounded scan budget & cursor watermark across batches: 5,000 stale corrupt rows never blow up a batch or get re-scanned (workspaces-43k2.4.9)", async () => {
    const db = migratedDb();
    try {
      db.prepare(
        "INSERT INTO watchdog_jobs (job_id, policy, spec_yaml, target_session, interval_seconds, state, registered_by_session, registered_at) VALUES ('j1', 'periodic-reminder', 'y', 'a@r1', 60, 'active', 'd@k', '2030-01-01T00:00:00.000Z'), ('j2', 'periodic-reminder', 'y', 'b@r1', 60, 'active', 'd@k', '2030-01-01T00:00:00.000Z')",
      ).run();
      const ins = db.prepare(
        "INSERT INTO watchdog_history (history_id, job_id, evaluated_at, outcome, skip_reason, evaluation_notes) VALUES (?, ?, ?, 'skipped', ?, ?)",
      );
      const staleCorruptTs = "2031-01-01T00:00:00.000Z";
      const olderOrdinaryTs = "2030-12-01T00:00:00.000Z";
      db.transaction(() => {
        for (let i = 0; i < 5_000; i++) ins.run(`corrupt-${String(i)}`, "j1", staleCorruptTs, "all-parked-owners-deferred", "{corrupt");
        ins.run("older-ordinary-j1", "j1", olderOrdinaryTs, "all-parked-owners-deferred", null);
        ins.run("older-ordinary-j2", "j2", olderOrdinaryTs, "all-parked-owners-deferred", null);
      })();

      let currentBatchScanned = 0;
      let totalScanned = 0;
      const origPrepare = db.prepare.bind(db);
      const wrapCounting = <T extends object>(sql: string, stmt: T): T => {
        if (/FROM watchdog_history/i.test(sql)) {
          const origIterate = Reflect.get(stmt, "iterate") as ((...args: unknown[]) => IterableIterator<unknown>) | undefined;
          if (typeof origIterate === "function") {
            Reflect.set(stmt, "iterate", (...args: unknown[]) => {
              const inner = origIterate.apply(stmt, args);
              return (function* counting(): IterableIterator<unknown> {
                try {
                  for (const row of inner) {
                    currentBatchScanned += 1;
                    totalScanned += 1;
                    yield row;
                  }
                } finally {
                  inner.return?.();
                }
              })();
            });
          }
        }
        return stmt;
      };
      db.prepare = (sql: string) => wrapCounting(sql, origPrepare(sql));

      const adapter = new SqliteStorageRetentionAdapter(db);
      const policy = RetentionPolicy.create({
        watchdogRetentionDays: 14,
        watchdogKeepPerJob: 0,
        batchSize: 50,
        maxBatchesPerTable: 100,
        watchdogQuietSkipLaneEnabled: false,
      });
      const plan = planRetentionCutoffs(policy, NOW);

      // Single batch must be bounded independently of the 5,000 stale corrupt rows (default scan budget = 4 * batchSize = 200).
      currentBatchScanned = 0;
      const single = adapter.pruneWatchdogHistoryBatch(plan);
      expect(currentBatchScanned).toBeLessThanOrEqual(200);
      expect(single.deletedRows).toBe(0);

      // Full sweep over the same 5,000 corrupt + 2 older prunable rows must:
      //  1) keep EVERY individual batch <= 200 rows scanned,
      //  2) NEVER re-read the 5,000 kept rows across batches (total <= 5,002),
      //  3) still reach and delete both older ordinary rows (j1 behind 5,000 corrupt rows AND j2),
      //  4) report all 5,000 kept unreadable rows in the sweep summary (F2).
      totalScanned = 0;
      const perBatchScanned: number[] = [];
      const origPruneGeneral = adapter.pruneWatchdogHistoryBatch.bind(adapter);
      const instrumentedPort: StorageRetentionPort = {
        countPrunable: (p) => adapter.countPrunable(p),
        archiveTerminalTransitionsBatch: (p) => adapter.archiveTerminalTransitionsBatch(p),
        pruneWatchdogHistoryBatch: (p, cursor) => {
          currentBatchScanned = 0;
          const res = origPruneGeneral(p, cursor);
          perBatchScanned.push(currentBatchScanned);
          return res;
        },
        pruneWatchdogQuietSkipsBatch: (p, cursor) => adapter.pruneWatchdogQuietSkipsBatch(p, cursor),
        pruneUsageSamplesBatch: (p) => adapter.pruneUsageSamplesBatch(p),
        pruneAgentActivityEventsBatch: (p) => adapter.pruneAgentActivityEventsBatch(p),
        pruneOtherEphemeralEventsBatch: (p) => adapter.pruneOtherEphemeralEventsBatch(p),
      };

      const summary = await new RetentionSweepService(instrumentedPort).runSweep(policy, NOW);
      expect(Math.max(...perBatchScanned)).toBeLessThanOrEqual(200);
      expect(totalScanned).toBe(5_002);
      expect(summary.watchdogDeleted).toBe(2);
      expect(summary).toMatchObject({ watchdogUnreadableKept: 5_000 });
      expect((db.prepare("SELECT count(*) AS c FROM watchdog_history").get() as { c: number }).c).toBe(5_000);
    } finally {
      db.close();
    }
  });

  it("F1+F2 quiet-skip lane bounded scan, zero re-reads, and unreadable count in dry-run + sweep summary (workspaces-43k2.4.9)", async () => {
    const db = migratedDb();
    try {
      db.prepare(
        "INSERT INTO watchdog_jobs (job_id, policy, spec_yaml, target_session, interval_seconds, state, registered_by_session, registered_at) VALUES ('j1', 'periodic-reminder', 'y', 'a@r1', 60, 'active', 'd@k', '2030-01-01T00:00:00.000Z')",
      ).run();
      const ins = db.prepare(
        "INSERT INTO watchdog_history (history_id, job_id, evaluated_at, outcome, skip_reason, evaluation_notes) VALUES (?, 'j1', ?, 'skipped', ?, ?)",
      );
      const freshTs = "2031-03-04T21:00:00.000Z"; // inside 24h quiet-skip window
      const age3dTs = "2031-03-01T22:00:00.000Z"; // > 24h quiet-skip, < 14d general
      const age5dTs = "2031-02-27T22:00:00.000Z"; // > 24h quiet-skip, < 14d general
      const age20dTs = "2031-02-12T22:00:00.000Z"; // > 14d general
      db.transaction(() => {
        // 50 fresh rows satisfy watchdogQuietSkipKeepPerJob=50 floor (1 of them corrupt-fresh: must NOT count as stale unreadable).
        for (let i = 0; i < 49; i++) ins.run(`fresh-${String(i)}`, freshTs, "all-parked-owners-deferred", null);
        ins.run("fresh-corrupt", freshTs, "all-parked-owners-deferred", "{corrupt-fresh");
        // 600 stale corrupt skipped rows at 3d (past 24h quiet-skip cutoff, not past 14d general cutoff).
        for (let i = 0; i < 600; i++) ins.run(`qs-corrupt-${String(i)}`, age3dTs, "all-parked-owners-deferred", "{corrupt");
        // 1 audited skipped row at 3d (must NOT be counted as unreadable).
        ins.run("qs-audited", age3dTs, "rsi_budget_brake", null);
        // 2 older ordinary skipped rows at 5d (behind all 600 corrupt rows, eligible for quiet-skip lane).
        ins.run("qs-ordinary-1", age5dTs, "all-parked-owners-deferred", null);
        ins.run("qs-ordinary-2", age5dTs, "all-parked-owners-deferred", null);
        // 3 stale corrupt rows at 20d (past both general 14d and quiet-skip 24h cutoffs).
        for (let i = 0; i < 3; i++) ins.run(`gen-corrupt-${String(i)}`, age20dTs, "all-parked-owners-deferred", "{corrupt");
      })();

      let currentBatchScanned = 0;
      let totalQuietScanned = 0;
      const origPrepare = db.prepare.bind(db);
      const wrapCounting = <T extends object>(sql: string, stmt: T): T => {
        if (/FROM watchdog_history/i.test(sql) && /outcome = 'skipped'/i.test(sql)) {
          const origIterate = Reflect.get(stmt, "iterate") as ((...args: unknown[]) => IterableIterator<unknown>) | undefined;
          if (typeof origIterate === "function") {
            Reflect.set(stmt, "iterate", (...args: unknown[]) => {
              const inner = origIterate.apply(stmt, args);
              return (function* counting(): IterableIterator<unknown> {
                try {
                  for (const row of inner) {
                    currentBatchScanned += 1;
                    totalQuietScanned += 1;
                    yield row;
                  }
                } finally {
                  inner.return?.();
                }
              })();
            });
          }
        }
        return stmt;
      };
      db.prepare = (sql: string) => wrapCounting(sql, origPrepare(sql));

      const adapter = new SqliteStorageRetentionAdapter(db);
      const policy = RetentionPolicy.create({
        watchdogRetentionDays: 14,
        watchdogKeepPerJob: 50,
        batchSize: 50,
        maxBatchesPerTable: 100,
        watchdogQuietSkipLaneEnabled: true,
      });

      // F2 dry-run report: counts unreadable separately from prunable & audited & fresh.
      const dry = new RetentionSweepService(adapter).dryRun(policy, NOW);
      expect(dry.counts.watchdogHistory).toMatchObject({ total: 656, prunable: 0, unreadable: 3 });
      expect(dry.counts.watchdogQuietSkips).toMatchObject({ total: 656, prunable: 2, unreadable: 603 });

      // F1+F2 quiet-skip sweep: per-batch <= 200, total scanned === 606 (600 corrupt + 1 audited + 2 ordinary + 3 gen-corrupt, ZERO re-reads),
      // deletes both older ordinary skipped rows and reports unreadable counts on both lanes.
      totalQuietScanned = 0;
      const perQuietBatchScanned: number[] = [];
      const origPruneQuiet = adapter.pruneWatchdogQuietSkipsBatch.bind(adapter);
      const instrumentedPort: StorageRetentionPort = {
        countPrunable: (p) => adapter.countPrunable(p),
        archiveTerminalTransitionsBatch: (p) => adapter.archiveTerminalTransitionsBatch(p),
        pruneWatchdogHistoryBatch: (p, cursor) => adapter.pruneWatchdogHistoryBatch(p, cursor),
        pruneWatchdogQuietSkipsBatch: (p, cursor) => {
          currentBatchScanned = 0;
          const res = origPruneQuiet(p, cursor);
          perQuietBatchScanned.push(currentBatchScanned);
          return res;
        },
        pruneUsageSamplesBatch: (p) => adapter.pruneUsageSamplesBatch(p),
        pruneAgentActivityEventsBatch: (p) => adapter.pruneAgentActivityEventsBatch(p),
        pruneOtherEphemeralEventsBatch: (p) => adapter.pruneOtherEphemeralEventsBatch(p),
      };
      const summary = await new RetentionSweepService(instrumentedPort).runSweep(policy, NOW);
      expect(Math.max(...perQuietBatchScanned)).toBeLessThanOrEqual(200);
      expect(totalQuietScanned).toBe(606);
      expect(summary.watchdogDeleted).toBe(0);
      expect(summary.watchdogQuietSkipsDeleted).toBe(2);
      expect(summary).toMatchObject({
        watchdogUnreadableKept: 3,
        watchdogQuietSkipsUnreadableKept: 603,
      });
    } finally {
      db.close();
    }
  });
});
