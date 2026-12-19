import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
// workspaces-pocg.9.65 (S19, U9 Slice 2): WorkflowProjector boundary and commit-port tests.
// Pins:
//   1. AST boundary: domain/workflow/workflow-projector.ts invokes zero EventBus.withNotifyEnvelope,
//      zero EventBus.persistWithinTransaction, and zero Atomics calls.
//   2. Unwired port refusal: constructing WorkflowProjector without projectionCommitter
//      fails loudly with "WorkflowProjector: projectionCommitter port not wired".
//   3. Pure commit seam: WorkflowProjector accepts Pick<EventBus, "notifySubscribers"> and
//      a custom WorkflowProjectionCommitter, notifying subscribers strictly post-commit.
//   4. SQLite atomicity & post-commit notification (linear + DAG): SqliteWorkflowProjectionCommitter
//      commits queue + trail + frontier + workflow events atomically and notifies subscribers;
//      any event-insert failure rolls back all writes (DB byte-identical) and notifies zero subscribers.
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
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { SqliteWorkflowRigDirectory } from "../src/adapters/sqlite-workflow-rig-directory.js";
import { composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import {
  WorkflowProjector,
  type DependencyGraphProjectionPlan,
  type LinearProjectionPlan,
  type WorkflowProjectionCommitter,
} from "../src/domain/workflow/workflow-projector.js";
import { UNAVAILABLE_WORKSPACE_REPOSITORY } from "../src/domain/workspace-repository.js";
import type { PersistedEvent } from "../src/domain/rig-event-types.js";
import { workflowStores } from "./helpers/workflow-stores.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { must } from "./helpers/must.js";

const LINEAR_SPEC = `workflow:
  id: s19-linear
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
  id: s19-dag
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
    - id: branch_1
      actor_role: owner
      depends_on: [root]
      allowed_exits: [done, failed]
    - id: branch_2
      actor_role: owner
      depends_on: [root]
      allowed_exits: [done, failed]
`;

describe("S19 (workspaces-pocg.9.65): WorkflowProjector persistence boundary", () => {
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
    dir = mkdtempSync(join(tmpdir(), "s19-projector-"));
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("AST boundary: domain/workflow/workflow-projector.ts holds zero withNotifyEnvelope, persistWithinTransaction, or Atomics identifiers", () => {
    const srcPath = join(dirname(fileURLToPath(import.meta.url)), "../src/domain/workflow/workflow-projector.ts");
    const source = readFileSync(srcPath, "utf8");
    const sf = ts.createSourceFile(srcPath, source, ts.ScriptTarget.Latest, true);
    const forbidden = new Set(["withNotifyEnvelope", "persistWithinTransaction", "Atomics"]);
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

  it("refuses projection when projectionCommitter port is not wired, and delegates cleanly to a fake committer + minimal Pick<EventBus, 'notifySubscribers'>", async () => {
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
    const specPath = join(dir, "linear.yaml");
    writeFileSync(specPath, LINEAR_SPEC);
    const started = await runtime.instantiate({ specPath, rootObjective: "S19 unwired + fake committer", createdBySession: "owner@rig" });

    const unwired = new WorkflowProjector(
      new SqliteWorkflowRigDirectory(db),
      new SqliteSessionNameLookup(db),
      inventoryOver(db),
      { notifySubscribers: () => undefined },
      queue,
      runtime.instanceStore,
      runtime.trailLog,
      runtime.specCache,
      clockFrom(() => new Date("2026-12-07T10:00:00.000Z")),
      UNAVAILABLE_WORKSPACE_REPOSITORY,
    );
    await expect(unwired.project({
      instanceId: started.instance.instanceId,
      currentPacketId: started.entryQitemId,
      exit: "handoff",
      actorSession: "owner@rig",
    })).rejects.toThrow("WorkflowProjector: projectionCommitter port not wired");

    const capturedLinear: LinearProjectionPlan[] = [];
    const capturedDag: DependencyGraphProjectionPlan[] = [];
    const notified: PersistedEvent[] = [];
    const fakeCommitter: WorkflowProjectionCommitter = {
      commitLinearProjection(prepare) {
        const plan = prepare();
        capturedLinear.push(plan);
        const syntheticEvent: PersistedEvent = {
          type: "workflow.step_closed",
          instanceId: plan.instanceId,
          stepId: plan.trailEntry.stepId,
          closureReason: plan.trailEntry.closureReason,
          actorSession: plan.actorSession,
          priorQitemId: plan.currentPacketId,
          seq: 9001,
          createdAt: "2026-12-07T10:00:00.000Z",
        };
        return {
          persistedEvents: [syntheticEvent],
          createdPackets: [],
          failureExceptionWake: null,
        };
      },
      commitDependencyGraphProjection(prepare) {
        const plan = prepare();
        capturedDag.push(plan);
        const syntheticEvent: PersistedEvent = {
          type: "workflow.step_closed",
          instanceId: plan.instanceId,
          stepId: plan.trailEntry.stepId,
          closureReason: plan.trailEntry.closureReason,
          actorSession: plan.actorSession,
          priorQitemId: plan.currentPacketId,
          seq: 9002,
          createdAt: "2026-12-07T10:00:00.000Z",
        };
        return {
          persistedEvents: [syntheticEvent],
          createdPackets: [],
          failureExceptionWake: null,
        };
      },
    };
    const pureProjector = new WorkflowProjector(
      new SqliteWorkflowRigDirectory(db),
      new SqliteSessionNameLookup(db),
      inventoryOver(db),
      { notifySubscribers: (ev) => { notified.push(ev); } },
      queue,
      runtime.instanceStore,
      runtime.trailLog,
      runtime.specCache,
      clockFrom(() => new Date("2026-12-07T10:00:00.000Z")),
      UNAVAILABLE_WORKSPACE_REPOSITORY,
      undefined,
      undefined,
      undefined,
      {},
      undefined,
      fakeCommitter,
    );
    const result = await pureProjector.project({
      instanceId: started.instance.instanceId,
      currentPacketId: started.entryQitemId,
      exit: "handoff",
      actorSession: "owner@rig",
    });
    expect(capturedLinear).toHaveLength(1);
    expect(capturedLinear[0]?.nextPacket).not.toBeNull();
    expect(notified).toHaveLength(1);
    expect(notified[0]?.seq).toBe(9001);
    expect(result.emittedEventTypes).toEqual(["workflow.step_closed"]);

    // Also pin projectDependencyGraph (DAG path) directly calling eventBus.notifySubscribers post-commit.
    const dagSpecPath = join(dir, "dag-pure.yaml");
    writeFileSync(dagSpecPath, DAG_SPEC);
    const dagStarted = await runtime.instantiate({ specPath: dagSpecPath, rootObjective: "S19 DAG pure notify", createdBySession: "owner@rig" });
    notified.length = 0;
    const dagResult = await pureProjector.project({
      instanceId: dagStarted.instance.instanceId,
      currentPacketId: dagStarted.entryQitemId,
      exit: "handoff",
      actorSession: "owner@rig",
    });
    expect(capturedDag).toHaveLength(1);
    expect(capturedDag[0]?.nextPackets).toHaveLength(2);
    expect(notified).toHaveLength(1);
    expect(notified[0]?.seq).toBe(9002);
    expect(dagResult.emittedEventTypes).toEqual(["workflow.step_closed"]);

    // Blocker 2 pin: when projectionCommitter throws on either linear or DAG commit,
    // WorkflowProjector must propagate the error and never call eventBus.notifySubscribers.
    const throwingNotified: PersistedEvent[] = [];
    const throwingCommitter: WorkflowProjectionCommitter = {
      commitLinearProjection() {
        throw new Error("synthetic-linear-commit-failure");
      },
      commitDependencyGraphProjection() {
        throw new Error("synthetic-dag-commit-failure");
      },
    };
    const throwingProjector = new WorkflowProjector(
      new SqliteWorkflowRigDirectory(db),
      new SqliteSessionNameLookup(db),
      inventoryOver(db),
      { notifySubscribers: (ev) => { throwingNotified.push(ev); } },
      queue,
      runtime.instanceStore,
      runtime.trailLog,
      runtime.specCache,
      clockFrom(() => new Date("2026-12-07T10:00:00.000Z")),
      UNAVAILABLE_WORKSPACE_REPOSITORY,
      undefined,
      undefined,
      undefined,
      {},
      undefined,
      throwingCommitter,
    );
    await expect(throwingProjector.project({
      instanceId: started.instance.instanceId,
      currentPacketId: started.entryQitemId,
      exit: "handoff",
      actorSession: "owner@rig",
    })).rejects.toThrow("synthetic-linear-commit-failure");
    expect(throwingNotified).toEqual([]);

    await expect(throwingProjector.project({
      instanceId: dagStarted.instance.instanceId,
      currentPacketId: dagStarted.entryQitemId,
      exit: "handoff",
      actorSession: "owner@rig",
    })).rejects.toThrow("synthetic-dag-commit-failure");
    expect(throwingNotified).toEqual([]);
  });

  it("linear + DAG SQLite atomicity: notifies subscribers post-commit and rolls back all writes with zero notifications on event failure", async () => {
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
    const seenTypes: string[] = [];
    bus.subscribe((ev) => { seenTypes.push(ev.type); });

    // 1. Linear happy path delivers committed workflow events to subscribers.
    const linearPath = join(dir, "linear.yaml");
    writeFileSync(linearPath, LINEAR_SPEC);
    const linear = await runtime.instantiate({ specPath: linearPath, rootObjective: "S19 linear", createdBySession: "owner@rig" });
    seenTypes.length = 0;
    const step1 = await runtime.project({
      instanceId: linear.instance.instanceId,
      currentPacketId: linear.entryQitemId,
      exit: "handoff",
      actorSession: "owner@rig",
    });
    expect(step1.nextQitemId).not.toBeNull();
    expect(seenTypes).toContain("workflow.step_closed");
    expect(seenTypes).toContain("workflow.next_qitem_projected");

    // 2. Linear rollback on event insert failure leaves DB byte-identical and notifies zero subscribers.
    seenTypes.length = 0;
    db.exec("CREATE TRIGGER fail_s19_linear BEFORE INSERT ON events WHEN NEW.type = 'workflow.step_closed' BEGIN SELECT RAISE(ABORT, 's19-linear-event-fail'); END");
    const linearBeforeFail = db.serialize();
    await expect(runtime.project({
      instanceId: linear.instance.instanceId,
      currentPacketId: must(step1.nextQitemId),
      exit: "done",
      actorSession: "owner@rig",
    })).rejects.toThrow("s19-linear-event-fail");
    expect(db.serialize()).toEqual(linearBeforeFail);
    expect(seenTypes).toEqual([]);
    db.exec("DROP TRIGGER fail_s19_linear");

    // 3. DAG rollback on event insert failure leaves DB byte-identical and notifies zero subscribers; retry succeeds and notifies.
    const dagPath = join(dir, "dag.yaml");
    writeFileSync(dagPath, DAG_SPEC);
    const dag = await runtime.instantiate({ specPath: dagPath, rootObjective: "S19 dag", createdBySession: "owner@rig" });
    seenTypes.length = 0;
    db.exec("CREATE TRIGGER fail_s19_dag BEFORE INSERT ON events WHEN NEW.type = 'workflow.step_closed' BEGIN SELECT RAISE(ABORT, 's19-dag-event-fail'); END");
    const dagBeforeFail = db.serialize();
    await expect(runtime.project({
      instanceId: dag.instance.instanceId,
      currentPacketId: dag.entryQitemId,
      exit: "handoff",
      actorSession: "owner@rig",
    })).rejects.toThrow("s19-dag-event-fail");
    expect(db.serialize()).toEqual(dagBeforeFail);
    expect(seenTypes).toEqual([]);
    db.exec("DROP TRIGGER fail_s19_dag");

    const dagOk = await runtime.project({
      instanceId: dag.instance.instanceId,
      currentPacketId: dag.entryQitemId,
      exit: "handoff",
      actorSession: "owner@rig",
    });
    expect(dagOk.nextStepIds).toEqual(["branch_1", "branch_2"]);
    expect(seenTypes).toContain("workflow.step_closed");
    expect(seenTypes.filter((t) => t === "workflow.next_qitem_projected")).toHaveLength(2);
  });

  it("Blocker 1 + F002: linear and DAG preserve exact base write order, DB/subscriber event order, emittedEventTypes order, and in-transaction reads", async () => {
    const inv = inventoryOver(db);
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

    const subscriberTypes: string[] = [];
    bus.subscribe((ev) => { subscriberTypes.push(ev.type); });

    // 1. Linear handoff: exact DB & subscriber event order, emittedEventTypes order,
    //    trailLog.record BEFORE updateFrontier, and role-resolution inventory read inside db.transaction.
    const roleLinearSpec = `workflow:
  id: s19-linear-role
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
    db.prepare(
      "INSERT INTO nodes(id, rig_id, logical_id, role, runtime) VALUES('node-rev', 'rig', 'qa.rev', 'reviewer', 'claude-code')",
    ).run();
    db.prepare(
      "INSERT INTO sessions(id, node_id, session_name, status) VALUES('sess-rev', 'node-rev', 'qa-rev@rig', 'running')",
    ).run();
    const linearPath = join(dir, "linear-order.yaml");
    writeFileSync(linearPath, roleLinearSpec);
    const linear = await runtime.instantiate({
      specPath: linearPath,
      rootObjective: "S19 linear order",
      createdBySession: "owner@rig",
      targetRig: "rig",
    });

    const linearOps: string[] = [];
    const origRecord = runtime.trailLog.record.bind(runtime.trailLog);
    const origUpdateFrontier = runtime.instanceStore.updateFrontier.bind(runtime.instanceStore);
    const origAssignedWork = inv.assignedWorkBySession.bind(inv);
    let assignedWorkInTxn: boolean | null = null;
    inv.assignedWorkBySession = (...args) => {
      assignedWorkInTxn = db.inTransaction;
      return origAssignedWork(...args);
    };
    runtime.trailLog.record = (...args) => {
      linearOps.push(`trailLog.record:inTxn=${String(db.inTransaction)}`);
      return origRecord(...args);
    };
    runtime.instanceStore.updateFrontier = (...args) => {
      linearOps.push(`updateFrontier:inTxn=${String(db.inTransaction)}`);
      origUpdateFrontier(...args);
    };

    subscriberTypes.length = 0;
    const seqBeforeLinear = maxSeq();
    const linearHandoff = await runtime.project({
      instanceId: linear.instance.instanceId,
      currentPacketId: linear.entryQitemId,
      exit: "handoff",
      actorSession: "owner@rig",
    });
    expect(eventsAfter(seqBeforeLinear)).toEqual([
      "queue.updated",
      "queue.created",
      "workflow.step_closed",
      "workflow.next_qitem_projected",
    ]);
    expect(subscriberTypes).toEqual([
      "queue.updated",
      "queue.created",
      "workflow.step_closed",
      "workflow.next_qitem_projected",
    ]);
    expect(linearHandoff.emittedEventTypes).toEqual([
      "queue.updated",
      "workflow.step_closed",
      "queue.created",
      "workflow.next_qitem_projected",
    ]);
    expect(linearOps).toEqual([
      "trailLog.record:inTxn=true",
      "updateFrontier:inTxn=true",
    ]);
    expect(assignedWorkInTxn).toBe(true);

    // 2. Linear failed: exact DB/subscriber event order and emittedEventTypes order.
    subscriberTypes.length = 0;
    const seqBeforeLinearFail = maxSeq();
    const linearFail = await runtime.project({
      instanceId: linear.instance.instanceId,
      currentPacketId: must(linearHandoff.nextQitemId),
      exit: "failed",
      resultNote: "linear step boom",
      actorSession: "qa-rev@rig",
    });
    expect(eventsAfter(seqBeforeLinearFail)).toEqual([
      "queue.updated",
      "workflow.step_closed",
      "workflow.failed",
      "queue.created",
    ]);
    expect(subscriberTypes).toEqual([
      "queue.updated",
      "workflow.step_closed",
      "workflow.failed",
      "queue.created",
    ]);
    expect(linearFail.emittedEventTypes).toEqual([
      "queue.updated",
      "workflow.step_closed",
      "workflow.failed",
      "queue.created",
    ]);

    // 3. DAG handoff: exact DB/subscriber event order, emittedEventTypes order, and updateFrontier BEFORE trailLog.record.
    const dagPath = join(dir, "dag-order.yaml");
    writeFileSync(dagPath, DAG_SPEC);
    const dagHandoffInst = await runtime.instantiate({ specPath: dagPath, rootObjective: "S19 dag handoff order", createdBySession: "owner@rig" });
    const dagHandoffOps: string[] = [];
    runtime.trailLog.record = (...args) => {
      dagHandoffOps.push("trailLog.record");
      return origRecord(...args);
    };
    runtime.instanceStore.updateFrontier = (...args) => {
      dagHandoffOps.push("updateFrontier");
      origUpdateFrontier(...args);
    };
    subscriberTypes.length = 0;
    const seqBeforeDagHandoff = maxSeq();
    const dagHandoff = await runtime.project({
      instanceId: dagHandoffInst.instance.instanceId,
      currentPacketId: dagHandoffInst.entryQitemId,
      exit: "handoff",
      actorSession: "owner@rig",
    });
    const expectedDagHandoffEvents = [
      "queue.updated",
      "queue.created",
      "workflow.next_qitem_projected",
      "queue.created",
      "workflow.next_qitem_projected",
      "workflow.step_closed",
    ];
    expect(eventsAfter(seqBeforeDagHandoff)).toEqual(expectedDagHandoffEvents);
    expect(subscriberTypes).toEqual(expectedDagHandoffEvents);
    expect(dagHandoff.emittedEventTypes).toEqual(expectedDagHandoffEvents);
    expect(dagHandoffOps).toEqual(["updateFrontier", "trailLog.record"]);

    // 4. DAG failed: exact DB/subscriber event order (queue.created BEFORE workflow.step_closed/failed),
    //    emittedEventTypes order, updateFrontier BEFORE trailLog.record, and F002 in-txn reads.
    const dag = await runtime.instantiate({ specPath: dagPath, rootObjective: "S19 dag fail order", createdBySession: "owner@rig" });
    const dagOps: string[] = [];
    const inTxnReads: { fn: string; inTxn: boolean }[] = [];
    const origListFailures = runtime.instanceStore.listFailureOccurrences.bind(runtime.instanceStore);
    const origListBindings = runtime.instanceStore.listFrontierBindings.bind(runtime.instanceStore);
    const origGetById = queue.getById.bind(queue);
    runtime.trailLog.record = (...args) => {
      dagOps.push("trailLog.record");
      return origRecord(...args);
    };
    runtime.instanceStore.updateFrontier = (...args) => {
      dagOps.push("updateFrontier");
      origUpdateFrontier(...args);
    };
    runtime.instanceStore.listFailureOccurrences = (...args) => {
      inTxnReads.push({ fn: "listFailureOccurrences", inTxn: db.inTransaction });
      return origListFailures(...args);
    };
    runtime.instanceStore.listFrontierBindings = (...args) => {
      inTxnReads.push({ fn: "listFrontierBindings", inTxn: db.inTransaction });
      return origListBindings(...args);
    };
    queue.getById = (...args) => {
      inTxnReads.push({ fn: "queueRepo.getById", inTxn: db.inTransaction });
      return origGetById(...args);
    };

    // Fail branch_1 of dagHandoffInst (so remainingFrontier is non-empty -> exercises queueRepo.getById in-txn read)
    // AND fail root of dag (so nextStatus becomes failed -> exercises exact DAG failed event order).
    await runtime.project({
      instanceId: dagHandoffInst.instance.instanceId,
      currentPacketId: must(dagHandoff.nextQitemId),
      exit: "failed",
      resultNote: "branch_1 boom",
      actorSession: "owner@rig",
    });
    expect(inTxnReads.some((r) => r.fn === "queueRepo.getById" && r.inTxn)).toBe(true);

    dagOps.length = 0;
    inTxnReads.length = 0;
    subscriberTypes.length = 0;
    const seqBeforeDagFail = maxSeq();
    const dagFail = await runtime.project({
      instanceId: dag.instance.instanceId,
      currentPacketId: dag.entryQitemId,
      exit: "failed",
      resultNote: "dag step boom",
      actorSession: "owner@rig",
    });
    expect(eventsAfter(seqBeforeDagFail)).toEqual([
      "queue.updated",
      "queue.created",
      "workflow.step_closed",
      "workflow.failed",
    ]);
    expect(subscriberTypes).toEqual([
      "queue.updated",
      "queue.created",
      "workflow.step_closed",
      "workflow.failed",
    ]);
    expect(dagFail.emittedEventTypes).toEqual([
      "queue.updated",
      "queue.created",
      "workflow.step_closed",
      "workflow.failed",
    ]);
    expect(dagOps).toEqual(["updateFrontier", "trailLog.record"]);
    expect(inTxnReads.some((r) => r.fn === "listFailureOccurrences" && r.inTxn)).toBe(true);
    expect(inTxnReads.some((r) => r.fn === "listFrontierBindings" && r.inTxn)).toBe(true);
  });

  it("F213: WorkflowProjector emits domain-decided gatePark end states, failure-exception priority, and fallback tier on plans", async () => {
    const runtime = composeWorkflowRuntime({
      clock: clockFrom(() => new Date()),
      ...workflowStores(db),
      hostRegistryPath: testHostRegistryPath,
      credentialFiles: NO_CREDENTIAL_FILES,
      db,
      inventory: inventoryOver(db),
      workflowSpecs: new SqliteWorkflowSpecs(db),
      eventBus: bus,
      queueRepo: queue,
    });
    const gateSpecPath = join(dir, "f213-gate-linear.yaml");
    writeFileSync(
      gateSpecPath,
      `workflow:
  id: f213-gate-linear
  version: 1
  entry: { role: owner }
  roles:
    owner: { preferred_targets: [owner@rig] }
  exception_routing: { orchestrator_role: owner }
  steps:
    - id: step_a
      actor_role: owner
      allowed_exits: [handoff, failed]
    - id: step_gate
      actor_role: owner
      gate:
        target: human@kernel
        summary: "Sign off release"
        evidence_ref: "test://f213-gate"
      allowed_exits: [done, failed]
`,
    );
    const dagGatePath = join(dir, "f213-gate-dag.yaml");
    writeFileSync(
      dagGatePath,
      `workflow:
  id: f213-gate-dag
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
    - id: gated_branch
      actor_role: owner
      depends_on: [root]
      gate:
        target: human@kernel
        summary: "DAG sign off"
        evidence_ref: "test://f213-dag-gate"
      allowed_exits: [done, failed]
`,
    );

    const capturedLinear: LinearProjectionPlan[] = [];
    const capturedDag: DependencyGraphProjectionPlan[] = [];
    const capturingCommitter: WorkflowProjectionCommitter = {
      commitLinearProjection(prepare) {
        const plan = prepare();
        capturedLinear.push(plan);
        return { persistedEvents: [], createdPackets: [], failureExceptionWake: null };
      },
      commitDependencyGraphProjection(prepare) {
        const plan = prepare();
        capturedDag.push(plan);
        return { persistedEvents: [], createdPackets: [], failureExceptionWake: null };
      },
    };
    const projector = new WorkflowProjector(
      new SqliteWorkflowRigDirectory(db),
      new SqliteSessionNameLookup(db),
      inventoryOver(db),
      { notifySubscribers: () => undefined },
      queue,
      runtime.instanceStore,
      runtime.trailLog,
      runtime.specCache,
      clockFrom(() => new Date("2026-12-19T08:00:00.000Z")),
      UNAVAILABLE_WORKSPACE_REPOSITORY,
      undefined,
      { hostDefault: () => null, humanFallbackSeat: "jim@human" },
      undefined,
      {},
      undefined,
      capturingCommitter,
    );

    // 1. Linear gate step -> domain decides packetState="blocked" & closureReason="blocked_on".
    const linearRun = await runtime.instantiate({ specPath: gateSpecPath, rootObjective: "F213 linear gate", createdBySession: "owner@rig" });
    await projector.project({ instanceId: linearRun.instance.instanceId, currentPacketId: linearRun.entryQitemId, exit: "handoff", actorSession: "owner@rig" });
    expect(capturedLinear[0]?.nextPacket?.gatePark).toEqual({
      packetState: "blocked",
      closureReason: "blocked_on",
      blockedOn: "human@kernel",
      transitionNote: "workflow gate: parked on human@kernel pending sign-off",
    });

    // 2. Linear failed step -> domain decides priority="urgent" & fallback tier="human-gate".
    await projector.project({ instanceId: linearRun.instance.instanceId, currentPacketId: linearRun.entryQitemId, exit: "failed", resultNote: "boom", actorSession: "owner@rig" });
    expect(capturedLinear[1]?.failureException).toMatchObject({
      priority: "urgent",
      primaryDestination: "owner@rig",
      primaryTier: "mode2",
      fallback: { tier: "human-gate" },
    });
    expect(capturedLinear[1]?.failureException?.fallback?.resolveDestination()).toBe("jim@human");

    // 3. DAG gate step + DAG failed step -> same domain-decided gatePark and failureException fields.
    const dagRun = await runtime.instantiate({ specPath: dagGatePath, rootObjective: "F213 dag gate", createdBySession: "owner@rig" });
    await projector.project({ instanceId: dagRun.instance.instanceId, currentPacketId: dagRun.entryQitemId, exit: "handoff", actorSession: "owner@rig" });
    expect(capturedDag[0]?.nextPackets[0]?.gatePark).toEqual({
      packetState: "blocked",
      closureReason: "blocked_on",
      blockedOn: "human@kernel",
      transitionNote: "workflow gate: parked on human@kernel pending sign-off",
    });
    await projector.project({ instanceId: dagRun.instance.instanceId, currentPacketId: dagRun.entryQitemId, exit: "failed", resultNote: "dag boom", actorSession: "owner@rig" });
    expect(capturedDag[1]?.failureException).toMatchObject({
      priority: "urgent",
      primaryDestination: "owner@rig",
      primaryTier: "mode2",
      fallback: { tier: "human-gate" },
    });
    expect(capturedDag[1]?.failureException?.fallback?.resolveDestination()).toBe("jim@human");
  });
});
