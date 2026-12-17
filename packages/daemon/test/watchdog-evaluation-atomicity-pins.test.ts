import { clockFrom } from "./helpers/clock-from.js";
// workspaces-43k2.33 (F214): pins WatchdogPolicyEngine evaluation outcomes
// (unknown policy terminal, policy terminal, pre-delivery terminal, loud skip,
// target-generation mismatch, fired with receipt) AND pins atomic rollback
// when a write fails mid-way (jobsRepo + historyLog + eventBus commit together
// or leave nothing written).

import { systemClock } from "../src/adapters/system-clock.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { watchdogJobsSchema } from "../src/db/migrations/031_watchdog_jobs.js";
import { watchdogHistorySchema } from "../src/db/migrations/032_watchdog_history.js";
import { occupantGenerationStampsSchema } from "../src/db/migrations/063_occupant_generation_stamps.js";
import { watchdogTargetGenerationSchema } from "../src/db/migrations/066_watchdog_target_generation.js";
import { contextUsageWatchdogSchema } from "../src/db/migrations/074_context_usage_watchdog.js";
import { contextUsageWatchdogGenerationSchema } from "../src/db/migrations/075_context_usage_watchdog_generation.js";
import { idleGateFiredConditionSchema } from "../src/db/migrations/078_idle_gate_fired_condition.js";
import { watchdogDeliveryRetrySchema } from "../src/db/migrations/146_watchdog_delivery_retry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { SqliteWatchdogHistory } from "../src/adapters/sqlite-watchdog-history.js";
import { SqliteWatchdogEvaluationUnitOfWork } from "../src/adapters/sqlite-watchdog-unit-of-work.js";
import { WatchdogPolicyEngine, type DeliveryFn } from "../src/domain/watchdog-policy-engine.js";
import type { WatchdogEvaluationUnitOfWork } from "../src/domain/watchdog-evaluation-unit-of-work.js";
import type { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import type { WatchdogHistory } from "../src/domain/watchdog-history-log.js";
import { storedTimeOf } from "../src/domain/time-values.js";
import type { Policy, PolicyEvaluation } from "../src/domain/policies/types.js";
import type { PersistedEvent } from "../src/domain/rig-event-types.js";
import { nodePolicySources } from "./helpers/watchdog-policy-sources.js";
import { stubOf } from "./helpers/tmux-stub.js";

const SPEC = "policy: periodic-reminder\ntarget:\n  session: alice@rig\ninterval_seconds: 60\nmessage: ping\n";

function watchdogEvents(db: Database.Database): { type: string; payload: Record<string, unknown> }[] {
  return (db.prepare("SELECT type, payload FROM events WHERE type LIKE 'watchdog.%' ORDER BY seq").all() as { type: string; payload: string }[])
    .map((r) => ({ type: r.type, payload: JSON.parse(r.payload) as Record<string, unknown> }));
}

function conditionReceiptOf(db: Database.Database, jobId: string): string | null {
  const row = db.prepare("SELECT last_fired_condition FROM watchdog_jobs WHERE job_id = ?").get(jobId) as { last_fired_condition: string | null } | undefined;
  return row?.last_fired_condition ?? null;
}

describe("workspaces-43k2.33 pins: WatchdogPolicyEngine evaluation outcomes and atomicity (F214)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let jobsRepo: SqliteWatchdogJobs;
  let historyLog: SqliteWatchdogHistory;
  let notified: PersistedEvent[];

  beforeEach(() => {
    db = createDb();
    migrate(db, [
      coreSchema,
      eventsSchema,
      queueItemsSchema,
      watchdogJobsSchema,
      watchdogHistorySchema,
      occupantGenerationStampsSchema,
      watchdogTargetGenerationSchema,
      contextUsageWatchdogSchema,
      contextUsageWatchdogGenerationSchema,
      idleGateFiredConditionSchema,
      watchdogDeliveryRetrySchema,
    ]);
    bus = new EventBus(new SqliteRigEventLog(db));
    jobsRepo = new SqliteWatchdogJobs(db, systemClock);
    historyLog = new SqliteWatchdogHistory(db);
    notified = [];
    bus.subscribe((ev) => {
      if (ev.type.startsWith("watchdog.")) notified.push(ev);
    });
  });

  afterEach(() => {
    db.close();
  });

  function makeEngine(opts: {
    deliver?: DeliveryFn;
    additionalPolicies?: Policy[];
    resolveTargetGeneration?: (sessionName: string) => string | null;
    resolvePreDeliveryTerminalReason?: (input: { jobId: string }) => string | null;
    onWakeAttempt?: (attempt: { jobId: string; deliveryStatus: string }) => void;
  } = {}): WatchdogPolicyEngine {
    return new WatchdogPolicyEngine({
      policySources: nodePolicySources,
      jobsRepo,
      historyLog,
      evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo, historyLog, eventBus: bus }),
      deliver: opts.deliver ?? (() => Promise.resolve({ status: "ok" })),
      clock: clockFrom(() => new Date("2026-12-13T05:00:00.000Z")),
      ...(opts.additionalPolicies ? { additionalPolicies: opts.additionalPolicies } : {}),
      ...(opts.resolveTargetGeneration ? { resolveTargetGeneration: opts.resolveTargetGeneration } : {}),
      ...(opts.resolvePreDeliveryTerminalReason ? { resolvePreDeliveryTerminalReason: opts.resolvePreDeliveryTerminalReason } : {}),
      ...(opts.onWakeAttempt ? { onWakeAttempt: opts.onWakeAttempt } : {}),
    });
  }

  function registerReminder(targetGenerationUuid?: string | null) {
    return jobsRepo.register({
      policy: "periodic-reminder",
      specYaml: SPEC,
      targetSession: "alice@rig",
      intervalSeconds: 60,
      registeredBySession: "ops@kernel",
      targetGenerationUuid,
    });
  }

  describe("baseline outcomes", () => {
    it("unknown policy marks job terminal, records history, and emits watchdog.evaluation_terminal", async () => {
      const job = registerReminder();
      db.prepare("UPDATE watchdog_jobs SET policy = 'removed-policy' WHERE job_id = ?").run(job.jobId);
      const stale = jobsRepo.getByIdOrThrow(job.jobId);

      const res = await makeEngine().evaluate(stale);
      expect(res.outcome).toEqual({ action: "terminal", reason: "unknown_policy:removed-policy" });
      expect(res.job.state).toBe("terminal");
      expect(res.job.terminalReason).toBe("unknown_policy:removed-policy");
      expect(historyLog.listForJob(job.jobId)).toHaveLength(1);
      expect(historyLog.listForJob(job.jobId)[0]).toMatchObject({ outcome: "terminal", skipReason: "unknown_policy:removed-policy" });
      expect(watchdogEvents(db)).toHaveLength(1);
      expect(watchdogEvents(db)[0]).toMatchObject({ type: "watchdog.evaluation_terminal" });
      expect(notified).toHaveLength(1);
    });

    it("policy terminal outcome marks job terminal, records history, and emits watchdog.evaluation_terminal", async () => {
      const job = jobsRepo.register({
        policy: "idle-gate-qitem",
        specYaml: "policy: idle-gate-qitem\ntarget:\n  session: alice@rig\ninterval_seconds: 60\n",
        targetSession: "alice@rig",
        intervalSeconds: 60,
        registeredBySession: "ops@kernel",
      });
      const engine = makeEngine({
        additionalPolicies: [{
          name: "idle-gate-qitem",
          evaluate: () => Promise.resolve({ action: "terminal", reason: "done", notes: { why: "completed" } }),
        }],
      });

      const res = await engine.evaluate(job);
      expect(res.job.state).toBe("terminal");
      expect(res.job.terminalReason).toBe("done");
      expect(historyLog.listForJob(job.jobId)).toHaveLength(1);
      expect(watchdogEvents(db)).toEqual([expect.objectContaining({ type: "watchdog.evaluation_terminal" })]);
      expect(notified).toHaveLength(1);
    });

    it("pre-delivery terminal marks job terminal without delivering, records history, and emits watchdog.evaluation_terminal", async () => {
      let delivered = 0;
      const job = registerReminder();
      const engine = makeEngine({
        deliver: () => { delivered++; return Promise.resolve({ status: "ok" }); },
        resolvePreDeliveryTerminalReason: () => "qitem_already_closed",
      });

      const res = await engine.evaluate(job);
      expect(delivered).toBe(0);
      expect(res.job.state).toBe("terminal");
      expect(res.job.terminalReason).toBe("qitem_already_closed");
      expect(historyLog.listForJob(job.jobId)).toHaveLength(1);
      expect(watchdogEvents(db)).toEqual([expect.objectContaining({ type: "watchdog.evaluation_terminal" })]);
      expect(notified).toHaveLength(1);
    });

    it("loud skip updates evaluation state, records history, runs afterRecorded, and emits watchdog.evaluation_skipped", async () => {
      let afterRecordedCalls = 0;
      const job = jobsRepo.register({
        policy: "idle-gate-qitem",
        specYaml: "policy: idle-gate-qitem\ntarget:\n  session: alice@rig\ninterval_seconds: 60\n",
        targetSession: "alice@rig",
        intervalSeconds: 60,
        registeredBySession: "ops@kernel",
      });
      const engine = makeEngine({
        additionalPolicies: [{
          name: "idle-gate-qitem",
          evaluate: (): Promise<PolicyEvaluation> => Promise.resolve({
            action: "skip",
            reason: "loud_custom_skip",
            afterRecorded: () => { afterRecordedCalls++; },
          }),
        }],
      });

      const res = await engine.evaluate(job);
      expect(res.meaningful).toBe(true);
      expect(res.job.lastEvaluationAtText).toBe("2026-12-13T05:00:00.000Z");
      expect(res.job.actionable).toBe(false);
      expect(historyLog.listForJob(job.jobId)).toHaveLength(1);
      expect(watchdogEvents(db)).toEqual([expect.objectContaining({ type: "watchdog.evaluation_skipped" })]);
      expect(notified).toHaveLength(1);
      expect(afterRecordedCalls).toBe(1);
    });

    it("target-generation mismatch skips loud without delivering, records history, and emits watchdog.evaluation_skipped", async () => {
      let delivered = 0;
      const job = registerReminder("gen-1");
      const engine = makeEngine({
        deliver: () => { delivered++; return Promise.resolve({ status: "ok" }); },
        resolveTargetGeneration: () => "gen-2",
      });

      const res = await engine.evaluate(job);
      expect(delivered).toBe(0);
      expect(res.job.lastEvaluationAtText).toBe("2026-12-13T05:00:00.000Z");
      expect(historyLog.listForJob(job.jobId)).toHaveLength(1);
      expect(watchdogEvents(db)).toEqual([expect.objectContaining({ type: "watchdog.evaluation_skipped" })]);
      expect(notified).toHaveLength(1);
    });

    it("fired evaluation delivers, records history + job updates + receipt + event, notifies subscribers, and calls hooks", async () => {
      let afterRecordedCalls = 0;
      const wakeAttempts: { jobId: string; deliveryStatus: string }[] = [];
      const job = jobsRepo.register({
        policy: "idle-gate-qitem",
        specYaml: "policy: idle-gate-qitem\ntarget:\n  session: alice@rig\ninterval_seconds: 60\n",
        targetSession: "alice@rig",
        intervalSeconds: 60,
        registeredBySession: "ops@kernel",
      });
      const engine = makeEngine({
        additionalPolicies: [{
          name: "idle-gate-qitem",
          evaluate: (): Promise<PolicyEvaluation> => Promise.resolve({
            action: "send",
            target: { session: "alice@rig" },
            message: "wake up",
            conditionReceipt: "cond-123",
            afterRecorded: () => { afterRecordedCalls++; },
          }),
        }],
        onWakeAttempt: (a) => wakeAttempts.push(a),
      });

      const res = await engine.evaluate(job);
      expect(res.job.actionable).toBe(true);
      expect(res.job.lastFireAtText).toBe("2026-12-13T05:00:00.000Z");
      expect(conditionReceiptOf(db, job.jobId)).toBe("cond-123");
      expect(historyLog.listForJob(job.jobId)).toHaveLength(1);
      expect(watchdogEvents(db)).toEqual([expect.objectContaining({ type: "watchdog.evaluation_fired" })]);
      expect(notified).toHaveLength(1);
      expect(afterRecordedCalls).toBe(1);
      expect(wakeAttempts).toEqual([{ jobId: job.jobId, deliveryStatus: "ok" }]);
    });
  });

  describe("mid-way failure atomicity (F214): a failure leaves nothing written", () => {
    it("unknown policy terminal: aborting event insert rolls back jobsRepo.markTerminal and watchdog_history", async () => {
      const job = registerReminder();
      db.prepare("UPDATE watchdog_jobs SET policy = 'removed-policy' WHERE job_id = ?").run(job.jobId);
      const stale = jobsRepo.getByIdOrThrow(job.jobId);
      db.exec(`
        CREATE TRIGGER fail_terminal_event
        BEFORE INSERT ON events
        WHEN NEW.type = 'watchdog.evaluation_terminal'
        BEGIN
          SELECT RAISE(ABORT, 'simulated event insert failure');
        END;
      `);

      await expect(makeEngine().evaluate(stale)).rejects.toThrow("simulated event insert failure");
      const after = jobsRepo.getByIdOrThrow(job.jobId);
      expect(after.state).toBe("active");
      expect(after.terminalReason).toBeNull();
      expect(historyLog.countForJob(job.jobId)).toBe(0);
      expect(watchdogEvents(db)).toEqual([]);
      expect(notified).toEqual([]);
    });

    it("policy terminal outcome: aborting watchdog_history insert rolls back jobsRepo.markTerminal", async () => {
      const job = jobsRepo.register({
        policy: "idle-gate-qitem",
        specYaml: "policy: idle-gate-qitem\ntarget:\n  session: alice@rig\ninterval_seconds: 60\n",
        targetSession: "alice@rig",
        intervalSeconds: 60,
        registeredBySession: "ops@kernel",
      });
      const engine = makeEngine({
        additionalPolicies: [{
          name: "idle-gate-qitem",
          evaluate: () => Promise.resolve({ action: "terminal", reason: "done" }),
        }],
      });
      db.exec(`
        CREATE TRIGGER fail_history_insert
        BEFORE INSERT ON watchdog_history
        BEGIN
          SELECT RAISE(ABORT, 'simulated history insert failure');
        END;
      `);

      await expect(engine.evaluate(job)).rejects.toThrow("simulated history insert failure");
      const after = jobsRepo.getByIdOrThrow(job.jobId);
      expect(after.state).toBe("active");
      expect(after.terminalReason).toBeNull();
      expect(historyLog.countForJob(job.jobId)).toBe(0);
      expect(watchdogEvents(db)).toEqual([]);
      expect(notified).toEqual([]);
    });

    it("pre-delivery terminal: aborting event insert rolls back jobsRepo.markTerminal and watchdog_history", async () => {
      const job = registerReminder();
      const engine = makeEngine({
        resolvePreDeliveryTerminalReason: () => "qitem_already_closed",
      });
      db.exec(`
        CREATE TRIGGER fail_pre_delivery_terminal_event
        BEFORE INSERT ON events
        WHEN NEW.type = 'watchdog.evaluation_terminal'
        BEGIN
          SELECT RAISE(ABORT, 'simulated pre-delivery event failure');
        END;
      `);

      await expect(engine.evaluate(job)).rejects.toThrow("simulated pre-delivery event failure");
      const after = jobsRepo.getByIdOrThrow(job.jobId);
      expect(after.state).toBe("active");
      expect(after.terminalReason).toBeNull();
      expect(historyLog.countForJob(job.jobId)).toBe(0);
      expect(watchdogEvents(db)).toEqual([]);
      expect(notified).toEqual([]);
    });

    it("loud skip: aborting event insert rolls back jobsRepo evaluation/actionable, watchdog_history, and does not run afterRecorded", async () => {
      let afterRecordedCalls = 0;
      const job = jobsRepo.register({
        policy: "idle-gate-qitem",
        specYaml: "policy: idle-gate-qitem\ntarget:\n  session: alice@rig\ninterval_seconds: 60\n",
        targetSession: "alice@rig",
        intervalSeconds: 60,
        registeredBySession: "ops@kernel",
      });
      const engine = makeEngine({
        additionalPolicies: [{
          name: "idle-gate-qitem",
          evaluate: (): Promise<PolicyEvaluation> => Promise.resolve({
            action: "skip",
            reason: "loud_custom_skip",
            afterRecorded: () => { afterRecordedCalls++; },
          }),
        }],
      });
      db.exec(`
        CREATE TRIGGER fail_skip_event
        BEFORE INSERT ON events
        WHEN NEW.type = 'watchdog.evaluation_skipped'
        BEGIN
          SELECT RAISE(ABORT, 'simulated skip event failure');
        END;
      `);

      await expect(engine.evaluate(job)).rejects.toThrow("simulated skip event failure");
      const after = jobsRepo.getByIdOrThrow(job.jobId);
      expect(after.lastEvaluationAtText).toBeNull();
      expect(historyLog.countForJob(job.jobId)).toBe(0);
      expect(watchdogEvents(db)).toEqual([]);
      expect(notified).toEqual([]);
      expect(afterRecordedCalls).toBe(0);
    });

    it("quiet skip: aborting setActionable rolls back recordEvaluation", async () => {
      const job = jobsRepo.register({
        policy: "idle-gate-qitem",
        specYaml: "policy: idle-gate-qitem\ntarget:\n  session: alice@rig\ninterval_seconds: 60\n",
        targetSession: "alice@rig",
        intervalSeconds: 60,
        registeredBySession: "ops@kernel",
      });
      const engine = makeEngine({
        additionalPolicies: [{
          name: "idle-gate-qitem",
          evaluate: (): Promise<PolicyEvaluation> => Promise.resolve({ action: "skip", reason: "no_pending_gate" }),
        }],
      });
      db.exec(`
        CREATE TRIGGER fail_quiet_actionable
        BEFORE UPDATE OF actionable ON watchdog_jobs
        BEGIN
          SELECT RAISE(ABORT, 'simulated actionable update failure');
        END;
      `);

      await expect(engine.evaluate(job)).rejects.toThrow("simulated actionable update failure");
      const after = jobsRepo.getByIdOrThrow(job.jobId);
      expect(after.lastEvaluationAtText).toBeNull();
      expect(historyLog.countForJob(job.jobId)).toBe(0);
    });

    it("target-generation mismatch: aborting event insert rolls back jobsRepo and watchdog_history", async () => {
      const job = registerReminder("gen-1");
      const engine = makeEngine({ resolveTargetGeneration: () => "gen-2" });
      db.exec(`
        CREATE TRIGGER fail_mismatch_event
        BEFORE INSERT ON events
        WHEN NEW.type = 'watchdog.evaluation_skipped'
        BEGIN
          SELECT RAISE(ABORT, 'simulated mismatch event failure');
        END;
      `);

      await expect(engine.evaluate(job)).rejects.toThrow("simulated mismatch event failure");
      const after = jobsRepo.getByIdOrThrow(job.jobId);
      expect(after.lastEvaluationAtText).toBeNull();
      expect(historyLog.countForJob(job.jobId)).toBe(0);
      expect(watchdogEvents(db)).toEqual([]);
      expect(notified).toEqual([]);
    });

    it("fired evaluation: aborting event insert rolls back history, last_fire_at, actionable, and condition receipt, and skips post-commit hooks", async () => {
      let afterRecordedCalls = 0;
      const wakeAttempts: { jobId: string; deliveryStatus: string }[] = [];
      const job = jobsRepo.register({
        policy: "idle-gate-qitem",
        specYaml: "policy: idle-gate-qitem\ntarget:\n  session: alice@rig\ninterval_seconds: 60\n",
        targetSession: "alice@rig",
        intervalSeconds: 60,
        registeredBySession: "ops@kernel",
      });
      const engine = makeEngine({
        additionalPolicies: [{
          name: "idle-gate-qitem",
          evaluate: (): Promise<PolicyEvaluation> => Promise.resolve({
            action: "send",
            target: { session: "alice@rig" },
            message: "wake up",
            conditionReceipt: "cond-atomic",
            afterRecorded: () => { afterRecordedCalls++; },
          }),
        }],
        onWakeAttempt: (a) => wakeAttempts.push(a),
      });
      db.exec(`
        CREATE TRIGGER fail_fired_event
        BEFORE INSERT ON events
        WHEN NEW.type = 'watchdog.evaluation_fired'
        BEGIN
          SELECT RAISE(ABORT, 'simulated fired event failure');
        END;
      `);

      await expect(engine.evaluate(job)).rejects.toThrow("simulated fired event failure");
      const after = jobsRepo.getByIdOrThrow(job.jobId);
      expect(after.lastEvaluationAtText).toBeNull();
      expect(after.lastFireAtText).toBeNull();
      expect(after.actionable).toBe(false);
      expect(conditionReceiptOf(db, job.jobId)).toBeNull();
      expect(historyLog.countForJob(job.jobId)).toBe(0);
      expect(watchdogEvents(db)).toEqual([]);
      expect(notified).toEqual([]);
      expect(afterRecordedCalls).toBe(0);
      expect(wakeAttempts).toEqual([]);
    });

    it("fired evaluation: aborting setActionable after history insert rolls back history, last_fire_at, and condition receipt", async () => {
      const job = jobsRepo.register({
        policy: "idle-gate-qitem",
        specYaml: "policy: idle-gate-qitem\ntarget:\n  session: alice@rig\ninterval_seconds: 60\n",
        targetSession: "alice@rig",
        intervalSeconds: 60,
        registeredBySession: "ops@kernel",
      });
      const engine = makeEngine({
        additionalPolicies: [{
          name: "idle-gate-qitem",
          evaluate: (): Promise<PolicyEvaluation> => Promise.resolve({
            action: "send",
            target: { session: "alice@rig" },
            message: "wake up",
            conditionReceipt: "cond-midway",
          }),
        }],
      });
      db.exec(`
        CREATE TRIGGER fail_fired_actionable
        BEFORE UPDATE OF actionable ON watchdog_jobs
        BEGIN
          SELECT RAISE(ABORT, 'simulated mid-way actionable failure');
        END;
      `);

      await expect(engine.evaluate(job)).rejects.toThrow("simulated mid-way actionable failure");
      const after = jobsRepo.getByIdOrThrow(job.jobId);
      expect(after.lastEvaluationAtText).toBeNull();
      expect(after.lastFireAtText).toBeNull();
      expect(after.actionable).toBe(false);
      expect(conditionReceiptOf(db, job.jobId)).toBeNull();
      expect(historyLog.countForJob(job.jobId)).toBe(0);
      expect(watchdogEvents(db)).toEqual([]);
      expect(notified).toEqual([]);
    });

    it("post-commit subscriber notification sees committed rows in DB and never runs before commit", async () => {
      const job = registerReminder();
      let stateSeenBySubscriber: string | null = null;
      let historyCountSeenBySubscriber = -1;
      let inTxDuringSubscriber = true;
      bus.subscribe((ev) => {
        if (ev.type === "watchdog.evaluation_fired") {
          inTxDuringSubscriber = db.inTransaction;
          stateSeenBySubscriber = jobsRepo.getByIdOrThrow(job.jobId).lastFireAtText;
          historyCountSeenBySubscriber = historyLog.countForJob(job.jobId);
        }
      });

      await makeEngine().evaluate(job);
      expect(inTxDuringSubscriber).toBe(false);
      expect(stateSeenBySubscriber).toBe("2026-12-13T05:00:00.000Z");
      expect(historyCountSeenBySubscriber).toBe(1);
    });

    it("SqliteWatchdogEvaluationUnitOfWork invokes notifySubscribers only after commit and never on rollback after recordEvent", () => {
      const uow = new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo, historyLog, eventBus: bus });
      const callStates: boolean[] = [];
      const origNotify = bus.notifySubscribers.bind(bus);
      bus.notifySubscribers = (ev) => {
        callStates.push(db.inTransaction);
        origNotify(ev);
      };

      const job = registerReminder();
      expect(() =>
        uow.runAtomic((recordEvent) => {
          recordEvent({
            type: "watchdog.evaluation_terminal",
            jobId: job.jobId,
            policy: job.policy,
            terminalReason: "will_roll_back",
          });
          throw new Error("abort after event");
        }),
      ).toThrow("abort after event");
      expect(callStates).toEqual([]);
      expect(watchdogEvents(db)).toEqual([]);

      uow.runAtomic((recordEvent) => {
        recordEvent({
          type: "watchdog.evaluation_terminal",
          jobId: job.jobId,
          policy: job.policy,
          terminalReason: "committed",
        });
      });
      expect(callStates).toEqual([false]);
      expect(watchdogEvents(db)).toHaveLength(1);
    });

    it("watched-file binding: aborting history insert rolls back jobsRepo.recordWatchedFileBinding", async () => {
      const job = jobsRepo.register({
        policy: "context-usage-threshold",
        specYaml: "policy: context-usage-threshold\ngenerated_by: continuity-policy-materializer\ncontinuity_mode: managed-compaction\ntarget:\n  session: alice@rig\nmessage: compact\n",
        targetSession: "alice@rig",
        intervalSeconds: 60,
        registeredBySession: "daemon@kernel",
        thresholdBytes: 1024,
        watchedFilePath: null,
      });
      const engine = new WatchdogPolicyEngine({
        seatTranscripts: { transcriptOfOccupant: () => "/tmp/transcript.jsonl" },
        policySources: nodePolicySources,
        jobsRepo,
        historyLog,
        evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo, historyLog, eventBus: bus }),
        deliver: () => Promise.resolve({ status: "ok" }),
        clock: clockFrom(() => new Date("2026-12-13T05:00:00.000Z")),
        resolveTargetGeneration: () => "gen-bind-1",
      });
      db.exec(`
        CREATE TRIGGER fail_watched_file_history
        BEFORE INSERT ON watchdog_history
        WHEN NEW.skip_reason = 'watched_file_bound'
        BEGIN
          SELECT RAISE(ABORT, 'simulated watched_file_bound history failure');
        END;
      `);

      await expect(engine.evaluate(job)).rejects.toThrow("simulated watched_file_bound history failure");
      const after = jobsRepo.getByIdOrThrow(job.jobId);
      expect(after.watchedFilePath).toBeNull();
      expect(after.watchedFileGeneration).toBeNull();
      expect(historyLog.countForJob(job.jobId)).toBe(0);
    });

    it("active_wake_not_due quiet skip: aborting setActionable rolls back recordEvaluation", async () => {
      const job = jobsRepo.register({
        policy: "idle-gate-qitem",
        specYaml: "policy: idle-gate-qitem\ntarget:\n  session: alice@rig\ninterval_seconds: 60\n",
        targetSession: "alice@rig",
        intervalSeconds: 60,
        activeWakeIntervalSeconds: 300,
        registeredBySession: "ops@kernel",
      });
      // Seed job as already actionable and recently fired at 04:58:00Z.
      db.prepare("UPDATE watchdog_jobs SET actionable = 1, last_fire_at = '2026-12-13T04:58:00.000Z', last_evaluation_at = '2026-12-13T04:58:00.000Z' WHERE job_id = ?").run(job.jobId);
      const seeded = jobsRepo.getByIdOrThrow(job.jobId);
      const engine = makeEngine({
        additionalPolicies: [{
          name: "idle-gate-qitem",
          evaluate: (): Promise<PolicyEvaluation> => Promise.resolve({
            action: "send",
            target: { session: "alice@rig" },
            message: "wake",
          }),
        }],
      });
      db.exec(`
        CREATE TRIGGER fail_active_wake_actionable
        BEFORE UPDATE OF actionable ON watchdog_jobs
        BEGIN
          SELECT RAISE(ABORT, 'simulated active_wake actionable failure');
        END;
      `);

      await expect(engine.evaluate(seeded)).rejects.toThrow("simulated active_wake actionable failure");
      const after = jobsRepo.getByIdOrThrow(job.jobId);
      expect(after.lastEvaluationAtText).toBe("2026-12-13T04:58:00.000Z");
    });

    it("pure domain isolation (in-memory unit of work): deliver runs outside runAtomic and writes run inside runAtomic", async () => {
      const order: string[] = [];
      let inTx = false;
      const recordedEvents: string[] = [];
      const uow: WatchdogEvaluationUnitOfWork = {
        runAtomic(work) {
          inTx = true;
          order.push("tx.begin");
          try {
            const out = work((ev) => {
              expect(inTx).toBe(true);
              order.push(`event:${ev.type}`);
              recordedEvents.push(ev.type);
              return { ...ev, seq: 1, createdAt: "2026-12-13 05:00:00" };
            });
            order.push("tx.commit");
            return out;
          } finally {
            inTx = false;
          }
        },
      };
      const baseJob = registerReminder();
      const fakeJobs: Pick<WatchdogJobsRepository, "getByIdOrThrow" | "recordEvaluation" | "clearDeliveryRetry" | "setActionable"> = {
        getByIdOrThrow: () => baseJob,
        recordEvaluation: () => { expect(inTx).toBe(true); order.push("jobs.recordEvaluation"); },
        clearDeliveryRetry: () => { expect(inTx).toBe(true); order.push("jobs.clearDeliveryRetry"); },
        setActionable: () => { expect(inTx).toBe(true); order.push("jobs.setActionable"); },
      };
      const fakeHistory: WatchdogHistory = {
        record: (input) => {
          expect(inTx).toBe(true);
          order.push(`history.record:${input.outcome}`);
          return {
            historyId: "h-1",
            jobId: input.jobId,
            evaluatedAt: storedTimeOf(input.evaluatedAt),
            outcome: input.outcome,
            skipReason: input.skipReason ?? null,
            deliveryTargetSession: input.deliveryTargetSession ?? null,
            deliveryStatus: input.deliveryStatus ?? null,
            deliveryMessage: input.deliveryMessage ?? null,
            evaluationNotes: input.evaluationNotes ?? null,
          };
        },
        listForJob: () => [],
        listAll: () => [],
        countForJob: () => 0,
      };
      const engine = new WatchdogPolicyEngine({
        jobsRepo: stubOf<WatchdogJobsRepository>(fakeJobs),
        historyLog: fakeHistory,
        evaluationUnitOfWork: uow,
        deliver: () => {
          expect(inTx).toBe(false);
          order.push("deliver");
          return Promise.resolve({ status: "ok" });
        },
        clock: clockFrom(() => new Date("2026-12-13T05:00:00.000Z")),
        onWakeAttempt: () => {
          expect(inTx).toBe(false);
          order.push("onWakeAttempt");
        },
      });

      await engine.evaluate(baseJob);
      expect(recordedEvents).toEqual(["watchdog.evaluation_fired"]);
      expect(order).toEqual([
        "deliver",
        "tx.begin",
        "history.record:sent",
        "jobs.recordEvaluation",
        "jobs.clearDeliveryRetry",
        "jobs.setActionable",
        "event:watchdog.evaluation_fired",
        "tx.commit",
        "onWakeAttempt",
      ]);
    });
  });
});
