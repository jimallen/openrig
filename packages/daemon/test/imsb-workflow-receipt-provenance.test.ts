import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
// workspaces-imsb: relayed POST /api/workflow/project stamps identity_provenance on the queue transition,
// and lifecycleObligations / lastTransitionOf / buildExecutionView project optional identityProvenance onto
// workflow boundary receipts and packet latest_transition (omitted when null or on pre-067 schemas).
import { systemClock } from "../src/adapters/system-clock.js";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { parse, stringify } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { workflowSpecsSchema } from "../src/db/migrations/033_workflow_specs.js";
import { workflowInstancesSchema } from "../src/db/migrations/034_workflow_instances.js";
import { workflowStepTrailsSchema } from "../src/db/migrations/035_workflow_step_trails.js";
import { workflowInstanceBoundRigSchema } from "../src/db/migrations/052_workflow_instance_bound_rig.js";
import { workflowLifecycleParallelSchema } from "../src/db/migrations/079_workflow_lifecycle_parallel.js";
import { EventBus } from "../src/domain/event-bus.js";
import { getSelfHostId, setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { buildExecutionView } from "../src/domain/execution-view.js";
import { lifecycleObligations } from "../src/domain/lifecycle-obligations.js";
import { WorkflowSpecCache } from "../src/domain/workflow/workflow-spec-cache.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { sqliteQueuePorts, composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { SqliteWorkflowInstances } from "../src/adapters/sqlite-workflow-instances.js";
import { SqliteExecutionViewSessions } from "../src/adapters/sqlite-execution-view-sessions.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { nodeExecutionViewFiles } from "../src/adapters/node-execution-view-files.js";
import { nodeLifecycleFiles } from "../src/adapters/node-lifecycle-files.js";
import { workflowRoutes } from "../src/routes/workflow.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { testHostRegistryPath, testSharedDocsRigsRoot } from "./helpers/host-environment.js";
import { workflowStores } from "./helpers/workflow-stores.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { must } from "./helpers/must.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : null;
}

function setupLifecycleWorld() {
  const priorSelfHostId = getSelfHostId();
  setSelfHostId("host-self");
  const root = mkdtempSync(join(tmpdir(), "imsb-wf-"));
  const mission = "release-imsb";
  const missionPath = join(root, "missions", mission);
  mkdirSync(missionPath, { recursive: true });
  const project: unknown = parse(readFileSync(new URL("../../../docs/reference/project-release-profile.yaml", import.meta.url), "utf8"));
  writeFileSync(join(root, "project.yaml"), stringify(project));
  writeFileSync(join(missionPath, "mission.yaml"), stringify({ kind: "mission", metadata: { name: mission }, composition: { slices: [] } }));

  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  const bus = new EventBus(new SqliteRigEventLog(db));
  const queue = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
  const jobs = new SqliteWatchdogJobs(db, systemClock);
  queue.attachWatchdogJobsRepository(jobs);
  const runtime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()),
    ...workflowStores(db),
    hostRegistryPath: testHostRegistryPath,
    credentialFiles: NO_CREDENTIAL_FILES,
    db,
    inventory: inventoryOver(db),
    workflowSpecs: new SqliteWorkflowSpecs(db),
    eventBus: bus,
    queueRepo: queue,
    watchdogJobsRepo: jobs,
  });

  const app: Hono<{ Variables: { workflowRuntime: typeof runtime; eventBus: typeof bus } }> = new Hono();
  app.use("*", async (c, next) => {
    c.set("workflowRuntime", runtime);
    c.set("eventBus", bus);
    await next();
  });
  app.route("/api/workflow", workflowRoutes());

  cleanups.push(() => {
    setSelfHostId(priorSelfHostId);
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const readExecution = () =>
    buildExecutionView(
      { clock: queueClock(() => new Date()),
        repository: createNodeWorkspaceRepository(),
        files: nodeExecutionViewFiles,
        sessions: new SqliteExecutionViewSessions(db),
        watchdogJobs: jobs,
        queueItems: sqliteQueuePorts(db).items,
        queueWakes: sqliteQueuePorts(db).wakes,
        queueTransitions: sqliteQueuePorts(db).transitions,
        workflowInstances: new SqliteWorkflowInstances(db),
        specCache: new WorkflowSpecCache(new SqliteWorkflowSpecs(db), nodeLifecycleFiles, clockFrom(() => new Date())),
        slicesRoot: () => join(root, "missions"),
        rigsRoot: testSharedDocsRigsRoot,
      },
      { mission },
    );

  return { root, mission, missionPath, db, queue, runtime, app, readExecution };
}

describe("workspaces-imsb: workflow receipt and packet transition carry identityProvenance end-to-end", () => {
  it("relayed POST /api/workflow/project stamps relay:v1 onto queue_transitions and projects it onto boundary_obligations[].receipt and latest_transition", async () => {
    const w = setupLifecycleWorld();
    const run = await w.runtime.instantiateLifecycle({
      missionPath: w.missionPath,
      operationKey: "imsb-relayed-receipt",
      rootObjective: "Verify relayed receipt provenance",
      createdBySession: "orch@example",
    });

    const steps = [
      "mission-outcome",
      "exact-release-candidate",
      "capability-delta",
      "exact-cut-substance",
      "release-verification",
      "git-canonicalization",
      "public-release",
      "parent-adoption",
      "record-shipped",
      "release-boundary",
    ];

    // Step 1: relayed waiting transition on active frontier packet -> latest_transition carries relay:v1.
    const firstPacket = must(w.runtime.inspect(run.instance.instanceId).frontier[0]);
    const blocker = await w.queue.create({
      sourceSession: "orch@example",
      destinationSession: "review@example",
      body: "Check relayed wait",
      summary: "Relayed wait check",
      nudge: false,
    });
    const waitRes = await w.app.request("/api/workflow/project", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-OpenRig-Session": "peer-op@peer-rig@sparky",
        "X-OpenRig-Relay": "sparky",
        "X-OpenRig-Provenance": "transport:v1",
      },
      body: JSON.stringify({
        instanceId: run.instance.instanceId,
        currentPacketId: firstPacket.packetId,
        exit: "waiting",
        blockedOn: blocker.qitemId,
        resultNote: "waiting via relay",
        actorSession: "peer-op@peer-rig@sparky",
      }),
    });
    expect(waitRes.status).toBe(200);
    const waitingView = await w.readExecution();
    const waitingInstance = asRecord(asArray(waitingView["lifecycle_instances"])[0]);
    expect(waitingInstance).not.toBeNull();
    const waitingPacket = asRecord(asArray(must(waitingInstance)["frontier_packets"])[0]);
    expect(waitingPacket?.["latest_transition"]).toMatchObject({
      actor_session: "peer-op@peer-rig@sparky",
      identity_provenance: "relay:v1",
    });

    // Complete steps 1..9 locally via transport:v1, then close release-boundary via relay:v1.
    for (const step of steps) {
      const current = must(w.runtime.inspect(run.instance.instanceId).frontier[0]);
      expect(current.stepId).toBe(step);
      const isRelayed = step === "release-boundary";
      const headers: Record<string, string> = isRelayed
        ? {
            "content-type": "application/json",
            "X-OpenRig-Session": "peer-op@peer-rig@sparky",
            "X-OpenRig-Relay": "sparky",
            "X-OpenRig-Provenance": "transport:v1",
          }
        : {
            "content-type": "application/json",
            "X-OpenRig-Session": "local-op@example",
          };
      const res = await w.app.request("/api/workflow/project", {
        method: "POST",
        headers,
        body: JSON.stringify({
          instanceId: run.instance.instanceId,
          currentPacketId: current.packetId,
          exit: step === "release-boundary" ? "done" : "handoff",
          closureEvidence: { evidence_ref: `proof/${step}.md` },
          actorSession: isRelayed ? "peer-op@peer-rig@sparky" : "local-op@example",
        }),
      });
      expect(res.status).toBe(200);
    }

    const finalView = await w.readExecution();
    const instance = asRecord(asArray(finalView["lifecycle_instances"])[0]);
    expect(instance).not.toBeNull();
    const obligations = asArray(must(instance)["boundary_obligations"]).map(asRecord).filter((o) => o !== null);
    const boundary = obligations.find((o) => o["stepId"] === "release-boundary");
    expect(boundary?.["receipt"]).toMatchObject({
      evidenceRef: "proof/release-boundary.md",
      actorSession: "peer-op@peer-rig@sparky",
      identityProvenance: "relay:v1",
    });
    const localStep = obligations.find((o) => o["stepId"] === "record-shipped");
    expect(localStep?.["receipt"]).toMatchObject({
      evidenceRef: "proof/record-shipped.md",
      actorSession: "local-op@example",
      identityProvenance: "transport:v1",
    });
  });

  it("F2 + M2: refuses a local actor carrying relay headers and ignores caller-supplied body identityProvenance", async () => {
    const w = setupLifecycleWorld();
    const run = await w.runtime.instantiateLifecycle({
      missionPath: w.missionPath,
      operationKey: "imsb-f2-m2",
      rootObjective: "Verify relay actor refusal and body provenance rejection",
      createdBySession: "orch@example",
    });
    const firstPacket = must(w.runtime.inspect(run.instance.instanceId).frontier[0]);
    const blocker = await w.queue.create({
      sourceSession: "orch@example",
      destinationSession: "review@example",
      body: "F2 blocker",
      summary: "F2 blocker",
      nudge: false,
    });

    // F2: local actor with X-OpenRig-Relay + X-OpenRig-Provenance MUST be refused (never 200 / relay:v1).
    const spoofedRelay = await w.app.request("/api/workflow/project", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-OpenRig-Session": "local-op@example",
        "X-OpenRig-Relay": "sparky",
        "X-OpenRig-Provenance": "transport:v1",
      },
      body: JSON.stringify({
        instanceId: run.instance.instanceId,
        currentPacketId: firstPacket.packetId,
        exit: "waiting",
        blockedOn: blocker.qitemId,
        resultNote: "spoofed local relay",
        actorSession: "local-op@example",
      }),
    });
    expect(spoofedRelay.status).toBe(400);
    const relayedRows = w.db
      .prepare("SELECT identity_provenance FROM queue_transitions WHERE qitem_id = ? AND identity_provenance = 'relay:v1'")
      .all(firstPacket.packetId);
    expect(relayedRows).toHaveLength(0);

    // M2: direct local call carrying a spoofed body identityProvenance='relay:v1' stores transport:v1, never relay:v1.
    const spoofedBody = await w.app.request("/api/workflow/project", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-OpenRig-Session": "local-op@example",
      },
      body: JSON.stringify({
        instanceId: run.instance.instanceId,
        currentPacketId: firstPacket.packetId,
        exit: "handoff",
        closureEvidence: { evidence_ref: "proof/mission-outcome.md" },
        actorSession: "local-op@example",
        identityProvenance: "relay:v1",
      }),
    });
    expect(spoofedBody.status).toBe(200);
    const view = await w.readExecution();
    const instance = asRecord(asArray(view["lifecycle_instances"])[0]);
    const obligations = asArray(instance?.["boundary_obligations"]).map(asRecord).filter((o) => o !== null);
    const step1 = obligations.find((o) => o["stepId"] === "mission-outcome");
    expect(step1?.["receipt"]).toMatchObject({
      actorSession: "local-op@example",
      identityProvenance: "transport:v1",
    });
  });

  it("F3 + M6: reads the closing transition's own provenance (never an earlier waiting transition or another actor's transition)", async () => {
    const w = setupLifecycleWorld();
    const run = await w.runtime.instantiateLifecycle({
      missionPath: w.missionPath,
      operationKey: "imsb-f3-m6",
      rootObjective: "Verify closing transition provenance isolation and actor matching",
      createdBySession: "orch@example",
    });

    // F3a: actor relays 'waiting' (relay:v1), then closes 'handoff' via runtime.project with NO provenance (null).
    // Receipt MUST omit identityProvenance rather than inheriting relay:v1 from the earlier waiting transition.
    const pkt1 = must(w.runtime.inspect(run.instance.instanceId).frontier[0]);
    const blocker = await w.queue.create({
      sourceSession: "orch@example",
      destinationSession: "review@example",
      body: "F3 blocker",
      summary: "F3 blocker",
      nudge: false,
    });
    const waitRes = await w.app.request("/api/workflow/project", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-OpenRig-Session": "peer-op@peer-rig@sparky",
        "X-OpenRig-Relay": "sparky",
        "X-OpenRig-Provenance": "transport:v1",
      },
      body: JSON.stringify({
        instanceId: run.instance.instanceId,
        currentPacketId: pkt1.packetId,
        exit: "waiting",
        blockedOn: blocker.qitemId,
        resultNote: "relayed wait before null close",
        actorSession: "peer-op@peer-rig@sparky",
      }),
    });
    expect(waitRes.status).toBe(200);
    await w.runtime.project({
      instanceId: run.instance.instanceId,
      currentPacketId: pkt1.packetId,
      exit: "handoff",
      closureEvidence: { evidence_ref: "proof/mission-outcome-null-close.md" },
      actorSession: "peer-op@peer-rig@sparky",
    });

    const viewA = await w.readExecution();
    const instA = asRecord(asArray(viewA["lifecycle_instances"])[0]);
    const obA = asArray(instA?.["boundary_obligations"]).map(asRecord).filter((o) => o !== null);
    const step1 = obA.find((o) => o["stepId"] === "mission-outcome");
    const step1Receipt = asRecord(step1?.["receipt"]);
    expect(step1Receipt).not.toBeNull();
    expect(step1Receipt?.["actorSession"]).toBe("peer-op@peer-rig@sparky");
    expect("identityProvenance" in must(step1Receipt)).toBe(false);

    // F3b + M6: on step 2, actor relays 'waiting' (relay:v1), then closes locally (transport:v1);
    // then a DIFFERENT actor writes a newer closing-state transition with relay:v1 on the same packet.
    // Receipt for local-op@example MUST carry transport:v1 (neither the earlier wait nor the other actor's relay:v1).
    const pkt2 = must(w.runtime.inspect(run.instance.instanceId).frontier[0]);
    w.db.prepare(
      `INSERT INTO queue_transitions (qitem_id, ts, state, actor_session, identity_provenance)
       VALUES (?, '2026-12-07T02:54:00.000Z', 'blocked', 'local-op@example', 'relay:v1')`,
    ).run(pkt2.packetId);
    const localClose = await w.app.request("/api/workflow/project", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-OpenRig-Session": "local-op@example",
      },
      body: JSON.stringify({
        instanceId: run.instance.instanceId,
        currentPacketId: pkt2.packetId,
        exit: "handoff",
        closureEvidence: { evidence_ref: "proof/exact-release-candidate.md" },
        actorSession: "local-op@example",
      }),
    });
    expect(localClose.status).toBe(200);
    w.db.prepare(
      `INSERT INTO queue_transitions (qitem_id, ts, state, actor_session, identity_provenance)
       VALUES (?, '2026-12-07T02:55:00.000Z', 'handed-off', 'other-peer@peer-rig@sparky', 'relay:v1')`,
    ).run(pkt2.packetId);

    const viewB = await w.readExecution();
    const instB = asRecord(asArray(viewB["lifecycle_instances"])[0]);
    const obB = asArray(instB?.["boundary_obligations"]).map(asRecord).filter((o) => o !== null);
    const step2 = obB.find((o) => o["stepId"] === "exact-release-candidate");
    expect(step2?.["receipt"]).toMatchObject({
      actorSession: "local-op@example",
      identityProvenance: "transport:v1",
    });
  });

  it("omits identityProvenance when null and degrades cleanly on pre-067 schemas without queue_transitions.identity_provenance", () => {
    const legacy: Database.Database = createDb();
    cleanups.push(() => legacy.close());
    migrate(legacy, [
      coreSchema,
      eventsSchema,
      queueItemsSchema,
      queueTransitionsSchema,
      workflowSpecsSchema,
      workflowInstancesSchema,
      workflowStepTrailsSchema,
      workflowInstanceBoundRigSchema,
      workflowLifecycleParallelSchema,
    ]);
    legacy.pragma("foreign_keys = OFF");
    legacy.prepare(
      `INSERT INTO workflow_step_trails
         (trail_id, instance_id, step_id, step_role, closed_at, closure_reason, closure_evidence_json, actor_session, prior_qitem_id)
       VALUES ('tr-1', 'inst-1', 'release-boundary', 'orchestrator', '2026-12-07T01:00:00.000Z', 'done', '{"evidence_ref":"proof/legacy.md"}', 'legacy@rig', 'q-legacy')`,
    ).run();
    legacy.prepare(
      `INSERT INTO queue_transitions (qitem_id, ts, state, actor_session)
       VALUES ('q-legacy', '2026-12-07T01:00:00.000Z', 'done', 'legacy@rig')`,
    ).run();

    const instances = new SqliteWorkflowInstances(legacy);
    const obligations = lifecycleObligations(
      instances,
      "inst-1",
      { graphSource: { requiredSteps: ["release-boundary"] } },
      [{ id: "release-boundary" }],
      [],
    );
    expect(obligations).toHaveLength(1);
    expect(must(obligations[0]).receipt).toEqual({
      evidenceRef: "proof/legacy.md",
      actorSession: "legacy@rig",
      closedAt: "2026-12-07T01:00:00.000Z",
    });
    expect("identityProvenance" in must(must(obligations[0]).receipt)).toBe(false);

    const last = sqliteQueuePorts(legacy).transitions.lastTransitionOf(mintQitemId("q-legacy"));
    expect(last?.actorSession).toBe("legacy@rig");
    expect("identityProvenance" in must(last)).toBe(false);
  });
});
