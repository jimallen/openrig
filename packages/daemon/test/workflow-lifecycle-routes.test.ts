import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
import { nodeExecutionViewFiles } from "../src/adapters/node-execution-view-files.js";
import { SqliteExecutionViewSessions } from "../src/adapters/sqlite-execution-view-sessions.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { setContextValue } from "./helpers/context.js";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { sqliteQueuePorts, composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import type { WorkflowRuntime } from "../src/domain/workflow/workflow-runtime.js";
import { composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { buildExecutionView } from "../src/domain/execution-view.js";
import { workflowRoutes } from "../src/routes/workflow.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { WorkflowSpecCache } from "../src/domain/workflow/workflow-spec-cache.js";
import { nodeLifecycleFiles } from "../src/adapters/node-lifecycle-files.js";
import { workflowStores } from "./helpers/workflow-stores.js";
import { SqliteWorkflowInstances } from "../src/adapters/sqlite-workflow-instances.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { must } from "./helpers/must.js";

const PARALLEL_SPEC = `workflow:
  id: route-parallel
  version: 1
  entry: { role: root }
  exception_routing: { default: orchestrator, orchestrator_role: root }
  roles:
    root: { preferred_targets: [root@rig] }
    left: { preferred_targets: [left@rig] }
    right: { preferred_targets: [right@rig] }
  steps:
    - { id: root, actor_role: root, allowed_exits: [done, failed] }
    - { id: left, actor_role: left, depends_on: [root], allowed_exits: [done, failed] }
    - { id: right, actor_role: right, depends_on: [root], allowed_exits: [done, failed] }
`;

describe("S06 lifecycle HTTP surface", () => {
  let db: Database.Database;
  let app: Hono;
  let runtime: WorkflowRuntime;
  let root: string;
  let missionDir: string;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    const bus = new EventBus(new SqliteRigEventLog(db));
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
    const queue = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    queue.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
    runtime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()), ...workflowStores(db), hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES, db, inventory: inventoryOver(db), workflowSpecs: new SqliteWorkflowSpecs(db), eventBus: bus, queueRepo: queue });
    app = new Hono();
    app.use("*", async (c, next) => {
      setContextValue(c, "eventBus", bus);
      setContextValue(c, "workflowRuntime", runtime);
      await next();
    });
    app.route("/api/workflow", workflowRoutes());

    root = mkdtempSync(join(tmpdir(), "workflow-lifecycle-routes-"));
    missionDir = join(root, "missions", "release-1.0.0");
    mkdirSync(join(missionDir, "slices", "01-build"), { recursive: true });
    writeFileSync(join(root, "project.yaml"), `kind: project\nmetadata: { id: demo }\nlifecycle: { profile: release }\n`);
    writeFileSync(join(missionDir, "mission.yaml"), `kind: mission\nmetadata: { name: release-1.0.0 }\ncomposition:\n  slices:\n    - { ref: slices/01-build/slice.yaml, order: 10 }\n`);
    writeFileSync(join(missionDir, "slices", "01-build", "slice.yaml"), `kind: slice\nmetadata: { id: build }\ncomposition: { mission: ../../mission.yaml }\nexecution:\n  actor_role: builder\n  preferred_targets: [builder@rig]\n  allowed_exits: [done, failed]\n`);
  });

  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  function counts(): Record<string, number> {
    return Object.fromEntries(["workflow_specs", "workflow_instances", "queue_items", "queue_transitions", "events"].map((table) => [
      table,
      (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n,
    ]));
  }

  async function failedBranches(count = 1) {
    const specPath = join(root, "occurrence-selection.yaml");
    writeFileSync(specPath, PARALLEL_SPEC);
    const created = await runtime.instantiate({ specPath, rootObjective: "owned branch recovery", createdBySession: "orch@rig" });
    await runtime.project({ instanceId: created.instance.instanceId, currentPacketId: created.entryQitemId,
      exit: "done", actorSession: "root@rig" });
    const branches = runtime.inspect(created.instance.instanceId).frontier;
    for (const branch of branches.slice(0, count)) await runtime.project({
      instanceId: created.instance.instanceId, currentPacketId: branch.packetId,
      exit: "failed", actorSession: must(branch.ownerSession) });
    return { instanceId: created.instance.instanceId, occurrences: branches.slice(0, count).map(branch => branch.packetId) };
  }

  function recoveryRows() {
    return Object.fromEntries(["workflow_instances", "workflow_failure_occurrences", "workflow_frontier_bindings",
      "workflow_step_trails", "queue_items", "queue_transitions", "outbox_entries", "events", "watchdog_jobs"]
      .map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
  }

  it.each([1, 2])("refuses an unknown explicit occurrence with %s failed branches and preserves all recovery state", async count => {
    const failed = await failedBranches(count);
    const before = recoveryRows();
    const response = await app.request(`/api/workflow/${failed.instanceId}/resume`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ occurrenceId: "owned-occurrence-does-not-exist", actorSession: "orch@rig" }),
    });
    const result = await response.json();
    expect(response.status, JSON.stringify({ result, failures: runtime.inspect(failed.instanceId).failures })).toBe(409);
    expect(result).toMatchObject({ error: "failure_occurrence_not_unresolved",
      occurrenceId: "owned-occurrence-does-not-exist" });
    expect(recoveryRows()).toEqual(before);
  });

  it("does not resume a local branch when the requested occurrence belongs to another instance", async () => {
    const target = await failedBranches();
    const other = await failedBranches();
    const before = recoveryRows();
    const response = await app.request(`/api/workflow/${target.instanceId}/resume`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ occurrenceId: other.occurrences[0], actorSession: "orch@rig" }),
    });
    const result = await response.json();
    expect(response.status, JSON.stringify({ result, failures: runtime.inspect(target.instanceId).failures })).toBe(409);
    expect(result).toMatchObject({ error: "failure_occurrence_not_unresolved", occurrenceId: other.occurrences[0] });
    expect(recoveryRows()).toEqual(before);
  });

  it("still selects the sole omitted occurrence and absorbs its explicit replay", async () => {
    const failed = await failedBranches();
    const response = await app.request(`/api/workflow/${failed.instanceId}/resume`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ actorSession: "orch@rig", decision: "retry the sole failed branch" }),
    });
    expect(response.status).toBe(200);
    const resumed = await response.json() as { newPacketId: string };
    expect(runtime.inspect(failed.instanceId).failures).toMatchObject([
      { occurrenceId: failed.occurrences[0], status: "resolved", redrivePacketId: resumed.newPacketId },
    ]);
    const before = recoveryRows();
    const replay = await app.request(`/api/workflow/${failed.instanceId}/resume`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ occurrenceId: failed.occurrences[0], actorSession: "orch@rig", decision: "retry the sole failed branch" }),
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ newPacketId: resumed.newPacketId, absorbedReplay: true });
    expect(recoveryRows()).toEqual(before);
  });

  it.each(["packet", "blocker"] as const)("uses injected lifecycle %s facts in the execution view", async (which) => {
    const response = await app.request("/api/workflow/instantiate-lifecycle", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ missionPath: missionDir, operationKey: `injected-${which}`, rootObjective: "ship", createdBySession: "orch@rig" }),
    });
    expect(response.status).toBe(201);
    const items = sqliteQueuePorts(db).items;
    if (which === "packet") vi.spyOn(items, "lifecyclePacketOf").mockReturnValue({ destinationSession: "injected@rig", state: "blocked", blockedOn: null, summary: null, evidenceRef: null });
    else {
      vi.spyOn(items, "lifecyclePacketOf").mockReturnValue({ destinationSession: "builder@rig", state: "blocked", blockedOn: "injected-blocker", summary: null, evidenceRef: null });
      vi.spyOn(items, "lifecycleBlockerOf").mockReturnValue({ qitemId: mintQitemId("injected-blocker"), destinationSession: "blocker@rig", state: "pending", summary: "injected", evidenceRef: "proof" });
    }
    const view = await buildExecutionView({ clock: queueClock(() => new Date()),  repository: createNodeWorkspaceRepository(), sessions: new SqliteExecutionViewSessions(db), files: nodeExecutionViewFiles, watchdogJobs: sqliteQueuePorts(db).watchdogJobs, queueItems: items,
      queueWakes: sqliteQueuePorts(db).wakes, queueTransitions: sqliteQueuePorts(db).transitions, workflowInstances: new SqliteWorkflowInstances(db),
      specCache: new WorkflowSpecCache(new SqliteWorkflowSpecs(db), nodeLifecycleFiles, clockFrom(() => new Date())), slicesRoot: () => join(root, "missions"), rigsRoot: () => join(root, "rigs") }, { mission: "release-1.0.0" });
    const instance = must((view["lifecycle_instances"] as { frontier_packets: Record<string, unknown>[] }[])[0]);
    const packet = must(instance.frontier_packets[0]);
    if (which === "packet") expect(packet["owner"]).toBe("injected@rig");
    else expect(packet["blocker"]).toEqual({ qitem_id: "injected-blocker", destination_session: "blocker@rig", state: "pending", summary: "injected", evidence_ref: "proof" });
  });

  it("compiles read-only, instantiates once, replays once, and rejects changed source bytes", async () => {
    const beforeCompile = counts();
    const compile = await app.request("/api/workflow/compile", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ missionPath: missionDir, operationKey: "release-op" }),
    });
    expect(compile.status).toBe(200);
    expect(await compile.json()).toMatchObject({ eligible: true, identity: { project: "demo", mission: "release-1.0.0" } });
    expect(counts()).toEqual(beforeCompile);

    const request = {
      missionPath: missionDir,
      operationKey: "release-op",
      rootObjective: "ship",
      createdBySession: "orch@rig",
    };
    const first = await app.request("/api/workflow/instantiate-lifecycle", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    expect(first.status).toBe(201);
    const firstBody = await first.json() as { instance: { instanceId: string; workflowName: string; workflowVersion: string }; entryQitemId: string };
    sqliteQueuePorts(db).transitions.append({ qitemId: mintQitemId(firstBody.entryQitemId), state: "pending", actorSession: "pinner@rig", transitionNote: "pinned latest note" });
    const newest = db.prepare("SELECT ts, state, transition_note, actor_session FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id DESC LIMIT 1").get(firstBody.entryQitemId);
    const execution = await buildExecutionView({ clock: queueClock(() => new Date()),  repository: createNodeWorkspaceRepository(),
      sessions: new SqliteExecutionViewSessions(db), files: nodeExecutionViewFiles, watchdogJobs: sqliteQueuePorts(db).watchdogJobs, queueItems: sqliteQueuePorts(db).items, queueWakes: sqliteQueuePorts(db).wakes, queueTransitions: sqliteQueuePorts(db).transitions, workflowInstances: new SqliteWorkflowInstances(db), specCache: new WorkflowSpecCache(new SqliteWorkflowSpecs(db), nodeLifecycleFiles, clockFrom(() => new Date())),
      slicesRoot: () => join(root, "missions"),
      rigsRoot: () => join(root, "rigs"),
      buildInfo: { semver: null, commit: null, dirty: null, builtAt: null },
    }, { mission: "release-1.0.0" }) as { lifecycle_instances: Record<string, unknown>[] };
    expect(execution.lifecycle_instances).toMatchObject([{
      instance_id: firstBody.instance.instanceId,
      status: "active",
      operation_key: "release-op",
      frontier_packets: [{ packet_id: firstBody.entryQitemId, step_id: "build", owner: "builder@rig", queue_state: "pending", latest_transition: newest }],
      failure_occurrences: [],
      unknowns: [],
    }]);
    // U9c-1: the project filter of the lifecycle read — the bound project keeps its instance, another project drops it.
    const executionDeps = { clock: queueClock(() => new Date()),  repository: createNodeWorkspaceRepository(),
      sessions: new SqliteExecutionViewSessions(db), files: nodeExecutionViewFiles, watchdogJobs: sqliteQueuePorts(db).watchdogJobs, queueItems: sqliteQueuePorts(db).items, queueWakes: sqliteQueuePorts(db).wakes, queueTransitions: sqliteQueuePorts(db).transitions, workflowInstances: new SqliteWorkflowInstances(db), specCache: new WorkflowSpecCache(new SqliteWorkflowSpecs(db), nodeLifecycleFiles, clockFrom(() => new Date())),
      slicesRoot: () => join(root, "missions"),
      rigsRoot: () => join(root, "rigs"),
      buildInfo: { semver: null, commit: null, dirty: null, builtAt: null },
    };
    const inProject = await buildExecutionView(executionDeps, { mission: "release-1.0.0", project: "demo" }) as { lifecycle_instances: Record<string, unknown>[] };
    expect(inProject.lifecycle_instances.map((i) => i["instance_id"])).toEqual([firstBody.instance.instanceId]);
    const otherProject = await buildExecutionView(executionDeps, { mission: "release-1.0.0", project: "not-demo" }) as { lifecycle_instances: Record<string, unknown>[] };
    expect(otherProject.lifecycle_instances).toEqual([]);
    // U9c-1 F1 (verify-screen): a frontier that parses but is not a list of strings (or is empty text) leaves the view serving the row with no packets, as base did; unparseable text still refuses.
    const instanceId = firstBody.instance.instanceId;
    for (const text of ["{}", "{\"0\":\"q-1\"}", "\"q-1\"", "5", "true", "[\"q-1\",5]", "[[\"q-1\"]]", "[null]", ""]) {
      db.prepare("UPDATE workflow_instances SET current_frontier_json = ? WHERE instance_id = ?").run(text, instanceId);
      const view = await buildExecutionView(executionDeps, { mission: "release-1.0.0" }) as { lifecycle_instances: Record<string, unknown>[] };
      expect(view.lifecycle_instances.map((i) => [i["instance_id"], i["frontier_packets"]]), JSON.stringify(text)).toEqual([[instanceId, []]]);
    }
    db.prepare("UPDATE workflow_instances SET current_frontier_json = '[oops' WHERE instance_id = ?").run(instanceId);
    await expect(buildExecutionView(executionDeps, { mission: "release-1.0.0" })).rejects.toThrow(/not readable JSON/);
    db.prepare("UPDATE workflow_instances SET current_frontier_json = ? WHERE instance_id = ?").run(JSON.stringify([firstBody.entryQitemId]), instanceId);
    const beforeReplay = counts();
    const replay = await app.request("/api/workflow/instantiate-lifecycle", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ replayed: true, instance: { instanceId: firstBody.instance.instanceId }, entryQitemId: firstBody.entryQitemId });
    expect(counts()).toEqual(beforeReplay);

    writeFileSync(join(missionDir, "slices", "01-build", "slice.yaml"), `kind: slice\nmetadata: { id: build }\ncomposition: { mission: ../../mission.yaml }\nexecution:\n  actor_role: builder\n  preferred_targets: [builder@rig]\n  allowed_exits: [done, failed]\n  objective: changed bytes\n`);
    const conflict = await app.request("/api/workflow/instantiate-lifecycle", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: "lifecycle_operation_conflict" });
    expect(counts()).toEqual(beforeReplay);

    const changed = await app.request("/api/workflow/instantiate-lifecycle", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...request, operationKey: "release-op-2" }),
    });
    expect(changed.status).toBe(201);
    const changedBody = await changed.json() as { instance: { workflowVersion: string } };
    expect(changedBody.instance.workflowVersion).not.toBe(firstBody.instance.workflowVersion);
    expect(runtime.specCache.getByNameVersion(firstBody.instance.workflowName, firstBody.instance.workflowVersion)?.spec.steps[0]?.objective).toBeUndefined();
    expect(runtime.specCache.getByNameVersion(firstBody.instance.workflowName, changedBody.instance.workflowVersion)?.spec.steps[0]?.objective).toBe("changed bytes");
  });

  it("exposes packet-addressed route, occurrence-addressed resume, and global abort", async () => {
    const specPath = join(root, "parallel.yaml");
    writeFileSync(specPath, PARALLEL_SPEC);
    const create = await app.request("/api/workflow/instantiate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ specPath, rootObjective: "parallel", createdBySession: "orch@rig" }),
    });
    const created = await create.json() as { instance: { instanceId: string }; entryQitemId: string };
    expect(create.status, JSON.stringify(created)).toBe(201);
    const initialProjection = await app.request("/api/workflow/project", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ instanceId: created.instance.instanceId, currentPacketId: created.entryQitemId, exit: "done", actorSession: "root@rig" }),
    });
    expect(initialProjection.status, JSON.stringify(await initialProjection.json())).toBe(200);
    const show = await app.request(`/api/workflow/${created.instance.instanceId}`);
    expect(show.status).toBe(200);
    const shown = await show.json() as { frontierPackets: { packetId: string; stepId: string; ownerSession: string }[] };
    expect(shown.frontierPackets).toHaveLength(2);
    const beforeAmbiguousRoute = counts();
    const ambiguousRoute = await app.request(`/api/workflow/${created.instance.instanceId}/route`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ toSession: "left2@rig", actorSession: "orch@rig" }),
    });
    expect(ambiguousRoute.status).toBe(409);
    expect(await ambiguousRoute.json()).toMatchObject({ error: "frontier_packet_required", candidates: expect.any(Array) as unknown[] });
    expect(counts()).toEqual(beforeAmbiguousRoute);

    const left = must(shown.frontierPackets.find((packet) => packet.stepId === "left"));
    const right = must(shown.frontierPackets.find((packet) => packet.stepId === "right"));
    const routed = await app.request(`/api/workflow/${created.instance.instanceId}/route`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ packetId: left.packetId, toSession: "left2@rig", actorSession: "orch@rig" }),
    });
    expect(routed.status).toBe(200);
    const routedBody = await routed.json() as { newPacketId: string };
    for (const packetId of [routedBody.newPacketId, right.packetId]) {
      const current = await app.request(`/api/workflow/${created.instance.instanceId}`);
      expect(current.status).toBe(200);
      const packet = must((await current.json() as { frontierPackets: { packetId: string; ownerSession: string }[] }).frontierPackets.find((item) => item.packetId === packetId));
      const projected = await app.request("/api/workflow/project", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ instanceId: created.instance.instanceId, currentPacketId: packetId, exit: "failed", actorSession: packet.ownerSession }),
      });
      const projection = await projected.json();
      expect(projected.status, JSON.stringify(projection)).toBe(200);
    }
    const failedResponse = await app.request(`/api/workflow/${created.instance.instanceId}`);
    expect(failedResponse.status).toBe(200);
    const failed = await failedResponse.json() as { failureOccurrences: { occurrenceId: string }[] };
    expect(failed.failureOccurrences).toHaveLength(2);
    const ambiguousResume = await app.request(`/api/workflow/${created.instance.instanceId}/resume`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actorSession: "orch@rig" }),
    });
    expect(ambiguousResume.status).toBe(409);
    expect(await ambiguousResume.json()).toMatchObject({ error: "failure_occurrence_required", candidates: expect.any(Array) as unknown[] });

    const resumed = await app.request(`/api/workflow/${created.instance.instanceId}/resume`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actorSession: "orch@rig", occurrenceId: must(failed.failureOccurrences[0]).occurrenceId, decision: "retry left" }),
    });
    expect(resumed.status).toBe(200);
    const replayConflict = await app.request(`/api/workflow/${created.instance.instanceId}/resume`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actorSession: "orch@rig", occurrenceId: must(failed.failureOccurrences[0]).occurrenceId, decision: "different retry" }),
    });
    expect(replayConflict.status).toBe(409);
    expect(await replayConflict.json()).toMatchObject({ error: "failure_occurrence_replay_conflict" });
    const aborted = await app.request(`/api/workflow/${created.instance.instanceId}/abort`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actorSession: "orch@rig", reason: "operator stopped" }),
    });
    expect(aborted.status).toBe(200);
    expect(await aborted.json()).toMatchObject({ status: "aborted", closedPacketIds: expect.any(Array) as unknown[] });
    expect(await (await app.request(`/api/workflow/${created.instance.instanceId}`)).json()).toMatchObject({ status: "aborted", frontierPackets: [] });
  });
});
