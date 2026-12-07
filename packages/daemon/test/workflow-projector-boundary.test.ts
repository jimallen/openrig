// workspaces-pocg.9.65 (S19, U9 Slice 2): WorkflowProjector boundary and commit-port tests.
// Pins:
//   1. AST boundary: domain/workflow-projector.ts invokes zero EventBus.withNotifyEnvelope,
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
import { QueueRepository } from "../src/domain/queue-repository.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { SqliteWorkflowRigDirectory } from "../src/adapters/sqlite-workflow-rig-directory.js";
import { composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import {
  WorkflowProjector,
  type WorkflowProjectionCommit,
  type WorkflowProjectionCommitter,
} from "../src/domain/workflow-projector.js";
import { UNAVAILABLE_WORKSPACE_REPOSITORY } from "../src/domain/workspace-repository.js";
import type { PersistedEvent } from "../src/domain/types.js";
import { workflowStores } from "./helpers/workflow-stores.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";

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
  let queue: QueueRepository;
  let dir: string;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    db.prepare("INSERT INTO rigs(id, name) VALUES('rig', 'rig')").run();
    bus = new EventBus(new SqliteRigEventLog(db));
    queue = new QueueRepository(bus, sqliteQueuePorts(db), {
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

  it("AST boundary: domain/workflow-projector.ts holds zero withNotifyEnvelope, persistWithinTransaction, or Atomics identifiers", () => {
    const srcPath = join(dirname(fileURLToPath(import.meta.url)), "../src/domain/workflow-projector.ts");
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
    const runtime = composeWorkflowRuntime({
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
      () => new Date("2026-12-07T10:00:00.000Z"),
      UNAVAILABLE_WORKSPACE_REPOSITORY,
    );
    await expect(unwired.project({
      instanceId: started.instance.instanceId,
      currentPacketId: started.entryQitemId,
      exit: "handoff",
      actorSession: "owner@rig",
    })).rejects.toThrow("WorkflowProjector: projectionCommitter port not wired");

    const capturedCommits: WorkflowProjectionCommit[] = [];
    const notified: PersistedEvent[] = [];
    const fakeCommitter: WorkflowProjectionCommitter = {
      commitStepProjection(commit) {
        capturedCommits.push(commit);
        const syntheticEvent: PersistedEvent = {
          type: "workflow.step_closed",
          instanceId: commit.instanceId,
          stepId: commit.trailEntry.stepId,
          closureReason: commit.trailEntry.closureReason,
          actorSession: commit.actorSession,
          priorQitemId: commit.currentPacketId,
          seq: 9001,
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
      () => new Date("2026-12-07T10:00:00.000Z"),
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
    expect(capturedCommits).toHaveLength(1);
    expect(capturedCommits[0]?.nextPackets).toHaveLength(1);
    expect(capturedCommits[0]?.assertWakeIntent).toBe("first_next_packet");
    expect(notified).toHaveLength(1);
    expect(notified[0]?.seq).toBe(9001);
    expect(result.emittedEventTypes).toEqual(["workflow.step_closed"]);

    // Also pin projectDependencyGraph (DAG path) directly calling eventBus.notifySubscribers post-commit.
    const dagSpecPath = join(dir, "dag-pure.yaml");
    writeFileSync(dagSpecPath, DAG_SPEC);
    const dagStarted = await runtime.instantiate({ specPath: dagSpecPath, rootObjective: "S19 DAG pure notify", createdBySession: "owner@rig" });
    notified.length = 0;
    capturedCommits.length = 0;
    const dagResult = await pureProjector.project({
      instanceId: dagStarted.instance.instanceId,
      currentPacketId: dagStarted.entryQitemId,
      exit: "handoff",
      actorSession: "owner@rig",
    });
    expect(capturedCommits).toHaveLength(1);
    expect(capturedCommits[0]?.nextPackets).toHaveLength(2);
    expect(notified).toHaveLength(1);
    expect(notified[0]?.seq).toBe(9001);
    expect(dagResult.emittedEventTypes).toEqual(["workflow.step_closed"]);
  });

  it("linear + DAG SQLite atomicity: notifies subscribers post-commit and rolls back all writes with zero notifications on event failure", async () => {
    const runtime = composeWorkflowRuntime({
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
      currentPacketId: step1.nextQitemId!,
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
});
