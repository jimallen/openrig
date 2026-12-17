import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
// OPR.0.4.6.WF5 FR-2 class (b): detection-time stuck/overdue exception
// items — sweep-created, occurrence-deduped across re-detections and
// across BOTH detection paths (sweep + keepalive), never-lost when the
// spec is uncached, and missed-item re-creation (the crash-surviving
// guarantee's honest twin: one OPEN item per occurrence at all times).

import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";

import { SqliteWatchdogJobs as WatchdogJobsRepository } from "../src/adapters/sqlite-watchdog-jobs.js";
import { composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { runWorkflowBootSweep } from "../src/domain/workflow/workflow-boot-sweep.js";
import { composeEnsureStuckExceptionItem } from "../src/adapters/sqlite-workflow-exception-composition.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { composeWorkflowKeepalivePolicy } from "../src/adapters/sqlite-policy-composition.js";
import { WORKFLOW_STEP_STUCK_THRESHOLD_SECONDS } from "../src/domain/workflow/workflow-deadline.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { workflowStores } from "./helpers/workflow-stores.js";
import { SqliteWorkflowInstances } from "../src/adapters/sqlite-workflow-instances.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { must } from "./helpers/must.js";

const SPEC = `workflow:
  id: wf5-stuck-pipeline
  version: 1
  objective: WF-5 class-b fixture
  entry:
    role: producer
  roles:
    producer:
      preferred_targets:
        - producer@rig
    orch:
      preferred_targets:
        - orch-lead@rig
  steps:
    - id: produce
      actor_role: producer
      allowed_exits:
        - done
        - waiting
  exception_routing:
    orchestrator_role: orch
`;


function exceptionRows(db: Database.Database): Record<string, unknown>[] {
  return db
    .prepare(
      `SELECT * FROM queue_items WHERE tags LIKE '%exception:stuck_overdue%' ORDER BY ts_created`,
    )
    .all() as Record<string, unknown>[];
}

describe("WF-5 FR-2 class (b): detection-time stuck exception items", () => {
  let db: Database.Database;
  let tmp: string;

  const build = async (spec = SPEC) => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    const bus = new EventBus(new SqliteRigEventLog(db));
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
    const queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    queueRepo.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
    const runtime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()), ...workflowStores(db), hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES, db, inventory: inventoryOver(db), workflowSpecs: new SqliteWorkflowSpecs(db), eventBus: bus, queueRepo });
    const watchdogJobsRepo = new WatchdogJobsRepository(db, systemClock);
    const ensurer = composeEnsureStuckExceptionItem({
      db,
      workflowInstances: new SqliteWorkflowInstances(db),
      queueRepo,
      resolveRoute: (n, v, c) => runtime.resolveExceptionRouteFor(n, v, c),
      humanFallbackSeat: "human@host",
    });
    tmp = mkdtempSync(join(tmpdir(), "wf5-stuck-"));
    const specPath = join(tmp, "spec.yaml");
    writeFileSync(specPath, spec);
    const inst = await runtime.instantiate({
      specPath,
      rootObjective: "stuck walk",
      createdBySession: "ops@rig",
    });
    const packetId = must(inst.instance.currentFrontier[0]);
    // Backdate the never-claimed packet past the single-home threshold.
    const past = new Date(
      Date.now() - (WORKFLOW_STEP_STUCK_THRESHOLD_SECONDS + 3600) * 1000,
    ).toISOString();
    db.prepare(`UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?`).run(past, packetId);
    return { queueRepo, runtime, watchdogJobsRepo, ensurer, inst, packetId };
  };

  const sweep = (f: Awaited<ReturnType<typeof build>>) =>
    runWorkflowBootSweep({ clock: clockFrom(() => new Date()),
      instanceStore: f.runtime.instanceStore,
      queueRepo: f.queueRepo,
      watchdogJobsRepo: f.watchdogJobsRepo,
      ensureStuckExceptionItem: f.ensurer,
      reconcileStuckExceptions: () => f.runtime.reconcileStuckExceptions(),
    });

  afterEach(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("uses the injected historical lookup for dedupe and propagates its failure", async () => {
    const f = await build();
    const read = vi.spyOn(f.queueRepo.itemReads, "historicalStuckExceptionOf").mockReturnValue({ qitemId: mintQitemId("historical"), destinationSession: "old@rig" });
    const input = { workflowName: "wf5-stuck-pipeline", workflowVersion: "1", createdBySession: "ops@rig", verdict: { state: "overdue-unclaimed" as const, evidence: { instanceId: f.inst.instance.instanceId, stepId: "produce", packetId: f.packetId, ownerSession: "producer@rig", packetState: "pending", anchor: "created_at" as const, anchorAt: "2000-01-01T00:00:00Z", overdueBySeconds: 1, ageSeconds: 1, claimedAt: null } } };
    await expect(f.ensurer(input)).resolves.toEqual({ outcome: "deduped", qitemId: "historical" });
    expect(read).toHaveBeenCalledOnce();
    read.mockImplementation(() => { throw new Error("historical Queue read failed"); });
    await expect(f.ensurer(input)).rejects.toThrow("historical Queue read failed");
  });

  it("the sweep creates ONE item for an overdue instance, routed per the dial with the ordinary tier and the occurrence tag", async () => {
    const f = await build();
    const result = await sweep(f);
    expect(result.stuckSurfaced).toBe(1);
    expect(result.exceptionItemsCreated).toBe(1);

    const rows = exceptionRows(db);
    expect(rows).toHaveLength(1);
    const item = must(rows[0]);
    expect(item["destination_session"]).toBe("orch-lead@rig");
    expect(item["tier"]).not.toBe("human-gate");
    const tags = String(item["tags"]);
    expect(tags).toContain(`occurrence:${f.packetId}`);
    expect(tags).toContain("step:produce");
    expect(String(item["evidence_ref"])).toContain("rig workflow trace");
    expect(String(item["body"])).toContain("packet age alone does not establish idle");
  });

  it("re-detection DEDUPES: a second sweep updates/re-nudges the ONE item, never a duplicate", async () => {
    const f = await build();
    await sweep(f);
    const second = await sweep(f);
    expect(second.stuckSurfaced).toBe(1);
    expect(second.exceptionItemsCreated).toBe(0);
    expect(exceptionRows(db)).toHaveLength(1);
  });

  it("BOTH detection paths share the occurrence: keepalive evaluation after a sweep dedupes into the same single item", async () => {
    const f = await build();
    await sweep(f);
    const policy = composeWorkflowKeepalivePolicy({ clock: systemClock, db, queueItems: new SqliteQueueItems(db), watchdogJobs: new WatchdogJobsRepository(db, systemClock), workflowInstances: new SqliteWorkflowInstances(db), ensureStuckExceptionItem: f.ensurer });
    const evaluation = await policy.evaluate(stubOf<Parameters<typeof policy.evaluate>[0]>({
      jobId: "job-1",
      policy: "workflow-keepalive",
      target: { session: "producer@rig" },
      context: { workflow_instance_id: f.inst.instance.instanceId, deadline_gated: true },
    }));
    expect(evaluation.action).toBe("skip");
    expect(exceptionRows(db)).toHaveLength(1);
  });

  it("keepalive alone (no prior sweep) creates the item at its detection tick", async () => {
    const f = await build();
    const policy = composeWorkflowKeepalivePolicy({ clock: systemClock, db, queueItems: new SqliteQueueItems(db), watchdogJobs: new WatchdogJobsRepository(db, systemClock), workflowInstances: new SqliteWorkflowInstances(db), ensureStuckExceptionItem: f.ensurer });
    await policy.evaluate(stubOf<Parameters<typeof policy.evaluate>[0]>({
      jobId: "job-1",
      policy: "workflow-keepalive",
      target: { session: "producer@rig" },
      context: { workflow_instance_id: f.inst.instance.instanceId, deadline_gated: true },
    }));
    expect(exceptionRows(db)).toHaveLength(1);
  });

  it("NEVER-LOST: an uncached spec (resolveRoute null) still routes — human@host with the human-gate tier", async () => {
    const f = await build();
    const blindEnsurer = composeEnsureStuckExceptionItem({
      db,
      workflowInstances: new SqliteWorkflowInstances(db),
      queueRepo: f.queueRepo,
      resolveRoute: () => null,
      humanFallbackSeat: "human@host",
    });
    await runWorkflowBootSweep({ clock: clockFrom(() => new Date()),
      instanceStore: f.runtime.instanceStore,
      queueRepo: f.queueRepo,
      watchdogJobsRepo: f.watchdogJobsRepo,
      ensureStuckExceptionItem: blindEnsurer,
    });
    const rows = exceptionRows(db);
    expect(rows).toHaveLength(1);
    expect(must(rows[0])["destination_session"]).toBe("human@host");
    expect(must(rows[0])["tier"]).toBe("human-gate");
  });

  it("a closed diagnostic is honored until a new underlying episode, without re-creating the same action", async () => {
    const f = await build();
    await sweep(f);
    const first = must(exceptionRows(db)[0]);
    // Simulate the missed-item state: closed out-of-band while the
    // instance is still stuck on the SAME packet.
    db.prepare(`UPDATE queue_items SET state = 'done' WHERE qitem_id = ?`).run(first["qitem_id"]);
    const again = await sweep(f);
    expect(again.exceptionItemsCreated).toBe(0);
    const rows = exceptionRows(db);
    expect(rows).toHaveLength(1);
    const open = rows.filter((r) => r["state"] !== "done");
    expect(open).toHaveLength(0);
  });

  it("healthy instances create NOTHING (the zero-noise negative)", async () => {
    const f = await build();
    // Restore the packet to fresh (un-backdate).
    db.prepare(`UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?`).run(
      new Date().toISOString(),
      f.packetId,
    );
    const result = await sweep(f);
    expect(result.stuckSurfaced).toBe(0);
    expect(result.exceptionItemsCreated).toBe(0);
    expect(exceptionRows(db)).toHaveLength(0);
  });
  it("normal waiting closes only its overdue occurrence; a later overdue episode remains visible", async () => {
    const f = await build();
    await sweep(f);
    const first = String(must(exceptionRows(db)[0])["qitem_id"]);
    await f.runtime.project({ instanceId: f.inst.instance.instanceId, currentPacketId: f.packetId,
      actorSession: "producer@rig", exit: "waiting", blockedOn: "authored-external-condition" });
    expect(f.queueRepo.getById(mintQitemId(first))?.state).toBe("done");
    expect(f.queueRepo.getById(mintQitemId(first))?.closureReason).toBe("no-follow-on");
    expect(db.prepare("SELECT count(*) n FROM queue_transitions WHERE qitem_id = ?").get(first)).toMatchObject({ n: 2 });
    expect(f.runtime.reconcileStuckExceptions()).toBe(0);
    f.queueRepo.update({ qitemId: f.packetId, actorSession: "producer@rig", state: "pending", transitionNote: "condition cleared" });
    await sweep(f);
    await sweep(f);
    const rows = exceptionRows(db);
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r["state"] === "pending")).toHaveLength(1);
    await f.runtime.project({ instanceId: f.inst.instance.instanceId, currentPacketId: f.packetId,
      actorSession: "producer@rig", exit: "done" });
    expect(exceptionRows(db).every((r) => r["state"] === "done")).toBe(true);
  });

  it.each([false, true])("BDAH no-ms: a fresh live packet clears its old stuck exception (noMs=%s)", async (noMs) => {
    const f = await build();
    await sweep(f);
    expect(exceptionRows(db).filter((r) => r["state"] === "pending")).toHaveLength(1);
    const now = new Date().toISOString();
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(noMs ? now.replace(/\.\d{3}Z$/, "Z") : now, f.packetId);
    expect(f.runtime.reconcileStuckExceptions()).toBe(1);
    expect(exceptionRows(db).filter((r) => r["state"] === "pending")).toHaveLength(0);
  });

  it("an exception whose packet anchor the time mint cannot read stays open: it is never certified healthy (workspaces-8vpk S15)", async () => {
    const f = await build();
    await sweep(f);
    expect(exceptionRows(db).filter((r) => r["state"] === "pending")).toHaveLength(1);
    // Date.parse reads a one-digit fraction; the mint does not, so its deadline cannot be judged.
    const past = new Date(Date.now() - (WORKFLOW_STEP_STUCK_THRESHOLD_SECONDS + 3600) * 1000).toISOString().replace(/\.\d{3}Z$/, ".0Z");
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(past, f.packetId);
    expect(f.runtime.reconcileStuckExceptions()).toBe(0);
    expect(exceptionRows(db).filter((r) => r["state"] === "pending")).toHaveLength(1);
  });

  it("keepalive reconciles healthy waits before its quiet early return", async () => {
    const f = await build();
    await sweep(f);
    // Model project committed before reconciliation (a crash window).
    f.queueRepo.update({ qitemId: f.packetId, actorSession: "producer@rig", state: "blocked",
      closureReason: "blocked_on", blockedOn: "authored-condition", transitionNote: "waiting" });
    const policy = composeWorkflowKeepalivePolicy({ clock: systemClock, db, queueItems: new SqliteQueueItems(db), watchdogJobs: new WatchdogJobsRepository(db, systemClock), workflowInstances: new SqliteWorkflowInstances(db), ensureStuckExceptionItem: f.ensurer,
      reconcileStuckExceptions: (id) => f.runtime.reconcileStuckExceptions(id) });
    const result = await policy.evaluate(stubOf<Parameters<typeof policy.evaluate>[0]>({ context: { workflow_instance_id: f.inst.instance.instanceId,
      deadline_gated: true } }));
    expect(result.action).toBe("skip");
    expect(must(exceptionRows(db)[0])["state"]).toBe("done");
  });

  it("boot reconciles completed instances even with no in-flight workflows", async () => {
    const f = await build();
    await sweep(f);
    // Durable state after terminal projection, before a crashed reconciler.
    db.prepare("UPDATE workflow_instances SET status = 'completed', current_frontier_json = '[]'").run();
    expect((await sweep(f)).instancesSwept).toBe(0);
    expect(must(exceptionRows(db)[0])["state"]).toBe("done");
  });

  it("one healthy packet cannot clear an overdue sibling or a foreign occurrence", async () => {
    const f = await build();
    const second = await f.queueRepo.create({ sourceSession: "ops@rig", destinationSession: "producer@rig",
      body: "parallel fixture", tags: ["workflow:wf5-stuck-pipeline", `instance:${f.inst.instance.instanceId}`] });
    db.prepare("UPDATE workflow_instances SET current_frontier_json = ? WHERE instance_id = ?")
      .run(JSON.stringify([f.packetId, second.qitemId]), f.inst.instance.instanceId);
    await sweep(f);
    const overdue = String(must(exceptionRows(db)[0])["qitem_id"]);
    const foreign = await f.queueRepo.create({ sourceSession: "ops@rig", destinationSession: "orch-lead@rig",
      body: "unknown provenance", tags: ["workflow-exception", "exception:stuck_overdue", "workflow:wf5-stuck-pipeline",
        "instance:unknown-instance", `occurrence:${f.packetId}`] });
    expect(f.runtime.reconcileStuckExceptions()).toBe(0);
    expect(f.queueRepo.getById(mintQitemId(overdue))?.state).toBe("pending");
    f.queueRepo.update({ qitemId: f.packetId, actorSession: "producer@rig", state: "blocked",
      closureReason: "blocked_on", blockedOn: "authored-condition", transitionNote: "waiting" });
    expect(f.runtime.reconcileStuckExceptions()).toBe(1);
    expect(f.queueRepo.getById(foreign.qitemId)?.state).toBe("pending");
  });

  it("keepalive reports admission failure and still nudges the overdue owner", async () => {
    const f = await build();
    const policy = composeWorkflowKeepalivePolicy({ clock: systemClock, db, queueItems: new SqliteQueueItems(db), watchdogJobs: new WatchdogJobsRepository(db, systemClock), workflowInstances: new SqliteWorkflowInstances(db), ensureStuckExceptionItem: () => Promise.reject(new Error("No registered human can be selected")) });
    const result = await policy.evaluate(stubOf<Parameters<typeof policy.evaluate>[0]>({ context: { workflow_instance_id: f.inst.instance.instanceId,
      deadline_gated: true } }));
    expect(result.action).toBe("send");
    if (result.action !== "send") throw new Error("owner nudge missing");
    expect(result.target.session).toBe("producer@rig");
    expect(result.notes?.["exceptionItemError"]).toContain("No registered human");
    expect(result.message).toContain("was not admitted");
    expect(exceptionRows(db)).toHaveLength(0);
  });

  it("dependency-graph completion closes only the completed parallel packet's alert", async () => {
    const parallel = SPEC.replace("  exception_routing:", `    - id: left
      actor_role: producer
      depends_on: [produce]
      allowed_exits: [done]
    - id: right
      actor_role: producer
      depends_on: [produce]
      allowed_exits: [done]
  exception_routing:`);
    const f = await build(parallel);
    const instanceId = f.inst.instance.instanceId;
    await f.runtime.project({ instanceId, currentPacketId: f.packetId, actorSession: "producer@rig", exit: "done" });
    const packets = f.runtime.instanceStore.getByIdOrThrow(instanceId).currentFrontier;
    expect(packets).toHaveLength(2);
    for (const id of packets) db.prepare("UPDATE queue_items SET ts_created = '2020-01-01T00:00:00.000Z' WHERE qitem_id = ?").run(id);
    await sweep(f);
    expect(exceptionRows(db)).toHaveLength(2);
    await f.runtime.project({ instanceId, currentPacketId: must(packets[0]), actorSession: "producer@rig", exit: "done" });
    const remaining = exceptionRows(db).filter((row) => row["state"] === "pending");
    expect(remaining).toHaveLength(1);
    const [, secondPacket] = packets;
    if (secondPacket === undefined) throw new Error("second packet missing");
    expect(JSON.parse(String(must(remaining[0])["tags"]))).toContain(`occurrence:${secondPacket}`);
    await sweep(f);
    expect(exceptionRows(db)).toHaveLength(2);
    await f.runtime.project({ instanceId, currentPacketId: must(packets[1]), actorSession: "producer@rig", exit: "done" });
    expect(exceptionRows(db).every((row) => row["state"] === "done")).toBe(true);
  });

});
