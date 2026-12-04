import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { watchdogJobsSchema } from "../src/db/migrations/031_watchdog_jobs.js";
import { watchdogHistorySchema } from "../src/db/migrations/032_watchdog_history.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { SqliteWatchdogHistory } from "../src/adapters/sqlite-watchdog-history.js";
import { WatchdogPolicyEngine, type DeliveryOutcome } from "../src/domain/watchdog-policy-engine.js";
import { WatchdogScheduler } from "../src/domain/watchdog-scheduler.js";

const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

async function run(status: DeliveryOutcome["status"]) {
  const db = createDb(); databases.push(db);
  migrate(db, [coreSchema, eventsSchema, watchdogJobsSchema, watchdogHistorySchema]);
  const jobs = new SqliteWatchdogJobs(db);
  const history = new SqliteWatchdogHistory(db);
  const bus = new EventBus(db, new SqliteRigEventLog(db));
  const job = jobs.register({
    policy: "periodic-reminder", specYaml: "policy: periodic-reminder\ntarget:\n  session: worker@rig\nmessage: weekly report\n",
    targetSession: "worker@rig", intervalSeconds: 7 * 24 * 60 * 60, registeredBySession: "lead@rig",
  });
  let now = Date.parse(job.registeredAt!) + 21 * 24 * 60 * 60 * 1000;
  let deliveries = 0;
  const engine = new WatchdogPolicyEngine({ jobsRepo: jobs, historyLog: history, eventBus: bus, now: () => new Date(now),
    deliver: () => { deliveries += 1; return Promise.resolve({ status }); } });
  const scheduler = new WatchdogScheduler({ jobsRepo: jobs, policyEngine: engine, now: () => new Date(now) });
  await scheduler.runTickNow();
  expect(deliveries).toBe(1);
  const firstAt = new Date(now).toISOString();
  const firstEvaluation = jobs.getByIdOrThrow(job.jobId).lastEvaluationAt;
  await scheduler.runTickNow();
  expect(deliveries).toBe(1);
  now += 60_000;
  await scheduler.runTickNow();
  return { deliveries, firstAt, firstEvaluation, job: jobs.getByIdOrThrow(job.jobId) };
}

describe("periodic reminder delivery retries", () => {
  it("retries a definitely failed weekly reminder within a bounded minute, not a week", async () => {
    expect((await run("failed")).deliveries).toBe(2);
  });
  it("does not resend an unconfirmed delivery during the retry window", async () => {
    expect((await run("unconfirmed")).deliveries).toBe(1);
  });
  it("keeps the normal interval and records the evaluation after success", async () => {
    const result = await run("ok");
    expect(result.deliveries).toBe(1);
    expect(result.firstEvaluation).toBe(result.firstAt);
    expect(result.job.lastEvaluationAt).toBe(result.firstAt);
  });
});
