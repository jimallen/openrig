import { queueClock } from "./helpers/queue-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { watchdogJobsSchema } from "../src/db/migrations/031_watchdog_jobs.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { nextDueAt } from "../src/domain/watchdog-due.js";
import { armQueueWait } from "../src/domain/queue/queue-wait-backoff.js";
import { qitemId } from "../src/domain/qitem-id.js";

describe("watchdog job persistence port", () => {
  it("rejects transcript tenure reads from a different connection", () => {
    const db = createDb();
    const other = createDb();
    try {
      expect(() => new SqliteSeatReader(db, new SqliteSessionRecords(other)))
        .toThrow("SqliteSeatReader: session records must share the database connection");
    } finally { other.close(); db.close(); }
  });
  it("mints stored UTC timestamps and preserves unreadable text without inventing an instant", () => {
    const db = createDb();
    try {
      migrate(db, [coreSchema, eventsSchema, watchdogJobsSchema]);
      const jobs = new SqliteWatchdogJobs(db, systemClock);
      const job = jobs.register({ policy: "periodic-reminder", specYaml: "x", targetSession: "a@rig", intervalSeconds: 60, registeredBySession: "ops@kernel" });
      db.prepare("UPDATE watchdog_jobs SET registered_at = ?, last_evaluation_at = ? WHERE job_id = ?")
        .run("2026-01-01 00:00:00", "damaged", job.jobId);
      const read = jobs.getByIdOrThrow(job.jobId);
      expect(read.registeredAt).toBe("2026-01-01T00:00:00.000Z");
      expect(read.registeredAtText).toBe("2026-01-01 00:00:00");
      expect(read.lastEvaluationAt).toBeNull();
      expect(read.lastEvaluationAtText).toBe("damaged");
      expect(read.lastEvaluationUnreadable).toBe(true);
      expect(read.lastEvaluationMatchesLastFire).toBe(false);
      expect(nextDueAt(read)).toBeNull();
    } finally { db.close(); }
  });

  it.each(["not-a-time", "2026-01-01 00:00:00"])("preserves a stored evaluation spelling %s on unchanged rearm", (stored) => {
    const db = createDb();
    try {
      migrate(db, [coreSchema, eventsSchema, watchdogJobsSchema]);
      const jobs = new SqliteWatchdogJobs(db, systemClock);
      const transitions = { lastMeaningfulOf: () => null };
      const input = { at: queueClock(() => new Date()).now(),  qitemId: qitemId("qitem-20261126-aaaa"), blocker: null, initialSeconds: 60, maxSeconds: 600,
        message: "resume", owner: "a@rig", actor: "ops@kernel" };
      const job = armQueueWait(transitions, jobs, input);
      db.prepare("UPDATE watchdog_jobs SET last_evaluation_at = ? WHERE job_id = ?").run(stored, job.jobId);
      armQueueWait(transitions, jobs, { ...input, previousJobId: job.jobId });
      const after = jobs.getByIdOrThrow(job.jobId);
      expect(after.lastEvaluationAtText).toBe(stored);
      if (stored === "not-a-time") expect(after.lastEvaluationUnreadable).toBe(true);
    } finally { db.close(); }
  });

  it("validates a bad policy before waiting for a competing write lock", () => {
    const dir = mkdtempSync(join(tmpdir(), "watchdog-validation-lock-"));
    const path = join(dir, "state.db");
    const db = createDb(path);
    const other = createDb(path);
    try {
      migrate(db, [coreSchema, eventsSchema, watchdogJobsSchema]);
      db.pragma("busy_timeout = 0");
      const jobs = new SqliteWatchdogJobs(db, systemClock);
      other.exec("BEGIN IMMEDIATE");
      expect(() => jobs.register({ policy: "bad-policy", specYaml: "x", targetSession: "a@rig", intervalSeconds: 60, registeredBySession: "ops@kernel" }))
        .toThrow(expect.objectContaining({ code: "policy_unknown" }));
      expect(() => jobs.ensureAutoRegistration({ policy: "bad-policy", specYaml: "x", targetSession: "a@rig", intervalSeconds: 60, registeredBySession: "ops@kernel" }))
        .toThrow(expect.objectContaining({ code: "policy_unknown" }));
    } finally { if (other.inTransaction) other.exec("ROLLBACK"); other.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("reserves the write before reading an auto-registration snapshot", () => {
    const dir = mkdtempSync(join(tmpdir(), "watchdog-write-lock-"));
    const path = join(dir, "state.db");
    const db = createDb(path);
    const other = createDb(path);
    try {
      db.pragma("journal_mode = WAL");
      other.pragma("busy_timeout = 0");
      migrate(db, [coreSchema, eventsSchema, watchdogJobsSchema]);
      db.exec("CREATE TABLE competing_write (value INTEGER)");
      const jobs = new SqliteWatchdogJobs(db, systemClock);
      const find = jobs.findAutoRegistration.bind(jobs);
      let rivalError: unknown;
      vi.spyOn(jobs, "findAutoRegistration").mockImplementation((...args) => {
        const result = find(...args);
        try { other.prepare("INSERT INTO competing_write VALUES (1)").run(); } catch (error) { rivalError = error; }
        return result;
      });
      expect(() => jobs.ensureAutoRegistration({ policy: "periodic-reminder", specYaml: "x", targetSession: "a@rig", intervalSeconds: 60, registeredBySession: "ops@kernel" })).not.toThrow();
      expect(rivalError).toMatchObject({ code: "SQLITE_BUSY" });
    } finally { other.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("keeps auto-registration reads and writes in one transaction", () => {
    const db = createDb();
    try {
      migrate(db, [coreSchema, eventsSchema, watchdogJobsSchema]);
      const jobs = new SqliteWatchdogJobs(db, systemClock);
      const seen: boolean[] = [];
      const prepare = db.prepare.bind(db);
      vi.spyOn(db, "prepare").mockImplementation((sql) => {
        if (sql.includes("watchdog_jobs")) seen.push(db.inTransaction);
        return prepare(sql);
      });
      jobs.ensureAutoRegistration({ policy: "periodic-reminder", specYaml: "x", targetSession: "a@rig", intervalSeconds: 60, registeredBySession: "ops@kernel" });
      expect(seen.length).toBeGreaterThan(1);
      expect(seen.every(Boolean)).toBe(true);
    } finally { db.close(); }
  });

  it("keeps registration and stop reads with their writes in a transaction", () => {
    const db = createDb();
    try {
      migrate(db, [coreSchema, eventsSchema, watchdogJobsSchema]);
      const jobs = new SqliteWatchdogJobs(db, systemClock);
      const seen: boolean[] = [];
      const eventInTxn: boolean[] = [];
      const prepare = db.prepare.bind(db);
      vi.spyOn(db, "prepare").mockImplementation((sql) => {
        if (sql.includes("watchdog_jobs")) seen.push(db.inTransaction);
        if (sql.includes("INSERT INTO events")) eventInTxn.push(db.inTransaction);
        return prepare(sql);
      });
      const job = jobs.register({ policy: "periodic-reminder", specYaml: "x", targetSession: "a@rig", intervalSeconds: 60, registeredBySession: "ops@kernel" });
      expect(seen.length).toBeGreaterThan(1);
      expect(seen.every(Boolean)).toBe(true);
      seen.length = 0;
      const outcome = jobs.stop(job.jobId);
      expect(outcome.changed).toBe(true);
      expect(seen.length).toBeGreaterThan(1);
      expect(seen.every(Boolean)).toBe(true);
      expect(eventInTxn).toEqual([true]);
    } finally { db.close(); }
  });
});
