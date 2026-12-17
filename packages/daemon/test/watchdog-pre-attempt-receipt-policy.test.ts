import { clockFrom } from "./helpers/clock-from.js";
// workspaces-40fq: unit pins per reason on BOTH receipt-bearing watchdog policies (idle-gate-qitem and
// deadline-gated workflow-keepalive). Transient pre-attempt refusals (Bucket 1) stay unbanked and retry
// once the condition clears; deterministic/ambiguous/post-write/unknown reasons remain unconfirmed and bank.
import { systemClock } from "../src/adapters/system-clock.js";
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { SqliteWatchdogHistory } from "../src/adapters/sqlite-watchdog-history.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteWorkflowInstances } from "../src/adapters/sqlite-workflow-instances.js";
import { WatchdogPolicyEngine } from "../src/domain/watchdog-policy-engine.js";
import { SqliteWatchdogEvaluationUnitOfWork } from "../src/adapters/sqlite-watchdog-unit-of-work.js";
import { watchdogDeliveryOutcome, type WatchdogSendResult } from "../src/domain/watchdog-delivery-status.js";
import { makeIdleGateQitemPolicy } from "../src/domain/policies/idle-gate-qitem.js";
import { makeWorkflowKeepalivePolicy } from "../src/domain/policies/workflow-keepalive.js";
import type { ArbitratedSeatState } from "../src/domain/activity-taxonomy.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";

const BUCKET_1_TRANSIENT_PRE_ATTEMPT = [
  "session_missing",
  "tmux_unavailable",
  "transport_unavailable",
  "target_needs_input",
  "target_runtime_not_running",
  "target_runtime_unverified",
  "target_runner_unverified",
  "guard_target_changed",
  "guard_target_unknown",
  "guard_unavailable",
] as const;

const UNCONFIRMED_CONTROL_REASONS = [
  "empty_message",
  "message_too_large",
  "submit_failed",
  "target_runtime_conflict",
  "delivery_already_attempted",
  "delivery_in_flight",
  "delivery_identity_conflict",
  "message_already_ended",
  "waiting_on_person",
  "delivery_outcome_unknown",
  "future_unknown_reason",
] as const;

const databases: Database.Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function openWatchdogDb(): Database.Database {
  const db = createDb();
  databases.push(db);
  migrate(db, ALL_MIGRATIONS);
  return db;
}

function setupIdleGate(firstResult: WatchdogSendResult) {
  const db = openWatchdogDb();
  const seat = "dev-guard@test-rig";
  db.prepare(
    `INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, tier, tags, body)
     VALUES ('q-gate-1', '2026-07-03T07:00:00Z', '2026-07-03T07:00:00Z', 'src@r', ?, 'pending', 'routine', NULL, '["gate:guard"]', 'review')`,
  ).run(seat);

  const jobs = new SqliteWatchdogJobs(db, systemClock);
  const history = new SqliteWatchdogHistory(db);
  const bus = new EventBus(new SqliteRigEventLog(db));
  const { items: queueItems, transitions: queueTransitions } = sqliteQueuePorts(db);
  const oracle: ArbitratedSeatState = {
    seatNodeId: mintNodeId("node-idle-gate"),
    activity: "idle-at-prompt",
    needsInput: { count: 0, reason: null },
    needsInputEvidence: { rung: "lifecycle-hooks", observedAt: "2026-07-03T12:00:00.000Z" },
    decidedBy: "lifecycle-hooks",
    seq: 1,
    changedAt: "2026-07-03T12:00:00.000Z",
    rungs: [],
    lastSwap: null,
  };
  let deliveries = 0;
  const job = jobs.register({
    policy: "idle-gate-qitem",
    specYaml: `policy: idle-gate-qitem\ntarget:\n  session: ${seat}\n`,
    targetSession: seat,
    intervalSeconds: 30,
    activeWakeIntervalSeconds: 300,
    registeredBySession: "ops@kernel",
  });
  let nowMs = Date.parse(job.registeredAt ?? "2026-07-03T12:00:00.000Z") + 60_000;
  const engine = new WatchdogPolicyEngine({
    jobsRepo: jobs,
    historyLog: history,
    evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo: jobs, historyLog: history, eventBus: bus }),
    clock: clockFrom(() => new Date(nowMs)),
    deliver: () => {
      deliveries += 1;
      const transport = deliveries === 1 ? firstResult : { ok: true };
      return Promise.resolve(watchdogDeliveryOutcome(transport, false));
    },
    additionalPolicies: [
      makeIdleGateQitemPolicy({
        queueItems,
        queueTransitions,
        watchdogJobs: jobs,
        seatActivity: { getSeatStateBySession: () => oracle },
      }),
    ],
  });
  const step = async (advanceSeconds = 0) => {
    nowMs += advanceSeconds * 1000;
    const current = jobs.getByIdOrThrow(job.jobId);
    return engine.evaluate(current);
  };
  return {
    step,
    deliveries: () => deliveries,
    receipt: () => jobs.conditionReceiptOf(job.jobId),
  };
}

function setupWorkflowKeepalive(firstResult: WatchdogSendResult) {
  const db = openWatchdogDb();
  const seat = "worker@test-rig";
  db.prepare(
    `INSERT INTO workflow_instances (instance_id, workflow_name, workflow_version, created_by_session, created_at, status, current_frontier_json)
     VALUES ('inst-1', 'wf', '1', 'creator@test-rig', '2026-01-01T00:00:00Z', 'active', '["q-wf-1"]')`,
  ).run();
  db.prepare(
    `INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body)
     VALUES ('q-wf-1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'creator@test-rig', ?, 'pending', 'routine', 'overdue step')`,
  ).run(seat);

  const jobs = new SqliteWatchdogJobs(db, systemClock);
  const history = new SqliteWatchdogHistory(db);
  const bus = new EventBus(new SqliteRigEventLog(db));
  let deliveries = 0;
  const job = jobs.register({
    policy: "workflow-keepalive",
    specYaml: `policy: workflow-keepalive\ntarget:\n  session: ${seat}\ncontext:\n  workflow_instance_id: inst-1\n  deadline_gated: true\n`,
    targetSession: seat,
    intervalSeconds: 30,
    activeWakeIntervalSeconds: 300,
    registeredBySession: "ops@kernel",
  });
  let nowMs = Date.parse(job.registeredAt ?? "2026-07-03T12:00:00.000Z") + 60_000;
  const engine = new WatchdogPolicyEngine({
    jobsRepo: jobs,
    historyLog: history,
    evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo: jobs, historyLog: history, eventBus: bus }),
    clock: clockFrom(() => new Date(nowMs)),
    deliver: () => {
      deliveries += 1;
      const transport = deliveries === 1 ? firstResult : { ok: true };
      return Promise.resolve(watchdogDeliveryOutcome(transport, false));
    },
    additionalPolicies: [
      makeWorkflowKeepalivePolicy({ clock: systemClock,
        queueItems: new SqliteQueueItems(db),
        watchdogJobs: jobs,
        workflowInstances: new SqliteWorkflowInstances(db),
      }),
    ],
  });
  const step = async (advanceSeconds = 0) => {
    nowMs += advanceSeconds * 1000;
    const current = jobs.getByIdOrThrow(job.jobId);
    return engine.evaluate(current);
  };
  return {
    step,
    deliveries: () => deliveries,
    receipt: () => jobs.conditionReceiptOf(job.jobId),
  };
}

describe("workspaces-40fq: idle-gate-qitem receipt banking on pre-attempt refusals", () => {
  it.each(BUCKET_1_TRANSIENT_PRE_ATTEMPT)(
    "leaves conditionReceipt unbanked on %s so the next scan retries and wakes once the condition clears",
    async (reason) => {
      const harness = setupIdleGate({ ok: false, sent: false, reason, error: `pre-attempt: ${reason}` });
      const first = await harness.step(0);
      expect(first.delivery?.status).toBe("failed");
      expect(harness.receipt()).toBeNull();
      expect(harness.deliveries()).toBe(1);

      // Next scan after cooldown/window: retries because receipt stayed unbanked, succeeds, and banks receipt.
      const second = await harness.step(301);
      expect(second.delivery?.status).toBe("ok");
      expect(harness.receipt()).not.toBeNull();
      expect(harness.deliveries()).toBe(2);

      // Third scan: condition unchanged and receipt is now banked -> skipped without sending again.
      const third = await harness.step(301);
      expect(third.outcome).toMatchObject({ action: "skip", reason: "gate_condition_unchanged" });
      expect(harness.deliveries()).toBe(2);
    },
  );

  it.each(UNCONFIRMED_CONTROL_REASONS)(
    "control: banks conditionReceipt on %s (stays unconfirmed, never re-sent while condition holds)",
    async (reason) => {
      const harness = setupIdleGate({ ok: false, sent: false, reason, error: `unconfirmed: ${reason}` });
      const first = await harness.step(0);
      expect(first.delivery?.status).toBe("unconfirmed");
      expect(harness.receipt()).not.toBeNull();

      const second = await harness.step(301);
      expect(second.outcome).toMatchObject({ action: "skip", reason: "gate_condition_unchanged" });
      expect(harness.deliveries()).toBe(1);
    },
  );

  it("sent: true overrides even a listed reason -> unconfirmed and banks receipt; retained leaves receipt unbanked", async () => {
    const sentTrue = setupIdleGate({ ok: false, sent: true, reason: "session_missing", error: "late error" });
    const r1 = await sentTrue.step(0);
    expect(r1.delivery?.status).toBe("unconfirmed");
    expect(sentTrue.receipt()).not.toBeNull();
    expect((await sentTrue.step(301)).outcome).toMatchObject({ action: "skip", reason: "gate_condition_unchanged" });
    expect(sentTrue.deliveries()).toBe(1);

    const retained = setupIdleGate({ ok: true, outcome: "retained", reason: "typing_guard_enabled", outboxIds: ["x"] });
    const r2 = await retained.step(0);
    expect(r2.delivery?.status).toBe("retained");
    expect(retained.receipt()).toBeNull();
  });
});

describe("workspaces-40fq: workflow-keepalive (deadline-gated) receipt banking on pre-attempt refusals", () => {
  it.each(BUCKET_1_TRANSIENT_PRE_ATTEMPT)(
    "leaves conditionReceipt unbanked on %s so the next scan retries and wakes once the condition clears",
    async (reason) => {
      const harness = setupWorkflowKeepalive({ ok: false, sent: false, reason, error: `pre-attempt: ${reason}` });
      const first = await harness.step(0);
      expect(first.delivery?.status).toBe("failed");
      expect(harness.receipt()).toBeNull();
      expect(harness.deliveries()).toBe(1);

      const second = await harness.step(301);
      expect(second.delivery?.status).toBe("ok");
      expect(harness.receipt()).not.toBeNull();
      expect(harness.deliveries()).toBe(2);

      const third = await harness.step(301);
      expect(third.outcome).toMatchObject({ action: "skip", reason: "workflow_deadline_already_presented" });
      expect(harness.deliveries()).toBe(2);
    },
  );

  it.each(UNCONFIRMED_CONTROL_REASONS)(
    "control: banks conditionReceipt on %s (stays unconfirmed, never re-sent while condition holds)",
    async (reason) => {
      const harness = setupWorkflowKeepalive({ ok: false, sent: false, reason, error: `unconfirmed: ${reason}` });
      const first = await harness.step(0);
      expect(first.delivery?.status).toBe("unconfirmed");
      expect(harness.receipt()).not.toBeNull();

      const second = await harness.step(301);
      expect(second.outcome).toMatchObject({ action: "skip", reason: "workflow_deadline_already_presented" });
      expect(harness.deliveries()).toBe(1);
    },
  );

  it("sent: true overrides even a listed reason -> unconfirmed and banks receipt; retained leaves receipt unbanked", async () => {
    const sentTrue = setupWorkflowKeepalive({ ok: false, sent: true, reason: "target_needs_input", error: "late error" });
    const r1 = await sentTrue.step(0);
    expect(r1.delivery?.status).toBe("unconfirmed");
    expect(sentTrue.receipt()).not.toBeNull();
    expect((await sentTrue.step(301)).outcome).toMatchObject({ action: "skip", reason: "workflow_deadline_already_presented" });
    expect(sentTrue.deliveries()).toBe(1);

    const retained = setupWorkflowKeepalive({ ok: true, outcome: "retained", reason: "typing_guard_enabled", outboxIds: ["x"] });
    const r2 = await retained.step(0);
    expect(r2.delivery?.status).toBe("retained");
    expect(retained.receipt()).toBeNull();
  });
});
