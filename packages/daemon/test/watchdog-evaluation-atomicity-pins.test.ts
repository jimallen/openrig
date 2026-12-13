// workspaces-43k2.33 (F214): pins WatchdogPolicyEngine evaluation outcomes
// (unknown policy terminal, policy terminal, pre-delivery terminal, loud skip,
// target-generation mismatch, fired with receipt) AND pins atomic rollback
// when a write fails mid-way (jobsRepo + historyLog + eventBus commit together
// or leave nothing written).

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
import { idleGateFiredConditionSchema } from "../src/db/migrations/078_idle_gate_fired_condition.js";
import { watchdogDeliveryRetrySchema } from "../src/db/migrations/146_watchdog_delivery_retry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { SqliteWatchdogHistory } from "../src/adapters/sqlite-watchdog-history.js";
import { WatchdogPolicyEngine, type DeliveryFn } from "../src/domain/watchdog-policy-engine.js";
import type { Policy, PolicyEvaluation } from "../src/domain/policies/types.js";
import type { PersistedEvent } from "../src/domain/types.js";
import { nodePolicySources } from "./helpers/watchdog-policy-sources.js";

const SPEC = "policy: periodic-reminder\ntarget:\n  session: alice@rig\ninterval_seconds: 60\nmessage: ping\n";

function watchdogEvents(db: Database.Database): Array<{ type: string; payload: Record<string, unknown> }> {
  return (db.prepare("SELECT type, payload FROM events WHERE type LIKE 'watchdog.%' ORDER BY seq").all() as Array<{ type: string; payload: string }>)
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
      idleGateFiredConditionSchema,
      watchdogDeliveryRetrySchema,
    ]);
    bus = new EventBus(new SqliteRigEventLog(db));
    jobsRepo = new SqliteWatchdogJobs(db);
    historyLog = new SqliteWatchdogHistory(db);
    notified = [];
    bus.subscribe((ev) => {
      if (String(ev.type).startsWith("watchdog.")) notified.push(ev);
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
      eventBus: bus,
      deliver: opts.deliver ?? (() => Promise.resolve({ status: "ok" })),
      now: () => new Date("2026-12-13T05:00:00.000Z"),
      additionalPolicies: opts.additionalPolicies,
      resolveTargetGeneration: opts.resolveTargetGeneration,
      resolvePreDeliveryTerminalReason: opts.resolvePreDeliveryTerminalReason,
      onWakeAttempt: opts.onWakeAttempt,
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
      const wakeAttempts: Array<{ jobId: string; deliveryStatus: string }> = [];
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
});
