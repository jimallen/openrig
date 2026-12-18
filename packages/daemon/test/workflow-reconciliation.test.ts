import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
import { nodeExecutionViewFiles } from "../src/adapters/node-execution-view-files.js";
import { SqliteExecutionViewSessions } from "../src/adapters/sqlite-execution-view-sessions.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import YAML from "yaml";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { sqliteQueuePorts, composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import type { WorkflowRuntime } from "../src/domain/workflow/workflow-runtime.js";
import { composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { inspectGraph, reviseGraph, recoverGraphOperation } from "../src/domain/workflow/workflow-reconciliation.js";
import { nodeLifecycleFiles } from "../src/adapters/node-lifecycle-files.js";
import { buildExecutionView } from "../src/domain/execution-view.js";
import { workflowRoutes } from "../src/routes/workflow.js";
import { Hono } from "hono";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { WorkflowSpecCache } from "../src/domain/workflow/workflow-spec-cache.js";
import { workflowStores } from "./helpers/workflow-stores.js";
import { instanceStoreOf } from "./helpers/workflow-stores.js";
import { SqliteWorkflowInstances } from "../src/adapters/sqlite-workflow-instances.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { must } from "./helpers/must.js";

interface TestStep {
  id: string;
  objective?: string;
  depends_on?: string[];
  actor_role?: string;
  allowed_exits?: string[];
}

interface TestWorkflow {
  entry?: { role: string };
  roles?: Record<string, { preferred_targets: string[] }>;
  steps: TestStep[];
  exception_routing?: Record<string, string>;
}

interface TestProject {
  kind: string;
  metadata: { id: string };
  lifecycle: {
    profile: string;
    profiles: {
      release: {
        required_steps: string[];
        workflow: TestWorkflow & {
          entry: { role: string };
          roles: { owner: { preferred_targets: string[] } };
        };
      };
    };
  };
}

interface TestPlan {
  kind: string;
  metadata: { name: string };
  composition: { slices: { ref: string; order: number }[] };
  sdlc: { catalog: { address: string } };
  lifecycle: { profile: string; mode: string; workflow: TestWorkflow };
}

describe("one preserved running graph and recoverable revision decision", () => {
  let db: ReturnType<typeof createDb>, bus: EventBus, queue: ComposedQueueRepository, runtime: WorkflowRuntime;
  let root: string, mission: string, project: TestProject, plan: TestPlan;
  let sends: string[];
  const write = (file: string, value: unknown) => { writeFileSync(file, YAML.stringify(value)); };
  const save = () => { write(join(root, "project.yaml"), project); write(join(mission, "mission.yaml"), plan); };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "graph-revision-")); mission = join(root, "missions", "trial");
    mkdirSync(join(mission, "slices", "01-child"), { recursive: true });
    project = { kind: "project", metadata: { id: "trial" }, lifecycle: { profile: "release", profiles: { release: { required_steps: ["plan", "finish"], workflow: {
      entry: { role: "owner" }, roles: { owner: { preferred_targets: ["owner@rig"] } },
      steps: [
        { id: "plan", actor_role: "owner", depends_on: [], allowed_exits: ["handoff"], objective: "Choose" },
        { id: "build", actor_role: "owner", depends_on: ["plan"], allowed_exits: ["handoff", "waiting"], objective: "Build" },
        { id: "finish", actor_role: "owner", depends_on: ["build"], allowed_exits: ["done"], objective: "Judge" },
      ],
    } } } } };
    plan = { kind: "mission", metadata: { name: "trial" }, composition: { slices: [{ ref: "slices/01-child/slice.yaml", order: 10 }] }, sdlc: { catalog: { address: "first.md" } }, lifecycle: { profile: "release", mode: "extend", workflow: { steps: [] } } };
    write(join(mission, "slices", "01-child", "slice.yaml"), { kind: "slice", metadata: { id: "child" }, composition: { mission: "../../mission.yaml" } });
    save(); db = createDb(); migrate(db, ALL_MIGRATIONS);
    db.prepare("INSERT INTO rigs(id,name) VALUES('r','rig')").run();
    bus = new EventBus(new SqliteRigEventLog(db)); sends = [];
    queue = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true, transport: { send: (_to, message) => { sends.push(message); return Promise.resolve({ ok: true, verified: true }); } } });
    queue.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
    runtime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()), ...workflowStores(db), hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES, db, inventory: inventoryOver(db), workflowSpecs: new SqliteWorkflowSpecs(db), eventBus: bus, queueRepo: queue });
  });
  afterEach(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const steps = () => project.lifecycle.profiles.release.workflow.steps;
  async function progressed(key = "entry") {
    const run = await runtime.instantiateLifecycle({ missionPath: mission, operationKey: key, rootObjective: "Safely adapt", createdBySession: "owner@rig" });
    await runtime.project({ instanceId: run.instance.instanceId, currentPacketId: run.entryQitemId, actorSession: "owner@rig", exit: "handoff", closureEvidence: { evidence_ref: "plan.md" } });
    return runtime.instanceStore.getByIdOrThrow(run.instance.instanceId);
  }
  const apply = (id: string, key?: string) => {
    const v = inspectGraph(instanceStoreOf(db), id, runtime.specCache, nodeLifecycleFiles);
    if (v.expectedVersion === undefined) throw new Error("revision version unavailable");
    return { instanceId: id, expectedVersion: v.expectedVersion, expectedDigest: must(v.proposedDigest), operationKey: key ?? must(v.operationKey), actorSession: "owner@rig", reason: "Preserve work and revise future delivery" };
  };
  const unchanged = () => ({
    queue: db.prepare("SELECT * FROM queue_items ORDER BY qitem_id").all(),
    transitions: db.prepare("SELECT * FROM queue_transitions ORDER BY transition_id").all(),
    trails: db.prepare("SELECT * FROM workflow_step_trails ORDER BY trail_id").all(),
    frontier: db.prepare("SELECT * FROM workflow_frontier_bindings ORDER BY packet_id").all(),
    sends: [...sends],
  });

  it.each([["blob", Buffer.from("malformed-version")], ["text", "abc"], ["real", 1.5]])("withholds the revision command for a %s stored version", async (_kind, raw) => {
    const run = await progressed();
    plan.sdlc.catalog.address = "installed.md"; save();
    const valid = inspectGraph(instanceStoreOf(db), run.instanceId, runtime.specCache, nodeLifecycleFiles);
    if (typeof run.version !== "number" || typeof valid.proposedDigest !== "string" || typeof valid.operationKey !== "string") throw new Error("expected a valid revision");
    const expectedVersion = run.version, expectedDigest = valid.proposedDigest, operationKey = valid.operationKey;
    expect(valid.expectedVersion).toBe(run.version);
    expect(valid.applyCommand).toBe(`rig workflow revise ${run.instanceId} --apply --expected-version ${String(run.version)} --expected-digest ${valid.proposedDigest} --operation-key ${valid.operationKey} --actor-session <you> --reason <decision>`);
    db.prepare("UPDATE workflow_instances SET version = ? WHERE instance_id = ?").run(raw, run.instanceId);
    const before = db.serialize();
    const view = inspectGraph(instanceStoreOf(db), run.instanceId, runtime.specCache, nodeLifecycleFiles);
    expect(view).toMatchObject({ status: "unavailable", compatible: false });
    expect(view.reasons).toContain(`Workflow instance ${run.instanceId} has an unreadable stored version; repair it before revision.`);
    expect(view).not.toHaveProperty("expectedVersion");
    expect(view).not.toHaveProperty("operationKey");
    expect(view).not.toHaveProperty("applyCommand");
    expect(() => reviseGraph(bus, instanceStoreOf(db), { instanceId: run.instanceId, expectedVersion, expectedDigest, operationKey, actorSession: "owner@rig", reason: "Preserve work" }, runtime.specCache, nodeLifecycleFiles, clockFrom(() => new Date()))).toThrow("unreadable stored version");
    const app: Hono<{ Variables: { workflowRuntime: WorkflowRuntime } }> = new Hono(); app.use("*", async (c, next) => { c.set("workflowRuntime", runtime); await next(); }); app.route("/api/workflow", workflowRoutes());
    const response = await app.request("/api/workflow/" + run.instanceId + "/revision");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(view);
    expect(db.serialize()).toEqual(before);
  });

  it("distinguishes catalog-only bytes, shares cached read-only CLI/TUI comparison and preserves completed receipt", async () => {
    const run = await progressed();
    plan.sdlc.catalog.address = "installed.md"; save();
    const before = db.serialize();
    const view = inspectGraph(instanceStoreOf(db), run.instanceId, runtime.specCache, nodeLifecycleFiles);
    expect(view.status, JSON.stringify(view)).toBe("source-only");
    expect(view.adopted).toBe(false);
    expect(view.composition.boundSlices).toHaveLength(1);
    expect(view.composition.executableSteps.map(s => s.id)).toEqual(["plan", "build", "finish"]);
    expect(view.composition.explanation).toContain("not automatic nested children");
    expect(inspectGraph(instanceStoreOf(db), run.instanceId, runtime.specCache, nodeLifecycleFiles)).toBe(view);
    const execution = await buildExecutionView({ clock: queueClock(() => new Date()),  repository: createNodeWorkspaceRepository(), sessions: new SqliteExecutionViewSessions(db), files: nodeExecutionViewFiles, watchdogJobs: sqliteQueuePorts(db).watchdogJobs, queueItems: sqliteQueuePorts(db).items, queueWakes: sqliteQueuePorts(db).wakes, queueTransitions: sqliteQueuePorts(db).transitions, workflowInstances: new SqliteWorkflowInstances(db), specCache: new WorkflowSpecCache(new SqliteWorkflowSpecs(db), nodeLifecycleFiles, clockFrom(() => new Date())), slicesRoot: () => join(root, "missions"), rigsRoot: () => join(root, "no-rigs"), buildInfo: { semver: null, commit: null, dirty: null, builtAt: null } }, { mission: "trial" });
    const lifecycleInstances = execution["lifecycle_instances"] as { reconciliation: unknown }[];
    expect(must(lifecycleInstances[0]).reconciliation).toEqual(view);
    expect(db.serialize()).toEqual(before);
    const receipt = reviseGraph(bus, instanceStoreOf(db), apply(run.instanceId), runtime.specCache, nodeLifecycleFiles, clockFrom(() => new Date()));
    expect(receipt.receipt["sourceOnly"]).toBe(true);
    expect(runtime.inspect(run.instanceId).boundaryObligations.find(s => s.stepId === "plan")).toMatchObject({ state: "closed", receiptState: "recorded" });
    expect(inspectGraph(instanceStoreOf(db), run.instanceId, runtime.specCache, nodeLifecycleFiles).status).toBe("current");
  });

  it("adopts a future dependency step with independent live child custody and never replays planning", async () => {
    const run = await progressed();
    const child = await queue.create({ sourceSession: "owner@rig", destinationSession: "worker@rig", body: "Independent child proof", nudge: false });
    queue.claim({ qitemId: child.qitemId, destinationSession: "worker@rig" });
    await runtime.project({ instanceId: run.instanceId, currentPacketId: must(run.currentFrontier[0]), actorSession: "owner@rig", exit: "waiting", blockedOn: child.qitemId });
    steps().push({ id: "inspect", actor_role: "owner", depends_on: ["build"], allowed_exits: ["handoff"], objective: "Inspect new condition" });
    must(steps().find(s => s.id === "finish")).depends_on = ["inspect"]; save();
    const before = unchanged();
    const revision = reviseGraph(bus, instanceStoreOf(db), apply(run.instanceId), runtime.specCache, nodeLifecycleFiles, clockFrom(() => new Date()));
    expect(revision.replayed).toBe(false);
    expect(unchanged()).toEqual(before);
    queue.update({ qitemId: child.qitemId, actorSession: "worker@rig", state: "done", closureReason: "no-follow-on", transitionNote: "Child delivered" });
    await runtime.project({ instanceId: run.instanceId, currentPacketId: must(run.currentFrontier[0]), actorSession: "owner@rig", exit: "handoff" });
    const next = runtime.inspect(run.instanceId);
    expect(next.frontier.map(f => f.stepId)).toEqual(["inspect"]);
    expect(queue["getByIdOrThrow"](must(next.frontier[0]).packetId).body).toContain("Inspect new condition");
    expect(runtime.trailLog.listForInstance(run.instanceId).filter(t => t.stepId === "plan")).toHaveLength(1);
  });

  it.each(["plan", "build"])("refuses changes to %s with no write or resend, and names reconsideration", async id => {
    const run = await progressed(); must(steps().find(s => s.id === id)).objective = "Changed decision"; save();
    const before = db.serialize();
    expect(inspectGraph(instanceStoreOf(db), run.instanceId, runtime.specCache, nodeLifecycleFiles)).toMatchObject({ status: "incompatible", compatible: false });
    expect(inspectGraph(instanceStoreOf(db), run.instanceId, runtime.specCache, nodeLifecycleFiles).reasons.join(" ")).toContain("explicit reconsideration");
    expect(() => reviseGraph(bus, instanceStoreOf(db), apply(run.instanceId, "refused"), runtime.specCache, nodeLifecycleFiles, clockFrom(() => new Date()))).toThrow("Revision refused");
    expect(db.serialize()).toEqual(before);
  });

  it("refuses lost obligations and newly eligible work rather than inventing a scheduling path", async () => {
    const run = await progressed();
    project.lifecycle.profiles.release.required_steps = ["plan"];
    steps().pop(); save();
    expect(inspectGraph(instanceStoreOf(db), run.instanceId, runtime.specCache, nodeLifecycleFiles).reasons.join(" ")).toContain("Required obligation finish cannot be removed");
    steps().push({ id: "new-root", actor_role: "owner", depends_on: ["plan"], allowed_exits: ["done"] }); save();
    expect(inspectGraph(instanceStoreOf(db), run.instanceId, runtime.specCache, nodeLifecycleFiles).reasons.join(" ")).toContain("no unfinished prerequisite");
  });

  it("recovers an applied HTTP operation after response loss and unreadable authored input without duplicate effects", async () => {
    const run = await progressed(); must(steps().find(s => s.id === "finish")).objective = "New evidence"; save();
    const input = apply(run.instanceId);
    const app: Hono<{ Variables: { workflowRuntime: WorkflowRuntime } }> = new Hono(); app.use("*", async (c, next) => { c.set("workflowRuntime", runtime); await next(); }); app.route("/api/workflow", workflowRoutes());
    // Discard the successful response body: the caller learns the effect only via the public operation route.
    const reply = await app.request("/api/workflow/" + run.instanceId + "/revision", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
    expect(reply.status).toBe(200);
    const after = db.serialize();
    writeFileSync(join(mission, "mission.yaml"), "invalid: [");
    const recovered = await app.request("/api/workflow/operations/" + input.operationKey);
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toMatchObject({ kind: "revision", receipt: { operationKey: input.operationKey, previousDigest: run.compiledInputDigest }, instance: { instanceId: run.instanceId } });
    expect(reviseGraph(bus, instanceStoreOf(db), input, runtime.specCache, nodeLifecycleFiles, clockFrom(() => new Date())).replayed).toBe(true);
    expect(recoverGraphOperation(instanceStoreOf(db), "entry")?.receipt["compiledInputDigest"]).toBe(run.compiledInputDigest);
    expect(() => reviseGraph(bus, instanceStoreOf(db), { ...input, reason: "different decision" }, runtime.specCache, nodeLifecycleFiles, clockFrom(() => new Date()))).toThrow("different decision");
    expect(db.serialize()).toEqual(after);
  });

  it("preserves 409 lifecycle_revision_conflict when POST /:instance_id/revision receives falsy non-string actorSession JSON (R54 F1)", async () => {
    const run = await progressed();
    const app: Hono<{ Variables: { workflowRuntime: WorkflowRuntime } }> = new Hono();
    app.use("*", async (c, next) => { c.set("workflowRuntime", runtime); await next(); });
    app.route("/api/workflow", workflowRoutes());
    for (const actorSession of [0, false, null, ""]) {
      const reply = await app.request("/api/workflow/" + run.instanceId + "/revision", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operationKey: `r54-f1-${String(actorSession)}`,
          expectedVersion: run.version,
          expectedDigest: run.compiledInputDigest,
          actorSession,
          reason: "r54 f1 falsy actorSession pin",
        }),
      });
      expect(reply.status, `actorSession=${JSON.stringify(actorSession)}`).toBe(409);
      expect(await reply.json()).toMatchObject({ error: "lifecycle_revision_conflict" });
    }
  });

  it("refuses stale proposals and rolls back the whole revision if event persistence fails", async () => {
    const run = await progressed(); must(steps().find(s => s.id === "finish")).objective = "First edit"; save();
    const input = apply(run.instanceId);
    must(steps().find(s => s.id === "finish")).objective = "Second edit"; save();
    const before = db.serialize();
    expect(() => reviseGraph(bus, instanceStoreOf(db), input, runtime.specCache, nodeLifecycleFiles, clockFrom(() => new Date()))).toThrow("Authored input changed");
    expect(db.serialize()).toEqual(before);
    const current = apply(run.instanceId);
    db.exec("CREATE TRIGGER fail_revision BEFORE INSERT ON events WHEN NEW.type = 'workflow.revised' BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END");
    const beforeFailure = db.serialize();
    expect(() => reviseGraph(bus, instanceStoreOf(db), current, runtime.specCache, nodeLifecycleFiles, clockFrom(() => new Date()))).toThrow("synthetic write failure");
    expect(db.serialize()).toEqual(beforeFailure);
    expect(recoverGraphOperation(instanceStoreOf(db), current.operationKey)).toBeNull();
  });
  it("invalidates proposed-member inspection on removal and recovers a missing source without another manifest edit", async () => {
    const run = await progressed();
    plan.composition.slices.push({ ref: "slices/02-new/slice.yaml", order: 20 }); save();
    expect(inspectGraph(instanceStoreOf(db), run.instanceId, runtime.specCache, nodeLifecycleFiles).status).toBe("unavailable");
    const dir = join(mission, "slices", "02-new");
    mkdirSync(dir);
    const manifest = join(dir, "slice.yaml");
    write(manifest, { kind: "slice", metadata: { id: "new" }, composition: { mission: "../../mission.yaml" } });
    expect(inspectGraph(instanceStoreOf(db), run.instanceId, runtime.specCache, nodeLifecycleFiles).status).toBe("source-only");
    rmSync(manifest);
    expect(inspectGraph(instanceStoreOf(db), run.instanceId, runtime.specCache, nodeLifecycleFiles).status).toBe("unavailable");
    write(manifest, { kind: "slice", composition: { mission: "../wrong.yaml" } });
    expect(inspectGraph(instanceStoreOf(db), run.instanceId, runtime.specCache, nodeLifecycleFiles).reasons.join(" ")).toContain("composition.mission");
  });

  it("keeps native operation keys unambiguous across creation, revision and another instance", async () => {
    const one = await progressed("first-entry"), two = await progressed("second-entry");
    must(steps().find(s => s.id === "finish")).objective = "Better evidence"; save();
    const first = apply(one.instanceId, "shared-revision"), second = apply(two.instanceId, "shared-revision");
    reviseGraph(bus, instanceStoreOf(db), first, runtime.specCache, nodeLifecycleFiles, clockFrom(() => new Date()));
    const before = db.serialize();
    expect(() => reviseGraph(bus, instanceStoreOf(db), second, runtime.specCache, nodeLifecycleFiles, clockFrom(() => new Date()))).toThrow("different decision");
    await expect(runtime.instantiateLifecycle({ missionPath: mission, operationKey: "shared-revision", rootObjective: "Conflict control", createdBySession: "owner@rig" })).rejects.toMatchObject({ code: "lifecycle_operation_conflict" });
    expect(() => reviseGraph(bus, instanceStoreOf(db), { ...second, operationKey: "first-entry" }, runtime.specCache, nodeLifecycleFiles, clockFrom(() => new Date()))).toThrow("different decision");
    expect(() => { Reflect.apply(reviseGraph, undefined, [bus, instanceStoreOf(db), { ...second, operationKey: 4 }, runtime.specCache, nodeLifecycleFiles]); }).toThrow("inspected version/digest");
    expect(db.serialize()).toEqual(before);
  });

  it("adopts only exception policy for future occurrences while preserving live child and completed judgment", async () => {
    const run = await progressed();
    const child = await queue.create({ sourceSession: "owner@rig", destinationSession: "owner@rig", body: "Unfinished child" });
    await runtime.project({ instanceId: run.instanceId, currentPacketId: must(run.currentFrontier[0]), actorSession: "owner@rig", exit: "waiting", blockedOn: child.qitemId });
    expect(runtime.compileLifecycle(mission).exceptionReadiness?.selection).toMatchObject({ state: "missing", source: realpathSync(join(root, "project.yaml")) + "#lifecycle.profiles.release.workflow.exception_routing.orchestrator_role" });
    project.lifecycle.profiles.release.workflow.exception_routing = { orchestrator_role: "owner" }; save();
    expect(runtime.exceptionReadiness(run.instanceId)?.selection.state).toBe("missing");
    const view = runtime.inspectGraph(run.instanceId);
    expect(view).toMatchObject({ status: "compatible", adopted: false });
    expect(view.changes.some(c => c.kind === "exception-routing-changed")).toBe(true);
    const before = unchanged();
    const adopted = runtime.reviseGraph(apply(run.instanceId));
    expect(adopted.receipt["changes"]).toEqual(view.changes);
    expect(unchanged()).toEqual(before);
    expect(runtime.exceptionReadiness(run.instanceId)?.selection).toMatchObject({ state: "selected", role: "owner" });
    expect(runtime.resolveExceptionRouteFor(run.workflowName, adopted.instance.workflowVersion, "stuck_overdue", run.boundRig)?.destinationSession).toBe("owner@rig");
    project.lifecycle.profiles.release.workflow.roles.owner.preferred_targets = ["other@rig"]; save();
    expect(runtime.inspectGraph(run.instanceId).status).toBe("incompatible");
    expect(() => runtime.reviseGraph(apply(run.instanceId, "unsafe-role-edit"))).toThrow("Revision refused");
    expect(unchanged()).toEqual(before);
  });

  it("stamps a revision receipt with the injected clock, not the host's (workspaces-43k2.76 C7)", async () => {
    const run = await progressed();
    const child = await queue.create({ sourceSession: "owner@rig", destinationSession: "owner@rig", body: "Unfinished child" });
    await runtime.project({ instanceId: run.instanceId, currentPacketId: must(run.currentFrontier[0]), actorSession: "owner@rig", exit: "waiting", blockedOn: child.qitemId });
    project.lifecycle.profiles.release.workflow.exception_routing = { orchestrator_role: "owner" }; save();
    expect(runtime.inspectGraph(run.instanceId)).toMatchObject({ status: "compatible", adopted: false });
    const fixed = new Date("2031-01-02T03:04:05.000Z");
    const revision = reviseGraph(bus, instanceStoreOf(db), apply(run.instanceId), runtime.specCache, nodeLifecycleFiles, clockFrom(() => fixed));
    expect(revision.receipt["at"]).toBe("2031-01-02T03:04:05.000Z");
  });

  it("reports an unavailable saved exception source without inventing a configuration path", async () => {
    const run = await progressed();
    const before = must(runtime.exceptionReadiness(run.instanceId));
    expect(before.selection.source).toBe(realpathSync(join(root, "project.yaml")) + "#lifecycle.profiles.release.workflow.exception_routing.orchestrator_role");
    db.prepare("UPDATE workflow_instances SET lifecycle_binding_json = json_set(lifecycle_binding_json, '$.graphSource.profileSource', null) WHERE instance_id = ?").run(run.instanceId);
    const saved = db.serialize();
    const after = must(runtime.exceptionReadiness(run.instanceId));
    expect(after.selection.source).toBe("Exception routing source unavailable");
    expect(after.nextAction).toContain("The saved exception routing source is unavailable; inspect the lifecycle binding before correcting the policy.");
    expect(after.routes).toEqual(before.routes);
    expect(db.serialize()).toEqual(saved);
  });

  it("points to the mission owning selection when it explicitly overrides the project graph", () => {
    plan.lifecycle.mode = "override";
    plan.lifecycle.workflow = structuredClone(project.lifecycle.profiles.release.workflow);
    plan.lifecycle.workflow.exception_routing = { default: "human_only" };
    save();
    const compiled = runtime.compileLifecycle(mission);
    expect(compiled.exceptionReadiness?.selection.source).toBe(realpathSync(join(mission, "mission.yaml")) + "#lifecycle.workflow.exception_routing.orchestrator_role");
    expect(compiled.exceptionReadiness?.nextAction).toContain("no orchestrator selection is required");
  });

  it("S18 (workspaces-pocg.9.63) AST boundary: domain/workflow/workflow-reconciliation.ts invokes zero withNotifyEnvelope or persistWithinTransaction seams", () => {
    const srcPath = join(dirname(fileURLToPath(import.meta.url)), "../src/domain/workflow/workflow-reconciliation.ts");
    const source = readFileSync(srcPath, "utf8");
    const sf = ts.createSourceFile(srcPath, source, ts.ScriptTarget.Latest, true);
    const forbidden = new Set(["withNotifyEnvelope", "persistWithinTransaction"]);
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

  it("S18 subscriber notification: reviseGraph notifies EventBus subscribers post-commit and never notifies on rollback", async () => {
    const run = await progressed();
    must(steps().find(s => s.id === "finish")).objective = "Subscriber check"; save();
    const seen: { type: string; operationKey?: string }[] = [];
    bus.subscribe((ev) => {
      if (ev.type === "workflow.revised") seen.push({ type: ev.type, operationKey: ev.operationKey });
    });

    const input = apply(run.instanceId, "rev-notify-ok");
    reviseGraph(bus, instanceStoreOf(db), input, runtime.specCache, nodeLifecycleFiles, clockFrom(() => new Date()));
    expect(seen.some((ev) => ev.type === "workflow.revised" && ev.operationKey === "rev-notify-ok")).toBe(true);

    must(steps().find(s => s.id === "finish")).objective = "Subscriber rollback check"; save();
    const failInput = apply(run.instanceId, "rev-notify-rollback");
    const countBeforeFail = seen.length;
    db.exec("CREATE TRIGGER fail_notify_rev BEFORE INSERT ON events WHEN NEW.type = 'workflow.revised' BEGIN SELECT RAISE(ABORT, 'rollback-notify-check'); END");
    expect(() => reviseGraph(bus, instanceStoreOf(db), failInput, runtime.specCache, nodeLifecycleFiles, clockFrom(() => new Date()))).toThrow("rollback-notify-check");
    expect(seen).toHaveLength(countBeforeFail);
  });

  it("S18 pure in-memory reviseGraph: runs over a Pick<EventBus, 'notifySubscribers'> spy without SQLite or withNotifyEnvelope", async () => {
    const run = await progressed();
    must(steps().find(s => s.id === "finish")).objective = "Pure notify check"; save();
    const input = apply(run.instanceId, "rev-pure-notify");
    const notified: unknown[] = [];
    const minimalBus = { notifySubscribers: (ev: unknown) => { notified.push(ev); } };
    const result = reviseGraph(minimalBus, instanceStoreOf(db), input, runtime.specCache, nodeLifecycleFiles, clockFrom(() => new Date()));
    expect(result.replayed).toBe(false);
    expect(notified).toHaveLength(1);
    expect(notified[0]).toMatchObject({ type: "workflow.revised", instanceId: run.instanceId, operationKey: "rev-pure-notify" });
  });

  it("inspectGraph preserves String(mode ?? 'unbound') coercion for non-string persisted graphSource.mode (R49)", async () => {
    const run = await progressed();
    const row = db.prepare("SELECT lifecycle_binding_json FROM workflow_instances WHERE instance_id = ?").get(run.instanceId) as { lifecycle_binding_json: string };
    const parsed = JSON.parse(row.lifecycle_binding_json) as Record<string, unknown>;
    const freshCache = () => new WorkflowSpecCache(new SqliteWorkflowSpecs(db), nodeLifecycleFiles, clockFrom(() => new Date()));
    db.prepare("UPDATE workflow_instances SET lifecycle_binding_json = ? WHERE instance_id = ?")
      .run(JSON.stringify({ ...parsed, graphSource: { mode: 123 } }), run.instanceId);
    const numView = inspectGraph(instanceStoreOf(db), run.instanceId, freshCache(), nodeLifecycleFiles);
    expect(numView.composition.mode).toBe("123");

    db.prepare("UPDATE workflow_instances SET lifecycle_binding_json = ? WHERE instance_id = ?")
      .run(JSON.stringify({ ...parsed, graphSource: { mode: true } }), run.instanceId);
    const boolView = inspectGraph(instanceStoreOf(db), run.instanceId, freshCache(), nodeLifecycleFiles);
    expect(boolView.composition.mode).toBe("true");

    db.prepare("UPDATE workflow_instances SET lifecycle_binding_json = ? WHERE instance_id = ?")
      .run(JSON.stringify({ ...parsed, graphSource: { mode: null } }), run.instanceId);
    const nullView = inspectGraph(instanceStoreOf(db), run.instanceId, freshCache(), nodeLifecycleFiles);
    expect(nullView.composition.mode).toBe("unbound");
  });

});
