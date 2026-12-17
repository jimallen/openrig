import { clockFrom } from "./helpers/clock-from.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { FakeHistory } from "./helpers/fake-watchdog-history.js";
import type { WatchdogHistory } from "../src/domain/watchdog-history-log.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, rmSync, writeFileSync, mkdtempSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { watchdogJobsSchema } from "../src/db/migrations/031_watchdog_jobs.js";
import { watchdogHistorySchema } from "../src/db/migrations/032_watchdog_history.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { occupantGenerationStampsSchema } from "../src/db/migrations/063_occupant_generation_stamps.js";
import { watchdogTargetGenerationSchema } from "../src/db/migrations/066_watchdog_target_generation.js";
import { EventBus } from "../src/domain/event-bus.js";

import { SqliteWatchdogJobs as WatchdogJobsRepository } from "../src/adapters/sqlite-watchdog-jobs.js";
import { SqliteWatchdogHistory as WatchdogHistoryLog } from "../src/adapters/sqlite-watchdog-history.js";
import {
  type DeliveryFn,
  formatWatchdogDeliveryMessage,
  parseWatchdogSpec,
  WatchdogPolicyEngine,
} from "../src/domain/watchdog-policy-engine.js";
import type { PersistedEvent } from "../src/domain/rig-event-types.js";
import type { PolicyEvaluation } from "../src/domain/policies/types.js";
import { SqliteRigEventLog, appendEventInTransaction } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteWatchdogEvaluationUnitOfWork } from "../src/adapters/sqlite-watchdog-unit-of-work.js";
import type { WatchdogEvaluationUnitOfWork } from "../src/domain/watchdog-evaluation-unit-of-work.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { nodePolicySources } from "./helpers/watchdog-policy-sources.js";
import { must } from "./helpers/must.js";

describe("WatchdogPolicyEngine (PL-004 Phase C R1)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let jobsRepo: WatchdogJobsRepository;
  let log: WatchdogHistoryLog;
  let captured: PersistedEvent[];
  let deliveryCalls: { targetSession: string; message: string }[];
  let deliver: DeliveryFn;

  function makeEngine(opts?: {
    deliver?: DeliveryFn;
    history?: WatchdogHistory;
    now?: () => Date;
    onWakeAttempt?: (input: { jobId: string; deliveryStatus: string }) => void;
  }): WatchdogPolicyEngine {
    const evaluationUnitOfWork: WatchdogEvaluationUnitOfWork = opts?.history
      ? {
          runAtomic: (work) => {
            const persisted: PersistedEvent[] = [];
            const out = db.transaction(() => work((ev) => {
              const row = appendEventInTransaction(db, ev);
              persisted.push(row);
              return row;
            }))();
            for (const row of persisted) bus.notifySubscribers(row);
            return out;
          },
        }
      : new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo, historyLog: log, eventBus: bus });
    return new WatchdogPolicyEngine(stubOf<ConstructorParameters<typeof WatchdogPolicyEngine>[0]>({ policySources: nodePolicySources,
      jobsRepo,
      historyLog: opts?.history ?? log,
      evaluationUnitOfWork,
      deliver: opts?.deliver ?? deliver,
      clock: clockFrom(opts?.now ?? (() => new Date())),
      onWakeAttempt: opts?.onWakeAttempt,
    }));
  }

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, watchdogJobsSchema, watchdogHistorySchema]);
    bus = new EventBus(new SqliteRigEventLog(db));
    jobsRepo = new WatchdogJobsRepository(db, systemClock);
    log = new WatchdogHistoryLog(db);
    captured = [];
    bus.subscribe((e) => captured.push(e));
    deliveryCalls = [];
    deliver = (req) => {
      deliveryCalls.push(req);
      return Promise.resolve({ status: "ok" });
    };
  });

  afterEach(() => db.close());

  it("records a real evaluation through an injected history port", async () => {
    const history = new FakeHistory();
    const engine = makeEngine({ history });
    const job = jobsRepo.register({ policy: "periodic-reminder", specYaml: "policy: periodic-reminder\ntarget:\n  session: alice@rig\ninterval_seconds: 60\nmessage: ping\n", targetSession: "alice@rig", intervalSeconds: 60, registeredBySession: "ops@kernel" });
    await engine.evaluate(job);
    expect(history.listForJob(job.jobId)).toMatchObject([{ outcome: "sent" }]);
    expect(log.countForJob(job.jobId)).toBe(0);
  });

  it("evaluate(periodic-reminder) routes through delivery + records sent + emits evaluation_fired + sets actionable=true", async () => {
    const engine = makeEngine();
    const job = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml:
        "policy: periodic-reminder\ntarget:\n  session: alice@rig\ninterval_seconds: 60\nmessage: ping\n",
      targetSession: "alice@rig",
      intervalSeconds: 60,
      registeredBySession: "ops@kernel",
    });
    await engine.evaluate(job);
    expect(deliveryCalls).toEqual([{ targetSession: "alice@rig", message: "ping" }]);
    expect(log.countForJob(job.jobId)).toBe(1);
    const list = log.listForJob(job.jobId);
    expect(list[0]?.outcome).toBe("sent");
    expect(captured.some((e) => e.type === "watchdog.evaluation_fired")).toBe(true);
    const after = jobsRepo.getByIdOrThrow(job.jobId);
    expect(after.lastEvaluationAt).not.toBeNull();
    expect(after.lastFireAt).not.toBeNull();
    expect(after.actionable).toBe(true);
    expect(after.lastActionableAt).not.toBeNull();
  });

  it.each(["sqlite", "fake"] as const)("evaluate(quiet skip) records no history in %s and emits no event", async (kind) => {
    const history = kind === "sqlite" ? log : new FakeHistory();
    const engine = makeEngine({
      history,
      deliver: () => {
        return Promise.reject(new Error("delivery should NOT be called for skip"));
      },
    });
    const tmp = mkdtempSync(join(tmpdir(), "wd-eng-empty-"));  // workspaces-42t: mkdtemp, not a guessable name
    mkdirSync(tmp, { recursive: true });
    try {
      const job = jobsRepo.register({
        policy: "artifact-pool-ready",
        specYaml:
          `policy: artifact-pool-ready\ntarget:\n  session: alice@rig\ninterval_seconds: 60\ncontext:\n  pools:\n    - path: ${tmp}\n      include_statuses: [ready]\n`,
        targetSession: "alice@rig",
        intervalSeconds: 60,
        registeredBySession: "ops@kernel",
      });
      const result = await engine.evaluate(job);
      expect(result.outcome.action).toBe("skip");
      if (result.outcome.action !== "skip") return;
      expect(result.outcome.reason).toBe("no_actionable_artifacts");
      expect(result.meaningful).toBe(false);
      expect(deliveryCalls).toEqual([]);
      expect(history.countForJob(job.jobId)).toBe(0);
      expect(log.countForJob(job.jobId)).toBe(0);
      expect(captured.some((e) => e.type === "watchdog.evaluation_skipped")).toBe(false);
      const after = jobsRepo.getByIdOrThrow(job.jobId);
      expect(after.lastEvaluationAt).not.toBeNull();
      expect(after.lastFireAt).toBeNull();
      expect(after.actionable).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("delivery failure recorded as sent with delivery_status=failed (still meaningful)", async () => {
    const failingDeliver: DeliveryFn = () => Promise.resolve({ status: "failed", error: "transport denied" });
    const engine = makeEngine({ deliver: failingDeliver });
    const job = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml:
        "policy: periodic-reminder\ntarget:\n  session: alice@rig\ninterval_seconds: 60\nmessage: ping\n",
      targetSession: "alice@rig",
      intervalSeconds: 60,
      registeredBySession: "ops@kernel",
    });
    await engine.evaluate(job);
    const list = log.listForJob(job.jobId);
    expect(list[0]?.outcome).toBe("sent");
    expect(list[0]?.deliveryStatus).toBe("failed");
  });

  it("S03: a fired watchdog reports the resume attempt to its attached parked row", async () => {
    const attempts: { jobId: string; deliveryStatus: string }[] = [];
    const engine = makeEngine({ onWakeAttempt: (attempt) => attempts.push(attempt) });
    const job = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml: "policy: periodic-reminder\ntarget:\n  session: alice@rig\nmessage: resume\n",
      targetSession: "alice@rig",
      intervalSeconds: 60,
      registeredBySession: "ops@kernel",
    });
    await engine.evaluate(job);
    expect(attempts).toEqual([{ jobId: job.jobId, deliveryStatus: "ok" }]);
  });

  it("unknown policy at evaluate-time marks job terminal + records + emits evaluation_terminal", async () => {
    const engine = makeEngine();
    const job = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml:
        "policy: periodic-reminder\ntarget:\n  session: a@rig\nmessage: x\n",
      targetSession: "a@rig",
      intervalSeconds: 60,
      registeredBySession: "ops@kernel",
    });
    const synthetic = { ...job, policy: JSON.parse('"totally-bogus"') as typeof job.policy };
    const result = await engine.evaluate(synthetic);
    expect(result.outcome.action).toBe("terminal");
    const after = jobsRepo.getByIdOrThrow(job.jobId);
    expect(after.state).toBe("terminal");
    expect(captured.some((e) => e.type === "watchdog.evaluation_terminal")).toBe(true);
  });

  it("policy registry resolves the three v1 policies (workflow-keepalive absent)", () => {
    const engine = makeEngine();
    expect(engine.resolvePolicy("periodic-reminder")?.name).toBe("periodic-reminder");
    expect(engine.resolvePolicy("artifact-pool-ready")?.name).toBe("artifact-pool-ready");
    expect(engine.resolvePolicy("edge-artifact-required")?.name).toBe("edge-artifact-required");
    expect(engine.resolvePolicy("workflow-keepalive")).toBeUndefined();
  });

  it("default spec parser extracts top-level target + context + message", async () => {
    const engine = makeEngine();
    const job = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml:
        "policy: periodic-reminder\ntarget:\n  session: parsed-session@rig\nmessage: parsed-message\ninterval_seconds: 60\n",
      targetSession: "registered-fallback@rig",
      intervalSeconds: 60,
      registeredBySession: "ops@kernel",
    });
    await engine.evaluate(job);
    expect(deliveryCalls).toEqual([
      { targetSession: "parsed-session@rig", message: "parsed-message" },
    ]);
  });

  it("falls back to registered targetSession when spec lacks top-level target", async () => {
    const engine = makeEngine();
    const job = jobsRepo.register({
      policy: "periodic-reminder",
      // No top-level target. Engine should synthesize {session: targetSession}.
      specYaml: "policy: periodic-reminder\nmessage: ping\ninterval_seconds: 60\n",
      targetSession: "fallback@rig",
      intervalSeconds: 60,
      registeredBySession: "ops@kernel",
    });
    await engine.evaluate(job);
    expect(deliveryCalls).toEqual([{ targetSession: "fallback@rig", message: "ping" }]);
  });

  it.each([
    {
      syntax: "folded block scalar",
      specYaml: "message: >-\n  Refresh the execution dashboard\n  and report only meaningful changes.\n",
      expected: "Refresh the execution dashboard and report only meaningful changes.",
    },
    {
      syntax: "literal block scalar",
      specYaml: "message: |\n  First line.\n  Second line.\n",
      expected: "First line.\nSecond line.\n",
    },
    {
      syntax: "quoted scalar",
      specYaml: 'message: "Wake: inspect the queue"\n',
      expected: "Wake: inspect the queue",
    },
    {
      syntax: "plain scalar",
      specYaml: "message: Inspect the queue\n",
      expected: "Inspect the queue",
    },
  ])("parses $syntax as its semantic reminder body", ({ specYaml, expected }) => {
    expect(parseWatchdogSpec(specYaml).message).toBe(expected);
  });

  it("hands watchdog provenance to the delivery adapter without changing the authored payload", async () => {
    let source: { jobId: string; policy: string; occurrenceId?: string } | undefined;
    const engine = makeEngine({
      deliver: (request, deliverySource) => {
        deliveryCalls.push(request);
        source = deliverySource;
        return Promise.resolve({ status: "ok" });
      },
    });
    const job = jobsRepo.register({
      policy: "periodic-reminder",
      specYaml: "policy: periodic-reminder\ntarget:\n  session: alice@rig\nmessage: Inspect the queue\n",
      targetSession: "alice@rig",
      intervalSeconds: 60,
      registeredBySession: "ops@kernel",
    });

    await engine.evaluate(job);

    expect(source).toEqual({
      jobId: job.jobId,
      policy: "periodic-reminder",
      occurrenceId: createHash("sha256").update(JSON.stringify([job.jobId, null, job.lastFireAt])).digest("hex"),
    });
    expect(deliveryCalls).toEqual([{ targetSession: "alice@rig", message: "Inspect the queue" }]);
    expect(formatWatchdogDeliveryMessage(must(source), must(deliveryCalls[0]).message)).toBe(
      `[OpenRig watchdog scheduler · policy: periodic-reminder · job: ${job.jobId}]\nInspect the queue`,
    );
    expect(log.listForJob(job.jobId)[0]?.deliveryMessage).toBe("Inspect the queue");
  });

  it("keeps the established occurrence identity for a legacy SQLite fire timestamp", async () => {
    let occurrenceId: string | undefined;
    const engine = makeEngine({ deliver: (_request, source) => { occurrenceId = source.occurrenceId; return Promise.resolve({ status: "ok" }); } });
    const job = jobsRepo.register({ policy: "periodic-reminder", specYaml: "message: inspect", targetSession: "alice@rig", intervalSeconds: 60, registeredBySession: "ops@kernel" });
    const stored = "2020-01-01 00:00:00";
    db.prepare("UPDATE watchdog_jobs SET last_fire_at = ? WHERE job_id = ?").run(stored, job.jobId);
    await engine.evaluate(jobsRepo.getByIdOrThrow(job.jobId));
    expect(occurrenceId).toBe(createHash("sha256").update(JSON.stringify([job.jobId, null, stored])).digest("hex"));
  });

  // R1 fix (guard blocker 1): port the POC active-wake regression.
  // POC source: tests/watchdog-active-wake-interval.test.sh
  it.each(["not-a-time", "1970-01-01 00:00:30"])("active-wake throttle preserves first actionable spelling %s", async (storedActionable) => {
    const tmp = mkdtempSync(join(tmpdir(), "wd-actwake-"));  // workspaces-42t: mkdtemp, not a guessable name
    mkdirSync(tmp, { recursive: true });
    try {
      const job = jobsRepo.register({
        policy: "artifact-pool-ready",
        specYaml:
          `policy: artifact-pool-ready\ntarget:\n  session: loop-head@example\ninterval_seconds: 30\nscan_interval_seconds: 30\nactive_wake_interval_seconds: 600\ncontext:\n  pools:\n    - path: ${tmp}\n      include_statuses: [ready]\n`,
        targetSession: "loop-head@example",
        intervalSeconds: 30,
        scanIntervalSeconds: 30,
        activeWakeIntervalSeconds: 600,
        registeredBySession: "ops@kernel",
      });

      // Tick 1: empty pool → quiet skip(no_actionable_artifacts), actionable=false.
      let nowMs = 0;
      let engine = makeEngine({ now: () => new Date(nowMs) });
      let r = await engine.evaluate(jobsRepo.getByIdOrThrow(job.jobId));
      expect(r.outcome).toEqual({ action: "skip", reason: "no_actionable_artifacts" });
      expect(deliveryCalls.length).toBe(0);

      // Make pool actionable.
      writeFileSync(join(tmp, "ready.md"), "---\nstatus: ready\n---\n");

      // Tick 2: newly actionable → fires (no throttle on transition).
      nowMs = 30_000;
      engine = makeEngine({ now: () => new Date(nowMs) });
      r = await engine.evaluate(jobsRepo.getByIdOrThrow(job.jobId));
      expect(r.outcome.action).toBe("send");
      expect(deliveryCalls.length).toBe(1);
      const afterFire = jobsRepo.getByIdOrThrow(job.jobId);
      expect(afterFire.actionable).toBe(true);
      expect(afterFire.lastFireAt).toBe("1970-01-01T00:00:30.000Z");
      db.prepare("UPDATE watchdog_jobs SET last_actionable_at = ? WHERE job_id = ?").run(storedActionable, job.jobId);

      // Tick 3 at +30s after fire (60s mark): pool still actionable but
      // wake window (600s) not elapsed → quiet skip(active_wake_not_due).
      nowMs = 60_000;
      engine = makeEngine({ now: () => new Date(nowMs) });
      r = await engine.evaluate(jobsRepo.getByIdOrThrow(job.jobId));
      expect(r.outcome).toEqual({ action: "skip", reason: "active_wake_not_due" });
      expect(deliveryCalls.length).toBe(1);
      // last_fire_at preserved.
      expect(jobsRepo.getByIdOrThrow(job.jobId).lastFireAt).toBe("1970-01-01T00:00:30.000Z");
      // actionable still true.
      expect(jobsRepo.getByIdOrThrow(job.jobId).actionable).toBe(true);
      expect(jobsRepo.getByIdOrThrow(job.jobId).lastActionableAtText).toBe(storedActionable);

      // Tick 4 at 630_000ms (>= last_fire + 600_000ms): wake window
      // elapsed → fires again.
      nowMs = 630_000;
      engine = makeEngine({ now: () => new Date(nowMs) });
      r = await engine.evaluate(jobsRepo.getByIdOrThrow(job.jobId));
      expect(r.outcome.action).toBe("send");
      expect(deliveryCalls.length).toBe(2);
      const after2ndFire = jobsRepo.getByIdOrThrow(job.jobId);
      expect(after2ndFire.lastFireAt).toBe("1970-01-01T00:10:30.000Z");
      expect(after2ndFire.lastActionableAtText).toBe(storedActionable);

      // Tick 5: pool empties → quiet skip resets actionable.
      rmSync(join(tmp, "ready.md"));
      nowMs = 660_000;
      engine = makeEngine({ now: () => new Date(nowMs) });
      r = await engine.evaluate(jobsRepo.getByIdOrThrow(job.jobId));
      expect(r.outcome).toEqual({ action: "skip", reason: "no_actionable_artifacts" });
      expect(jobsRepo.getByIdOrThrow(job.jobId).actionable).toBe(false);

      // Tick 6: pool actionable again → fires immediately (newly actionable).
      writeFileSync(join(tmp, "ready.md"), "---\nstatus: ready\n---\n");
      nowMs = 690_000;
      engine = makeEngine({ now: () => new Date(nowMs) });
      r = await engine.evaluate(jobsRepo.getByIdOrThrow(job.jobId));
      expect(r.outcome.action).toBe("send");
      expect(deliveryCalls.length).toBe(3);

      // History reflects only the 3 meaningful events.
      expect(log.countForJob(job.jobId)).toBe(3);
      const entries = log.listForJob(job.jobId);
      // All sent (no quiet skip rows).
      for (const e of entries) expect(e.outcome).toBe("sent");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("active-wake throttle does NOT apply when active_wake_interval_seconds is null (every fire goes through)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "wd-actwake-null-"));  // workspaces-42t: mkdtemp, not a guessable name
    mkdirSync(tmp, { recursive: true });
    writeFileSync(join(tmp, "ready.md"), "---\nstatus: ready\n---\n");
    try {
      const job = jobsRepo.register({
        policy: "artifact-pool-ready",
        specYaml:
          `policy: artifact-pool-ready\ntarget:\n  session: x@rig\ninterval_seconds: 30\ncontext:\n  pools:\n    - path: ${tmp}\n      include_statuses: [ready]\n`,
        targetSession: "x@rig",
        intervalSeconds: 30,
        registeredBySession: "ops@kernel",
      });
      let nowMs = 0;
      let engine = makeEngine({ now: () => new Date(nowMs) });
      await engine.evaluate(jobsRepo.getByIdOrThrow(job.jobId));
      expect(deliveryCalls.length).toBe(1);
      nowMs = 1000;
      engine = makeEngine({ now: () => new Date(nowMs) });
      await engine.evaluate(jobsRepo.getByIdOrThrow(job.jobId));
      // Without wake throttle, every send fires.
      expect(deliveryCalls.length).toBe(2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ── GHOST-STAGE (i-c): fire-time TARGET-generation gate ──
// A generation-bound wake (opt-in target_generation_uuid) must NOT fire at a target that has since
// been handed over to a DIFFERENT live generation. Role-bound (NULL) jobs fire UNCHANGED; UNKNOWN live
// generation fails OPEN (delivers — "unknown never skips", note-2 inversion); a MISMATCH skips LOUD.
describe("WatchdogPolicyEngine — fire-time target-generation gate (i-c)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let jobsRepo: WatchdogJobsRepository;
  let log: WatchdogHistoryLog;
  let deliveryCalls: { targetSession: string; message: string }[];
  let liveGenBySession: Map<string, string | null>;

  function makeEngine(): WatchdogPolicyEngine {
    return new WatchdogPolicyEngine({ clock: clockFrom(() => new Date()), policySources: nodePolicySources,
      jobsRepo,
      historyLog: log,
      evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo, historyLog: log, eventBus: bus }),
      deliver: (req) => { deliveryCalls.push(req); return Promise.resolve({ status: "ok" }); },
      resolveTargetGeneration: (s) => liveGenBySession.get(s) ?? null,
    });
  }

  beforeEach(() => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, watchdogJobsSchema, watchdogHistorySchema, occupantGenerationStampsSchema, watchdogTargetGenerationSchema]);
    bus = new EventBus(new SqliteRigEventLog(db));
    jobsRepo = new WatchdogJobsRepository(db, systemClock);
    log = new WatchdogHistoryLog(db);
    deliveryCalls = [];
    liveGenBySession = new Map();
  });
  afterEach(() => db.close());

  const armReminder = (targetGenerationUuid?: string | null) => jobsRepo.register({
    policy: "periodic-reminder",
    specYaml: "policy: periodic-reminder\ntarget:\n  session: alice@rig\ninterval_seconds: 60\nmessage: ping\n",
    targetSession: "alice@rig",
    intervalSeconds: 60,
    registeredBySession: "ops@kernel",
    targetGenerationUuid,
  });

  it("ROLE-bound (NULL target gen) fires unchanged regardless of the live generation", async () => {
    liveGenBySession.set("alice@rig", "gen-anything");
    await makeEngine().evaluate(armReminder(null));
    expect(deliveryCalls).toEqual([{ targetSession: "alice@rig", message: "ping" }]);
  });

  it("generation-bound + live generation MATCHES → delivers (still the intended target)", async () => {
    liveGenBySession.set("alice@rig", "gen-A");
    await makeEngine().evaluate(armReminder("gen-A"));
    expect(deliveryCalls.length).toBe(1);
  });

  it("generation-bound + live generation MISMATCH → SKIP-LOUD, no delivery, audit names both gens", async () => {
    liveGenBySession.set("alice@rig", "gen-B"); // target handed over since arm (armed for gen-A)
    const job = armReminder("gen-A");
    const result = await makeEngine().evaluate(job);
    expect(deliveryCalls).toEqual([]); // NEVER fired at the successor
    expect(result.outcome.action).toBe("skip");
    if (result.outcome.action === "skip") expect(result.outcome.reason).toBe("target_generation_mismatch");
    const hist = log.listForJob(job.jobId);
    expect(hist[0]?.outcome).toBe("skipped");
    expect(hist[0]?.skipReason).toBe("target_generation_mismatch");
    // structured audit names BOTH generations (armed-for vs live).
    expect(hist[0]?.evaluationNotes).toMatchObject({ armedForGeneration: "gen-A", liveGeneration: "gen-B" });
  });

  it("generation-bound + live generation UNKNOWN (null tenure) → DELIVERS (fail-open, unknown never skips)", async () => {
    // no entry for alice@rig → resolveTargetGeneration returns null
    await makeEngine().evaluate(armReminder("gen-A"));
    expect(deliveryCalls.length).toBe(1);
  });
});

// ─── OPR.0.5.6.24 F-14 — the two ruled shared-engine effects, pinned ──────────
describe("engine effects for the parked-owner consumer (OPR.0.5.6.24)", () => {
  function makeHarness(opts: { deliver?: DeliveryFn; policyResult: () => Promise<PolicyEvaluation> }) {
    const db = createDb();
    migrate(db, [coreSchema, eventsSchema, watchdogJobsSchema, watchdogHistorySchema]);
    const bus = new EventBus(new SqliteRigEventLog(db));
    const jobsRepo = new WatchdogJobsRepository(db, systemClock);
    const log = new WatchdogHistoryLog(db);
    const captured: PersistedEvent[] = [];
    bus.subscribe((e) => captured.push(e));
    const engine = new WatchdogPolicyEngine(stubOf<ConstructorParameters<typeof WatchdogPolicyEngine>[0]>({ clock: clockFrom(() => new Date()), policySources: nodePolicySources,
      jobsRepo,
      historyLog: log,
      evaluationUnitOfWork: new SqliteWatchdogEvaluationUnitOfWork(db, { jobsRepo, historyLog: log, eventBus: bus }),
      deliver: opts.deliver ?? (() => Promise.resolve({ status: "ok" as const })),
      additionalPolicies: [
        { name: "parked-owner-consumer", evaluate: () => opts.policyResult() },
      ],
    }));
    const job = jobsRepo.register({
      policy: "parked-owner-consumer",
      specYaml:
        "policy: parked-owner-consumer\ntarget:\n  session: parked-owner-consumer@test-rig\ninterval_seconds: 120\n",
      targetSession: "parked-owner-consumer@test-rig",
      intervalSeconds: 120,
      activeWakeIntervalSeconds: null,
      registeredBySession: "daemon@kernel",
    });
    return { db, engine, job, log, captured };
  }

  it("quiet pin: a no-parked-owner skip writes ZERO history rows and emits no watchdog.* event", async () => {
    const h = makeHarness({
      policyResult: () => Promise.resolve({ action: "skip", reason: "no-parked-owner", notes: { rig: "test-rig" } }),
    });
    await h.engine.evaluate(h.job);
    expect(h.log.countForJob(h.job.jobId)).toBe(0);
    expect(h.captured.filter((e) => e.type.startsWith("watchdog."))).toHaveLength(0);
    h.db.close();
  });

  it("delivery-reason pin: the delivery error string is persisted EXACTLY into the sent row's evaluationNotes.deliveryReason", async () => {
    const refusal = "Refused: 'dev-planner@test-rig' is at an interactive prompt (target_needs_input). No text was sent.";
    const h = makeHarness({
      deliver: () => Promise.resolve({ status: "failed" as const, error: refusal }),
      policyResult: () => Promise.resolve({
        action: "send",
        target: { session: "dev-planner@test-rig" },
        message: "wake",
        notes: { episodeSeat: "dev-planner@test-rig", idsHash: "abc", episodeKey: "k#1" },
      }),
    });
    await h.engine.evaluate(h.job);
    const entries = h.log.listForJob(h.job.jobId, 10);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.outcome).toBe("sent");
    expect(entries[0]?.deliveryStatus).toBe("failed");
    expect(entries[0]?.evaluationNotes?.["deliveryReason"]).toBe(refusal);
    // The policy's own notes survive the merge untouched.
    expect(entries[0]?.evaluationNotes?.["episodeKey"]).toBe("k#1");
    h.db.close();
  });
});
