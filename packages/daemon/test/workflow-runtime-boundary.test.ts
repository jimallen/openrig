import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
// workspaces-pocg.9.66 (S20, U9 Slice 3): WorkflowRuntime boundary and commit-port tests.
// Pins:
//   1. AST boundary: domain/workflow/workflow-runtime.ts invokes zero EventBus.withNotifyEnvelope,
//      zero EventBus.persistWithinTransaction, zero updateWithinTransaction, zero createWithinTransaction,
//      zero stageWakeIntent, and zero assertTerminalClosureHasIntent identifiers.
//   2. Unwired port refusal + direct post-commit notifySubscribers pins across instantiate, abort,
//      linear resume, DAG occurrence resume, and route.
//   3. SQLite atomicity & rollback-no-notify across instantiate, abort, resume, and route.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { SqliteWorkflowRigDirectory } from "../src/adapters/sqlite-workflow-rig-directory.js";
import { composeWorkflowProjector, composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { nodeWorkflowGuidanceFiles } from "../src/adapters/node-workflow-guidance-files.js";
import { nodeLifecycleFiles } from "../src/adapters/node-lifecycle-files.js";
import { WorkflowRuntime } from "../src/domain/workflow/workflow-runtime.js";
import type { WorkflowRuntimeCommitter } from "../src/domain/workflow/workflow-runtime-committer.js";
import { UNAVAILABLE_WORKSPACE_REPOSITORY } from "../src/domain/workspace-repository.js";
import type { PersistedEvent } from "../src/domain/rig-event-types.js";
import { workflowStores } from "./helpers/workflow-stores.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { must } from "./helpers/must.js";

const LINEAR_SPEC = `workflow:
  id: s20-linear
  version: 1
  entry: { role: owner }
  roles:
    owner: { preferred_targets: [owner@rig] }
  exception_routing: { orchestrator_role: owner }
  steps:
    - id: step_a
      actor_role: owner
      allowed_exits: [handoff, failed]
    - id: step_b
      actor_role: owner
      allowed_exits: [done, failed]
`;

const DAG_SPEC = `workflow:
  id: s20-dag
  version: 1
  entry: { role: owner }
  roles:
    owner: { preferred_targets: [owner@rig] }
  exception_routing: { orchestrator_role: owner }
  steps:
    - id: root
      actor_role: owner
      depends_on: []
      allowed_exits: [handoff, failed]
    - id: leaf
      actor_role: owner
      depends_on: [root]
      allowed_exits: [done, failed]
`;

describe("S20 (workspaces-pocg.9.66): WorkflowRuntime persistence boundary", () => {
  let db: ReturnType<typeof createDb>;
  let bus: EventBus;
  let queue: ComposedQueueRepository;
  let dir: string;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    db.prepare("INSERT INTO rigs(id, name) VALUES('rig', 'rig')").run();
    bus = new EventBus(new SqliteRigEventLog(db));
    queue = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock,
      validateRig: () => true,
      transport: { send: () => Promise.resolve({ ok: true, verified: true }) },
    });
    queue.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
    dir = mkdtempSync(join(tmpdir(), "s20-runtime-"));
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("AST boundary: domain/workflow/workflow-runtime.ts holds zero transaction-seam or in-txn queue write identifiers", () => {
    const srcPath = join(dirname(fileURLToPath(import.meta.url)), "../src/domain/workflow/workflow-runtime.ts");
    const source = readFileSync(srcPath, "utf8");
    const sf = ts.createSourceFile(srcPath, source, ts.ScriptTarget.Latest, true);
    const forbidden = new Set([
      "withNotifyEnvelope",
      "persistWithinTransaction",
      "updateWithinTransaction",
      "createWithinTransaction",
      "stageWakeIntent",
      "assertTerminalClosureHasIntent",
    ]);
    const hits: string[] = [];
    const walk = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && forbidden.has(node.text)) {
        hits.push(node.text);
      }
      ts.forEachChild(node, walk);
    };
    walk(sf);
    expect(hits).toEqual([]);
  });

  it("refuses mutations when buildRuntimeCommitter is not wired", async () => {
    const unwired = new WorkflowRuntime({ clock: clockFrom(() => new Date()),
      ...workflowStores(db),
      hostRegistryPath: testHostRegistryPath,
      credentialFiles: NO_CREDENTIAL_FILES,
      inventory: inventoryOver(db),
      workflowSpecs: new SqliteWorkflowSpecs(db),
      eventBus: bus,
      queueRepo: queue,
      workspaceRepository: UNAVAILABLE_WORKSPACE_REPOSITORY,
      guidanceFiles: nodeWorkflowGuidanceFiles,
      lifecycleFiles: nodeLifecycleFiles,
      rigDirectory: new SqliteWorkflowRigDirectory(db),
      buildProjector: (...parts) => composeWorkflowProjector(db, ...parts),
    });
    const specPath = join(dir, "linear.yaml");
    writeFileSync(specPath, LINEAR_SPEC);
    await expect(unwired.instantiate({ specPath, rootObjective: "unwired", createdBySession: "owner@rig" }))
      .rejects.toThrow("WorkflowRuntime: runtimeCommitter port not wired");
  });

  it("calls eventBus.notifySubscribers directly post-commit on instantiate, abort, linear resume, DAG occurrence resume, and route", async () => {
    const notified: PersistedEvent[] = [];
    const origNotify = bus.notifySubscribers.bind(bus);
    bus.notifySubscribers = (ev: PersistedEvent) => {
      notified.push(ev);
      origNotify(ev);
    };
    const runtime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()),
      ...workflowStores(db),
      hostRegistryPath: testHostRegistryPath,
      credentialFiles: NO_CREDENTIAL_FILES,
      db,
      inventory: inventoryOver(db),
      workflowSpecs: new SqliteWorkflowSpecs(db),
      eventBus: bus,
      queueRepo: queue,
    });

    // 1. instantiate
    const linearPath = join(dir, "linear.yaml");
    writeFileSync(linearPath, LINEAR_SPEC);
    notified.length = 0;
    const run1 = await runtime.instantiate({ specPath: linearPath, rootObjective: "notify-check-1", createdBySession: "owner@rig" });
    expect(notified.some((e) => e.type === "workflow.instantiated")).toBe(true);

    // 2. route
    notified.length = 0;
    const routed = await runtime.route({
      instanceId: run1.instance.instanceId,
      toSession: "alt@rig",
      actorSession: "owner@rig",
      reason: "handoff owner",
    });
    expect(notified.some((e) => e.type === "workflow.routing_table_changed")).toBe(true);

    // 3. abort
    notified.length = 0;
    await runtime.abort({
      instanceId: run1.instance.instanceId,
      reason: "stop test",
      actorSession: "owner@rig",
    });
    expect(notified.some((e) => e.type === "workflow.failed")).toBe(true);
    expect(routed.newPacketId).toBeTruthy();

    // 4. linear resume
    const run2 = await runtime.instantiate({ specPath: linearPath, rootObjective: "notify-check-2", createdBySession: "owner@rig" });
    await runtime.project({
      instanceId: run2.instance.instanceId,
      currentPacketId: run2.entryQitemId,
      exit: "failed",
      resultNote: "linear boom",
      actorSession: "owner@rig",
    });
    notified.length = 0;
    await runtime.resume({ instanceId: run2.instance.instanceId, actorSession: "owner@rig", decision: "retry" });
    expect(notified.some((e) => e.type === "workflow.resumed")).toBe(true);

    // 5. DAG occurrence resume
    const dagPath = join(dir, "dag.yaml");
    writeFileSync(dagPath, DAG_SPEC);
    const dagRun = await runtime.instantiate({ specPath: dagPath, rootObjective: "notify-check-dag", createdBySession: "owner@rig" });
    await runtime.project({
      instanceId: dagRun.instance.instanceId,
      currentPacketId: dagRun.entryQitemId,
      exit: "failed",
      resultNote: "dag boom",
      actorSession: "owner@rig",
    });
    notified.length = 0;
    await runtime.resume({ instanceId: dagRun.instance.instanceId, occurrenceId: dagRun.entryQitemId, actorSession: "owner@rig", decision: "retry dag" });
    expect(notified.some((e) => e.type === "workflow.resumed")).toBe(true);
  });

  it("SQLite atomicity: rolls back all writes and emits zero notifications on event insert failure for instantiate, route, abort, and resume", async () => {
    const seen: string[] = [];
    bus.subscribe((ev) => { seen.push(ev.type); });
    const runtime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()),
      ...workflowStores(db),
      hostRegistryPath: testHostRegistryPath,
      credentialFiles: NO_CREDENTIAL_FILES,
      db,
      inventory: inventoryOver(db),
      workflowSpecs: new SqliteWorkflowSpecs(db),
      eventBus: bus,
      queueRepo: queue,
    });
    const linearPath = join(dir, "linear.yaml");
    writeFileSync(linearPath, LINEAR_SPEC);

    // 1. instantiate rollback
    runtime.validate(linearPath);
    seen.length = 0;
    db.exec("CREATE TRIGGER fail_s20_inst BEFORE INSERT ON events WHEN NEW.type = 'workflow.instantiated' BEGIN SELECT RAISE(ABORT, 's20-inst-fail'); END");
    const snapInst = db.serialize();
    await expect(runtime.instantiate({ specPath: linearPath, rootObjective: "rollback-inst", createdBySession: "owner@rig" })).rejects.toThrow("s20-inst-fail");
    expect(db.serialize()).toEqual(snapInst);
    expect(seen).toEqual([]);
    db.exec("DROP TRIGGER fail_s20_inst");

    const started = await runtime.instantiate({ specPath: linearPath, rootObjective: "live-run", createdBySession: "owner@rig" });

    // 2. route rollback
    seen.length = 0;
    db.exec("CREATE TRIGGER fail_s20_route BEFORE INSERT ON events WHEN NEW.type = 'workflow.routing_table_changed' BEGIN SELECT RAISE(ABORT, 's20-route-fail'); END");
    const snapRoute = db.serialize();
    await expect(runtime.route({ instanceId: started.instance.instanceId, toSession: "alt@rig", actorSession: "owner@rig" })).rejects.toThrow("s20-route-fail");
    expect(db.serialize()).toEqual(snapRoute);
    expect(seen).toEqual([]);
    db.exec("DROP TRIGGER fail_s20_route");

    // 3. abort rollback
    seen.length = 0;
    db.exec("CREATE TRIGGER fail_s20_abort BEFORE INSERT ON events WHEN NEW.type = 'workflow.failed' BEGIN SELECT RAISE(ABORT, 's20-abort-fail'); END");
    const snapAbort = db.serialize();
    await expect(runtime.abort({ instanceId: started.instance.instanceId, reason: "cancel", actorSession: "owner@rig" })).rejects.toThrow("s20-abort-fail");
    expect(db.serialize()).toEqual(snapAbort);
    expect(seen).toEqual([]);
    db.exec("DROP TRIGGER fail_s20_abort");

    // 4. resume rollback
    await runtime.project({
      instanceId: started.instance.instanceId,
      currentPacketId: started.entryQitemId,
      exit: "failed",
      resultNote: "boom",
      actorSession: "owner@rig",
    });
    seen.length = 0;
    db.exec("CREATE TRIGGER fail_s20_resume BEFORE INSERT ON events WHEN NEW.type = 'workflow.resumed' BEGIN SELECT RAISE(ABORT, 's20-resume-fail'); END");
    const snapResume = db.serialize();
    await expect(runtime.resume({ instanceId: started.instance.instanceId, actorSession: "owner@rig", decision: "retry" })).rejects.toThrow("s20-resume-fail");
    expect(db.serialize()).toEqual(snapResume);
    expect(seen).toEqual([]);
    db.exec("DROP TRIGGER fail_s20_resume");
  });

  it("preserves exact base DB/subscriber event order and in-transaction reads across instantiate, route, abort, linear resume, and DAG resume", async () => {
    const inv = inventoryOver(db);
    const subscriberTypes: string[] = [];
    bus.subscribe((ev) => { subscriberTypes.push(ev.type); });
    const runtime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()),
      ...workflowStores(db),
      hostRegistryPath: testHostRegistryPath,
      credentialFiles: NO_CREDENTIAL_FILES,
      db,
      inventory: inv,
      workflowSpecs: new SqliteWorkflowSpecs(db),
      eventBus: bus,
      queueRepo: queue,
    });

    const maxSeq = (): number => {
      const row: unknown = db.prepare("SELECT COALESCE(MAX(seq), 0) AS s FROM events").get();
      if (typeof row !== "object" || row === null || !("s" in row) || typeof row.s !== "number") {
        throw new Error("unexpected maxSeq row");
      }
      return row.s;
    };
    const eventsAfter = (seq: number): string[] =>
      db.prepare("SELECT type FROM events WHERE seq > ? ORDER BY seq ASC").all(seq).map((r: unknown) => {
        if (typeof r !== "object" || r === null || !("type" in r) || typeof r.type !== "string") {
          throw new Error("unexpected event row");
        }
        return r.type;
      });

    // Seed a live reviewer node so role-resolved resume reads inventory.assignedWorkBySession inside db.transaction.
    db.prepare(
      "INSERT INTO nodes(id, rig_id, logical_id, role, runtime) VALUES('node-rev', 'rig', 'qa.rev', 'reviewer', 'claude-code')",
    ).run();
    db.prepare(
      "INSERT INTO sessions(id, node_id, session_name, status) VALUES('sess-rev', 'node-rev', 'qa-rev@rig', 'running')",
    ).run();
    const roleLinearSpec = `workflow:
  id: s20-linear-role
  version: 1
  entry: { role: owner }
  roles:
    owner: { preferred_targets: [owner@rig] }
    reviewer: {}
  exception_routing: { orchestrator_role: owner }
  steps:
    - id: step_a
      actor_role: owner
      allowed_exits: [handoff, failed]
    - id: step_b
      actor_role: reviewer
      allowed_exits: [done, failed]
`;
    const rolePath = join(dir, "linear-role.yaml");
    writeFileSync(rolePath, roleLinearSpec);

    // 1. instantiate: exact DB & subscriber event order.
    subscriberTypes.length = 0;
    const seqInst = maxSeq();
    const inst = await runtime.instantiate({
      specPath: rolePath,
      rootObjective: "s20-order-1",
      createdBySession: "owner@rig",
      targetRig: "rig",
    });
    expect(eventsAfter(seqInst)).toEqual(["queue.created", "workflow.instantiated"]);
    expect(subscriberTypes).toEqual(["queue.created", "workflow.instantiated"]);

    // 2. route: exact DB & subscriber event order + in-txn listFrontierBindings read.
    const origListBindings = runtime.instanceStore.listFrontierBindings.bind(runtime.instanceStore);
    const listBindingsInTxn: boolean[] = [];
    runtime.instanceStore.listFrontierBindings = (...args) => {
      listBindingsInTxn.push(db.inTransaction);
      return origListBindings(...args);
    };
    subscriberTypes.length = 0;
    const seqRoute = maxSeq();
    const routed = await runtime.route({
      instanceId: inst.instance.instanceId,
      toSession: "alt@rig",
      actorSession: "owner@rig",
      reason: "order check",
    });
    expect(eventsAfter(seqRoute)).toEqual(["queue.updated", "queue.created", "workflow.routing_table_changed"]);
    expect(subscriberTypes).toEqual(["queue.updated", "queue.created", "workflow.routing_table_changed"]);
    expect(listBindingsInTxn.some(Boolean)).toBe(true);

    // 3. Linear role-resolved resume: exact DB & subscriber event order + inventory.assignedWorkBySession inside db.transaction.
    const handedOff = await runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: routed.newPacketId,
      exit: "handoff",
      actorSession: "alt@rig",
    });
    await runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: must(handedOff.nextQitemId),
      exit: "failed",
      resultNote: "reviewer boom",
      actorSession: "qa-rev@rig",
    });
    const origAssignedWork = inv.assignedWorkBySession.bind(inv);
    let assignedWorkInTxn: boolean | null = null;
    inv.assignedWorkBySession = (...args) => {
      assignedWorkInTxn = db.inTransaction;
      return origAssignedWork(...args);
    };
    subscriberTypes.length = 0;
    const seqResume = maxSeq();
    await runtime.resume({
      instanceId: inst.instance.instanceId,
      actorSession: "owner@rig",
      decision: "retry reviewer",
    });
    expect(eventsAfter(seqResume)).toEqual(["queue.created", "queue.updated", "workflow.resumed"]);
    expect(subscriberTypes).toEqual(["queue.created", "queue.updated", "workflow.resumed"]);
    expect(assignedWorkInTxn).toBe(true);

    // 4. abort: exact DB & subscriber event order.
    subscriberTypes.length = 0;
    const seqAbort = maxSeq();
    await runtime.abort({
      instanceId: inst.instance.instanceId,
      reason: "abort order",
      actorSession: "owner@rig",
    });
    expect(eventsAfter(seqAbort)).toEqual(["queue.updated", "workflow.failed"]);
    expect(subscriberTypes).toEqual(["queue.updated", "workflow.failed"]);

    // 5. DAG occurrence resume: exact DB & subscriber event order + in-txn listFrontierBindings read.
    const dagPath = join(dir, "dag-order.yaml");
    writeFileSync(dagPath, DAG_SPEC);
    const dagRun = await runtime.instantiate({ specPath: dagPath, rootObjective: "s20-dag-order", createdBySession: "owner@rig" });
    await runtime.project({
      instanceId: dagRun.instance.instanceId,
      currentPacketId: dagRun.entryQitemId,
      exit: "failed",
      resultNote: "dag boom",
      actorSession: "owner@rig",
    });
    listBindingsInTxn.length = 0;
    subscriberTypes.length = 0;
    const seqDagResume = maxSeq();
    await runtime.resume({
      instanceId: dagRun.instance.instanceId,
      occurrenceId: dagRun.entryQitemId,
      actorSession: "owner@rig",
      decision: "retry dag",
    });
    expect(eventsAfter(seqDagResume)).toEqual(["queue.created", "queue.updated", "workflow.resumed"]);
    expect(subscriberTypes).toEqual(["queue.created", "queue.updated", "workflow.resumed"]);
    expect(listBindingsInTxn.some(Boolean)).toBe(true);
  });

  it("never notifies subscribers when a custom WorkflowRuntimeCommitter throws across instantiate, route, abort, linear/DAG resume, and reconcileStuckExceptions", async () => {
    // Seed live, failed-linear, and failed-DAG instances with real runtime first.
    const realRuntime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()),
      ...workflowStores(db),
      hostRegistryPath: testHostRegistryPath,
      credentialFiles: NO_CREDENTIAL_FILES,
      db,
      inventory: inventoryOver(db),
      workflowSpecs: new SqliteWorkflowSpecs(db),
      eventBus: bus,
      queueRepo: queue,
    });
    const linearPath = join(dir, "linear-throw.yaml");
    writeFileSync(linearPath, LINEAR_SPEC);
    const dagPath = join(dir, "dag-throw.yaml");
    writeFileSync(dagPath, DAG_SPEC);
    const liveRun = await realRuntime.instantiate({ specPath: linearPath, rootObjective: "live-throw", createdBySession: "owner@rig" });
    const failedLinear = await realRuntime.instantiate({ specPath: linearPath, rootObjective: "failed-linear-throw", createdBySession: "owner@rig" });
    await realRuntime.project({
      instanceId: failedLinear.instance.instanceId,
      currentPacketId: failedLinear.entryQitemId,
      exit: "failed",
      resultNote: "boom",
      actorSession: "owner@rig",
    });
    const failedDag = await realRuntime.instantiate({ specPath: dagPath, rootObjective: "failed-dag-throw", createdBySession: "owner@rig" });
    await realRuntime.project({
      instanceId: failedDag.instance.instanceId,
      currentPacketId: failedDag.entryQitemId,
      exit: "failed",
      resultNote: "dag boom",
      actorSession: "owner@rig",
    });

    const notified: PersistedEvent[] = [];
    const origNotify = bus.notifySubscribers.bind(bus);
    bus.notifySubscribers = (ev: PersistedEvent) => {
      notified.push(ev);
      origNotify(ev);
    };
    const throwingCommitter: WorkflowRuntimeCommitter = {
      commitInstantiation: () => { throw new Error("synthetic-inst-boom"); },
      commitStuckExceptionClosures: () => { throw new Error("synthetic-stuck-boom"); },
      commitAbort: () => { throw new Error("synthetic-abort-boom"); },
      commitResume: () => { throw new Error("synthetic-resume-boom"); },
      commitRoute: () => { throw new Error("synthetic-route-boom"); },
    };
    const throwingRuntime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()),
      ...workflowStores(db),
      hostRegistryPath: testHostRegistryPath,
      credentialFiles: NO_CREDENTIAL_FILES,
      db,
      inventory: inventoryOver(db),
      workflowSpecs: new SqliteWorkflowSpecs(db),
      eventBus: bus,
      queueRepo: queue,
      buildRuntimeCommitter: () => throwingCommitter,
    });

    await expect(throwingRuntime.instantiate({ specPath: linearPath, rootObjective: "throw", createdBySession: "owner@rig" }))
      .rejects.toThrow("synthetic-inst-boom");
    expect(notified).toEqual([]);

    expect(() => throwingRuntime.reconcileStuckExceptions()).toThrow("synthetic-stuck-boom");
    expect(notified).toEqual([]);

    await expect(throwingRuntime.abort({ instanceId: liveRun.instance.instanceId, reason: "stop", actorSession: "owner@rig" }))
      .rejects.toThrow("synthetic-abort-boom");
    expect(notified).toEqual([]);

    await expect(throwingRuntime.route({ instanceId: liveRun.instance.instanceId, toSession: "alt@rig", actorSession: "owner@rig" }))
      .rejects.toThrow("synthetic-route-boom");
    expect(notified).toEqual([]);

    await expect(throwingRuntime.resume({ instanceId: failedLinear.instance.instanceId, actorSession: "owner@rig" }))
      .rejects.toThrow("synthetic-resume-boom");
    expect(notified).toEqual([]);

    await expect(throwingRuntime.resume({ instanceId: failedDag.instance.instanceId, occurrenceId: failedDag.entryQitemId, actorSession: "owner@rig" }))
      .rejects.toThrow("synthetic-resume-boom");
    expect(notified).toEqual([]);
  });

  it("P34 F1 pin: commitRoute rejects with terminal_close_without_wake_intent, rolls back DB byte-identically, and notifies zero subscribers when staged wake intent is missing; commitResume stages wake intent atomically", async () => {
    const seen: string[] = [];
    bus.subscribe((ev) => { seen.push(ev.type); });
    const runtime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()),
      ...workflowStores(db),
      hostRegistryPath: testHostRegistryPath,
      credentialFiles: NO_CREDENTIAL_FILES,
      db,
      inventory: inventoryOver(db),
      workflowSpecs: new SqliteWorkflowSpecs(db),
      eventBus: bus,
      queueRepo: queue,
    });
    const linearPath = join(dir, "linear-p34-f1.yaml");
    writeFileSync(linearPath, LINEAR_SPEC);
    const liveRun = await runtime.instantiate({
      specPath: linearPath,
      rootObjective: "s20-p34-f1",
      createdBySession: "owner@rig",
    });

    // 1. Suppress stageWakeIntent during route() -> assertTerminalClosureHasIntent must throw
    //    terminal_close_without_wake_intent, roll back every write byte-identically, and notify 0 subscribers.
    const origStageWake = queue.stageWakeIntent.bind(queue);
    queue.stageWakeIntent = () => undefined;
    seen.length = 0;
    const snapBeforeRoute = db.serialize();
    try {
      await expect(runtime.route({
        instanceId: liveRun.instance.instanceId,
        toSession: "alt@rig",
        actorSession: "owner@rig",
        reason: "p34 negative control",
      })).rejects.toMatchObject({ code: "terminal_close_without_wake_intent" });
      expect(db.serialize()).toEqual(snapBeforeRoute);
      expect(seen).toEqual([]);
    } finally {
      queue.stageWakeIntent = origStageWake;
    }

    // 2. Positive control: with stageWakeIntent restored, route() succeeds, stages the outbox row, and notifies.
    seen.length = 0;
    const routed = await runtime.route({
      instanceId: liveRun.instance.instanceId,
      toSession: "alt@rig",
      actorSession: "owner@rig",
      reason: "p34 positive control",
    });
    expect(seen).toEqual(["queue.updated", "queue.created", "workflow.routing_table_changed"]);
    const routeOutbox: unknown = db
      .prepare("SELECT COUNT(*) AS n FROM outbox_entries WHERE audit_pointer = ?")
      .get(routed.newPacketId);
    expect(routeOutbox).toEqual({ n: 1 });

    // 3. Also pin commitResume stages its durable wake intent row inside the transaction.
    await runtime.project({
      instanceId: liveRun.instance.instanceId,
      currentPacketId: routed.newPacketId,
      exit: "failed",
      resultNote: "p34 resume boom",
      actorSession: "alt@rig",
    });
    const resumed = await runtime.resume({
      instanceId: liveRun.instance.instanceId,
      actorSession: "owner@rig",
      decision: "retry with staged wake",
    });
    const resumeOutbox: unknown = db
      .prepare("SELECT COUNT(*) AS n FROM outbox_entries WHERE audit_pointer = ?")
      .get(resumed.newPacketId);
    expect(resumeOutbox).toEqual({ n: 1 });

    // 4. Pin P34 site 1 (commitInstantiation gatePark): a human-gated entry step parks the entry packet in state=blocked.
    const gatedEntrySpec = `workflow:
  id: s20-gated-entry
  version: 1
  entry: { role: owner }
  roles:
    owner: { preferred_targets: [owner@rig] }
  exception_routing: { orchestrator_role: owner }
  steps:
    - id: gate_entry
      actor_role: owner
      gate:
        target: human@kernel
        summary: "Approve gated entry"
        evidence_ref: "test://s20-gate-entry"
      allowed_exits: [done, failed]
`;
    const gatedPath = join(dir, "gated-entry.yaml");
    writeFileSync(gatedPath, gatedEntrySpec);
    seen.length = 0;
    const gated = await runtime.instantiate({
      specPath: gatedPath,
      rootObjective: "s20-p34-site1-gatepark",
      createdBySession: "owner@rig",
    });
    expect(gated.instance.status).toBe("waiting");
    expect(queue.getById(gated.entryQitemId)?.state).toBe("blocked");
    expect(seen).toEqual(["queue.created", "queue.updated", "workflow.instantiated"]);
  });
});
