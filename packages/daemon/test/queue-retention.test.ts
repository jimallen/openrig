import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { usageSamplesSchema } from "../src/db/migrations/062_usage_samples.js";
import { archiveAgedTerminalTransitions, pruneWatchdogHistory, pruneUsageSamples, runQueueRetentionSweep } from "../src/adapters/sqlite-storage-retention.js";
import { DEFAULT_TERMINAL_STATES, RETENTION_DEFAULTS, type RetentionOptions } from "../src/domain/queue/queue-retention.js";

// OPR.0.4.6.FS-1 W2 — queue-retention unit tests. HAND-BUILT minimal schema:
// only the columns the retention functions touch, NO FKs — an isolated unit test
// of the retention LOGIC. Table/column names mirror migrations 024/025/054/034/032.
// The full-schema byte-identity + real-incident-data behavior is the W3 VM proof.
function makeDb(): Database.Database {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE queue_items (qitem_id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE queue_transitions (
      transition_id INTEGER PRIMARY KEY AUTOINCREMENT,
      qitem_id TEXT NOT NULL, ts TEXT NOT NULL, state TEXT NOT NULL,
      transition_note TEXT, actor_session TEXT NOT NULL,
      closure_reason TEXT, closure_target TEXT
    );
    CREATE TABLE queue_transitions_archive (
      transition_id INTEGER PRIMARY KEY, qitem_id TEXT NOT NULL, ts TEXT NOT NULL,
      state TEXT NOT NULL, transition_note TEXT, actor_session TEXT NOT NULL,
      closure_reason TEXT, closure_target TEXT, archived_at TEXT NOT NULL
    );
    CREATE TABLE workflow_instances (
      instance_id TEXT PRIMARY KEY, workflow_name TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      current_frontier_json TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE watchdog_history (
      history_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, evaluated_at TEXT NOT NULL
    );
  `);
  // 51-08 A2: the sweep now drains a usage_samples pass — the fixture installs
  // the REAL migration (the module contract is "runs post-migration").
  db.exec(usageSamplesSchema.sql);
  return db;
}

function seedQitem(db: Database.Database, id: string, state: string, tsList: string[]): void {
  db.prepare("INSERT INTO queue_items (qitem_id, state) VALUES (?, ?)").run(id, state);
  const ins = db.prepare(
    "INSERT INTO queue_transitions (qitem_id, ts, state, actor_session) VALUES (?, ?, ?, ?)",
  );
  for (const ts of tsList) ins.run(id, ts, state, "seat@rig");
}

const count = (db: Database.Database, sql: string, ...args: unknown[]): number =>
  (db.prepare(sql).get(...args) as { c: number }).c;

const NOW = "2026-07-08T00:00:00.000Z";
const OLD = "2026-01-01T00:00:00.000Z"; // > 30d before NOW (aged)
const RECENT = "2026-07-07T00:00:00.000Z"; // < 30d before NOW (fresh)
const opts = (over: Partial<RetentionOptions> = {}): RetentionOptions => ({ nowIso: NOW, ...over });

describe("queue-retention — archiveAgedTerminalTransitions", () => {
  it("refuses an unsafe transition id and leaves the qitem's trail intact", () => {
    const db = makeDb();
    try {
      db.prepare("INSERT INTO queue_items (qitem_id, state) VALUES ('q-unsafe', 'done')").run();
      db.prepare("INSERT INTO queue_transitions (transition_id, qitem_id, ts, state, actor_session) VALUES (?, 'q-unsafe', ?, 'done', 'seat@rig')")
        .run(9007199254740993n, OLD);
      expect(() => archiveAgedTerminalTransitions(db, opts(), new SqliteQueueTransitions(db))).toThrow("stored_numeric_unavailable");
      expect(count(db, "SELECT COUNT(*) c FROM queue_transitions WHERE qitem_id = ?", "q-unsafe")).toBe(1);
      expect(count(db, "SELECT COUNT(*) c FROM queue_transitions_archive WHERE qitem_id = ?", "q-unsafe")).toBe(0);
    } finally { db.close(); }
  });
  it("archives a terminal qitem whose LAST transition is older than the window (move, not delete)", () => {
    const db = makeDb();
    seedQitem(db, "q-done-old", "done", [OLD, OLD]);
    const r = archiveAgedTerminalTransitions(db, opts(), new SqliteQueueTransitions(db));
    expect(r.archivedQitems).toBe(1);
    expect(r.archivedRows).toBe(2);
    expect(count(db, "SELECT COUNT(*) c FROM queue_transitions WHERE qitem_id=?", "q-done-old")).toBe(0);
    expect(count(db, "SELECT COUNT(*) c FROM queue_transitions_archive WHERE qitem_id=?", "q-done-old")).toBe(2);
    // provenance: archived_at stamped with nowIso; original ts preserved (moved, not rewritten).
    const row = db
      .prepare("SELECT archived_at, ts FROM queue_transitions_archive WHERE qitem_id=? LIMIT 1")
      .get("q-done-old") as { archived_at: string; ts: string };
    expect(row.archived_at).toBe(NOW);
    expect(row.ts).toBe(OLD);
  });

  it("does NOT archive a terminal qitem whose last transition is WITHIN the window", () => {
    const db = makeDb();
    seedQitem(db, "q-done-recent", "done", [OLD, RECENT]); // MAX(ts)=RECENT → not aged
    expect(archiveAgedTerminalTransitions(db, opts(), new SqliteQueueTransitions(db)).archivedQitems).toBe(0);
    expect(count(db, "SELECT COUNT(*) c FROM queue_transitions WHERE qitem_id=?", "q-done-recent")).toBe(2);
  });

  it("archives a terminal qitem whose last transition is on the same UTC day as the cutoff and strictly before it (workspaces-39r49 L26)", () => {
    const db = makeDb();
    try {
      // nowIso = 2026-07-08T12:00:00.000Z with transitionsRetentionDays = 30 → cutoff = 2026-06-08T12:00:00.000Z.
      // A transition at 2026-06-08T06:00:00.000Z is strictly before cutoff on the same UTC calendar day;
      // a one-day-earlier ceiling ("2026-06-08") would miss it lexicographically.
      seedQitem(db, "q-same-day-before-cutoff", "done", ["2026-06-08T06:00:00.000Z"]);
      const r = archiveAgedTerminalTransitions(
        db,
        { nowIso: "2026-07-08T12:00:00.000Z", transitionsRetentionDays: 30 },
        new SqliteQueueTransitions(db),
      );
      expect(r.archivedQitems).toBe(1);
      expect(r.archivedRows).toBe(1);
      expect(count(db, "SELECT COUNT(*) c FROM queue_transitions WHERE qitem_id=?", "q-same-day-before-cutoff")).toBe(0);
      expect(count(db, "SELECT COUNT(*) c FROM queue_transitions_archive WHERE qitem_id=?", "q-same-day-before-cutoff")).toBe(1);
    } finally { db.close(); }
  });

  it("ACTIVE-FRONTIER INVARIANT: never archives a NON-terminal qitem, at any age", () => {
    const db = makeDb();
    seedQitem(db, "q-inprogress-old", "in-progress", [OLD, OLD]);
    expect(archiveAgedTerminalTransitions(db, opts(), new SqliteQueueTransitions(db)).archivedQitems).toBe(0);
    expect(count(db, "SELECT COUNT(*) c FROM queue_transitions WHERE qitem_id=?", "q-inprogress-old")).toBe(2);
  });

  it("archives `handed-off` too (the FULL terminal set, arch D3-REFINEMENT — not done-only)", () => {
    const db = makeDb();
    seedQitem(db, "q-handed", "handed-off", [OLD]);
    expect(archiveAgedTerminalTransitions(db, opts(), new SqliteQueueTransitions(db)).archivedQitems).toBe(1);
    expect([...DEFAULT_TERMINAL_STATES]).toEqual(["done", "handed-off"]);
  });

  // P2 — THE NAMED VACUOUS-TODAY FRONTIER-LIVENESS TEST (arch P2 pin).
  it("P2 frontier-liveness (vacuous today): a terminal+aged qitem referenced by a LIVE workflow frontier is NOT archived; once the instance is terminal it archives", () => {
    const db = makeDb();
    seedQitem(db, "q-frontier", "done", [OLD]);
    // A LIVE (active) workflow instance references q-frontier in its frontier.
    db.prepare(
      "INSERT INTO workflow_instances (instance_id, workflow_name, status, current_frontier_json) VALUES (?, ?, ?, ?)",
    ).run("wi-1", "wf", "active", JSON.stringify(["q-frontier"]));
    // Guarded: the NOT EXISTS excludes it while the instance is live.
    expect(archiveAgedTerminalTransitions(db, opts(), new SqliteQueueTransitions(db)).archivedQitems).toBe(0);
    expect(count(db, "SELECT COUNT(*) c FROM queue_transitions WHERE qitem_id=?", "q-frontier")).toBe(1);
    // Flip the instance terminal (completed) + empty frontier → no longer live → archives.
    db.prepare("UPDATE workflow_instances SET status='completed', current_frontier_json='[]' WHERE instance_id=?").run("wi-1");
    expect(archiveAgedTerminalTransitions(db, opts(), new SqliteQueueTransitions(db)).archivedQitems).toBe(1);
    expect(count(db, "SELECT COUNT(*) c FROM queue_transitions WHERE qitem_id=?", "q-frontier")).toBe(0);
  });

  it("bounded batch: honors batchSize (returns only up to batchSize qitems per call)", () => {
    const db = makeDb();
    for (let i = 0; i < 5; i++) seedQitem(db, `q${String(i)}`, "done", [OLD]);
    const r = archiveAgedTerminalTransitions(db, opts({ batchSize: 2 }), new SqliteQueueTransitions(db));
    expect(r.archivedQitems).toBe(2);
    expect(count(db, "SELECT COUNT(*) c FROM queue_items q WHERE EXISTS (SELECT 1 FROM queue_transitions t WHERE t.qitem_id=q.qitem_id)", )).toBe(3);
  });
});

describe("queue-retention — pruneWatchdogHistory", () => {
  const insHist = (db: Database.Database) =>
    db.prepare("INSERT INTO watchdog_history (history_id, job_id, evaluated_at) VALUES (?, ?, ?)");

  it("deletes rows older than the window that are BEYOND keep-K per job, keeps the recent-K", () => {
    const db = makeDb();
    const ins = insHist(db);
    ins.run("a1", "jobA", "2026-01-01T00:00:00.000Z");
    ins.run("a2", "jobA", "2026-01-02T00:00:00.000Z");
    ins.run("a3", "jobA", "2026-01-03T00:00:00.000Z");
    const r = pruneWatchdogHistory(db, opts({ watchdogRetentionDays: 14, watchdogKeepPerJob: 2 }));
    expect(r.deletedRows).toBe(1); // only a1 (oldest, rank 3 > keep 2, older than 14d)
    const remaining = (db.prepare("SELECT history_id FROM watchdog_history WHERE job_id='jobA' ORDER BY evaluated_at").all() as { history_id: string }[]).map((x) => x.history_id);
    expect(remaining).toEqual(["a2", "a3"]);
  });

  it("keeps a recent-K row even when it is older than the window (keep-per-job wins)", () => {
    const db = makeDb();
    insHist(db).run("b1", "jobB", "2026-01-01T00:00:00.000Z");
    expect(pruneWatchdogHistory(db, opts({ watchdogKeepPerJob: 50 })).deletedRows).toBe(0);
  });

  // The sweep deletes exactly the rows with at least K strictly-newer rows in the same job and an
  // age past the window. This oracle restates that rule independently of the implementation (the
  // plain correlated count), over several jobs and exact-timestamp ties at the keep boundary.
  const oracleStale = (db: Database.Database, cutoff: string, keep: number): string[] =>
    (db.prepare(
      `SELECT wh.history_id AS id FROM watchdog_history wh
        WHERE wh.evaluated_at < ?
          AND (SELECT COUNT(*) FROM watchdog_history w2 WHERE w2.job_id = wh.job_id AND w2.evaluated_at > wh.evaluated_at) >= ?
        ORDER BY wh.history_id`).all(cutoff, keep) as { id: string }[]).map((r) => r.id);

  function seedTies(db: Database.Database): void {
    const ins = insHist(db);
    // jobA: ties at the 2nd/3rd newest; jobB: all-equal timestamps; jobC: one row; jobD: fresh rows only.
    const rows: [string, string, string][] = [
      ["a1", "jobA", "2026-01-01T00:00:00.000Z"], ["a2", "jobA", "2026-01-02T00:00:00.000Z"],
      ["a3", "jobA", "2026-01-02T00:00:00.000Z"], ["a4", "jobA", "2026-01-03T00:00:00.000Z"],
      ["a5", "jobA", "2026-01-04T00:00:00.000Z"], ["a6", "jobA", "2026-07-07T00:00:00.000Z"],
      ["b1", "jobB", "2026-01-01T00:00:00.000Z"], ["b2", "jobB", "2026-01-01T00:00:00.000Z"],
      ["b3", "jobB", "2026-01-01T00:00:00.000Z"], ["c1", "jobC", "2026-01-01T00:00:00.000Z"],
      ["d1", "jobD", "2026-07-06T00:00:00.000Z"], ["d2", "jobD", "2026-07-07T00:00:00.000Z"],
    ];
    for (const r of rows) ins.run(...r);
  }

  for (const keep of [0, 1, 2, 3, 4, 50]) {
    it(`deletes exactly the rows the correlated rule selects (keep ${String(keep)}), in one batch and drained in batches of 2`, () => {
      const cutoff = "2026-06-08T00:00:00.000Z"; // NOW - 30 d
      const expected = (() => { const d = makeDb(); seedTies(d); return oracleStale(d, cutoff, keep); })();
      const allIds = (d: Database.Database) => (d.prepare("SELECT history_id AS id FROM watchdog_history ORDER BY history_id").all() as { id: string }[]).map((r) => r.id);

      const one = makeDb(); seedTies(one);
      const before = allIds(one);
      expect(pruneWatchdogHistory(one, opts({ watchdogRetentionDays: 30, watchdogKeepPerJob: keep })).deletedRows).toBe(expected.length);
      expect(allIds(one)).toEqual(before.filter((id) => !expected.includes(id)));

      const drained = makeDb(); seedTies(drained);
      let total = 0;
      for (;;) {
        const n = pruneWatchdogHistory(drained, opts({ watchdogRetentionDays: 30, watchdogKeepPerJob: keep, batchSize: 2 })).deletedRows;
        if (n === 0) break;
        expect(n).toBeLessThanOrEqual(2);
        total += n;
      }
      expect(total).toBe(expected.length);
      expect(allIds(drained)).toEqual(before.filter((id) => !expected.includes(id)));
    });
  }

  it("stays linear per batch: draining 50,000 stale rows of ONE job finishes well inside a bound a quadratic delete misses", async () => {
    const db = makeDb();
    // The production index (migration 032), which the hand-built table lacks.
    db.exec("CREATE INDEX idx_watchdog_history_job_recent ON watchdog_history (job_id, evaluated_at DESC)");
    const ins = insHist(db);
    const start = Date.parse(NOW) - 60 * 24 * 3_600_000;
    db.transaction(() => { for (let i = 0; i < 50_000; i++) ins.run(`big-${String(i)}`, "job-big", new Date(start + i * 1000).toISOString()); })();

    const began = Date.now();
    const summary = await runQueueRetentionSweep(db, opts({ watchdogRetentionDays: 14, watchdogKeepPerJob: 50, batchSize: 500, maxBatchesPerTable: 200 }), new SqliteQueueTransitions(db));
    const elapsedMs = Date.now() - began;

    expect(summary.watchdogDeleted).toBe(49_950);
    expect(count(db, "SELECT COUNT(*) c FROM watchdog_history")).toBe(50);
    expect(elapsedMs).toBeLessThan(5_000);
  }, 120_000);
});

describe("queue-retention — runQueueRetentionSweep", () => {
  it("drains both passes in bounded batches and reports a summary", async () => {
    const db = makeDb();
    seedQitem(db, "q1", "done", [OLD]);
    seedQitem(db, "q2", "handed-off", [OLD]);
    db.prepare("INSERT INTO watchdog_history (history_id, job_id, evaluated_at) VALUES ('h1','j','2026-01-01T00:00:00.000Z')").run();
    const s = await runQueueRetentionSweep(db, opts({ watchdogKeepPerJob: 0, batchSize: 1 }), new SqliteQueueTransitions(db));
    expect(s.archivedQitems).toBe(2); // both terminal qitems archived across bounded batches
    expect(s.watchdogDeleted).toBe(1);
    expect(count(db, "SELECT COUNT(*) c FROM queue_transitions")).toBe(0);
  });
});

// ── 51-08 A2 (plan-lock rev-1, PM decision 2: 14d rollover-then-delete, tunable) ──
// usage_samples is TELEMETRY (the watchdog_history contract — plain bounded
// DELETE, no audit archive). A seat idle past the window loses its rows and the
// query surfaces render honest-unknown — never a fabricated last value.
// RED-first: written before pruneUsageSamples existed.


function makeUsageDb(): Database.Database {
  return makeDb(); // makeDb installs the REAL 062 migration
}

function seedSample(db: Database.Database, seat: string, capturedAt: string): void {
  db.prepare(
    `INSERT INTO usage_samples (lane, seat_session, captured_at, used_percentage)
     VALUES ('context', ?, ?, 10)`,
  ).run(seat, capturedAt);
}

describe("51-08 A2 — pruneUsageSamples", () => {
  const NOW = "2026-08-21T00:00:00.000Z"; // cutoff at 14d default = 2026-08-07T00:00:00.000Z
  const count = (db: Database.Database) =>
    (db.prepare("SELECT COUNT(*) AS n FROM usage_samples").get() as { n: number }).n;

  it("does not prune the legacy usage lane when an id is unsafe", () => {
    const db = makeUsageDb();
    try {
      db.prepare("INSERT INTO usage_samples (id, lane, seat_session, captured_at, used_percentage) VALUES (?, 'context', 'a@r', '2026-01-01T00:00:00.000Z', 10)")
        .run(9_007_199_254_740_993n);
      expect(() => pruneUsageSamples(db, { nowIso: NOW })).toThrow("stored_numeric_unavailable: usage_samples.id");
      expect(db.prepare("SELECT CAST(id AS TEXT) AS id FROM usage_samples").all()).toEqual([{ id: "9007199254740993" }]);
    } finally { db.close(); }
  });

  it("default is the PM-ruled 14 days", () => {
    expect(RETENTION_DEFAULTS.usageSamplesRetentionDays).toBe(14);
  });

  it("BOUNDARY TWINS (absolute): just-outside deleted, exact-cutoff and just-inside survive", () => {
    const db = makeUsageDb();
    seedSample(db, "a@r", "2026-08-06T23:59:59.999Z"); // just outside → deleted
    seedSample(db, "b@r", "2026-08-07T00:00:00.000Z"); // exact cutoff → survives (< semantics)
    seedSample(db, "c@r", "2026-08-07T00:00:00.001Z"); // just inside → survives
    const res = pruneUsageSamples(db, { nowIso: NOW });
    expect(res.deletedRows).toBe(1);
    expect(count(db)).toBe(2);
    const seats = (db.prepare("SELECT seat_session AS s FROM usage_samples ORDER BY s").all() as { s: string }[]).map((r) => r.s);
    expect(seats).toEqual(["b@r", "c@r"]);
  });

  it("retention window is tunable: usageSamplesRetentionDays overrides the default", () => {
    const db = makeUsageDb();
    seedSample(db, "a@r", "2026-08-12T00:00:00.000Z"); // 9d old (inside 14d default, outside 8d floor)
    expect(pruneUsageSamples(db, { nowIso: NOW, usageSamplesRetentionDays: 8 }).deletedRows).toBe(1);
    expect(count(db)).toBe(0);
  });

  it("bounded batches: a batch returns at most batchSize deletions; the loop terminates on the served empty batch", () => {
    const db = makeUsageDb();
    for (let i = 0; i < 7; i += 1) seedSample(db, `s${String(i)}@r`, "2026-01-01T00:00:00.000Z");
    expect(pruneUsageSamples(db, { nowIso: NOW, batchSize: 3 }).deletedRows).toBe(3);
    expect(pruneUsageSamples(db, { nowIso: NOW, batchSize: 3 }).deletedRows).toBe(3);
    expect(pruneUsageSamples(db, { nowIso: NOW, batchSize: 3 }).deletedRows).toBe(1);
    expect(pruneUsageSamples(db, { nowIso: NOW, batchSize: 3 }).deletedRows).toBe(0);
  });

  it("the sweep entry point drains the usage pass beside the queue passes", async () => {
    const db = makeUsageDb();
    for (let i = 0; i < 5; i += 1) seedSample(db, `s${String(i)}@r`, "2026-01-01T00:00:00.000Z");
    seedSample(db, "fresh@r", "2026-08-20T00:00:00.000Z");
    const summary = await runQueueRetentionSweep(db, { nowIso: NOW, batchSize: 2 }, new SqliteQueueTransitions(db));
    expect(summary.usageSamplesDeleted).toBe(5);
    expect(count(db)).toBe(1); // the in-window row survives the full sweep
  });
});
