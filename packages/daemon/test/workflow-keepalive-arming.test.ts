import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { noSeatBindingsDirectory } from "./helpers/outbox-ports.js";
// OPR.0.4.6.WF1 FR-3 (G2): keepalive auto-arm in-txn + disarm + the
// deadline-gated policy behavior.
//
//   - instantiate arms ONE per-instance workflow-keepalive job inside
//     the same transaction that creates the entry packet;
//   - handoff projections keep it armed idempotently (one job per
//     instance — arch-blessed — and heals pre-WF-1 instances);
//   - terminal exits disarm in-txn (no orphaned watchdog noise);
//   - a mid-txn failure rolls the arming back WITH everything else
//     (the arming rides the scribe, it is not a second writer);
//   - the auto-armed (deadline_gated) policy is QUIET while healthy
//     (FR-2 zero-noise AC) and sends the stuck re-nudge with evidence
//     once a frontier packet is overdue — steering a restored agent to
//     re-project. Operator-registered jobs keep POC always-send parity.

import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { outboxTargetNodeSchema } from "../src/db/migrations/135_outbox_target_node.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { watchdogJobsSchema } from "../src/db/migrations/031_watchdog_jobs.js";
import { workflowSpecsSchema } from "../src/db/migrations/033_workflow_specs.js";
import { workflowInstancesSchema } from "../src/db/migrations/034_workflow_instances.js";
import { workflowStepTrailsSchema } from "../src/db/migrations/035_workflow_step_trails.js";
import { workflowInstanceVersionSchema } from "../src/db/migrations/049_workflow_instance_version.js";
import { workflowSpecJsonSchema } from "../src/db/migrations/050_workflow_spec_json.js";
import { EventBus } from "../src/domain/event-bus.js";
import { instantOf } from "../src/domain/time-values.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";

import { SqliteWatchdogJobs as WatchdogJobsRepository } from "../src/adapters/sqlite-watchdog-jobs.js";
import { workflowLifecycleParallelSchema } from "../src/db/migrations/079_workflow_lifecycle_parallel.js";
import type { WorkflowRuntime } from "../src/domain/workflow/workflow-runtime.js";
import { composeWorkflowProjector, composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { SqliteWorkflowRigDirectory } from "../src/adapters/sqlite-workflow-rig-directory.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { UNAVAILABLE_WORKSPACE_REPOSITORY } from "../src/domain/workspace-repository.js";
import {
  findArmedKeepaliveJob,
  WORKFLOW_KEEPALIVE_AUTO_INTERVAL_SECONDS,
} from "../src/domain/workflow/workflow-keepalive-arming.js";
import { composeWorkflowKeepalivePolicy } from "../src/adapters/sqlite-policy-composition.js";
import { WORKFLOW_STEP_STUCK_THRESHOLD_SECONDS } from "../src/domain/workflow/workflow-deadline.js";
import type { PolicyJob } from "../src/domain/policies/types.js";
import { setOffCommands, rigWords, closesCleanly } from "./helpers/shell-argv.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { workflowStores } from "./helpers/workflow-stores.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteWorkflowInstances } from "../src/adapters/sqlite-workflow-instances.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { must } from "./helpers/must.js";

const SPEC = `workflow:
  id: fr3-arming
  version: 1
  entry:
    role: worker
  roles:
    worker:
      preferred_targets:
        - worker@rig
    next:
      preferred_targets:
        - next@rig
  steps:
    - id: work
      actor_role: worker
      allowed_exits:
        - handoff
        - waiting
        - done
        - failed
    - id: follow
      actor_role: next
      allowed_exits:
        - done
        - failed
`;

describe("FR-3: keepalive auto-arm in-txn + disarm", () => {
  let db: Database.Database;
  let queueRepo: ComposedQueueRepository;
  let watchdogRepo: WatchdogJobsRepository;
  let runtime: WorkflowRuntime;
  let tmp: string;
  let specPath: string;

  beforeEach(() => {
    db = createDb();
    migrate(db, [
      outboxEntriesSchema, outboxTargetNodeSchema,
      coreSchema,
      eventsSchema,
      queueItemsSchema,
      queueTransitionsSchema,
      watchdogJobsSchema,
      workflowSpecsSchema,
      workflowInstancesSchema,
      workflowStepTrailsSchema,
      workflowInstanceVersionSchema,
      workflowSpecJsonSchema,
    ]);
    const bus = new EventBus(new SqliteRigEventLog(db));
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
    queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    // P34: the W1 seam is fail-closed (MF2) — a nudge-intended terminal
    // close needs a SAME-DB intent store to make its wake durable.
    queueRepo.attachOutbox(new OutboxHandler(db), noSeatBindingsDirectory);
    watchdogRepo = new WatchdogJobsRepository(db, systemClock);
    runtime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()), ...workflowStores(db), hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES,
      exceptionDial: { hostDefault: () => null, humanFallbackSeat: "human@host" },
      db, inventory: inventoryOver(db), workflowSpecs: new SqliteWorkflowSpecs(db),
      eventBus: bus,
      queueRepo,
      watchdogJobsRepo: watchdogRepo,
    });
    tmp = mkdtempSync(join(tmpdir(), "wf-arming-"));
    specPath = join(tmp, "spec.yaml");
    writeFileSync(specPath, SPEC);
  });

  afterEach(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("refuses a watchdog port on a different connection where the runtime and the projector are composed (workspaces-pocg.9.52, workspaces-fs3h)", () => {
    const other = createDb();
    try {
      const foreign = new WatchdogJobsRepository(other, systemClock);
      const bus = new EventBus(new SqliteRigEventLog(db));
      expect(() => composeWorkflowRuntime({ clock: clockFrom(() => new Date()), ...workflowStores(db), hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES, db, inventory: inventoryOver(db), workflowSpecs: new SqliteWorkflowSpecs(db), eventBus: bus, queueRepo, watchdogJobsRepo: foreign }))
        .toThrow("WorkflowRuntime: watchdog jobs must use the same database connection as db");
      expect(() => composeWorkflowProjector(db, new SqliteWorkflowRigDirectory(db), new SqliteSessionNameLookup(db), inventoryOver(db), bus, queueRepo, runtime.instanceStore, runtime.trailLog, runtime.specCache, clockFrom(() => new Date()), UNAVAILABLE_WORKSPACE_REPOSITORY, foreign))
        .toThrow("WorkflowProjector: watchdog jobs must use the same database connection as db");
    } finally { other.close(); }
  });

  it("instantiate arms exactly ONE per-instance deadline-gated keepalive job (in the same txn as the entry packet)", async () => {
    const inst = await runtime.instantiate({
      specPath,
      rootObjective: "arming walk",
      createdBySession: "ops@rig",
    });
    const job = findArmedKeepaliveJob(watchdogRepo, inst.instance.instanceId);
    expect(job).not.toBeNull();
    expect(must(job).policy).toBe("workflow-keepalive");
    expect(must(job).state).toBe("active");
    expect(must(job).targetSession).toBe("worker@rig");
    expect(must(job).intervalSeconds).toBe(WORKFLOW_KEEPALIVE_AUTO_INTERVAL_SECONDS);
    expect(must(job).specYaml).toContain(`workflow_instance_id: ${inst.instance.instanceId}`);
    expect(must(job).specYaml).toContain("deadline_gated: true");
    expect(watchdogRepo.listActive()).toHaveLength(1);
  });

  it("handoff keeps ONE job per instance (idempotent ensure); terminal done disarms it in-txn", async () => {
    const inst = await runtime.instantiate({
      specPath,
      rootObjective: "one job walk",
      createdBySession: "ops@rig",
    });
    const projected = await runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: inst.entryQitemId,
      exit: "handoff",
      actorSession: "worker@rig",
    });
    // Still exactly one active job for the instance.
    expect(
      watchdogRepo
        .listActive()
        .filter((j) => j.specYaml.includes(inst.instance.instanceId)),
    ).toHaveLength(1);

    await runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: must(projected.nextQitemId),
      exit: "done",
      actorSession: "next@rig",
    });
    expect(findArmedKeepaliveJob(watchdogRepo, inst.instance.instanceId)).toBeNull();
    const all = watchdogRepo
      .listAll()
      .filter((j) => j.specYaml.includes(inst.instance.instanceId));
    expect(all).toHaveLength(1);
    expect(must(all[0]).state).toBe("terminal");
    expect(must(all[0]).terminalReason).toBe("workflow_completed");
  });

  it("failed exit disarms with workflow_failed; a handoff onto a pre-WF-1 instance (no job) heals by arming", async () => {
    const inst = await runtime.instantiate({
      specPath,
      rootObjective: "heal walk",
      createdBySession: "ops@rig",
    });
    // Simulate a pre-WF-1 instance: kill the auto-armed job out-of-band.
    const armed = must(findArmedKeepaliveJob(watchdogRepo, inst.instance.instanceId));
    watchdogRepo.markTerminal(armed.jobId, "simulated_pre_wf1_state");
    expect(findArmedKeepaliveJob(watchdogRepo, inst.instance.instanceId)).toBeNull();

    const projected = await runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: inst.entryQitemId,
      exit: "handoff",
      actorSession: "worker@rig",
    });
    // Healed: a fresh active job exists again.
    const healed = findArmedKeepaliveJob(watchdogRepo, inst.instance.instanceId);
    expect(healed).not.toBeNull();
    expect(must(healed).targetSession).toBe("next@rig");

    await runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: must(projected.nextQitemId),
      exit: "failed",
      actorSession: "next@rig",
    });
    expect(findArmedKeepaliveJob(watchdogRepo, inst.instance.instanceId)).toBeNull();
    const terminalJob = must(watchdogRepo
      .listAll()
      .find((j) => j.jobId === must(healed).jobId));
    expect(terminalJob.terminalReason).toBe("workflow_failed");
  });

  it("waiting keeps the deadline-gated keepalive armed (authored re-presentation is a separate one-shot timer)", async () => {
    const inst = await runtime.instantiate({
      specPath,
      rootObjective: "waiting walk",
      createdBySession: "ops@rig",
    });
    await runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: inst.entryQitemId,
      exit: "waiting",
      actorSession: "worker@rig",
      blockedOn: "external-gate-x",
    });
    expect(findArmedKeepaliveJob(watchdogRepo, inst.instance.instanceId)).not.toBeNull();
  });

  it("BR-2/atomicity: a mid-txn failure rolls the arming back WITH the rest — arming rides the scribe, it is not a second writer", async () => {
    const inst = await runtime.instantiate({
      specPath,
      rootObjective: "rollback walk",
      createdBySession: "ops@rig",
    });
    // Make this look like a pre-WF-1 instance so the handoff would arm.
    const armed = must(findArmedKeepaliveJob(watchdogRepo, inst.instance.instanceId));
    watchdogRepo.markTerminal(armed.jobId, "simulated_pre_wf1_state");

    vi.spyOn(runtime.trailLog, "record").mockImplementation(() => {
      throw new Error("injected-mid-txn-failure");
    });
    await expect(
      runtime.project({
        instanceId: inst.instance.instanceId,
        currentPacketId: inst.entryQitemId,
        exit: "handoff",
        actorSession: "worker@rig",
      }),
    ).rejects.toThrow("injected-mid-txn-failure");

    // The heal-arm rolled back with everything else.
    expect(findArmedKeepaliveJob(watchdogRepo, inst.instance.instanceId)).toBeNull();
  });
});

describe("FR-3/FR-2: the deadline-gated keepalive policy behavior", () => {
  let db: Database.Database;
  let queueRepo: ComposedQueueRepository;
  let watchdogRepo: WatchdogJobsRepository;
  let runtime: WorkflowRuntime;
  let tmp: string;
  let specPath: string;

  beforeEach(() => {
    db = createDb();
    migrate(db, [
      outboxEntriesSchema, outboxTargetNodeSchema,
      coreSchema,
      eventsSchema,
      queueItemsSchema,
      queueTransitionsSchema,
      watchdogJobsSchema,
      workflowSpecsSchema,
      workflowInstancesSchema,
      workflowStepTrailsSchema,
      workflowInstanceVersionSchema,
      workflowSpecJsonSchema,
    ]);
    const bus = new EventBus(new SqliteRigEventLog(db));
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
    queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    // P34: the W1 seam is fail-closed (MF2) — a nudge-intended terminal
    // close needs a SAME-DB intent store to make its wake durable.
    queueRepo.attachOutbox(new OutboxHandler(db), noSeatBindingsDirectory);
    watchdogRepo = new WatchdogJobsRepository(db, systemClock);
    runtime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()), ...workflowStores(db), hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES,
      exceptionDial: { hostDefault: () => null, humanFallbackSeat: "human@host" },
      db, inventory: inventoryOver(db), workflowSpecs: new SqliteWorkflowSpecs(db),
      eventBus: bus,
      queueRepo,
      watchdogJobsRepo: watchdogRepo,
    });
    tmp = mkdtempSync(join(tmpdir(), "wf-gated-"));
    specPath = join(tmp, "spec.yaml");
    writeFileSync(specPath, SPEC);
  });

  afterEach(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  function jobFor(instanceId: string, deadlineGated: boolean): PolicyJob {
    return {
      jobId: "job-test",
      policy: "workflow-keepalive",
      target: { session: "fallback@rig" },
      intervalSeconds: 900,
      activeWakeIntervalSeconds: null,
      scanIntervalSeconds: null,
      context: {
        workflow_instance_id: instanceId,
        ...(deadlineGated ? { deadline_gated: true } : {}),
      },
      lastEvaluationAt: null,
      lastFireAt: null, lastEvaluationMatchesLastFire: true,
      registeredBySession: "ops@rig",
      registeredAt: instantOf(new Date()),
      watchedFilePath: null,
      thresholdBytes: null,
      requiresJobId: null,
      lastFiredGeneration: null,
      occupantGeneration: null,
      currentGenerationTranscriptPending: false,
      requiredReceiptSatisfied: false,
      requiredReceiptDeferred: false,
    };
  }

  it("sends an overdue workflow when the supplied clock passes the stored deadline", async () => {
    const inst = await runtime.instantiate({ specPath, rootObjective: "clocked walk", createdBySession: "ops@rig" });
    db.prepare(`UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?`).run("2040-01-01T00:00:00.000Z", inst.entryQitemId);
    const policy = composeWorkflowKeepalivePolicy({ db, queueItems: new SqliteQueueItems(db), watchdogJobs: new WatchdogJobsRepository(db, systemClock), workflowInstances: new SqliteWorkflowInstances(db), clock: { now: () => instantOf(new Date("2040-01-01T05:00:00.000Z")) } });
    expect((await policy.evaluate(jobFor(inst.instance.instanceId, true))).action).toBe("send");
  });

  it("deadline-gated + healthy → QUIET skip (workflow_healthy_deadline_gated) — zero noise on the happy path", async () => {
    const inst = await runtime.instantiate({
      specPath,
      rootObjective: "quiet walk",
      createdBySession: "ops@rig",
    });
    const policy = composeWorkflowKeepalivePolicy({ clock: systemClock, db, queueItems: new SqliteQueueItems(db), watchdogJobs: new WatchdogJobsRepository(db, systemClock), workflowInstances: new SqliteWorkflowInstances(db) });
    const evaluation = await policy.evaluate(jobFor(inst.instance.instanceId, true));
    expect(evaluation.action).toBe("skip");
    if (evaluation.action !== "skip") throw new Error("expected skip");
    expect(evaluation.reason).toBe("workflow_healthy_deadline_gated");
  });

  it("deadline-gated + overdue-unclaimed → SEND to the packet owner with stuck evidence + re-project steering", async () => {
    const inst = await runtime.instantiate({
      specPath,
      rootObjective: "stuck walk",
      createdBySession: "ops@rig",
    });
    // Age the entry packet past the never-claimed threshold.
    const past = new Date(
      Date.now() - (WORKFLOW_STEP_STUCK_THRESHOLD_SECONDS + 60) * 1000,
    ).toISOString();
    db.prepare(`UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?`).run(
      past,
      inst.entryQitemId,
    );

    const policy = composeWorkflowKeepalivePolicy({ clock: systemClock, db, queueItems: new SqliteQueueItems(db), watchdogJobs: new WatchdogJobsRepository(db, systemClock), workflowInstances: new SqliteWorkflowInstances(db) });
    const evaluation = await policy.evaluate(jobFor(inst.instance.instanceId, true));
    expect(evaluation.action).toBe("send");
    if (evaluation.action !== "send") throw new Error("unreachable");
    expect(evaluation.target.session).toBe("worker@rig");
    expect(evaluation.message).toContain("Workflow deadline:");
    expect(evaluation.message).toContain(inst.entryQitemId);
    expect(evaluation.message).toContain("--full");
    expect(evaluation.message).toContain("Packet age does not establish idle");
    // OF-288: both inspect commands are set off; the full stops after them are the sentence's.
    expect(setOffCommands(evaluation.message).map(rigWords)).toEqual([
      ["workflow", "show", inst.instance.instanceId], ["queue", "show", inst.entryQitemId, "--full"],
    ]);
    for (const command of setOffCommands(evaluation.message)) expect(closesCleanly(evaluation.message, command)).toBe(true);
    expect(evaluation.notes).toMatchObject({ deadline: { state: "overdue-unclaimed", packetId: inst.entryQitemId } });
  });

  it("U9c-1: a per-packet job takes the step from the packet's frontier binding, and reads no step (null) when the binding row is gone", async () => {
    const inst = await runtime.instantiate({ specPath, rootObjective: "packet step", createdBySession: "ops@rig" });
    const past = new Date(Date.now() - (WORKFLOW_STEP_STUCK_THRESHOLD_SECONDS + 60) * 1000).toISOString();
    db.prepare(`UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?`).run(past, inst.entryQitemId);
    const job = (): PolicyJob => ({ ...jobFor(inst.instance.instanceId, true), context: { workflow_instance_id: inst.instance.instanceId, workflow_packet_id: inst.entryQitemId, deadline_gated: true } });
    // This harness migrates no lifecycle tables; add them, then bind the entry packet to a step by hand.
    migrate(db, [workflowLifecycleParallelSchema]);
    db.prepare("INSERT INTO workflow_frontier_bindings (instance_id, packet_id, step_id, created_at) VALUES (?, ?, 'bound-step', ?)").run(inst.instance.instanceId, inst.entryQitemId, new Date().toISOString());
    const bound = { step_id: "bound-step" };
    // The adapter probes its tables once, so it is built after the migration.
    const policy = composeWorkflowKeepalivePolicy({ clock: systemClock, db, queueItems: new SqliteQueueItems(db), watchdogJobs: new WatchdogJobsRepository(db, systemClock), workflowInstances: new SqliteWorkflowInstances(db) });
    const stepOf = async (): Promise<unknown> => {
      const evaluation = await policy.evaluate(job());
      if (evaluation.action !== "send") throw new Error("expected a send, got " + evaluation.action);
      const deadline = evaluation.notes?.["deadline"];
      if (typeof deadline !== "object" || deadline === null || !("stepId" in deadline)) throw new Error("Missing deadline step");
      return deadline.stepId;
    };
    expect(await stepOf()).toBe(bound.step_id);
    db.prepare("DELETE FROM workflow_frontier_bindings WHERE instance_id = ? AND packet_id = ?").run(inst.instance.instanceId, inst.entryQitemId);
    expect(await stepOf()).toBeNull();
  });

  it("NON-gated (operator-registered) + healthy → shipped always-send POC parity unchanged", async () => {
    const inst = await runtime.instantiate({
      specPath,
      rootObjective: "parity walk",
      createdBySession: "ops@rig",
    });
    const policy = composeWorkflowKeepalivePolicy({ clock: systemClock, db, queueItems: new SqliteQueueItems(db), watchdogJobs: new WatchdogJobsRepository(db, systemClock), workflowInstances: new SqliteWorkflowInstances(db) });
    const evaluation = await policy.evaluate(jobFor(inst.instance.instanceId, false));
    expect(evaluation.action).toBe("send");
    if (evaluation.action !== "send") throw new Error("unreachable");
    expect(evaluation.message).toContain("Workflow keepalive:");
    expect(evaluation.message).not.toContain("Workflow STUCK");
  });
});
