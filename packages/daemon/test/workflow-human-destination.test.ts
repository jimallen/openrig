import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
import { nodeHumanRegistryFiles } from "../src/adapters/node-human-registry-files.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { setContextValue } from "./helpers/context.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { QueueRepository, QueueRepositoryError } from "../src/domain/queue-repository.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import type { WorkflowRuntime } from "../src/domain/workflow/workflow-runtime.js";
import { composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { resolveWorkflowHumanDestination } from "../src/domain/workflow/workflow-human-destination.js";
import { openSettingsStore } from "../src/adapters/node-settings-file.js";
import { addHumanFragment, loadHumanRegistry, writeProjection, projectionPath, humansDir, type HumanFragment } from "../src/domain/gateway/human-registry.js";
import { stringify as stringifyYaml } from "yaml";
import { composeEnsureStuckExceptionItem } from "../src/adapters/sqlite-workflow-exception-composition.js";
import { workflowRoutes } from "../src/routes/workflow.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { workflowStores } from "./helpers/workflow-stores.js";
import { SqliteWorkflowInstances } from "../src/adapters/sqlite-workflow-instances.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";
/** The send QueueRepository takes in its transport option: the slot `terminal` below fills. */
type TransportSend = NonNullable<NonNullable<ConstructorParameters<typeof QueueRepository>[2]>["transport"]>["send"];

// SettingsStore captures its default path at import time. Keep real setting
// resolution, but bind each caller to this test's registry/config directory.
vi.mock("../src/adapters/node-settings-file.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/adapters/node-settings-file.js")>();
  return { ...actual,
    openSettingsStore: (configPath?: string) => actual.openSettingsStore(configPath ?? join(must(process.env["OPENRIG_HOME"]), "config.json")) };
});

const human = (name: string): HumanFragment => ({ entityId: name, class: "human", displayName: name,
  address: `${name}@external`, connectorBindings: [{ kind: "slack", connectorRef: "fixture", secretsRef: "fixture", role: "primary" }],
  prefs: { deliveryClass: "A" } });
const SERIAL_SPEC = `workflow:
  id: registered-human-test
  version: 1
  roles:
    worker: { preferred_targets: [worker@rig] }
  steps:
    - id: work
      actor_role: worker
      allowed_exits: [done, failed]
`;

describe.each(["serial", "dependency"])("workflow registered-human selection at the actual runtime callers (%s)", (graph) => {
  const spec = graph === "dependency" ? SERIAL_SPEC.replace("      actor_role: worker", "      actor_role: worker\n      depends_on: []") : SERIAL_SPEC;
  let dir: string;
  let db: ReturnType<typeof createDb>;
  let runtime: WorkflowRuntime;
  let queue: ComposedQueueRepository;
  let bus: EventBus;
  let specPath: string;
  const registry = () => loadHumanRegistry(dir, nodeHumanRegistryFiles);
  const humanFallbackSeat = () => resolveWorkflowHumanDestination(openSettingsStore(), registry);
  let terminal: Mock<TransportSend>;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "workflow-human-selection-"));
    vi.stubEnv("OPENRIG_HOME", dir);
    vi.stubEnv("OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME", "");
    expect(writeProjection(dir, nodeHumanRegistryFiles)).toMatchObject({ ok: true });
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    db.prepare("INSERT INTO rigs(id,name) VALUES ('r','rig')").run();
    bus = new EventBus(new SqliteRigEventLog(db));
    terminal = vi.fn<TransportSend>(() => Promise.resolve({ ok: true })); // the transport's own result shape; every row asserts it is never called
    queue = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true, transport: { send: terminal }, loadHumanRegistry: registry });
    queue.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
    runtime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()), ...workflowStores(db), hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES, db, inventory: inventoryOver(db), workflowSpecs: new SqliteWorkflowSpecs(db), eventBus: bus, queueRepo: queue, exceptionDial: { hostDefault: () => null, humanFallbackSeat } });
    specPath = join(dir, "workflow.yaml");
    writeFileSync(specPath, spec);
  });
  afterEach(() => { db.close(); vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });
  const add = (name: string) => { expect(addHumanFragment(human(name), dir, nodeHumanRegistryFiles)).toMatchObject({ ok: true }); };
  // A second human is hand-authored (addHumanFragment refuses a newcomer, 43k2.97), then re-projected.
  const author = (name: string) => { writeFileSync(join(humansDir(dir), name + ".yaml"), stringifyYaml(human(name))); expect(writeProjection(dir, nodeHumanRegistryFiles)).toMatchObject({ ok: true }); };
  const start = () => runtime.instantiate({ specPath, rootObjective: "private fixture", createdBySession: "ops@rig" });
  const fail = (i: Awaited<ReturnType<typeof start>>) => runtime.project({ instanceId: i.instance.instanceId,
    currentPacketId: i.entryQitemId, actorSession: "worker@rig", exit: "failed" });
  const exceptions = () => db.prepare("SELECT * FROM queue_items WHERE tags LIKE '%workflow-exception%'").all() as Record<string, unknown>[];

  it("failed projection and overdue detection both route to the registered gateway address, never its terminal", async () => {
    add("decision-owner");
    const first = await start();
    terminal.mockClear();
    await fail(first);
    expect(exceptions()[0]).toMatchObject({ destination_session: "decision-owner@external", tier: "human-gate" });
    expect(must(exceptions()[0])["evidence_ref"]).toBe(`rig workflow trace ${first.instance.instanceId}`);
    expect(must(exceptions()[0])["last_nudge_result"]).toMatch(/^gateway-owned:/);
    expect(terminal).not.toHaveBeenCalled();
    const second = await start();
    db.prepare("UPDATE queue_items SET ts_created = '2020-01-01T00:00:00.000Z' WHERE qitem_id = ?").run(second.entryQitemId);
    terminal.mockClear();
    const ensure = composeEnsureStuckExceptionItem({ db, workflowInstances: new SqliteWorkflowInstances(db), queueRepo: queue, humanFallbackSeat,
      resolveRoute: (n, v, c, r) => runtime.resolveExceptionRouteFor(n, v, c, r) });
    const result = await ensure({ workflowName: second.instance.workflowName, workflowVersion: second.instance.workflowVersion,
      createdBySession: "ops@rig", verdict: must(runtime.inspect(second.instance.instanceId).frontier[0]).deadline });
    expect(result.outcome).toBe("created");
    expect(queue.getById(must(result.qitemId))?.destinationSession).toBe("decision-owner@external");
    expect(queue.getById(must(result.qitemId))?.lastNudgeResult).toMatch(/^gateway-owned:/);
    expect(terminal).not.toHaveBeenCalled();
  });

  it("an explicit existing setting selects among humans and is re-read for the next episode", () => {
    add("owner-one"); author("owner-two");
    expect(() => resolveWorkflowHumanDestination(openSettingsStore(), registry)).toThrow(/explicitly select/);
    vi.stubEnv("OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME", "owner-two@external");
    expect(resolveWorkflowHumanDestination(openSettingsStore(), registry)).toBe("owner-two@external");
    vi.stubEnv("OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME", "owner-one@external");
    expect(resolveWorkflowHumanDestination(openSettingsStore(), registry)).toBe("owner-one@external");
    vi.stubEnv("OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME", "human@host");
    expect(() => resolveWorkflowHumanDestination(openSettingsStore(), registry)).toThrow(/does not select a registered human/);
  });

  it.each(["missing", "ambiguous", "registry-unavailable"])("%s selection returns 409 and rolls back the failed close without a phantom row", async (state) => {
    if (state === "ambiguous") { add("owner-one"); author("owner-two"); }
    if (state === "registry-unavailable") { add("owner-one"); writeFileSync(projectionPath(dir), "not a registry"); }
    const i = await start();
    const app = new Hono();
    app.use("*", async (c, next) => { setContextValue(c, "workflowRuntime", runtime); setContextValue(c, "eventBus", bus); await next(); });
    app.route("/workflow", workflowRoutes());
    const inspected = must(runtime.exceptionReadiness(i.instance.instanceId));
    expect(inspected.selection.state).toBe("missing");
    expect(inspected.routes.map(route => route.state)).toEqual([state, state]);
    const response = await app.request("/workflow/project", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ instanceId: i.instance.instanceId, currentPacketId: i.entryQitemId, actorSession: "worker@rig", exit: "failed" }) });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "workflow_human_destination_unavailable", state });
    expect(runtime.instanceStore.getByIdOrThrow(i.instance.instanceId).status).toBe("active");
    expect(queue.getById(i.entryQitemId)?.state).toBe("pending");
    expect(exceptions()).toHaveLength(0);
  });

  it("a configured orchestrator route works without any registered human", async () => {
    writeFileSync(specPath, spec + "  exception_routing:\n    orchestrator_role: worker\n");
    await fail(await start());
    expect(exceptions()[0]).toMatchObject({ destination_session: "worker@rig", tier: "mode2" });
  });

  it("a storage/admission failure cannot be relabeled as a bad agent destination", async () => {
    add("owner-one");
    writeFileSync(specPath, spec + "  exception_routing:\n    orchestrator_role: worker\n");
    const i = await start();
    const spy = vi.spyOn(queue, "createWithinTransaction").mockImplementation(() => {
      throw new QueueRepositoryError("fixture_storage_failure", "storage write refused");
    });
    await expect(fail(i)).rejects.toMatchObject({ code: "fixture_storage_failure" });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(exceptions()).toHaveLength(0);
  });
  it("only an unavailable agent rig falls back to the registered human during admission", async () => {
    add("owner-one");
    writeFileSync(specPath, spec + "  exception_routing: { orchestrator_role: worker }\n");
    const i = await start();
    const create = queue.createWithinTransaction.bind(queue);
    const attempted: string[] = [];
    vi.spyOn(queue, "createWithinTransaction").mockImplementation(input => {
      attempted.push(input.destinationSession);
      if (input.destinationSession === "worker@rig") throw new QueueRepositoryError("unknown_destination_rig", "controlled unavailable rig");
      return create(input);
    });
    await fail(i);
    expect(attempted).toEqual(["worker@rig", "owner-one@external"]);
    expect(exceptions()).toHaveLength(1);
    expect(exceptions()[0]).toMatchObject({ destination_session: "owner-one@external", tier: "human-gate" });
  });

  it("honors an authored human-only policy without trying the selected agent", async () => {
    add("owner-one");
    writeFileSync(specPath, spec + "  exception_routing: { default: human_only, orchestrator_role: worker }\n");
    const i = await start(); terminal.mockClear();
    await fail(i);
    expect(exceptions()).toHaveLength(1);
    expect(exceptions()[0]).toMatchObject({ destination_session: "owner-one@external", tier: "human-gate" });
    expect(terminal).not.toHaveBeenCalled();
  });
  it.each(["project", "overdue"] as const)("%s preserves capability, preferred and no-match routing while exposing read faults", async (channel) => {
    add("owner-one");
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const pod = new SqlitePodRepository(db).createPod(mintRigId("r"), "dev", "dev");
    const node = rigs.addNode(mintRigId("r"), mintLogicalId("dev.orch"), { role: "orch", runtime: "codex", cwd: dir,
      podId: pod.id, agentRef: "local:agents/fixture", profile: "default" });
    db.prepare("INSERT INTO sessions(id,node_id,session_name,status) VALUES('orch-session',?,'dev-orch@rig','running')").run(node.id);
    const boundSpec = spec.replace("  roles:", "  target: { rig: rig }\n  roles:\n    orch: {}")
      + "  exception_routing:\n    orchestrator_role: orch\n";
    const app = new Hono();
    app.use("*", async (c, next) => { setContextValue(c, "workflowRuntime", runtime); setContextValue(c, "eventBus", bus); await next(); });
    app.route("/workflow", workflowRoutes());
    const ensure = composeEnsureStuckExceptionItem({ db, workflowInstances: new SqliteWorkflowInstances(db), queueRepo: queue, humanFallbackSeat,
      resolveRoute: (n, v, c, r) => runtime.resolveExceptionRouteFor(n, v, c, r) });
    for (const mode of ["capability", "preferred", "no-match", "read-fault", ...(channel === "overdue" ? ["binding-read-fault"] as const : [])] as const) {
      const faultExpected = mode === "read-fault" || mode === "binding-read-fault";
      writeFileSync(specPath, boundSpec.replace("registered-human-test", `read-proof-${mode}`)
        .replace("orch: {}", mode === "preferred" ? "orch: { preferred_targets: [dev-orch@rig] }" : "orch: {}"));
      db.prepare("UPDATE sessions SET status = ? WHERE id = 'orch-session'").run(mode === "no-match" ? "exited" : "running");
      const i = await start();
      if (channel === "overdue") db.prepare("UPDATE queue_items SET ts_created = '2020-01-01T00:00:00.000Z' WHERE qitem_id = ?").run(i.entryQitemId);
      const snapshot = () => ({ instance: runtime.instanceStore.getByIdOrThrow(i.instance.instanceId),
        packet: queue.getById(i.entryQitemId),
        transitions: db.prepare("SELECT * FROM queue_transitions").all(),
        trails: db.prepare("SELECT * FROM workflow_step_trails").all(),
        occurrences: db.prepare("SELECT * FROM workflow_failure_occurrences").all(),
        frontier: db.prepare("SELECT * FROM workflow_frontier_bindings").all(),
        outbox: db.prepare("SELECT * FROM outbox_entries").all(),
        events: db.prepare("SELECT * FROM events").all() });
      const before = snapshot();
      const previousExceptions = exceptions().length;
      const prepare = db.prepare.bind(db);
      let faultHits = 0;
      const readFault = Object.assign(new Error("fixture capability evidence read failed"), { code: "SQLITE_IOERR" });
      const spy = vi.spyOn(db, "prepare").mockImplementation((sql) => {
        if (((mode === "read-fault" || mode === "preferred") && sql === "SELECT id, name, created_at, updated_at FROM rigs WHERE name = ? AND archived_at IS NULL ORDER BY created_at")
          || (mode === "binding-read-fault" && sql === "SELECT bound_rig FROM workflow_instances WHERE instance_id = ?")) {
          faultHits += 1;
          throw readFault;
        }
        return prepare(sql);
      });
      try {
        if (channel === "project") {
          const response = await app.request("/workflow/project", { method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ instanceId: i.instance.instanceId, currentPacketId: i.entryQitemId, actorSession: "worker@rig", exit: "failed" }) });
          expect(response.status).toBe(faultExpected ? 500 : 200);
          if (faultExpected) expect(await response.json()).toMatchObject({ error: "internal_error", message: readFault.message });
        } else {
          const pending = ensure({ workflowName: i.instance.workflowName, workflowVersion: i.instance.workflowVersion,
            createdBySession: "ops@rig", verdict: must(runtime.inspect(i.instance.instanceId).frontier[0]).deadline });
          if (faultExpected) await expect(pending).rejects.toBe(readFault);
          else expect((await pending).outcome).toBe("created");
        }
      } finally { spy.mockRestore(); }
      if (faultExpected) {
        expect(faultHits).toBe(1);
        expect(exceptions()).toHaveLength(previousExceptions);
        expect(snapshot()).toEqual(before);
      } else {
        expect(faultHits).toBe(0);
        expect(exceptions()).toHaveLength(previousExceptions + 1);
        expect(exceptions().at(-1)).toMatchObject(mode === "no-match"
          ? { destination_session: "owner-one@external", tier: "human-gate" }
          : { destination_session: "dev-orch@rig", tier: "mode2" });
      }
    }
  });

  it("reports the selected owner, no-match, and read faults without converting an unknown to human fallback", async () => {
    add("owner-one");
    const pod = new SqlitePodRepository(db).createPod(mintRigId("r"), "dev", "dev");
    const node = new RigRepository(new SqliteRigRepositoryRecords(db)).addNode(mintRigId("r"), mintLogicalId("dev.orch"), { role: "orch", runtime: "codex", cwd: dir,
      podId: pod.id, agentRef: "local:agents/fixture", profile: "default" });
    db.prepare("INSERT INTO sessions(id,node_id,session_name,status) VALUES('reader-orch',?,'dev-orch@rig','running')").run(node.id);
    writeFileSync(specPath, spec.replace("  roles:", "  target: { rig: rig }\n  roles:\n    orch: {}") + "  exception_routing: { orchestrator_role: orch }\n");
    const i = await start(), id = i.instance.instanceId;
    const before = db.serialize();
    expect(runtime.exceptionReadiness(id)).toMatchObject({ posture: "advisory", selection: { state: "selected", role: "orch" },
      routes: [{ state: "ready", roleResolution: "capability-match", destinationSession: "dev-orch@rig" },
        { state: "ready", roleResolution: "capability-match", destinationSession: "dev-orch@rig" }] });
    expect(db.serialize()).toEqual(before);
    db.prepare("UPDATE sessions SET status='exited' WHERE id='reader-orch'").run();
    expect(runtime.exceptionReadiness(id)?.routes[0]).toMatchObject({ state: "ready", roleResolution: "no-match", position: "fallback", destinationSession: "owner-one@external" });
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation(sql => {
      if (sql === "SELECT id, name, created_at, updated_at FROM rigs WHERE name = ? AND archived_at IS NULL ORDER BY created_at") throw new Error("fixture inventory unavailable");
      return prepare(sql);
    });
    expect(runtime.exceptionReadiness(id)?.routes[0]).toMatchObject({ state: "unavailable", roleResolution: "unavailable", destinationSession: null, message: "fixture inventory unavailable" });
  });

  it("distinguishes an intentional human policy from an unselected ordinary owner and checks authored target identity", async () => {
    add("owner-one");
    const missing = await start();
    const r = must(runtime.exceptionReadiness(missing.instance.instanceId));
    expect(r.selection).toMatchObject({ state: "missing", role: null, source: specPath + "#workflow.exception_routing.orchestrator_role" });
    expect(r.nextAction).toContain(`A defined entry/ordinary role does not select exception ownership. Select the intended declared role at ${specPath}#workflow.exception_routing.orchestrator_role.`);
    expect(r.routes[0]).toMatchObject({ position: "fallback", roleResolution: "missing-selection", destinationSession: "owner-one@external" });
    writeFileSync(specPath, spec.replace("version: 1", "version: 2") + "  exception_routing: { default: human_only }\n");
    const direct = await start();
    expect(runtime.exceptionReadiness(direct.instance.instanceId)?.nextAction).toContain("no orchestrator selection is required");
    writeFileSync(specPath, spec.replace("version: 1", "version: 3") + "  exception_routing: { orchestrator_role: worker }\n");
    const preferred = await start();
    expect(runtime.exceptionReadiness(preferred.instance.instanceId)?.routes[0]).toMatchObject({ state: "unregistered", roleResolution: "preferred-target", destinationSession: "worker@rig" });
    writeFileSync(specPath, spec.replace("version: 1", "version: 4") + "  exception_routing: { orchestrator_role: missing_role }\n");
    const undeclared = await start();
    expect(runtime.exceptionReadiness(undeclared.instance.instanceId)?.nextAction).toContain(`Declare the intended role, or correct ${specPath}#workflow.exception_routing.orchestrator_role; missing_role is not declared.`);
  });

});
