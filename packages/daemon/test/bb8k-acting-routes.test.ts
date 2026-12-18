import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
import { clockReading } from "./helpers/clock-reading.js";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { SqliteMissionControlActionStore } from "../src/adapters/sqlite-mission-control-action-store.js";
import { MissionControlWriteContract, type MissionControlActionResult } from "../src/domain/mission-control/mission-control-write-contract.js";
import { SqliteMissionControlWriteStore } from "../src/adapters/sqlite-mission-control-write-store.js";
import { workflowRoutes } from "../src/routes/workflow.js";
import { missionControlRoutes } from "../src/routes/mission-control.js";
import { parseSeatCredentialEnforce } from "../src/domain/seat-identity/seat-acting-routes.js";
import type { SeatCredentialAnswer } from "../src/domain/seat-identity/seat-credentials.js";
import type { WorkflowInstance, WorkflowSpecRow } from "../src/domain/workflow/workflow-types.js";
import { nodeId } from "../src/domain/node-id.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { workflowStores } from "./helpers/workflow-stores.js";

const routes = [
  { id: "workflow.project", path: "/api/workflow/project", body: { instanceId: "i", currentPacketId: "q", exit: "done", actorSession: "me@rig" } },
  { id: "workflow.route", path: "/api/workflow/i/route", body: { toSession: "other@rig", actorSession: "me@rig" } },
  { id: "workflow.resume", path: "/api/workflow/i/resume", body: { actorSession: "me@rig" } },
  { id: "workflow.abort", path: "/api/workflow/i/abort", body: { reason: "reason", actorSession: "me@rig" } },
  { id: "workflow.instantiate", path: "/api/workflow/instantiate", body: { specPath: "p", rootObjective: "goal", createdBySession: "me@rig" } },
  { id: "workflow.instantiate-lifecycle", path: "/api/workflow/instantiate-lifecycle", body: { missionPath: "p", operationKey: "key", rootObjective: "goal", createdBySession: "me@rig" } },
  { id: "workflow.revision", path: "/api/workflow/i/revision", body: { actorSession: "me@rig", operationKey: "key", reason: "reason", expectedVersion: 1, expectedDigest: "d" } },
  { id: "mission-control.action", path: "/api/mission-control/action", body: { verb: "resolve", qitemId: "q", actorSession: "me@rig", decision: "yes" } },
] as const;

const STUB_INSTANCE: WorkflowInstance = {
  instanceId: "i",
  workflowName: "wf",
  workflowVersion: "1",
  createdBySession: "me@rig",
  createdByProvenance: null,
  createdAt: "2026-07-08T14:00:00.000Z",
  status: "active",
  currentFrontier: [],
  currentStepId: null,
  hopCount: 0,
  fallbackSynthesis: null,
  lastContinuationDecision: null,
  completedAt: null,
  version: 1,
  resumeCount: 0,
  hopsBaseline: 0,
  boundRig: null,
  lifecycleOperationKey: null,
  compiledInputDigest: null,
  lifecycleBinding: null,
};

const STUB_SPEC: WorkflowSpecRow = {
  specId: "spec-1",
  name: "wf",
  version: "1",
  purpose: null,
  targetRig: null,
  spec: { id: "wf", version: "1", roles: {}, steps: [] },
  coordinationTerminalTurnRule: "hot_potato",
  sourcePath: "p",
  sourceHash: "h",
  cachedAt: "2026-07-08T14:00:00.000Z",
};

const STUB_ACTION: MissionControlActionResult = {
  actionId: "act-1",
  verb: "resolve",
  qitemId: qitemId("q"),
  closedQitem: null,
  createdQitemId: null,
  notifyAttempted: false,
  notifyResult: null,
  auditedAt: "2026-07-08T14:00:00.000Z",
};

const seatAnswer = (sessionName: string): SeatCredentialAnswer => ({
  kind: "seat",
  seat: nodeId(`seat-${sessionName}`),
  generation: "gen-1",
  sessionName,
});

const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

type Route = (typeof routes)[number];
function world(enforce: string, answer: SeatCredentialAnswer = { kind: "absent" }) {
  const db = createDb();
  databases.push(db);
  migrate(db, ALL_MIGRATIONS);
  const bus = new EventBus(new SqliteRigEventLog(db));
  const queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
  const runtime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()),
    ...workflowStores(db),
    hostRegistryPath: testHostRegistryPath,
    credentialFiles: NO_CREDENTIAL_FILES,
    exceptionDial: { hostDefault: () => null, humanFallbackSeat: "human@host" },
    db,
    inventory: inventoryOver(db),
    workflowSpecs: new SqliteWorkflowSpecs(db),
    eventBus: bus,
    queueRepo,
  });
  const actionLog = new MissionControlActionLog(new SqliteMissionControlActionStore(db));
  const writeContract = new MissionControlWriteContract({ clock: clockReading(() => new Date()),
    store: new SqliteMissionControlWriteStore({ db, eventBus: bus, queueRepo, actionLog }),
    queueRepo,
  });
  const writes: unknown[] = [];
  vi.spyOn(runtime, "project").mockImplementation((input) => {
    writes.push(input);
    return Promise.resolve({ instance: STUB_INSTANCE, closurePriorPacketId: qitemId("q"), closureReason: "done", nextQitemId: null, nextOwnerSession: null, nextStepId: null, emittedEventTypes: [] });
  });
  vi.spyOn(runtime, "route").mockImplementation((input) => {
    writes.push(input);
    return Promise.resolve({ instanceId: "i", stepId: null, closedPacketId: qitemId("q"), newPacketId: qitemId("q2"), fromSession: "me@rig", toSession: "other@rig", instanceStatus: "active" });
  });
  vi.spyOn(runtime, "resume").mockImplementation((input) => {
    writes.push(input);
    return Promise.resolve({ instanceId: "i", stepId: "s1", newPacketId: qitemId("q2"), ownerSession: "me@rig", resumeCount: 1, exceptionItemsClosed: 0 });
  });
  vi.spyOn(runtime, "abort").mockImplementation((input) => {
    writes.push(input);
    return Promise.resolve({ instanceId: "i", closedPacketIds: [], status: "aborted" });
  });
  vi.spyOn(runtime, "instantiate").mockImplementation((input) => {
    writes.push(input);
    return Promise.resolve({ instance: STUB_INSTANCE, spec: STUB_SPEC, entryQitemId: qitemId("q1"), entryOwnerSession: "me@rig", advisories: [] });
  });
  vi.spyOn(runtime, "instantiateLifecycle").mockImplementation((input) => {
    writes.push(input);
    return Promise.resolve({
      instance: STUB_INSTANCE,
      spec: STUB_SPEC,
      entryQitemId: qitemId("q1"),
      entryOwnerSession: "me@rig",
      advisories: [],
      compilation: {
        readiness: { revision: "r", state: "ready", issues: [], slices: [], historicalStatus: null },
        version: 1,
        eligible: true,
        identity: { project: "p", mission: "m", lifecycleProfile: null },
        operationKeyInput: "key",
        compiledInputDigest: "d",
        sources: [],
        dependencies: [],
        graphSource: { mode: "legacy-mission", profileSource: null, missionSource: null, requiredSteps: [] },
        workflowSpec: STUB_SPEC.spec,
        advisories: [],
        unknowns: [],
      },
    });
  });
  vi.spyOn(runtime, "reviseGraph").mockImplementation((input) => {
    writes.push(input);
    return { kind: "revision", receipt: {}, instance: STUB_INSTANCE, replayed: false };
  });
  vi.spyOn(writeContract, "act").mockImplementation((input) => {
    writes.push(input);
    return Promise.resolve(STUB_ACTION);
  });
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("workflowRuntime", runtime);
    c.set("missionControlWriteContract", writeContract);
    c.set("seatCredentialAnswer", answer);
    c.set("seatCredentialEnforce", parseSeatCredentialEnforce(enforce).routes);
    await next();
  });
  app.route("/api/workflow", workflowRoutes());
  app.route("/api/mission-control", missionControlRoutes());
  const call = (route: Route, headers: Record<string, string> = { "X-OpenRig-Session": "me@rig" }, body: Record<string, unknown> = route.body) => app.request(route.path, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  return { call, writes };
}

describe.each(routes)("acting identity before write on $id", (route) => {
  it("refuses an unproven seat without invoking the mutation", async () => {
    const w = world(route.id);
    const res = await w.call(route);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "seat_credential_required" });
    expect(w.writes).toEqual([]);
  });
  it("refuses another seat's credential before the mutation", async () => {
    const w = world(route.id, seatAnswer("other@rig"));
    const res = await w.call(route);
    expect(res.status).toBe(403);
    expect(w.writes).toEqual([]);
  });
  it("accepts the proven seat and uses its actor", async () => {
    const w = world(route.id, seatAnswer("me@rig"));
    const res = await w.call(route);
    expect(res.status).toBeLessThan(400);
    expect(w.writes).toHaveLength(1);
    const field = route.id.startsWith("workflow.instantiate") ? "createdBySession" : "actorSession";
    expect(w.writes[0]).toMatchObject({ [field]: "me@rig" });
  });
  it("uses the proven header seat when the body names another actor", async () => {
    const w = world(route.id, seatAnswer("me@rig"));
    const field = route.id.startsWith("workflow.instantiate") ? "createdBySession" : "actorSession";
    const res = await w.call(route, { "X-OpenRig-Session": "me@rig" }, { ...route.body, [field]: "other@rig" });
    expect(res.status).toBeLessThan(400);
    expect(w.writes).toHaveLength(1);
    expect(w.writes[0]).toMatchObject({ [field]: "me@rig" });
  });
  // workspaces-06u5: no header, no credential and no actor in the body: nothing names who acts, so the caller is asked for one.
  it("requires an actor when header, credential and body actor are all absent", async () => {
    const w = world(route.id);
    const field = route.id.startsWith("workflow.instantiate") ? "createdBySession" : "actorSession";
    const bodyWithoutActor = Object.fromEntries(Object.entries(route.body as Record<string, unknown>).filter(([key]) => key !== field));
    const res = await w.call(route, {}, bodyWithoutActor);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "actor_required" });
    expect(w.writes).toEqual([]);
  });
  // workspaces-06u5 (named design point): a headerless body actor from a trusted peer acts as claimed:v1; it needed a held bearer before.
  it("accepts a headerless body actor from a trusted peer, with no bearer", async () => {
    const w = world(route.id);
    const res = await w.call(route, {});
    expect(res.status).toBeLessThan(400);
    expect(w.writes).toHaveLength(1);
  });
  it("label mode does not refuse or replace the body actor with a different header", async () => {
    const w = world("", { kind: "unknown" });
    const res = await w.call(route, { "X-OpenRig-Session": "other@rig" });
    expect(res.status).toBeLessThan(400);
    expect(w.writes).toHaveLength(1);
    const field = route.id.startsWith("workflow.instantiate") ? "createdBySession" : "actorSession";
    expect(w.writes[0]).toMatchObject({ [field]: route.id === "mission-control.action" ? "other@rig" : "me@rig" });
  });
  it("label mode preserves a headerless body actor, even with an unknown credential", async () => {
    const w = world("", { kind: "unknown" });
    const res = await w.call(route, {});
    expect(res.status).toBeLessThan(400);
    expect(w.writes).toHaveLength(1);
    const field = route.id.startsWith("workflow.instantiate") ? "createdBySession" : "actorSession";
    expect(w.writes[0]).toMatchObject({ [field]: "me@rig" });
  });
  it("a headerless live credential identifies its own actor", async () => {
    const w = world(route.id, seatAnswer("me@rig"));
    const res = await w.call(route, {});
    expect(res.status).toBeLessThan(400);
    expect(w.writes).toHaveLength(1);
  });
  it("refuses an unknown headerless credential before mutation", async () => {
    const w = world(route.id, { kind: "unknown" });
    const res = await w.call(route, {});
    expect(res.status).toBe(403);
    expect(w.writes).toEqual([]);
  });
  it("refuses a headerless credential naming another actor, before mutation", async () => {
    const w = world(route.id, seatAnswer("other@rig"));
    const res = await w.call(route, {});
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "seat_credential_mismatch" });
    expect(w.writes).toEqual([]);
  });

});
