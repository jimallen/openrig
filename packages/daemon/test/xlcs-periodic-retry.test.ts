import { clockFrom } from "./helpers/clock-from.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { watchdogJobsSchema } from "../src/db/migrations/031_watchdog_jobs.js";
import { watchdogHistorySchema } from "../src/db/migrations/032_watchdog_history.js";
import { watchdogDeliveryRetrySchema } from "../src/db/migrations/146_watchdog_delivery_retry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { SqliteWatchdogHistory } from "../src/adapters/sqlite-watchdog-history.js";
import { SqliteWatchdogEvaluationUnitOfWork } from "../src/adapters/sqlite-watchdog-unit-of-work.js";
import { WatchdogPolicyEngine, type DeliveryOutcome } from "../src/domain/watchdog-policy-engine.js";
import { WatchdogScheduler } from "../src/domain/watchdog-scheduler.js";
import { deliveryRetryDelay, nextDueAt } from "../src/domain/watchdog-due.js";
import { watchdogDeliveryOutcome, watchdogThrownOutcome } from "../src/domain/watchdog-delivery-status.js";
import { must } from "./helpers/must.js";

const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

async function run(result: DeliveryOutcome["status"] | DeliveryOutcome, specYaml = "policy: periodic-reminder\ntarget:\n  session: worker@rig\nmessage: weekly report\n") {
  const db = createDb(); databases.push(db);
  migrate(db, [coreSchema, eventsSchema, watchdogJobsSchema, watchdogHistorySchema, watchdogDeliveryRetrySchema]);
  const jobs = new SqliteWatchdogJobs(db, systemClock);
  const history = new SqliteWatchdogHistory(db);
  const bus = new EventBus(new SqliteRigEventLog(db));
  const job = jobs.register({
    policy: "periodic-reminder", specYaml,
    targetSession: "worker@rig", intervalSeconds: 7 * 24 * 60 * 60, registeredBySession: "lead@rig",
  });
  let now = Date.parse(must(job.registeredAt)) + 21 * 24 * 60 * 60 * 1000;
  let deliveries = 0;
  const engine = new WatchdogPolicyEngine({ jobsRepo: jobs, historyLog: history, evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo: jobs, historyLog: history, eventBus: bus }), clock: clockFrom(() => new Date(now)),
    deliver: () => { deliveries += 1; return Promise.resolve(typeof result === "string" ? { status: result } : result); } });
  const scheduler = new WatchdogScheduler({ jobsRepo: jobs, policyEngine: engine, clock: clockFrom(() => new Date(now)) });
  await scheduler.runTickNow();
  expect(deliveries).toBe(1);
  const firstAt = new Date(now).toISOString();
  const firstEvaluation = jobs.getByIdOrThrow(job.jobId).lastEvaluationAt;
  await scheduler.runTickNow();
  expect(deliveries).toBe(1);
  now += 60_000;
  await scheduler.runTickNow();
  const rows = db.prepare("SELECT evaluation_notes FROM watchdog_history WHERE job_id = ? ORDER BY evaluated_at").all(job.jobId) as { evaluation_notes: string | null }[];
  return { deliveries, firstAt, firstEvaluation, job: jobs.getByIdOrThrow(job.jobId), notes: rows.map((row) => row.evaluation_notes ? JSON.parse(row.evaluation_notes) as { transportReason?: string } : null) };
}

describe("periodic reminder delivery retries", () => {
  it.each([[0, 604800, 60], [1, 604800, 120], [10, 604800, 3600], [0, 30, 30]])("bounds retry %i by cadence %i", (count, cadence, expected) => {
    expect(deliveryRetryDelay(count, cadence)).toBe(expected);
  });
  it("retries a definitely failed weekly reminder within a bounded minute, not a week", async () => {
    expect((await run("failed")).deliveries).toBe(2);
  });
  it("does not resend an unconfirmed delivery during the retry window", async () => {
    expect((await run("unconfirmed")).deliveries).toBe(1);
  });
  it("retries a throw before send and does not resend a throw inside send", async () => {
    expect((await run(watchdogThrownOutcome("before-send", new Error("before"), false))).deliveries).toBe(2);
    expect((await run(watchdogThrownOutcome("in-send", new Error("during"), false))).deliveries).toBe(1);
  });
  it("does not repaste staged text and retries a failed paste", async () => {
    const staged = await run(watchdogDeliveryOutcome({ ok: false, outcome: "failed", reason: "submit_failed" }, false));
    const unsent = await run(watchdogDeliveryOutcome({ ok: false, reason: "send_failed" }, false));
    expect(staged.deliveries).toBe(1);
    expect(unsent.deliveries).toBe(2);
    expect(staged.notes[0]).toMatchObject({ transportReason: "submit_failed" });
    expect(unsent.notes[0]).toMatchObject({ transportReason: "send_failed" });
  });
  it("does not schedule another attempt when custody was already delivered or indeterminate", async () => {
    const outcome = watchdogDeliveryOutcome({ ok: false, sent: false, reason: "delivery_already_attempted" }, false);
    const result = await run(outcome);
    expect(result.deliveries).toBe(1);
    expect(result.job.deliveryRetryDueAt).toBeNull();
    expect(result.notes[0]).toMatchObject({ transportReason: "delivery_already_attempted" });
  });
  it.each(["delivery_in_flight", "delivery_identity_conflict"])("does not retry %s even when this invocation sent nothing", async (reason) => {
    const result = await run(watchdogDeliveryOutcome({ ok: false, sent: false, reason }, false));
    expect(result.deliveries).toBe(1);
    expect(result.job.deliveryRetryDueAt).toBeNull();
    expect(result.notes[0]).toMatchObject({ transportReason: reason });
  });
  it("keeps the normal interval and records the evaluation after success", async () => {
    const result = await run("ok");
    expect(result.deliveries).toBe(1);
    expect(result.firstEvaluation).toBe(result.firstAt);
    expect(result.job.lastEvaluationAt).toBe(result.firstAt);
  });
  it("keeps the same occurrence through failures and bounds attempts", async () => {
    const db = createDb(); databases.push(db);
    migrate(db, [coreSchema, eventsSchema, watchdogJobsSchema, watchdogHistorySchema, watchdogDeliveryRetrySchema]);
    const jobs = new SqliteWatchdogJobs(db, systemClock);
    const job = jobs.register({ policy: "periodic-reminder", specYaml: "policy: periodic-reminder\ntarget:\n  session: worker@rig\nmessage: weekly report\n", targetSession: "worker@rig", intervalSeconds: 604800, registeredBySession: "lead@rig" });
    let now = Date.parse(must(job.registeredAt)) + 604800000;
    const ids: (string | undefined)[] = [];
    const history = new SqliteWatchdogHistory(db);
    const bus = new EventBus(new SqliteRigEventLog(db));
    const engine = new WatchdogPolicyEngine({ jobsRepo: jobs, historyLog: history, evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo: jobs, historyLog: history, eventBus: bus }), clock: clockFrom(() => new Date(now)),
      deliver: (_req, source) => { ids.push(source.occurrenceId); return Promise.resolve({ status: "failed", reason: "send_failed" }); } });
    const scheduler = new WatchdogScheduler({ jobsRepo: jobs, policyEngine: engine, clock: clockFrom(() => new Date(now)) });
    for (let attempt = 0; attempt < 7; attempt++) {
      await scheduler.runTickNow();
      const current = jobs.getByIdOrThrow(job.jobId);
      expect(current.lastFireAtText).toBeNull();
      if (attempt < 6) {
        expect(current.deliveryRetryCount).toBe(attempt + 1);
        expect(nextDueAt(current)).toBe(now + Math.min(60 * 2 ** attempt, 3600) * 1000);
        now = must(nextDueAt(current));
      } else expect(current.deliveryRetryDueAt).toBeNull();
    }
    expect(ids).toHaveLength(7);
    expect(new Set(ids).size).toBe(1);
    await scheduler.runTickNow();
    expect(ids).toHaveLength(7);
    const row = db.prepare("SELECT evaluation_notes FROM watchdog_history WHERE job_id = ? LIMIT 1").get(job.jobId) as { evaluation_notes: string };
    expect(JSON.parse(row.evaluation_notes)).toMatchObject({ transportReason: "send_failed" });
  });
  it("changes the occurrence only after a retry succeeds", async () => {
    const db = createDb(); databases.push(db);
    migrate(db, [coreSchema, eventsSchema, watchdogJobsSchema, watchdogHistorySchema, watchdogDeliveryRetrySchema]);
    const jobs = new SqliteWatchdogJobs(db, systemClock);
    const job = jobs.register({ policy: "periodic-reminder", specYaml: "policy: periodic-reminder\ntarget:\n  session: worker@rig\nmessage: weekly report\n", targetSession: "worker@rig", intervalSeconds: 604800, registeredBySession: "lead@rig" });
    let now = Date.parse(must(job.registeredAt)) + 604800000;
    const ids: (string | undefined)[] = [];
    const history = new SqliteWatchdogHistory(db);
    const bus = new EventBus(new SqliteRigEventLog(db));
    const engine = new WatchdogPolicyEngine({ jobsRepo: jobs, historyLog: history, evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo: jobs, historyLog: history, eventBus: bus }), clock: clockFrom(() => new Date(now)),
      deliver: (_req, source) => { ids.push(source.occurrenceId); return Promise.resolve({ status: ids.length <= 2 ? "failed" : "ok" }); } });
    const scheduler = new WatchdogScheduler({ jobsRepo: jobs, policyEngine: engine, clock: clockFrom(() => new Date(now)) });
    for (let attempt = 0; attempt < 4; attempt++) {
      await scheduler.runTickNow();
      now = must(nextDueAt(jobs.getByIdOrThrow(job.jobId)));
    }
    expect(ids).toHaveLength(4);
    expect(ids[0]).toBeDefined();
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).toBe(ids[0]);
    expect(ids[3]).not.toBe(ids[0]);
  });
  it("ignores a stale anchor and keeps queue-wait's own schedule", async () => {
    const result = await run("failed");
    const job = result.job;
    const normal = Date.parse(must(job.lastEvaluationAt)) + must(job.intervalSeconds) * 1000;
    expect(nextDueAt({ ...job, lastFireAtText: "other" })).toBe(normal);
    expect(nextDueAt({ ...job, specYaml: JSON.stringify({ context: { queue_wait: { qitemId: "q" } } }) })).toBe(normal);
  });
  it("leaves queue-wait failures on the queue's schedule", async () => {
    const result = await run("failed", JSON.stringify({ policy: "periodic-reminder", target: { session: "worker@rig" }, message: "wait", context: { queue_wait: { qitemId: "q" } } }));
    expect(result.deliveries).toBe(1);
    expect(result.job.lastFireAt).toBe(result.firstAt);
    expect(result.job.deliveryRetryDueAt).toBeNull();
  });
  it("allows an old column-list insert after the additive migration", () => {
    const db = createDb(); databases.push(db);
    migrate(db, [watchdogJobsSchema, watchdogDeliveryRetrySchema]);
    db.prepare(`INSERT INTO watchdog_jobs (job_id, policy, spec_yaml, target_session, interval_seconds, registered_by_session, registered_at)
      VALUES ('old', 'periodic-reminder', '{}', 'worker@rig', 60, 'lead@rig', '2026-01-01T00:00:00.000Z')`).run();
    const row = db.prepare("SELECT delivery_retry_due_at, delivery_retry_count, delivery_retry_anchor FROM watchdog_jobs WHERE job_id = 'old'").get();
    expect(row).toEqual({ delivery_retry_due_at: null, delivery_retry_count: null, delivery_retry_anchor: null });
  });
});
