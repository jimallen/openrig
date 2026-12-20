import { clockFrom } from "./helpers/clock-from.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { watchdogJobsSchema } from "../src/db/migrations/031_watchdog_jobs.js";
import { watchdogHistorySchema } from "../src/db/migrations/032_watchdog_history.js";
import { EventBus } from "../src/domain/event-bus.js";

import { SqliteWatchdogJobs as WatchdogJobsRepository } from "../src/adapters/sqlite-watchdog-jobs.js";
import { SqliteWatchdogHistory as WatchdogHistoryLog } from "../src/adapters/sqlite-watchdog-history.js";
import { WatchdogPolicyEngine } from "../src/domain/watchdog-policy-engine.js";
import { SqliteWatchdogEvaluationUnitOfWork } from "../src/adapters/sqlite-watchdog-unit-of-work.js";
import { WatchdogScheduler, isDue } from "../src/domain/watchdog-scheduler.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { makeDeliveryDeferralPolicy } from "../src/domain/policies/delivery-deferral.js";
import type { QueueRepository } from "../src/domain/queue-repository.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { instantOf } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

describe("WatchdogScheduler (PL-004 Phase C)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let jobsRepo: WatchdogJobsRepository;
  let log: WatchdogHistoryLog;
  let deliveries: { targetSession: string; message: string }[];

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, watchdogJobsSchema, watchdogHistorySchema]);
    bus = new EventBus(new SqliteRigEventLog(db));
    jobsRepo = new WatchdogJobsRepository(db, systemClock);
    log = new WatchdogHistoryLog(db);
    deliveries = [];
  });

  afterEach(() => db.close());

  function makeEngine() {
    return new WatchdogPolicyEngine({ clock: clockFrom(() => new Date()),
      jobsRepo,
      historyLog: log,
      evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo, historyLog: log, eventBus: bus }),
      deliver: (req) => {
        deliveries.push(req);
        return Promise.resolve({ status: "ok" });
      },
    });
  }

  it("does not schedule or deliver a job with a damaged stored scan cadence", async () => {
    const job = jobsRepo.register({ policy: "periodic-reminder", specYaml: "context:\n  target:\n    session: a@rig\n  message: x\n",
      targetSession: "a@rig", intervalSeconds: 30, scanIntervalSeconds: 30, registeredBySession: "ops@kernel" });
    db.prepare("UPDATE watchdog_jobs SET scan_interval_seconds = ? WHERE job_id = ?").run(1.5, job.jobId);
    const damaged = jobsRepo.getByIdOrThrow(job.jobId);
    expect(isDue(damaged, Date.now() + 86_400_000)).toBe(false);
    let policyEvaluated = false;
    const engine = new WatchdogPolicyEngine({ clock: clockFrom(() => new Date()),
      jobsRepo,
      historyLog: log,
      evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo, historyLog: log, eventBus: bus }),
      additionalPolicies: [{
        name: "periodic-reminder",
        evaluate: () => {
          policyEvaluated = true;
          return Promise.resolve({ action: "send", target: { session: "a@rig" }, message: "x" });
        },
      }],
      deliver: (req) => {
        deliveries.push(req);
        return Promise.resolve({ status: "ok" });
      },
    });
    expect((await engine.evaluate(damaged)).outcome).toEqual({ action: "skip", reason: "stored_numeric_unavailable" });
    expect(policyEvaluated).toBe(false);
    expect(deliveries).toEqual([]);
  });

  it("isDue waits a full interval for a never-evaluated periodic reminder (#801)", () => {
    const job = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml: "context:\n  target:\n    session: a@rig\n  message: x\n",
      targetSession: "a@rig",
      intervalSeconds: 30,
      registeredBySession: "ops@kernel",
    });
    const registeredAt = Date.parse(must(job.registeredAt));
    expect(isDue(job, registeredAt)).toBe(false);
    expect(isDue(job, registeredAt + 29_999)).toBe(false);
    expect(isDue(job, registeredAt + 30_000)).toBe(true);
  });

  it("isDue still returns true immediately for never-evaluated non-periodic jobs", () => {
    const job = jobsRepo.register({
      policy: "artifact-pool-ready",
      specYaml: "context:\n  target:\n    session: a@rig\n",
      targetSession: "a@rig",
      intervalSeconds: 30,
      registeredBySession: "ops@kernel",
    });
    expect(isDue(job, Date.now())).toBe(true);
  });

  it("stays immediately due for a pre-upgrade pending wake (null evaluation + pending event, #860)", () => {
    const pendingSpec = JSON.stringify({
      policy: "periodic-reminder",
      target: { session: "a@rig" },
      message: "x",
      context: { queue_wait: { qitemId: "qitem-1", eventPending: true } },
    });
    const pending = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml: pendingSpec,
      targetSession: "a@rig",
      intervalSeconds: 300,
      registeredBySession: "ops@kernel",
    });
    expect(pending.lastEvaluationAt).toBeNull();
    // Same instant, same null evaluation — the pending event is the split:
    // upgrade state fires now, a fresh arm waits its first interval.
    expect(isDue(pending, Date.now())).toBe(true);

    const freshSpec = JSON.stringify({
      policy: "periodic-reminder",
      target: { session: "a@rig" },
      message: "x",
      context: { queue_wait: { qitemId: "qitem-2", eventPending: false } },
    });
    const fresh = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml: freshSpec,
      targetSession: "a@rig",
      intervalSeconds: 300,
      registeredBySession: "ops@kernel",
    });
    expect(isDue(fresh, Date.now())).toBe(false);
  });

  it("isDue returns false when interval not yet elapsed", () => {
    const job = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml: "context:\n  target:\n    session: a@rig\n  message: x\n",
      targetSession: "a@rig",
      intervalSeconds: 30,
      registeredBySession: "ops@kernel",
    });
    const tenSecondsAgo = new Date(Date.now() - 10_000).toISOString();
    jobsRepo.recordEvaluation(job.jobId, tenSecondsAgo, true);
    const updated = jobsRepo.getByIdOrThrow(job.jobId);
    expect(isDue(updated, Date.now())).toBe(false);
  });

  it("isDue returns true when interval elapsed", () => {
    const job = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml: "context:\n  target:\n    session: a@rig\n  message: x\n",
      targetSession: "a@rig",
      intervalSeconds: 30,
      registeredBySession: "ops@kernel",
    });
    const longAgo = new Date(Date.now() - 60_000).toISOString();
    jobsRepo.recordEvaluation(job.jobId, longAgo, true);
    const updated = jobsRepo.getByIdOrThrow(job.jobId);
    expect(isDue(updated, Date.now())).toBe(true);
  });

  it("runTickNow only evaluates due active jobs", async () => {
    const j1 = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml: "context:\n  target:\n    session: a@rig\n  message: m1\n",
      targetSession: "a@rig",
      intervalSeconds: 30,
      registeredBySession: "ops@kernel",
    });
    const j2 = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml: "context:\n  target:\n    session: b@rig\n  message: m2\n",
      targetSession: "b@rig",
      intervalSeconds: 30,
      registeredBySession: "ops@kernel",
    });
    jobsRepo.recordEvaluation(j1.jobId, new Date(Date.now() - 5_000).toISOString(), true);
    jobsRepo.recordEvaluation(j2.jobId, new Date(Date.now() - 60_000).toISOString(), true);

    const engine = makeEngine();
    const sched = new WatchdogScheduler({ clock: clockFrom(() => new Date()), jobsRepo, policyEngine: engine });
    await sched.runTickNow();
    expect(deliveries).toEqual([{ targetSession: "b@rig", message: "m2" }]);
  });

  it("runTickNow evaluates a due job at every subsequent due tick", async () => {
    const job = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml: "context:\n  target:\n    session: a@rig\n  message: m\n",
      targetSession: "a@rig",
      intervalSeconds: 1,
      registeredBySession: "ops@kernel",
    });
    // Seed a past evaluation: fresh registrations wait their first interval (#801).
    jobsRepo.recordEvaluation(job.jobId, new Date(Date.now() - 5_000).toISOString(), true);
    const engine = makeEngine();
    const sched = new WatchdogScheduler({ clock: clockFrom(() => new Date()), jobsRepo, policyEngine: engine });
    await sched.runTickNow();
    expect(deliveries.length).toBe(1);
    // Re-mark as if evaluation was 5s ago to make the next tick due again.
    jobsRepo.recordEvaluation(job.jobId, new Date(Date.now() - 5_000).toISOString(), true);
    await sched.runTickNow();
    expect(deliveries.length).toBe(2);
  });

  it("stopped jobs are excluded from evaluation", async () => {
    const job = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml: "context:\n  target:\n    session: a@rig\n  message: m\n",
      targetSession: "a@rig",
      intervalSeconds: 30,
      registeredBySession: "ops@kernel",
    });
    // Otherwise-due job: without the stop it would fire, so this fails if
    // the exclusion breaks.
    jobsRepo.recordEvaluation(job.jobId, new Date(Date.now() - 60_000).toISOString(), true);
    jobsRepo.stop(job.jobId);
    const engine = makeEngine();
    const sched = new WatchdogScheduler({ clock: clockFrom(() => new Date()), jobsRepo, policyEngine: engine });
    await sched.runTickNow();
    expect(deliveries).toEqual([]);
  });

  it("does not wake a job stopped while an earlier snapshot job is delivering", async () => {
    const first = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml: "context:\n  target:\n    session: first@rig\n  message: first\n",
      targetSession: "first@rig", intervalSeconds: 30, registeredBySession: "ops@kernel",
    });
    const second = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml: "context:\n  target:\n    session: second@rig\n  message: second\n",
      targetSession: "second@rig", intervalSeconds: 30, registeredBySession: "ops@kernel",
    });
    const due = new Date(Date.now() - 60_000).toISOString();
    db.prepare("UPDATE watchdog_jobs SET registered_at = ? WHERE job_id = ?").run("2000-01-01T00:00:00.000Z", first.jobId);
    db.prepare("UPDATE watchdog_jobs SET registered_at = ? WHERE job_id = ?").run("2000-01-02T00:00:00.000Z", second.jobId);
    jobsRepo.recordEvaluation(first.jobId, due, true);
    jobsRepo.recordEvaluation(second.jobId, due, true);
    const engine = new WatchdogPolicyEngine({ clock: clockFrom(() => new Date()),
      jobsRepo,
      historyLog: log,
      evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo, historyLog: log, eventBus: bus }),
      deliver: (request) => {
        deliveries.push(request);
        if (request.targetSession === "first@rig") jobsRepo.stop(second.jobId, "operator stopped");
        return Promise.resolve({ status: "ok" });
      },
    });
    const evaluated = vi.spyOn(engine, "evaluate");
    await new WatchdogScheduler({ clock: clockFrom(() => new Date()), jobsRepo, policyEngine: engine }).runTickNow();
    expect(deliveries.map((entry) => entry.targetSession)).toEqual(["first@rig"]);
    expect(evaluated.mock.calls.map(([candidate]) => candidate.jobId)).toEqual([first.jobId]);
    expect(jobsRepo.getByIdOrThrow(second.jobId).state).toBe("stopped");
  });

  it("aborts remaining active jobs in the same tick once stop() is called mid-tick (workspaces-39r49 L756(5))", async () => {
    const first = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml: "context:\n  target:\n    session: first@rig\n  message: first\n",
      targetSession: "first@rig", intervalSeconds: 30, registeredBySession: "ops@kernel",
    });
    const second = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml: "context:\n  target:\n    session: second@rig\n  message: second\n",
      targetSession: "second@rig", intervalSeconds: 30, registeredBySession: "ops@kernel",
    });
    const due = new Date(Date.now() - 60_000).toISOString();
    db.prepare("UPDATE watchdog_jobs SET registered_at = ? WHERE job_id = ?").run("2000-01-01T00:00:00.000Z", first.jobId);
    db.prepare("UPDATE watchdog_jobs SET registered_at = ? WHERE job_id = ?").run("2000-01-02T00:00:00.000Z", second.jobId);
    jobsRepo.recordEvaluation(first.jobId, due, true);
    jobsRepo.recordEvaluation(second.jobId, due, true);

    const evaluatedIds: string[] = [];
    const control: { stop?: () => Promise<void>; promise?: Promise<void> } = {};
    const engine = new WatchdogPolicyEngine({ clock: clockFrom(() => new Date()),
      jobsRepo,
      historyLog: log,
      evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo, historyLog: log, eventBus: bus }),
      deliver: (request) => {
        deliveries.push(request);
        if (request.targetSession === "first@rig" && control.stop) control.promise = control.stop();
        return Promise.resolve({ status: "ok" });
      },
    });
    const origEvaluate = engine.evaluate.bind(engine);
    vi.spyOn(engine, "evaluate").mockImplementation((job, now) => {
      evaluatedIds.push(job.jobId);
      return origEvaluate(job, now);
    });
    const sched = new WatchdogScheduler({ clock: clockFrom(() => new Date()), jobsRepo, policyEngine: engine, tickIntervalMs: 60_000 });
    control.stop = () => sched.stop();
    sched.start();
    try {
      await sched.runTickNow();
      await control.promise;
    } finally {
      await sched.stop();
    }
    expect(evaluatedIds).toEqual([first.jobId]);
    expect(deliveries.map((entry) => entry.targetSession)).toEqual(["first@rig"]);
  });

  it("does not wake a job stopped while its own policy is evaluating", async () => {
    const job = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml: "context:\n  target:\n    session: stopped@rig\n  message: stale\n",
      targetSession: "stopped@rig", intervalSeconds: 30, registeredBySession: "ops@kernel",
    });
    jobsRepo.recordEvaluation(job.jobId, new Date(Date.now() - 60_000).toISOString(), true);
    const engine = new WatchdogPolicyEngine({ clock: clockFrom(() => new Date()),
      jobsRepo, historyLog: log,
      evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo, historyLog: log, eventBus: bus }),
      additionalPolicies: [{
        name: "periodic-reminder",
        evaluate: () => {
          jobsRepo.stop(job.jobId, "operator stopped");
          return Promise.resolve({ action: "send", target: { session: "stopped@rig" }, message: "stale" });
        },
      }],
      deliver: (request) => { deliveries.push(request); return Promise.resolve({ status: "ok" }); },
    });
    await new WatchdogScheduler({ clock: clockFrom(() => new Date()), jobsRepo, policyEngine: engine }).runTickNow();
    expect(deliveries).toEqual([]);
    expect(jobsRepo.getByIdOrThrow(job.jobId).state).toBe("stopped");
  });

  it("does not deliver if the stored scan cadence becomes invalid during evaluation", async () => {
    const job = jobsRepo.register({ policy: "periodic-reminder", specYaml: "context:\n  target:\n    session: a@rig\n  message: x\n",
      targetSession: "a@rig", intervalSeconds: 30, scanIntervalSeconds: 30, registeredBySession: "ops@kernel" });
    const engine = new WatchdogPolicyEngine({ clock: clockFrom(() => new Date()), jobsRepo, historyLog: log,
      evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo, historyLog: log, eventBus: bus }),
      additionalPolicies: [{ name: "periodic-reminder", evaluate: () => {
        db.prepare("UPDATE watchdog_jobs SET scan_interval_seconds = ? WHERE job_id = ?").run(1.5, job.jobId);
        return Promise.resolve({ action: "send", target: { session: "a@rig" }, message: "x" });
      } }],
      deliver: (request) => { deliveries.push(request); return Promise.resolve({ status: "ok" }); },
    });
    expect((await engine.evaluate(job)).outcome).toEqual({ action: "skip", reason: "stored_numeric_unavailable" });
    expect(deliveries).toEqual([]);
  });

  it("records the terminal decision for a receipted delivery deferral", async () => {
    const job = jobsRepo.register({
      policy: "delivery-deferral", targetSession: "person@external", intervalSeconds: 60,
      registeredBySession: "ops@kernel",
      specYaml: 'context:\n  qitemId: "q-1"\n  entityId: "person"\n  minutes: 1\n  armedAt: "2000-01-01T00:00:00.000Z"\n  notificationKey: "key-1"\n',
    });
    const events: string[] = [];
    bus.subscribe((event) => events.push(event.type));
    const queueRepo = stubOf<QueueRepository>({
      listTransitions: () => [stubOf<ReturnType<QueueRepository["listTransitions"]>[number]>({ transitionNote: "slack-owner-notification-posted notification_key=key-1" })],
      update: vi.fn(),
    });
    const engine = new WatchdogPolicyEngine({ clock: clockFrom(() => new Date()), jobsRepo, historyLog: log,
      evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo, historyLog: log, eventBus: bus }),
      additionalPolicies: [makeDeliveryDeferralPolicy({ clock: systemClock, jobsRepo, queueRepo, deliverInterrupt: () => Promise.resolve({ ok: true }) })],
      deliver: () => Promise.resolve({ status: "ok" }),
    });
    const result = await engine.evaluate(job);
    expect(result.outcome).toEqual({ action: "terminal", reason: "delivery-deferral fired" });
    expect(log.listForJob(job.jobId)).toMatchObject([{ outcome: "terminal", skipReason: "delivery-deferral fired" }]);
    expect(events).toContain("watchdog.evaluation_terminal");
    expect(jobsRepo.getByIdOrThrow(job.jobId).state).toBe("terminal");
  });

  it("keeps the existing skipped history when a deferral spec is unparseable", async () => {
    const job = jobsRepo.register({ policy: "delivery-deferral", targetSession: "person@external", intervalSeconds: 60, registeredBySession: "ops@kernel", specYaml: "context: {}" });
    const events: string[] = [];
    bus.subscribe((event) => events.push(event.type));
    const queueRepo = stubOf<QueueRepository>({});
    const engine = new WatchdogPolicyEngine({ clock: clockFrom(() => new Date()), jobsRepo, historyLog: log,
      evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo, historyLog: log, eventBus: bus }),
      additionalPolicies: [makeDeliveryDeferralPolicy({ clock: systemClock, jobsRepo, queueRepo, deliverInterrupt: () => Promise.resolve({ ok: true }) })],
      deliver: () => Promise.resolve({ status: "ok" }),
    });
    const result = await engine.evaluate(job);
    expect(result.outcome).toEqual({ action: "skip", reason: "not due" });
    expect(log.listForJob(job.jobId)).toMatchObject([{ outcome: "skipped", skipReason: "not due" }]);
    expect(events).toContain("watchdog.evaluation_skipped");
    expect(jobsRepo.getByIdOrThrow(job.jobId)).toMatchObject({ state: "terminal", terminalReason: "delivery-deferral spec unparseable (fail closed, loudly terminal)" });
  });

  it.each(["stop", "terminalize"])("does not record a policy terminal result when another actor %ss the job", async (transition) => {
    const job = jobsRepo.register({ policy: "periodic-reminder", specYaml: "context: {}", targetSession: "target@rig", intervalSeconds: 60, registeredBySession: "ops@kernel" });
    const events: string[] = [];
    bus.subscribe((event) => events.push(event.type));
    const engine = new WatchdogPolicyEngine({ clock: clockFrom(() => new Date()), jobsRepo, historyLog: log,
      evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo, historyLog: log, eventBus: bus }),
      additionalPolicies: [{ name: "periodic-reminder", evaluate: () => {
        if (transition === "stop") jobsRepo.stop(job.jobId, "external stop");
        else jobsRepo.markTerminal(job.jobId, "external terminal");
        return Promise.resolve({ action: "terminal", reason: "policy terminal" });
      } }], deliver: () => Promise.resolve({ status: "ok" }),
    });
    const result = await engine.evaluate(job);
    expect(result.outcome).toEqual({ action: "skip", reason: "job_no_longer_active" });
    expect(log.listForJob(job.jobId)).toEqual([]);
    expect(events).not.toContain("watchdog.evaluation_terminal");
    expect(jobsRepo.getByIdOrThrow(job.jobId).terminalReason).toBe(transition === "stop" ? "external stop" : "external terminal");
  });

  it("uses the current wake throttle when it changes during policy evaluation", async () => {
    const job = jobsRepo.register({ policy: "periodic-reminder", specYaml: "context: {}", targetSession: "target@rig", intervalSeconds: 60, activeWakeIntervalSeconds: 120, registeredBySession: "ops@kernel" });
    const now = new Date("2026-01-01T00:00:00.000Z");
    const engine = new WatchdogPolicyEngine({ jobsRepo, historyLog: log, clock: clockFrom(() => now),
      evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo, historyLog: log, eventBus: bus }),
      additionalPolicies: [{ name: "periodic-reminder", evaluate: () => {
        jobsRepo.recordEvaluation(job.jobId, instantOf(now), true);
        jobsRepo.setActionable(job.jobId, true, instantOf(now));
        return Promise.resolve({ action: "send", target: { session: "target@rig" }, message: "stale" });
      } }], deliver: (request) => { deliveries.push(request); return Promise.resolve({ status: "ok" }); },
    });
    const result = await engine.evaluate(job);
    expect(result.outcome).toEqual({ action: "skip", reason: "active_wake_not_due" });
    expect(deliveries).toEqual([]);
  });

  it("terminal jobs are excluded from evaluation", async () => {
    const job = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml: "context:\n  target:\n    session: a@rig\n  message: m\n",
      targetSession: "a@rig",
      intervalSeconds: 30,
      registeredBySession: "ops@kernel",
    });
    // Otherwise-due job: without the terminal mark it would fire, so this
    // fails if the exclusion breaks.
    jobsRepo.recordEvaluation(job.jobId, new Date(Date.now() - 60_000).toISOString(), true);
    jobsRepo.markTerminal(job.jobId, "done");
    const engine = makeEngine();
    const sched = new WatchdogScheduler({ clock: clockFrom(() => new Date()), jobsRepo, policyEngine: engine });
    await sched.runTickNow();
    expect(deliveries).toEqual([]);
  });

  it("policy evaluation errors are caught and tick continues for siblings", async () => {
    // Job 1 has no message anywhere — periodic-reminder throws policy_spec_invalid.
    // Both jobs carry a past evaluation so the tick reaches evaluation (#801:
    // fresh registrations wait their first interval instead of firing).
    const bad = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml: "policy: periodic-reminder\ntarget:\n  session: a@rig\n",
      targetSession: "a@rig",
      intervalSeconds: 30,
      registeredBySession: "ops@kernel",
    });
    const ok = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml: "policy: periodic-reminder\ntarget:\n  session: ok@rig\nmessage: ok\n",
      targetSession: "ok@rig",
      intervalSeconds: 30,
      registeredBySession: "ops@kernel",
    });
    jobsRepo.recordEvaluation(bad.jobId, new Date(Date.now() - 60_000).toISOString(), true);
    jobsRepo.recordEvaluation(ok.jobId, new Date(Date.now() - 60_000).toISOString(), true);
    const engine = makeEngine();
    const errors: unknown[] = [];
    const sched = new WatchdogScheduler({ clock: clockFrom(() => new Date()),
      jobsRepo,
      policyEngine: engine,
      onTickError: (err) => errors.push(err),
    });
    await sched.runTickNow();
    expect(errors.length).toBe(1);
    expect(deliveries).toEqual([{ targetSession: "ok@rig", message: "ok" }]);
    // After successful eval the second job's last_evaluation_at should be set.
    const after = jobsRepo.getByIdOrThrow(ok.jobId);
    expect(after.lastEvaluationAt).not.toBeNull();
  });

  it("start + stop are idempotent and do not throw", async () => {
    const engine = makeEngine();
    const sched = new WatchdogScheduler({ clock: clockFrom(() => new Date()), jobsRepo, policyEngine: engine, tickIntervalMs: 60_000 });
    sched.start();
    sched.start();
    expect(sched.isRunning()).toBe(true);
    await sched.stop();
    await sched.stop();
    expect(sched.isRunning()).toBe(false);
  });

  // R2 fix (guard blocker 1): the scheduler MUST consult
  // scan_interval_seconds when set; interval_seconds is a fallback only.
  // These tests use distinct values so a regression that uses
  // interval_seconds will fail (unlike R1's equal-valued active-wake test).
  it("isDue uses scan_interval_seconds (=30) over interval_seconds (=600) — due after 45s elapsed", () => {
    const job = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml: "policy: periodic-reminder\ntarget:\n  session: a@rig\nmessage: x\n",
      targetSession: "a@rig",
      intervalSeconds: 600,
      scanIntervalSeconds: 30,
      registeredBySession: "ops@kernel",
    });
    const fortyFiveSecondsAgo = new Date(Date.now() - 45_000).toISOString();
    jobsRepo.recordEvaluation(job.jobId, fortyFiveSecondsAgo, true);
    const updated = jobsRepo.getByIdOrThrow(job.jobId);
    expect(isDue(updated, Date.now())).toBe(true);
  });

  it("isDue uses scan_interval_seconds (=600) over interval_seconds (=30) — NOT due after 45s elapsed", () => {
    const job = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml: "policy: periodic-reminder\ntarget:\n  session: a@rig\nmessage: x\n",
      targetSession: "a@rig",
      intervalSeconds: 30,
      scanIntervalSeconds: 600,
      registeredBySession: "ops@kernel",
    });
    const fortyFiveSecondsAgo = new Date(Date.now() - 45_000).toISOString();
    jobsRepo.recordEvaluation(job.jobId, fortyFiveSecondsAgo, true);
    const updated = jobsRepo.getByIdOrThrow(job.jobId);
    expect(isDue(updated, Date.now())).toBe(false);
  });

  it("runTickNow does NOT invoke policy nor write history during scan_interval_seconds not-due window", async () => {
    // scan_interval_seconds=600 with interval_seconds=30 (the discriminating
    // pair: a scheduler that ignores scan_interval_seconds would be due
    // after 30s and would invoke the policy + write history). Test asserts
    // policy is NOT invoked through the scheduler boundary AND that no
    // sent history row was written.
    let policyCalled = 0;
    const job = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml:
        "policy: periodic-reminder\ntarget:\n  session: counted@rig\nmessage: counted\n",
      targetSession: "counted@rig",
      intervalSeconds: 30,
      scanIntervalSeconds: 600,
      registeredBySession: "ops@kernel",
    });
    const fortyFiveSecondsAgo = new Date(Date.now() - 45_000).toISOString();
    jobsRepo.recordEvaluation(job.jobId, fortyFiveSecondsAgo, true);
    const engine = new WatchdogPolicyEngine({ clock: clockFrom(() => new Date()),
      jobsRepo,
      historyLog: log,
      evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo, historyLog: log, eventBus: bus }),
      deliver: (req) => {
        policyCalled += 1;
        deliveries.push(req);
        return Promise.resolve({ status: "ok" });
      },
    });
    const sched = new WatchdogScheduler({ clock: clockFrom(() => new Date()), jobsRepo, policyEngine: engine });
    const historyCountBefore = log.countForJob(job.jobId);
    await sched.runTickNow();
    expect(policyCalled).toBe(0);
    expect(deliveries.length).toBe(0);
    expect(log.countForJob(job.jobId)).toBe(historyCountBefore);
    expect(jobsRepo.getByIdOrThrow(job.jobId).lastEvaluationAt).toBe(fortyFiveSecondsAgo);
  });

  it("runTickNow DOES invoke policy when scan_interval_seconds elapsed even if interval_seconds large", async () => {
    let policyCalled = 0;
    const job = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml:
        "policy: periodic-reminder\ntarget:\n  session: counted@rig\nmessage: counted\n",
      targetSession: "counted@rig",
      intervalSeconds: 600,
      scanIntervalSeconds: 30,
      registeredBySession: "ops@kernel",
    });
    const fortyFiveSecondsAgo = new Date(Date.now() - 45_000).toISOString();
    jobsRepo.recordEvaluation(job.jobId, fortyFiveSecondsAgo, true);
    const engine = new WatchdogPolicyEngine({ clock: clockFrom(() => new Date()),
      jobsRepo,
      historyLog: log,
      evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo, historyLog: log, eventBus: bus }),
      deliver: (req) => {
        policyCalled += 1;
        deliveries.push(req);
        return Promise.resolve({ status: "ok" });
      },
    });
    const sched = new WatchdogScheduler({ clock: clockFrom(() => new Date()), jobsRepo, policyEngine: engine });
    await sched.runTickNow();
    expect(policyCalled).toBe(1);
    expect(deliveries).toEqual([{ targetSession: "counted@rig", message: "counted" }]);
    expect(log.countForJob(job.jobId)).toBe(1);
  });

  it("recovers schedule across restart via SQLite (new repo + new scheduler picks up active jobs)", async () => {
    const job = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml: "context:\n  target:\n    session: persist@rig\n  message: persisted\n",
      targetSession: "persist@rig",
      intervalSeconds: 1,
      registeredBySession: "ops@kernel",
    });
    // A due evaluation from before the restart: fresh registrations wait
    // their first interval (#801), so seed the past to exercise recovery.
    jobsRepo.recordEvaluation(job.jobId, new Date(Date.now() - 5_000).toISOString(), true);
    // Simulate restart: new repo + new history-log + new engine + new scheduler
    // sharing the same DB handle. Phase A/B pattern; SQLite is canonical.
    const repo2 = new WatchdogJobsRepository(db, systemClock);
    const log2 = new WatchdogHistoryLog(db);
    const engine2 = new WatchdogPolicyEngine({ clock: clockFrom(() => new Date()),
      jobsRepo: repo2,
      historyLog: log2,
      evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo: repo2, historyLog: log2, eventBus: bus }),
      deliver: (req) => {
        deliveries.push(req);
        return Promise.resolve({ status: "ok" });
      },
    });
    const sched2 = new WatchdogScheduler({ clock: clockFrom(() => new Date()), jobsRepo: repo2, policyEngine: engine2 });
    await sched2.runTickNow();
    expect(deliveries).toEqual([{ targetSession: "persist@rig", message: "persisted" }]);
  });
});
