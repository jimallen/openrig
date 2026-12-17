import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
// workspaces-81xl: End-to-end tests for workflow identity provenance (build-arch ruling Y1–Y5).
// Covers all 7 workflow mutation routes in label & enforcing mode, pre-148 migration & legacy NULL,
// damaged provenance enum handling, Y3 daemon-initiated NULL provenance, Y4 replay stamp preservation,
// and atomic transaction rollback.
import { systemClock } from "../src/adapters/system-clock.js";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { parse, stringify } from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { getSelfHostId, setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { nodeId } from "../src/domain/node-id.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { parseSeatCredentialEnforce, type SeatActingRoute } from "../src/domain/seat-identity/seat-acting-routes.js";
import type { SeatCredentialAnswer } from "../src/domain/seat-identity/seat-credentials.js";
import { UnreadableRowError } from "../src/domain/unreadable-row.js";
import { WorkflowInstanceStore } from "../src/domain/workflow/workflow-instance-store.js";
import { WorkflowStepTrailLog } from "../src/domain/workflow/workflow-step-trail-log.js";
import { evaluateStepDeadline } from "../src/domain/workflow/workflow-deadline.js";
import { makeEnsureStuckExceptionItem } from "../src/domain/workflow/workflow-exception-escalation.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { SqliteWorkflowInstances } from "../src/adapters/sqlite-workflow-instances.js";
import { SqliteWorkflowStepTrails } from "../src/adapters/sqlite-workflow-step-trails.js";
import { workflowRoutes } from "../src/routes/workflow.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { noSeatRecordsDirectory } from "./helpers/outbox-ports.js";
import { workflowStores } from "./helpers/workflow-stores.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { must } from "./helpers/must.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

const LINEAR_SPEC_YAML = `
workflow:
  id: prov-linear
  version: "1.0.0"
  objective: Test workflow provenance across linear steps
  roles:
    worker:
      preferred_targets: ["worker@rig"]
    reviewer:
      preferred_targets: ["reviewer@rig"]
    orchestrator:
      preferred_targets: ["orch@rig"]
  entry:
    role: worker
  steps:
    - id: build
      actor_role: worker
      allowed_exits: [handoff, waiting, failed]
    - id: review
      actor_role: reviewer
      allowed_exits: [done, failed]
`;

const DAG_SPEC_YAML = `
workflow:
  id: prov-dag
  version: "1.0.0"
  objective: Test workflow provenance across DAG occurrence resume
  roles:
    worker:
      preferred_targets: ["worker@rig"]
    reviewer:
      preferred_targets: ["reviewer@rig"]
    orchestrator:
      preferred_targets: ["orch@rig"]
  entry:
    role: worker
  steps:
    - id: step-a
      actor_role: worker
      depends_on: []
      allowed_exits: [handoff, waiting, failed]
    - id: step-b
      actor_role: reviewer
      depends_on: [step-a]
      allowed_exits: [done, failed]
`;

interface AuthState {
  enforce: ReadonlySet<SeatActingRoute>;
  answer: SeatCredentialAnswer;
}

const seatAnswer = (sessionName: string): SeatCredentialAnswer => ({
  kind: "seat",
  seat: nodeId("seat-1"),
  generation: "gen-1",
  sessionName,
});

function setupWorld(options?: { migrations?: typeof ALL_MIGRATIONS; now?: () => Date }) {
  const priorSelfHostId = getSelfHostId();
  setSelfHostId("host-self");
  const root = mkdtempSync(join(tmpdir(), "81xl-wf-"));
  const linearSpecPath = join(root, "linear.yaml");
  const dagSpecPath = join(root, "dag.yaml");
  writeFileSync(linearSpecPath, LINEAR_SPEC_YAML, "utf8");
  writeFileSync(dagSpecPath, DAG_SPEC_YAML, "utf8");

  const mission = "release-81xl";
  const missionPath = join(root, "missions", mission);
  mkdirSync(missionPath, { recursive: true });
  const project: unknown = parse(readFileSync(new URL("../../../docs/reference/project-release-profile.yaml", import.meta.url), "utf8"));
  writeFileSync(join(root, "project.yaml"), stringify(project));
  writeFileSync(join(missionPath, "mission.yaml"), stringify({ kind: "mission", metadata: { name: mission }, composition: { slices: [] } }));

  const db = createDb();
  migrate(db, options?.migrations ?? ALL_MIGRATIONS);
  const bus = new EventBus(new SqliteRigEventLog(db));
  const queue = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
  queue.attachOutbox(new OutboxHandler(db), noSeatRecordsDirectory);
  const jobs = new SqliteWatchdogJobs(db, systemClock);
  queue.attachWatchdogJobsRepository(jobs);
  const stores = workflowStores(db);
  const runtime = composeWorkflowRuntime({
    ...stores,
    hostRegistryPath: testHostRegistryPath,
    credentialFiles: NO_CREDENTIAL_FILES,
    db,
    inventory: inventoryOver(db),
    workflowSpecs: new SqliteWorkflowSpecs(db),
    eventBus: bus,
    queueRepo: queue,
    watchdogJobsRepo: jobs,
    exceptionDial: {
      hostDefault: () => "orchestrator",
      humanFallbackSeat: "human@kernel",
    },
    clock: clockFrom(options?.now ?? (() => new Date())),
  });

  const auth: AuthState = {
    enforce: new Set(),
    answer: { kind: "absent" },
  };

  const app: Hono<{
    Variables: {
      workflowRuntime: typeof runtime;
      eventBus: typeof bus;
      seatCredentialEnforce: ReadonlySet<SeatActingRoute>;
      seatCredentialAnswer: SeatCredentialAnswer;
    };
  }> = new Hono();
  app.use("*", async (c, next) => {
    c.set("workflowRuntime", runtime);
    c.set("eventBus", bus);
    c.set("seatCredentialEnforce", auth.enforce);
    c.set("seatCredentialAnswer", auth.answer);
    await next();
  });
  app.route("/api/workflow", workflowRoutes());

  cleanups.push(() => {
    setSelfHostId(priorSelfHostId);
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const post = (urlPath: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
    app.request(`/api/workflow${urlPath}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });

  const transitionsFor = (qitemId: string) =>
    db
      .prepare(`SELECT state, actor_session, identity_provenance, transition_note FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id ASC`)
      .all(qitemId) as { state: string; actor_session: string; identity_provenance: string | null; transition_note: string | null }[];

  const trailsFor = (instanceId: string) => new WorkflowStepTrailLog(new SqliteWorkflowStepTrails(db)).listForInstanceInAppendOrder(instanceId);

  return { root, linearSpecPath, dagSpecPath, missionPath, db, queue, runtime, app, auth, post, transitionsFor, trailsFor };
}

function readProvenanceField(obj: unknown, key: string): unknown {
  if (typeof obj !== "object" || obj === null) return undefined;
  return Object.getOwnPropertyDescriptor(obj, key)?.value;
}

describe("workspaces-81xl: workflow identity provenance across all 7 routes, runtime, projector, reconciliation & stores", () => {
  it("records createdByProvenance + trail identityProvenance + queue transitions across instantiate, project, route, resume, and abort (label & enforcing)", async () => {
    const w = setupWorld();

    // 1. Label mode instantiate with DISAGREEING header -> keeps body actor AND stamps claimed:v1 (never transport:v1).
    const instRes = await w.post(
      "/instantiate",
      { specPath: w.linearSpecPath, rootObjective: "Label mode test", createdBySession: "body-creator@rig" },
      { "X-OpenRig-Session": "other-header@rig" },
    );
    expect(instRes.status).toBe(201);
    const instBody = (await instRes.json()) as { instance: { instanceId: string; createdBySession: string }; entryQitemId: string };
    expect(instBody.instance.createdBySession).toBe("body-creator@rig");
    expect(readProvenanceField(instBody.instance, "createdByProvenance")).toBe("claimed:v1");
    expect(w.transitionsFor(instBody.entryQitemId)[0]?.identity_provenance).toBe("claimed:v1");

    // 2. Enforcing mode route with valid seat-credential -> stamps seat-credential:v1 on handoff, new packet creation, and wake.
    w.auth.enforce = parseSeatCredentialEnforce("workflow.route,workflow.project,workflow.resume,workflow.abort,workflow.instantiate").routes;
    w.auth.answer = seatAnswer("router@rig");
    const routeRes = await w.post(
      `/${instBody.instance.instanceId}/route`,
      { toSession: "worker2@rig", actorSession: "body-ignored@rig", reason: "rebalance" },
      { "X-OpenRig-Session": "router@rig" },
    );
    expect(routeRes.status).toBe(200);
    const routeBody = (await routeRes.json()) as { closedPacketId: string; newPacketId: string };
    const oldTransitions = w.transitionsFor(routeBody.closedPacketId);
    expect(oldTransitions[oldTransitions.length - 1]).toMatchObject({
      state: "handed-off",
      actor_session: "router@rig",
      identity_provenance: "seat-credential:v1",
    });
    expect(w.transitionsFor(routeBody.newPacketId)[0]).toMatchObject({
      actor_session: "router@rig",
      identity_provenance: "seat-credential:v1",
    });

    // 3. Enforcing mode project (failed) -> stamps seat-credential:v1 on trail row AND queue transitions (incl. failure exception item).
    w.auth.answer = seatAnswer("worker2@rig");
    const failRes = await w.post(
      "/project",
      {
        instanceId: instBody.instance.instanceId,
        currentPacketId: routeBody.newPacketId,
        exit: "failed",
        resultNote: "build broke",
        actorSession: "worker2@rig",
      },
      { "X-OpenRig-Session": "worker2@rig" },
    );
    expect(failRes.status).toBe(200);
    const trailsAfterFail = w.trailsFor(instBody.instance.instanceId);
    expect(trailsAfterFail).toHaveLength(1);
    expect(trailsAfterFail[0]?.actorSession).toBe("worker2@rig");
    expect(readProvenanceField(trailsAfterFail[0], "identityProvenance")).toBe("seat-credential:v1");
    const failTransitions = w.transitionsFor(routeBody.newPacketId);
    expect(failTransitions[failTransitions.length - 1]?.identity_provenance).toBe("seat-credential:v1");

    // 4. Enforcing mode resume -> stamps seat-credential:v1 on redrive packet & exception closures.
    w.auth.answer = seatAnswer("orch@rig");
    const resumeRes = await w.post(
      `/${instBody.instance.instanceId}/resume`,
      { actorSession: "orch@rig" },
      { "X-OpenRig-Session": "orch@rig" },
    );
    expect(resumeRes.status).toBe(200);
    const resumeBody = (await resumeRes.json()) as { newPacketId: string };
    expect(w.transitionsFor(resumeBody.newPacketId)[0]).toMatchObject({
      actor_session: "orch@rig",
      identity_provenance: "seat-credential:v1",
    });

    // 5. Enforcing mode abort -> stamps seat-credential:v1 on canceled queue transition AND abort trail row.
    w.auth.answer = seatAnswer("cos@rig");
    const abortRes = await w.post(
      `/${instBody.instance.instanceId}/abort`,
      { reason: "operator canceled", actorSession: "cos@rig" },
      { "X-OpenRig-Session": "cos@rig" },
    );
    expect(abortRes.status).toBe(200);
    const abortTransitions = w.transitionsFor(resumeBody.newPacketId);
    expect(abortTransitions[abortTransitions.length - 1]).toMatchObject({
      state: "canceled",
      actor_session: "cos@rig",
      identity_provenance: "seat-credential:v1",
    });
    const trailsAfterAbort = w.trailsFor(instBody.instance.instanceId);
    expect(trailsAfterAbort).toHaveLength(2);
    expect(trailsAfterAbort[1]?.actorSession).toBe("cos@rig");
    expect(readProvenanceField(trailsAfterAbort[1], "identityProvenance")).toBe("seat-credential:v1");

    // 6. Enforcing mode refusal leaves zero state.
    w.auth.answer = { kind: "absent" };
    const refused = await w.post(
      "/instantiate",
      { specPath: w.linearSpecPath, rootObjective: "Must refuse", createdBySession: "unproven@rig" },
      { "X-OpenRig-Session": "unproven@rig" },
    );
    expect(refused.status).toBe(403);
    const allInsts = new WorkflowInstanceStore(new SqliteWorkflowInstances(w.db), clockFrom(() => new Date())).listAll();
    expect(allInsts).toHaveLength(1);
  });

  it("records provenance on instantiate-lifecycle and revision receipts, ignores body identityProvenance spoof, and refuses forged local relay on all 7 routes", async () => {
    const w = setupWorld();
    w.auth.enforce = parseSeatCredentialEnforce("workflow.instantiate-lifecycle,workflow.revision").routes;
    w.auth.answer = seatAnswer("orch@rig");

    // instantiate-lifecycle with seat-credential:v1
    const createRes = await w.post(
      "/instantiate-lifecycle",
      {
        missionPath: w.missionPath,
        operationKey: "op-create-81xl",
        rootObjective: "Lifecycle provenance test",
        createdBySession: "orch@rig",
      },
      { "X-OpenRig-Session": "orch@rig" },
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { instance: { instanceId: string }; entryQitemId: string };
    expect(readProvenanceField(created.instance, "createdByProvenance")).toBe("seat-credential:v1");
    expect(w.transitionsFor(created.entryQitemId)[0]?.identity_provenance).toBe("seat-credential:v1");

    // Modify mission.yaml so revision is compatible, then apply revision in label mode with spoofed body identityProvenance.
    writeFileSync(
      join(w.missionPath, "mission.yaml"),
      stringify({ kind: "mission", metadata: { name: "release-81xl", note: "source-only bump" }, composition: { slices: [] } }),
    );
    const proposalRes = await w.app.request(`/api/workflow/${created.instance.instanceId}/revision`);
    expect(proposalRes.status).toBe(200);
    const proposal = (await proposalRes.json()) as { operationKey: string; expectedVersion: number; proposedDigest: string };

    w.auth.enforce = new Set();
    w.auth.answer = { kind: "absent" };
    const revRes = await w.post(
      `/${created.instance.instanceId}/revision`,
      {
        operationKey: proposal.operationKey,
        expectedVersion: proposal.expectedVersion,
        expectedDigest: proposal.proposedDigest,
        actorSession: "human-claim@rig",
        reason: "adopt updated mission note",
        identityProvenance: "seat-credential:v1",
      },
      { "X-OpenRig-Session": "different-header@rig" },
    );
    expect(revRes.status).toBe(200);
    const revBody = (await revRes.json()) as { receipt: Record<string, unknown>; replayed: boolean };
    expect(revBody.replayed).toBe(false);
    // Must NOT accept body-spoofed seat-credential:v1 or different header's transport:v1.
    expect(revBody.receipt["provenance"]).toBe("claimed:v1");

    // Y4: Revision operation-key replay under a STRONGER credential keeps the first receipt's claimed:v1 stamp!
    w.auth.enforce = parseSeatCredentialEnforce("workflow.revision").routes;
    w.auth.answer = seatAnswer("human-claim@rig");
    const revReplay = await w.post(
      `/${created.instance.instanceId}/revision`,
      {
        operationKey: proposal.operationKey,
        expectedVersion: proposal.expectedVersion,
        expectedDigest: proposal.proposedDigest,
        actorSession: "human-claim@rig",
        reason: "adopt updated mission note",
      },
      { "X-OpenRig-Session": "human-claim@rig" },
    );
    expect(revReplay.status).toBe(200);
    const revReplayBody = (await revReplay.json()) as { receipt: Record<string, unknown>; replayed: boolean };
    expect(revReplayBody.replayed).toBe(true);
    expect(revReplayBody.receipt["provenance"]).toBe("claimed:v1");

    // Forged local relay (local actor + X-OpenRig-Relay) refused 400 on every workflow mutation route.
    w.auth.enforce = new Set();
    const forgedHeaders = {
      "X-OpenRig-Session": "local-seat@rig",
      "X-OpenRig-Relay": "sparky",
      "X-OpenRig-Provenance": "transport:v1",
    };
    for (const [routePath, payload] of [
      ["/instantiate", { specPath: w.linearSpecPath, rootObjective: "x", createdBySession: "local-seat@rig" }],
      ["/instantiate-lifecycle", { missionPath: w.missionPath, operationKey: "op-forged", rootObjective: "x", createdBySession: "local-seat@rig" }],
      ["/project", { instanceId: created.instance.instanceId, currentPacketId: created.entryQitemId, exit: "done", actorSession: "local-seat@rig" }],
      [`/${created.instance.instanceId}/route`, { toSession: "other@rig", actorSession: "local-seat@rig" }],
      [`/${created.instance.instanceId}/resume`, { actorSession: "local-seat@rig" }],
      [`/${created.instance.instanceId}/abort`, { reason: "x", actorSession: "local-seat@rig" }],
      [`/${created.instance.instanceId}/revision`, { operationKey: "k", expectedVersion: 0, expectedDigest: "d", actorSession: "local-seat@rig", reason: "r" }],
    ] as const) {
      const res = await w.post(routePath, { ...payload }, forgedHeaders);
      expect(res.status, `forged relay must refuse 400 on ${routePath}`).toBe(400);
    }
  });

  it("Y3: daemon-initiated overdue resolution and escalation record NULL provenance, never copying creator's seat-credential:v1", async () => {
    let clockMs = Date.now();
    const w = setupWorld({ now: () => new Date(clockMs) });
    w.auth.enforce = parseSeatCredentialEnforce("workflow.instantiate").routes;
    w.auth.answer = seatAnswer("creator@rig");

    const instRes = await w.post(
      "/instantiate",
      { specPath: w.linearSpecPath, rootObjective: "Y3 overdue test", createdBySession: "creator@rig" },
      { "X-OpenRig-Session": "creator@rig" },
    );
    expect(instRes.status).toBe(201);
    const created = (await instRes.json()) as { instance: { instanceId: string }; entryQitemId: string };
    expect(readProvenanceField(created.instance, "createdByProvenance")).toBe("seat-credential:v1");

    // Advance clock past overdue threshold (30h > default stuck threshold) and trigger daemon-initiated overdue escalation.
    clockMs += 30 * 60 * 60 * 1000;
    const storedInst = new WorkflowInstanceStore(new SqliteWorkflowInstances(w.db), clockFrom(() => new Date())).getByIdOrThrow(created.instance.instanceId);
    const verdict = evaluateStepDeadline(storedInst, [must(w.queue.getById(qitemId(created.entryQitemId)))], new Date(clockMs));
    expect(verdict.state).toBe("overdue-unclaimed");
    const ensureStuck = makeEnsureStuckExceptionItem({
      workflowInstances: new SqliteWorkflowInstances(w.db),
      queueRepo: w.queue,
      resolveRoute: () => ({
        position: "orchestrator",
        destinationSession: "orch@rig",
        tier: "mode2",
        humanRouted: false,
        resolvedVia: "workflow-declared",
      }),
    });
    const escalated = await ensureStuck({
      workflowName: "prov-linear",
      workflowVersion: "1.0.0",
      createdBySession: "creator@rig",
      verdict,
    });
    expect(escalated.outcome).toBe("created");
    const excId = must(escalated.qitemId);
    expect(w.transitionsFor(excId)[0]).toMatchObject({
      actor_session: "creator@rig",
      identity_provenance: null,
    });

    // Now advance the step (making the entry packet no longer live) so reconcileStuckExceptions closes the overdue item.
    w.auth.enforce = new Set();
    const handoffRes = await w.post(
      "/project",
      {
        instanceId: created.instance.instanceId,
        currentPacketId: created.entryQitemId,
        exit: "handoff",
        actorSession: "worker@rig",
      },
      { "X-OpenRig-Session": "worker@rig" },
    );
    expect(handoffRes.status).toBe(200);
    const excTransitions = w.transitionsFor(excId);
    const closingTransition = excTransitions[excTransitions.length - 1];
    expect(closingTransition?.state).toBe("done");
    expect(closingTransition?.actor_session).toBe("creator@rig");
    // Y3: MUST be NULL, never creator's seat-credential:v1!
    expect(closingTransition?.identity_provenance).toBeNull();
  });

  it("Y4: waiting replay and failure-occurrence resume replay keep the first provenance stamp and never pollute closureEvidence", async () => {
    const w = setupWorld();

    // Instantiate DAG workflow.
    const instRes = await w.post(
      "/instantiate",
      { specPath: w.dagSpecPath, rootObjective: "Y4 replay test", createdBySession: "orch@rig" },
      { "X-OpenRig-Session": "orch@rig" },
    );
    expect(instRes.status).toBe(201);
    const created = (await instRes.json()) as { instance: { instanceId: string }; entryQitemId: string };

    // 1. Linear waiting exit as claimed:v1 with user evidence containing an identityProvenance-like key.
    const linearInstRes = await w.post(
      "/instantiate",
      { specPath: w.linearSpecPath, rootObjective: "Y4 waiting replay test", createdBySession: "orch@rig" },
      { "X-OpenRig-Session": "orch@rig" },
    );
    expect(linearInstRes.status).toBe(201);
    const linearCreated = (await linearInstRes.json()) as { instance: { instanceId: string }; entryQitemId: string };

    const userEvidence = { note: "waiting on CI", identityProvenance: "user-supplied-custom-key" };
    const wait1 = await w.post("/project", {
      instanceId: linearCreated.instance.instanceId,
      currentPacketId: linearCreated.entryQitemId,
      exit: "waiting",
      resultNote: "waiting for check",
      blockedOn: "ci-job-1",
      closureEvidence: userEvidence,
      actorSession: "worker@rig",
    });
    expect(wait1.status).toBe(200);
    expect(w.trailsFor(linearCreated.instance.instanceId)).toHaveLength(1);
    expect(readProvenanceField(w.trailsFor(linearCreated.instance.instanceId)[0], "identityProvenance")).toBe("claimed:v1");
    expect(w.trailsFor(linearCreated.instance.instanceId)[0]?.closureEvidence).toEqual(userEvidence);

    // Replay identical waiting decision under seat-credential:v1 -> absorbed, zero duplicate rows, original stamp kept.
    w.auth.enforce = parseSeatCredentialEnforce("workflow.project,workflow.resume").routes;
    w.auth.answer = seatAnswer("worker@rig");
    const wait2 = await w.post(
      "/project",
      {
        instanceId: linearCreated.instance.instanceId,
        currentPacketId: linearCreated.entryQitemId,
        exit: "waiting",
        resultNote: "waiting for check",
        blockedOn: "ci-job-1",
        closureEvidence: userEvidence,
        actorSession: "worker@rig",
      },
      { "X-OpenRig-Session": "worker@rig" },
    );
    expect(wait2.status).toBe(200);
    const trailsAfterWaitReplay = w.trailsFor(linearCreated.instance.instanceId);
    expect(trailsAfterWaitReplay).toHaveLength(1);
    expect(readProvenanceField(trailsAfterWaitReplay[0], "identityProvenance")).toBe("claimed:v1");
    expect(trailsAfterWaitReplay[0]?.closureEvidence).toEqual(userEvidence);

    // 2. Fail the DAG step -> creates unresolved failure occurrence.
    const failRes = await w.post(
      "/project",
      {
        instanceId: created.instance.instanceId,
        currentPacketId: created.entryQitemId,
        exit: "failed",
        resultNote: "transient error",
        actorSession: "worker@rig",
      },
      { "X-OpenRig-Session": "worker@rig" },
    );
    expect(failRes.status).toBe(200);

    // Resume occurrence first as claimed:v1.
    w.auth.enforce = new Set();
    w.auth.answer = { kind: "absent" };
    const res1 = await w.post(`/${created.instance.instanceId}/resume`, {
      occurrenceId: created.entryQitemId,
      decision: "retry-once",
      actorSession: "orch@rig",
    });
    expect(res1.status).toBe(200);
    const res1Body = (await res1.json()) as { newPacketId: string; absorbedReplay?: boolean };
    expect(res1Body.absorbedReplay).toBeUndefined();
    expect(w.transitionsFor(res1Body.newPacketId)[0]?.identity_provenance).toBe("claimed:v1");

    // Replay same occurrence resume under seat-credential:v1 -> absorbedReplay: true, original claimed:v1 kept!
    w.auth.enforce = parseSeatCredentialEnforce("workflow.resume").routes;
    w.auth.answer = seatAnswer("orch@rig");
    const res2 = await w.post(
      `/${created.instance.instanceId}/resume`,
      {
        occurrenceId: created.entryQitemId,
        decision: "retry-once",
        actorSession: "orch@rig",
      },
      { "X-OpenRig-Session": "orch@rig" },
    );
    expect(res2.status).toBe(200);
    const res2Body = (await res2.json()) as { newPacketId: string; absorbedReplay?: boolean };
    expect(res2Body.absorbedReplay).toBe(true);
    expect(res2Body.newPacketId).toBe(res1Body.newPacketId);
    expect(w.transitionsFor(res1Body.newPacketId)[0]?.identity_provenance).toBe("claimed:v1");
  });

  it("Y2 migration: pre-148 rows stay NULL with no backfill, post-148 rows record provenance, and damaged enum refuses on decision read / marks on listing", async () => {
    const pre148 = ALL_MIGRATIONS.filter((m) => m.name !== "148_workflow_identity_provenance.sql");
    const w = setupWorld({ migrations: pre148 });

    // Populate instance + trail BEFORE migration 148 exists.
    const instRes = await w.post("/instantiate", {
      specPath: w.linearSpecPath,
      rootObjective: "Pre-148 legacy row",
      createdBySession: "legacy-creator@rig",
    });
    expect(instRes.status).toBe(201);
    const legacy = (await instRes.json()) as { instance: { instanceId: string }; entryQitemId: string };
    const projRes = await w.post("/project", {
      instanceId: legacy.instance.instanceId,
      currentPacketId: legacy.entryQitemId,
      exit: "handoff",
      actorSession: "legacy-worker@rig",
    });
    expect(projRes.status).toBe(200);

    // Apply migration 148 forward onto the populated DB.
    migrate(w.db, ALL_MIGRATIONS);

    const store = new WorkflowInstanceStore(new SqliteWorkflowInstances(w.db), clockFrom(() => new Date()));
    const legacyInstance = store.getByIdOrThrow(legacy.instance.instanceId);
    expect(readProvenanceField(legacyInstance, "createdByProvenance")).toBeNull();
    const legacyTrails = w.trailsFor(legacy.instance.instanceId);
    expect(legacyTrails).toHaveLength(1);
    expect(readProvenanceField(legacyTrails[0], "identityProvenance")).toBeNull();

    // New post-148 write is distinct from legacy NULL.
    const postRes = await w.post("/instantiate", {
      specPath: w.linearSpecPath,
      rootObjective: "Post-148 claimed row",
      createdBySession: "new-creator@rig",
    });
    expect(postRes.status).toBe(201);
    const postBody = (await postRes.json()) as { instance: { instanceId: string } };
    const freshInstance = store.getByIdOrThrow(postBody.instance.instanceId);
    expect(readProvenanceField(freshInstance, "createdByProvenance")).toBe("claimed:v1");

    // Damaged provenance enum in workflow_instances: decision read throws UnreadableRowError; listing marks unreadable.
    w.db.prepare(`UPDATE workflow_instances SET created_by_provenance = 'bogus:v9' WHERE instance_id = ?`).run(postBody.instance.instanceId);
    expect(() => store.getById(postBody.instance.instanceId)).toThrow(UnreadableRowError);
    const marked = store.listAll("mark").find((i) => i.instanceId === postBody.instance.instanceId);
    expect(marked?.unreadable).toContain("created_by_provenance");
    expect(readProvenanceField(marked, "createdByProvenance")).toBeNull();

    // Damaged provenance enum in workflow_step_trails: refuses via UnreadableRowError (never silently proven).
    w.db.prepare(`UPDATE workflow_step_trails SET identity_provenance = 'forged:v99' WHERE instance_id = ?`).run(legacy.instance.instanceId);
    expect(() => w.trailsFor(legacy.instance.instanceId)).toThrow(UnreadableRowError);

    // Old-binary write after migration 148 (omits nullable columns) reads back as NULL, never claimed:v1 or proven.
    w.db.prepare(
      `INSERT INTO workflow_instances (instance_id, workflow_name, workflow_version, created_by_session, created_at, status, current_frontier_json, current_step_id, hop_count)
       VALUES ('old-bin-inst', 'prov-linear', '1.0.0', 'old-bin@rig', '2026-12-08T00:00:00.000Z', 'active', '[]', 'build', 0)`,
    ).run();
    const oldBinRow = store.getByIdOrThrow("old-bin-inst");
    expect(oldBinRow.createdByProvenance).toBeNull();
  });

  it("exposes provenance through GET /:id, GET /:id/trace, GET /operations/:key, preserves instantiate-lifecycle replay stamp, and stamps valid relay:v1 and origin-unknown:v1", async () => {
    const w = setupWorld();

    // 1. Instantiate lifecycle via valid relay:v1
    const relRes = await w.post(
      "/instantiate-lifecycle",
      {
        missionPath: w.missionPath,
        operationKey: "op-relay-81xl",
        rootObjective: "Relayed lifecycle",
        createdBySession: "peer-orch@peer-rig@sparky",
      },
      {
        "X-OpenRig-Session": "peer-orch@peer-rig@sparky",
        "X-OpenRig-Relay": "sparky",
        "X-OpenRig-Provenance": "seat-credential:v1",
      },
    );
    expect(relRes.status).toBe(201);
    const relBody = (await relRes.json()) as { instance: { instanceId: string }; entryQitemId: string };
    expect(readProvenanceField(relBody.instance, "createdByProvenance")).toBe("relay:v1");

    // Y4: instantiate-lifecycle operation-key replay under a different provenance keeps the first relay:v1 stamp!
    const relReplay = await w.post(
      "/instantiate-lifecycle",
      {
        missionPath: w.missionPath,
        operationKey: "op-relay-81xl",
        rootObjective: "Relayed lifecycle",
        createdBySession: "peer-orch@peer-rig@sparky",
      },
      { "X-OpenRig-Origin-Unknown": "true" },
    );
    expect(relReplay.status).toBe(200);
    const relReplayBody = (await relReplay.json()) as { instance: { createdByProvenance: unknown }; replayed: boolean };
    expect(relReplayBody.replayed).toBe(true);
    expect(relReplayBody.instance.createdByProvenance).toBe("relay:v1");

    // Consumer readback: GET /:id, GET /:id/trace, GET /operations/:key
    const showRes = await w.app.request(`/api/workflow/${relBody.instance.instanceId}`);
    expect(showRes.status).toBe(200);
    expect(readProvenanceField(await showRes.json(), "createdByProvenance")).toBe("relay:v1");

    const opRes = await w.app.request("/api/workflow/operations/op-relay-81xl");
    expect(opRes.status).toBe(200);
    const opJson = (await opRes.json()) as { receipt: Record<string, unknown>; instance: Record<string, unknown> };
    expect(opJson.receipt["provenance"]).toBe("relay:v1");
    expect(opJson.instance["createdByProvenance"]).toBe("relay:v1");

    // 2. Abort with X-OpenRig-Origin-Unknown: true -> stamps origin-unknown:v1 on trail + trace consumer
    const abortRes = await w.post(
      `/${relBody.instance.instanceId}/abort`,
      { reason: "origin-unknown abort", actorSession: "anon@rig" },
      { "X-OpenRig-Origin-Unknown": "true" },
    );
    expect(abortRes.status).toBe(200);
    const traceRes = await w.app.request(`/api/workflow/${relBody.instance.instanceId}/trace`);
    expect(traceRes.status).toBe(200);
    const traceJson = (await traceRes.json()) as { instance: Record<string, unknown>; trail: Record<string, unknown>[] };
    expect(traceJson.instance["createdByProvenance"]).toBe("relay:v1");
    expect(traceJson.trail).toHaveLength(1);
    expect(traceJson.trail[0]?.["identityProvenance"]).toBe("origin-unknown:v1");
  });

  it("transaction fault after queue transition rolls back queue transition, trail, and provenance atomically", async () => {
    const w = setupWorld();
    const instRes = await w.post(
      "/instantiate",
      { specPath: w.linearSpecPath, rootObjective: "Atomicity test", createdBySession: "orch@rig" },
      { "X-OpenRig-Session": "orch@rig" },
    );
    expect(instRes.status).toBe(201);
    const created = (await instRes.json()) as { instance: { instanceId: string }; entryQitemId: string };
    const beforeTransitions = w.transitionsFor(created.entryQitemId).length;

    // Trigger an abort with a failing SQLite trigger on workflow_step_trails so queue update runs first and then throws.
    w.db.exec(`CREATE TRIGGER fail_trail_insert BEFORE INSERT ON workflow_step_trails BEGIN SELECT RAISE(ABORT, 'injected_trail_fault'); END;`);
    w.auth.enforce = parseSeatCredentialEnforce("workflow.abort").routes;
    w.auth.answer = seatAnswer("cos@rig");
    const abortRes = await w.post(
      `/${created.instance.instanceId}/abort`,
      { reason: "rollback test", actorSession: "cos@rig" },
      { "X-OpenRig-Session": "cos@rig" },
    );
    expect(abortRes.status).toBe(500);
    // Queue transition, trail, and instance status all rolled back cleanly.
    expect(w.transitionsFor(created.entryQitemId)).toHaveLength(beforeTransitions);
    expect(w.trailsFor(created.instance.instanceId)).toHaveLength(0);
    const afterInst = new WorkflowInstanceStore(new SqliteWorkflowInstances(w.db), clockFrom(() => new Date())).getByIdOrThrow(created.instance.instanceId);
    expect(afterInst.status).toBe("active");
    expect(afterInst.createdByProvenance).toBe("transport:v1");
  });

  it("F1 regression: relayed label-mode request with disagreeing body actor stamps claimed:v1 (or origin-unknown:v1 when X-OpenRig-Origin-Unknown=true), never relay:v1", async () => {
    const w = setupWorld();

    // 1. Relayed label-mode /instantiate with X-OpenRig-Provenance: seat-credential:v1 and disagreeing body actor -> claimed:v1.
    const instRes = await w.post(
      "/instantiate",
      { specPath: w.linearSpecPath, rootObjective: "F1 relay mismatch instantiate", createdBySession: "impostor@rig" },
      {
        "X-OpenRig-Session": "peer-op@peer-rig@sparky",
        "X-OpenRig-Relay": "sparky",
        "X-OpenRig-Provenance": "seat-credential:v1",
      },
    );
    expect(instRes.status).toBe(201);
    const created = (await instRes.json()) as { instance: { instanceId: string; createdBySession: string }; entryQitemId: string };
    expect(created.instance.createdBySession).toBe("impostor@rig");
    expect(readProvenanceField(created.instance, "createdByProvenance")).toBe("claimed:v1");
    expect(w.transitionsFor(created.entryQitemId)[0]).toMatchObject({
      actor_session: "impostor@rig",
      identity_provenance: "claimed:v1",
    });

    // 2. Relayed label-mode /:id/abort with X-OpenRig-Provenance: transport:v1 and disagreeing body actor -> claimed:v1.
    const abortRes = await w.post(
      `/${created.instance.instanceId}/abort`,
      { reason: "F1 relay mismatch abort", actorSession: "impostor-aborter@rig" },
      {
        "X-OpenRig-Session": "peer-op@peer-rig@sparky",
        "X-OpenRig-Relay": "sparky",
        "X-OpenRig-Provenance": "transport:v1",
      },
    );
    expect(abortRes.status).toBe(200);
    const trails = w.trailsFor(created.instance.instanceId);
    expect(trails).toHaveLength(1);
    expect(trails[0]?.actorSession).toBe("impostor-aborter@rig");
    expect(readProvenanceField(trails[0], "identityProvenance")).toBe("claimed:v1");

    // 3. Relayed label-mode mismatch WITH X-OpenRig-Origin-Unknown: true -> origin-unknown:v1 (X3 preserved).
    const unknownRes = await w.post(
      "/instantiate",
      { specPath: w.linearSpecPath, rootObjective: "F1 relay mismatch origin-unknown", createdBySession: "impostor2@rig" },
      {
        "X-OpenRig-Session": "peer-op@peer-rig@sparky",
        "X-OpenRig-Relay": "sparky",
        "X-OpenRig-Provenance": "seat-credential:v1",
        "X-OpenRig-Origin-Unknown": "true",
      },
    );
    expect(unknownRes.status).toBe(201);
    const unknownCreated = (await unknownRes.json()) as { instance: { createdBySession: string } };
    expect(unknownCreated.instance.createdBySession).toBe("impostor2@rig");
    expect(readProvenanceField(unknownCreated.instance, "createdByProvenance")).toBe("origin-unknown:v1");
  });

  it("Note 3 regression: recoverGraphOperation refuses a revision receipt whose stored provenance is outside IDENTITY_PROVENANCES", async () => {
    const w = setupWorld();
    const createRes = await w.post(
      "/instantiate-lifecycle",
      {
        missionPath: w.missionPath,
        operationKey: "op-note3-create",
        rootObjective: "Note 3 damaged receipt provenance",
        createdBySession: "orch@rig",
      },
      { "X-OpenRig-Session": "orch@rig" },
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { instance: { instanceId: string } };

    writeFileSync(
      join(w.missionPath, "mission.yaml"),
      stringify({ kind: "mission", metadata: { name: "release-81xl", note: "note3-bump" }, composition: { slices: [] } }),
    );
    const proposalRes = await w.app.request(`/api/workflow/${created.instance.instanceId}/revision`);
    expect(proposalRes.status).toBe(200);
    const proposal = (await proposalRes.json()) as { operationKey: string; expectedVersion: number; proposedDigest: string };

    const revRes = await w.post(
      `/${created.instance.instanceId}/revision`,
      {
        operationKey: proposal.operationKey,
        expectedVersion: proposal.expectedVersion,
        expectedDigest: proposal.proposedDigest,
        actorSession: "orch@rig",
        reason: "adopt note3 bump",
      },
      { "X-OpenRig-Session": "orch@rig" },
    );
    expect(revRes.status).toBe(200);

    // Hand-corrupt revisionHistory[0].provenance to a bogus enum string.
    const row = w.db.prepare("SELECT lifecycle_binding_json FROM workflow_instances WHERE instance_id = ?").get(created.instance.instanceId) as { lifecycle_binding_json: string };
    const corrupted = row.lifecycle_binding_json.replace('"provenance":"transport:v1"', '"provenance":"bogus:v9"');
    expect(corrupted).not.toBe(row.lifecycle_binding_json);
    w.db.prepare("UPDATE workflow_instances SET lifecycle_binding_json = ? WHERE instance_id = ?").run(corrupted, created.instance.instanceId);

    const opRes = await w.app.request(`/api/workflow/operations/${proposal.operationKey}`);
    expect(opRes.status).toBe(422);
    const opBody = (await opRes.json()) as { code: string; table: string; columns?: string[] };
    expect(opBody.code).toBe("saved_row_unreadable");
    expect(opBody.table).toBe("workflow_instances");
    expect(opBody.columns).toContain("lifecycle_binding_json");
  });

  it("R54b F1: enforcing workflow.revision refuses unproven header with 403 seat_credential_required before touching truthy non-string actorSession (1 and {})", async () => {
    const w = setupWorld();
    w.auth.enforce = parseSeatCredentialEnforce("workflow.revision").routes;
    w.auth.answer = { kind: "absent" };
    for (const actorSession of [1, {}]) {
      const res = await w.post(
        "/missing-instance/revision",
        {
          operationKey: `r54b-f1-${typeof actorSession}`,
          expectedVersion: 1,
          expectedDigest: "d",
          actorSession,
          reason: "r54b enforcing credential order pin",
        },
        { "X-OpenRig-Session": "unproven@rig" },
      );
      expect(res.status, `actorSession=${JSON.stringify(actorSession)}`).toBe(403);
      expect(await res.json()).toMatchObject({ error: "seat_credential_required" });
    }
  });
});
