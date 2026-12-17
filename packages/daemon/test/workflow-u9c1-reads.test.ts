import { clockFrom } from "./helpers/clock-from.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { nodeReviewFiles } from "../src/adapters/node-review-files.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
// workspaces-pocg.9 U9c-1: the workflow-table reads that left five domain files, driven through the U9a ports on the full schema, the legacy one and a damaged one. Each
// row answers the question the raw SQL it replaced answered (the base's text is quoted beside it), and the three constructors that took a new port refuse another connection.
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { workflowInstancesSchema } from "../src/db/migrations/034_workflow_instances.js";
import { SqliteWorkflowInstances } from "../src/adapters/sqlite-workflow-instances.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { SqliteWorkflowStepTrails } from "../src/adapters/sqlite-workflow-step-trails.js";
import { qitemId, type QitemId } from "../src/domain/qitem-id.js";
import { instantOf } from "../src/domain/time-values.js";
import { UnreadableRowError } from "../src/domain/unreadable-row.js";
import { WorkflowInstanceStore } from "../src/domain/workflow/workflow-instance-store.js";
import { WorkflowSpecCache } from "../src/domain/workflow/workflow-spec-cache.js";
import { nodeLifecycleFiles } from "../src/adapters/node-lifecycle-files.js";
import { recoverGraphOperation } from "../src/domain/workflow/workflow-reconciliation.js";
import { composeWorkflowKeepalivePolicy } from "../src/adapters/sqlite-policy-composition.js";
import { OperatingPostureService } from "../src/domain/rig-mode/operating-posture.js";
import { SqliteOperatingPostureRecords } from "../src/adapters/sqlite-operating-posture-records.js";
import { nodeOperatingPostureFiles } from "../src/adapters/node-operating-posture-files.js";
import { RigModeStore } from "../src/domain/rig-mode/rig-mode-store.js";
import { SqliteRigModeBindingStore } from "../src/adapters/sqlite-rig-mode-binding-store.js";
import { SliceDetailProjector } from "../src/domain/slices/slice-detail-projector.js";
import { SqliteSliceDetailRigs } from "../src/adapters/sqlite-slice-detail-rigs.js";
import { SqliteMissionControlAuditSearch } from "../src/adapters/sqlite-mission-control-audit-search.js";
import type { SliceIndexer } from "../src/domain/slices/slice-indexer.js";
import type { NewWorkflowInstance } from "../src/domain/workflow/workflow-instances.js";
import { createNodeFileIo } from "../src/adapters/node-file-io.js";
import { must } from "./helpers/must.js";

const AT = new Date("2026-11-24T10:00:00.000Z");
const BINDING = { identity: { mission: "m", project: "p" }, revisionHistory: [{ operationKey: "op-1", note: "one" }] };
const instance = (id: string, createdAt: Date, lifecycle: NewWorkflowInstance["lifecycle"], extra: Partial<NewWorkflowInstance> = {}): NewWorkflowInstance => ({
  instanceId: id, workflowName: "wf", workflowVersion: "1", createdBySession: "a@rig", createdByProvenance: null, createdAt: instantOf(createdAt),
  initialFrontier: [], currentStepId: "s1", boundRig: null, lifecycle, ...extra,
});
const bound = (key: string, binding: Record<string, unknown> = BINDING): NewWorkflowInstance["lifecycle"] => ({ operationKey: key, compiledInputDigest: "d", binding });

describe("U9c-1: the instance reads, on the full schema", () => {
  let db: Database.Database;
  let port: SqliteWorkflowInstances;
  beforeEach(() => { db = createDb(); migrate(db, ALL_MIGRATIONS); db.pragma("foreign_keys = OFF"); port = new SqliteWorkflowInstances(db); });
  afterEach(() => db.close());

  it("listLifecycleBound lists only bound instances, oldest first with the id as tiebreak, and marks (never refuses) a damaged binding", () => {
    port.insert(instance("b", new Date(AT.getTime() + 1000), bound("k-b")));
    port.insert(instance("a2", AT, bound("k-a2")));
    port.insert(instance("a1", AT, bound("k-a1")));
    port.insert(instance("unbound", AT, null));
    db.prepare("UPDATE workflow_instances SET lifecycle_binding_json = '{bad' WHERE instance_id = 'a2'").run();
    const raw = db.prepare("SELECT instance_id FROM workflow_instances WHERE lifecycle_binding_json IS NOT NULL ORDER BY created_at, instance_id").all() as { instance_id: string }[];
    const listed = port.listLifecycleBound();
    expect(listed.map((i) => i.instanceId)).toEqual(raw.map((r) => r.instance_id));
    expect(listed.map((i) => i.instanceId)).toEqual(["a1", "a2", "b"]);
    expect(listed.find((i) => i.instanceId === "a2")).toMatchObject({ lifecycleBinding: null, unreadable: ["lifecycle_binding_json"] });
    expect(listed.find((i) => i.instanceId === "a1")?.lifecycleBinding).toMatchObject({ identity: { mission: "m" } });
  });

  it("findById marks a damaged frontier on request and refuses it by default", () => {
    port.insert(instance("i", AT, null, { initialFrontier: ["q-1" as QitemId] }));
    db.prepare("UPDATE workflow_instances SET current_frontier_json = '[oops' WHERE instance_id = 'i'").run();
    expect(() => port.findById("i")).toThrow(UnreadableRowError);
    expect(port.findById("i", "mark")).toMatchObject({ instanceId: "i", currentFrontier: [], unreadable: ["current_frontier_json"] });
    expect(port.findById("none", "mark")).toBeNull();
  });

  it("a frontier that is valid JSON of the wrong shape is damage, read as an empty list and never as the wrong value (verify-qa U9c-1 F1)", () => {
    for (const [name, text] of [["an object", "{}"], ["a string", "\"q-1\""], ["a number", "5"], ["a non-string element", "[\"q-1\", 5]"], ["a nested list", "[[\"q-1\"]]"]] as const) {
      port.insert(instance("w", AT, bound("k-w"), { initialFrontier: ["q-1" as QitemId] }));
      db.prepare("UPDATE workflow_instances SET current_frontier_json = ? WHERE instance_id = 'w'").run(text);
      // marked, not refused: base read these as an empty list and the view still served the row; only unparseable text refuses
      expect(must(port.findById("w")).currentFrontier, name).toEqual([]);
      const marked = must(port.findById("w", "mark"));
      expect(marked.currentFrontier, name).toEqual([]);
      expect(marked.unreadable, name).toEqual(["current_frontier_json"]);
      // the call execution-view makes: the list is a list, so the view's .map cannot throw
      const listed = must(port.listLifecycleBound().find((i) => i.instanceId === "w"));
      expect(Array.isArray(listed.currentFrontier), name).toBe(true);
      expect(listed.currentFrontier.map((id) => id), name).toEqual([]);
      db.prepare("DELETE FROM workflow_instances WHERE instance_id = 'w'").run();
    }
  });

  it("empty frontier text is marked damaged like a wrong shape, and unparseable text still refuses", () => {
    port.insert(instance("e", AT, bound("k-e"), { initialFrontier: ["q-1" as QitemId] }));
    db.prepare("UPDATE workflow_instances SET current_frontier_json = '' WHERE instance_id = 'e'").run();
    expect(must(port.findById("e")).unreadable).toEqual(["current_frontier_json"]);
    db.prepare("UPDATE workflow_instances SET current_frontier_json = '[oops' WHERE instance_id = 'e'").run();
    expect(() => port.findById("e")).toThrow(UnreadableRowError);
  });

  it("a frontier of strings still reads as the list", () => {
    port.insert(instance("ok", AT, null, { initialFrontier: ["q-1" as QitemId, "q-2" as QitemId] }));
    expect(must(port.findById("ok")).currentFrontier).toEqual(["q-1", "q-2"]);
  });

  it("findRevisionReceipt finds the receipt by key and reads a damaged binding as holding none; findDamagedBindingNamingOperation names it (op-1 never matches op-10)", () => {
    port.insert(instance("good", AT, bound("k-good")));
    expect(port.findRevisionReceipt("op-1")).toEqual({ instanceId: "good", receiptJson: JSON.stringify({ operationKey: "op-1", note: "one" }) });
    expect(port.findRevisionReceipt("op-2")).toBeNull();
    port.insert(instance("bad", AT, bound("k-bad")));
    db.prepare(`UPDATE workflow_instances SET lifecycle_binding_json = '{"revisionHistory":[{"operationKey":"op-10",' WHERE instance_id = 'bad'`).run();
    expect(port.findRevisionReceipt("op-10")).toBeNull();
    expect(port.findDamagedBindingNamingOperation("op-10")).toBe("bad");
    expect(port.findDamagedBindingNamingOperation("op-1")).toBeNull();
    expect(port.findDamagedBindingNamingOperation("op-11")).toBeNull();
  });

  it("recoverGraphOperation finds a receipt, answers null for an unknown key and refuses by name over a damaged binding that still names the key", () => {
    const store = new WorkflowInstanceStore(port, clockFrom(() => new Date()));
    port.insert(instance("good", AT, bound("k-good")));
    expect(recoverGraphOperation(store, "op-1")).toMatchObject({ kind: "revision", instance: { instanceId: "good" }, receipt: { operationKey: "op-1" } });
    expect(recoverGraphOperation(store, "unknown")).toBeNull();
    port.insert(instance("bad", AT, bound("k-bad")));
    db.prepare(`UPDATE workflow_instances SET lifecycle_binding_json = '{"revisionHistory":[{"operationKey":"op-9",' WHERE instance_id = 'bad'`).run();
    expect(() => recoverGraphOperation(store, "op-9")).toThrow(UnreadableRowError);
  });

  it("findFrontierMembership joins a packet to its instance (step, rig, binding text); no binding row, no membership", () => {
    port.insert(instance("i1", AT, bound("k1"), { boundRig: "rig-a" }));
    port.insert(instance("i2", AT, null));
    const q = qitemId("q-1");
    port.insertFrontierBinding({ instanceId: "i1", packetId: q, stepId: "s9", branchDrive: 0, hopCount: 0, hopsBaseline: 0, createdAt: instantOf(AT) });
    const base = db.prepare("SELECT f.step_id, i.instance_id, i.bound_rig, i.lifecycle_binding_json FROM workflow_frontier_bindings f JOIN workflow_instances i ON i.instance_id = f.instance_id WHERE f.packet_id = ?").all(q) as Record<string, unknown>[];
    expect(port.findFrontierMembership(q)).toEqual(base.map((r) => ({ stepId: r["step_id"], instanceId: r["instance_id"], boundRig: r["bound_rig"], lifecycleBindingJson: r["lifecycle_binding_json"] })));
    expect(port.findFrontierMembership(q)).toHaveLength(1);
    expect(port.findFrontierMembership(qitemId("q-none"))).toEqual([]);
  });

  it("the store lists completed steps as the steps closed 'done' or 'handoff' (the base's IN ('done','handoff')), and none for an instance with no trail", () => {
    const store = new WorkflowInstanceStore(port, clockFrom(() => new Date()));
    const trails = new SqliteWorkflowStepTrails(db);
    port.insert(instance("i", AT, null));
    const entry = (id: string, stepId: string, reason: "done" | "handoff" | "failed" | "waiting"): Parameters<SqliteWorkflowStepTrails["append"]>[0] => ({
      trailId: id, instanceId: "i", stepId, stepRole: "r", closedAt: instantOf(AT), closureReason: reason, closureEvidence: null, actorSession: "a@rig", identityProvenance: null, nextQitemId: null, priorQitemId: qitemId("p-" + id),
    });
    trails.append(entry("t1", "s-done", "done"));
    trails.append(entry("t2", "s-hand", "handoff"));
    trails.append(entry("t3", "s-fail", "failed"));
    trails.append(entry("t4", "s-wait", "waiting"));
    const base = (db.prepare("SELECT step_id FROM workflow_step_trails WHERE instance_id = ? AND closure_reason IN ('done', 'handoff')").all("i") as { step_id: string }[]).map((r) => r.step_id).sort();
    expect(store.listCompletedStepIds("i").sort()).toEqual(base);
    expect(base).toEqual(["s-done", "s-hand"]);
    expect(store.listCompletedStepIds("nobody")).toEqual([]);
  });

  it("listPriorPacketSteps maps each closed packet to the step that closed it", () => {
    const trails = new SqliteWorkflowStepTrails(db);
    port.insert(instance("i", AT, null));
    trails.append({ trailId: "t1", instanceId: "i", stepId: "s1", stepRole: "r", closedAt: instantOf(AT), closureReason: "done", closureEvidence: null, actorSession: "a@rig", identityProvenance: null, nextQitemId: qitemId("n1"), priorQitemId: qitemId("p1") });
    expect(trails.listPriorPacketSteps("i")).toEqual([{ priorQitemId: "p1", stepId: "s1" }]);
    expect(trails.listPriorPacketSteps("other")).toEqual([]);
  });

  it("listPriorPacketSteps is empty only for an absent trail table: a table that cannot be read throws, it is not 'no trail' (workspaces-pocg.9.15)", () => {
    const trails = new SqliteWorkflowStepTrails(db);
    db.exec("DROP TABLE workflow_step_trails; CREATE TABLE workflow_step_trails (instance_id TEXT, step_id TEXT)");
    expect(() => trails.listPriorPacketSteps("i")).toThrow(/prior_qitem_id/);
    db.exec("DROP TABLE workflow_step_trails");
    expect(trails.listPriorPacketSteps("i")).toEqual([]);
  });

  it("the cache's storedSpecJson answers the join's spec_json: the text, null for a legacy row without it, null for a missing row; a damaged text comes back as text", () => {
    const cache = new WorkflowSpecCache(new SqliteWorkflowSpecs(db), nodeLifecycleFiles, clockFrom(() => new Date()));
    const add = (name: string, specJson: string | null) => db.prepare(
      "INSERT INTO workflow_specs (spec_id, name, version, purpose, target_rig, roles_json, steps_json, coordination_terminal_turn_rule, source_path, source_hash, cached_at, spec_json) VALUES (?, ?, '1', NULL, NULL, '{}', '[]', 'hot_potato', ?, 'h', '2026-11-24T10:00:00.000Z', ?)",
    ).run("id-" + name, name, "/x/" + name, specJson);
    add("full", '{"description":"d","steps":[{"id":"s1"}]}');
    add("legacy", null);
    add("broken", "{bad");
    const base = (name: string) => (db.prepare("SELECT ws.spec_json FROM workflow_specs ws WHERE ws.name = ? AND ws.version = '1'").get(name) as { spec_json: string | null } | undefined)?.spec_json ?? null;
    for (const name of ["full", "legacy", "broken", "absent"]) expect(cache.storedSpecJson(name, "1")).toBe(base(name));
    expect(cache.storedSpecJson("full", "1")).toBe('{"description":"d","steps":[{"id":"s1"}]}');
    expect(cache.storedSpecJson("legacy", "1")).toBeNull();
    expect(cache.storedSpecJson("absent", "1")).toBeNull();
  });
});

describe("U9c-1: the legacy schema (no lifecycle columns, no trail table)", () => {
  let db: Database.Database;
  beforeEach(() => { db = createDb(); migrate(db, [coreSchema, workflowInstancesSchema]); });
  afterEach(() => db.close());

  it("lists no lifecycle-bound instance, and a store with no trail table maps no packet", () => {
    expect(new SqliteWorkflowInstances(db).listLifecycleBound()).toEqual([]);
    db.exec("DROP TABLE IF EXISTS workflow_step_trails");
    expect(new SqliteWorkflowStepTrails(db).listPriorPacketSteps("i")).toEqual([]);
  });
});

describe("U9c-1: a port on another connection is refused at construction", () => {
  let a: Database.Database;
  let b: Database.Database;
  beforeEach(() => { a = createDb(); migrate(a, ALL_MIGRATIONS); b = createDb(); migrate(b, ALL_MIGRATIONS); });
  afterEach(() => { a.close(); b.close(); });

  it("the keepalive policy refuses a workflowInstances on another connection and accepts its own", () => {
    expect(() => composeWorkflowKeepalivePolicy({ clock: systemClock, db: a, queueItems: new SqliteQueueItems(a), watchdogJobs: new SqliteWatchdogJobs(a, systemClock), workflowInstances: new SqliteWorkflowInstances(b) })).toThrow("makeWorkflowKeepalivePolicy: workflowInstances must read the same database connection as db");
    expect(() => composeWorkflowKeepalivePolicy({ clock: systemClock, db: a, queueItems: new SqliteQueueItems(a), watchdogJobs: new SqliteWatchdogJobs(a, systemClock), workflowInstances: new SqliteWorkflowInstances(a) })).not.toThrow();
    expect(() => composeWorkflowKeepalivePolicy({ clock: systemClock, db: a, queueItems: new SqliteQueueItems(a), watchdogJobs: new SqliteWatchdogJobs(b, systemClock), workflowInstances: new SqliteWorkflowInstances(a) })).toThrow("makeWorkflowKeepalivePolicy: watchdog jobs must use the same database connection as db");
  });

  it("the operating posture service uses injected records and files ports without holding a raw db handle", () => {
    const modes = new RigModeStore(new SqliteRigModeBindingStore(a), systemClock);
    expect(() => new OperatingPostureService(new SqliteOperatingPostureRecords(a), new SqliteWorkflowInstances(a), sqliteQueuePorts(a).items, modes, createNodeFileIo().reader, () => "/w", new SqliteSessionNameLookup(a), nodeOperatingPostureFiles)).not.toThrow();
  });

  it("the slice detail projector uses injected ports without holding a raw db handle", () => {
    const indexer = {} as SliceIndexer;
    expect(() => new SliceDetailProjector({ reviewFiles: nodeReviewFiles,
      rigs: new SqliteSliceDetailRigs(a), items: sqliteQueuePorts(a).items, indexer, actionQuestions: new SqliteMissionControlAuditSearch(a), transitions: sqliteQueuePorts(a).transitions, workflowInstances: new SqliteWorkflowInstances(a), workflowStepTrails: new SqliteWorkflowStepTrails(a),
    })).not.toThrow();
  });
});
