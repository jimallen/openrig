import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
// workspaces-pocg.9 U9a: the WorkflowInstances and WorkflowStepTrails ports. The SQLite adapters are driven on the full schema and on the legacy one (no version,
// resume, bound-rig or lifecycle columns, no frontier-binding or failure tables); the store class is driven through an in-memory fake of the port; and the five domain
// files that held SQL are proved to hold none.
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { describe, it, expect, expectTypeOf, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { workflowInstancesSchema } from "../src/db/migrations/034_workflow_instances.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { SqliteWorkflowInstances } from "../src/adapters/sqlite-workflow-instances.js";
import { SqliteWorkflowStepTrails } from "../src/adapters/sqlite-workflow-step-trails.js";
import { sqliteConnectionOf } from "../src/adapters/sqlite-connection-identity.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { qitemId, type QitemId } from "../src/domain/qitem-id.js";
import { instantOf, InvalidTimeValueError, parseInstant, type Instant, type StoredTime } from "../src/domain/time-values.js";
import { UnreadableRowError } from "../src/domain/unreadable-row.js";
import { WorkflowInstanceError, WorkflowInstanceStore } from "../src/domain/workflow/workflow-instance-store.js";
import type { CommitLifecycleRevisionInput, CommitLifecycleRevisionOutcome, FrontierChange, NewWorkflowInstance, StoredFailureOccurrence, StoredFrontierBinding, StoredWorkflowInstance, WorkflowInstances } from "../src/domain/workflow/workflow-instances.js";
import { WorkflowSpecError } from "../src/domain/workflow/workflow-spec-cache.js";
import type { NewStepTrail } from "../src/domain/workflow/workflow-step-trails.js";
import { WorkflowStepTrailLog } from "../src/domain/workflow/workflow-step-trail-log.js";
import { findSliceWorkflowBinding } from "../src/domain/workflow/slice-workflow-binding.js";
import { lifecycleObligations } from "../src/domain/lifecycle-obligations.js";
import { refusingSeatInventory } from "./helpers/seat-inventory.js";

let minted = 0;
/** A fresh, distinct packet id. */
const mintQitemId = (): QitemId => qitemId(`qitem-port-${String(++minted)}`);
const AT = new Date("2026-11-24T10:00:00.000Z");
const NEW: NewWorkflowInstance = {
  instanceId: "inst-1", workflowName: "wf", workflowVersion: "1", createdBySession: "a@rig", createdByProvenance: null, createdAt: instantOf(AT),
  initialFrontier: [], currentStepId: "s1", boundRig: "rig-a", lifecycle: null,
};
const CHANGE: FrontierChange = {
  nextFrontier: [], nextStatus: "active", bumpHopCount: true, lastContinuationDecision: null, fallbackSynthesis: null,
  completedAt: null, currentStep: "preserve", expectedVersion: undefined, resumeStamp: undefined,
};

describe("SqliteWorkflowInstances on the full schema", () => {
  let db: Database.Database;
  let port: SqliteWorkflowInstances;
  beforeEach(() => { db = createDb(); migrate(db, ALL_MIGRATIONS); db.pragma("foreign_keys = OFF"); port = new SqliteWorkflowInstances(db); });
  afterEach(() => db.close());

  it.each(["hop_count", "resume_count", "hops_baseline"] as const)("refuses an invalid stored %s", (column) => {
    port.insert(NEW);
    db.prepare(`UPDATE workflow_instances SET ${column} = ? WHERE instance_id = ?`).run(Buffer.from([1]), NEW.instanceId);
    expect(() => port.findById(NEW.instanceId)).toThrow("stored_numeric_unavailable");
  });

  it.each(["branch_drive", "hop_count", "hops_baseline"] as const)("refuses invalid %s in frontier and failure records", (column) => {
    port.insert(NEW);
    const packet = mintQitemId();
    port.insertFrontierBinding({ instanceId: "inst-1", packetId: packet, stepId: "s1", branchDrive: 0, hopCount: 0, hopsBaseline: 0, createdAt: instantOf(AT) });
    port.insertFailureOccurrence({ instanceId: "inst-1", failedPacketId: packet, stepId: "s1", branchDrive: 0, hopCount: 0, hopsBaseline: 0, failureReason: null, failedAt: instantOf(AT) });
    db.prepare(`UPDATE workflow_frontier_bindings SET ${column} = ?`).run(Buffer.from([1]));
    db.prepare(`UPDATE workflow_failure_occurrences SET ${column} = ?`).run(Buffer.from([1]));
    expect(() => port.findFrontierBinding("inst-1", packet)).toThrow("stored_numeric_unavailable");
    expect(() => port.findFailureOccurrence("inst-1", packet)).toThrow("stored_numeric_unavailable");
  });

  it("refuses a frontier change when its stored hop counter is invalid", () => {
    port.insert(NEW);
    db.prepare("UPDATE workflow_instances SET hop_count = ? WHERE instance_id = ?").run(Buffer.from([1]), NEW.instanceId);
    expect(() => port.applyFrontierChange(NEW.instanceId, CHANGE)).toThrow("stored_numeric_unavailable");
    expect(db.prepare("SELECT typeof(hop_count) AS type FROM workflow_instances WHERE instance_id = ?").get(NEW.instanceId)).toEqual({ type: "blob" });
  });

  it("refuses a frontier change that would overflow a safe hop counter", () => {
    port.insert(NEW);
    db.prepare("UPDATE workflow_instances SET hop_count = ? WHERE instance_id = ?").run(9007199254740991n, NEW.instanceId);
    expect(() => port.applyFrontierChange(NEW.instanceId, CHANGE)).toThrow("stored_numeric_unavailable");
    expect(db.prepare("SELECT hop_count FROM workflow_instances WHERE instance_id = ?").get(NEW.instanceId)).toEqual({ hop_count: Number.MAX_SAFE_INTEGER });
  });

  it("refuses a lifecycle revision that would overflow its version", () => {
    port.insert(NEW);
    db.prepare("UPDATE workflow_instances SET version = ? WHERE instance_id = ?").run(9007199254740991n, NEW.instanceId);
    expect(() => port.reviseLifecycle(NEW.instanceId, Number.MAX_SAFE_INTEGER, "2", "digest", {})).toThrow("stored_numeric_unavailable");
    expect(db.prepare("SELECT version FROM workflow_instances WHERE instance_id = ?").get(NEW.instanceId)).toEqual({ version: Number.MAX_SAFE_INTEGER });
  });

  it.each(["branchDrive", "hopCount", "hopsBaseline"] as const)("refuses an unsafe %s on frontier and failure writes", (field) => {
    port.insert(NEW);
    const packet = mintQitemId();
    const numbers = { branchDrive: 0, hopCount: 0, hopsBaseline: 0, [field]: Number.MAX_SAFE_INTEGER + 1 };
    expect(() => { port.insertFrontierBinding({ instanceId: "inst-1", packetId: packet, stepId: "s1", ...numbers, createdAt: instantOf(AT) }); })
      .toThrow("stored_numeric_unavailable");
    expect(() => { port.insertFailureOccurrence({ instanceId: "inst-1", failedPacketId: packet, stepId: "s1", ...numbers, failureReason: null, failedAt: instantOf(AT) }); })
      .toThrow("stored_numeric_unavailable");
    expect(port.listFrontierBindings("inst-1")).toEqual([]);
    expect(port.listFailureOccurrences("inst-1", undefined)).toEqual([]);
  });

  it("inserts and finds an instance with its bound rig, version 0 and the saved frontier", () => {
    port.insert({ ...NEW, initialFrontier: ["q-1" as QitemId] });
    expect(port.findById("inst-1")).toMatchObject({ instanceId: "inst-1", status: "active", currentFrontier: ["q-1"], boundRig: "rig-a", version: 0, hopCount: 0 });
    expect(port.findBoundRig("inst-1")).toBe("rig-a");
    expect(port.findBoundRig("nope")).toBeNull();
  });

  it("applies a frontier change guarded by version: the first applies and bumps, the stale one is a conflict that changes nothing", () => {
    port.insert(NEW);
    expect(port.applyFrontierChange("inst-1", { ...CHANGE, expectedVersion: 0, nextStatus: "waiting" })).toBe("applied");
    expect(port.findById("inst-1")).toMatchObject({ version: 1, status: "waiting", hopCount: 1, currentStepId: "s1" });
    expect(port.applyFrontierChange("inst-1", { ...CHANGE, expectedVersion: 0, nextStatus: "completed" })).toBe("version_conflict");
    expect(port.findById("inst-1")).toMatchObject({ version: 1, status: "waiting", hopCount: 1 });
  });

  it("keeps, clears or replaces the current step as asked, and stamps a resume", () => {
    port.insert(NEW);
    port.applyFrontierChange("inst-1", { ...CHANGE, currentStep: "clear" });
    expect(port.findById("inst-1")?.currentStepId).toBeNull();
    port.applyFrontierChange("inst-1", { ...CHANGE, currentStep: { set: "s2" }, resumeStamp: { resumeCount: 3, hopsBaseline: 7 } });
    expect(port.findById("inst-1")).toMatchObject({ currentStepId: "s2", resumeCount: 3, hopsBaseline: 7 });
  });

  it("revises the lifecycle only at the expected version", () => {
    port.insert(NEW);
    expect(port.reviseLifecycle("inst-1", 5, "2", "dig", { k: 1 })).toBe(false);
    expect(port.reviseLifecycle("inst-1", 0, "2", "dig", { k: 1 })).toBe(true);
    expect(port.findById("inst-1")).toMatchObject({ workflowVersion: "2", compiledInputDigest: "dig", lifecycleBinding: { k: 1 }, version: 1 });
  });

  it("finds the live frontier holder for a packet, never a terminal instance, and raises any error that is not a missing table", () => {
    const packet = mintQitemId();
    port.insert({ ...NEW, initialFrontier: [packet] });
    expect(port.findLiveFrontierHolder(packet)).toEqual({ instanceId: "inst-1", workflowName: "wf" });
    expect(port.findLiveFrontierHolder(mintQitemId())).toBeNull();
    // workspaces-pocg.34 F615: a waiting instance is live (the workflow domain's list), so it still holds its frontier.
    db.prepare("UPDATE workflow_instances SET status = 'waiting' WHERE instance_id = 'inst-1'").run();
    expect(port.findLiveFrontierHolder(packet)).toEqual({ instanceId: "inst-1", workflowName: "wf" });
    // A terminal instance that still names the packet (applyFrontierChange would have emptied the frontier): the holder is the live one only.
    db.prepare("UPDATE workflow_instances SET status = 'completed' WHERE instance_id = 'inst-1'").run();
    expect(port.findLiveFrontierHolder(packet)).toBeNull();
    const bare = createDb();
    expect(new SqliteWorkflowInstances(bare).findLiveFrontierHolder(packet)).toBeNull();
    bare.exec("CREATE TABLE workflow_instances (instance_id TEXT, workflow_name TEXT)");
    expect(() => new SqliteWorkflowInstances(bare).findLiveFrontierHolder(packet)).toThrow(/no such column/);
    bare.close();
  });

  it("binds, finds, lists and removes frontier packets, and resolves a failure occurrence once", () => {
    port.insert(NEW);
    const p1 = mintQitemId();
    port.insertFrontierBinding({ instanceId: "inst-1", packetId: p1, stepId: "s1", branchDrive: 0, hopCount: 0, hopsBaseline: 0, createdAt: instantOf(AT) });
    expect(port.findFrontierBinding("inst-1", p1)).toMatchObject({ stepId: "s1", packetId: p1 });
    expect(port.listFrontierBindings("inst-1")).toHaveLength(1);
    port.removeFrontierBinding("inst-1", p1);
    expect(port.listFrontierBindings("inst-1")).toEqual([]);
    port.insertFailureOccurrence({ instanceId: "inst-1", failedPacketId: p1, stepId: "s1", branchDrive: 0, hopCount: 0, hopsBaseline: 0, failureReason: "boom", failedAt: instantOf(AT) });
    expect(port.listFailureOccurrences("inst-1", "unresolved")).toHaveLength(1);
    const redrive = mintQitemId();
    expect(port.resolveFailureOccurrence("inst-1", p1, redrive, null, instantOf(AT))).toBe("resolved");
    expect(port.resolveFailureOccurrence("inst-1", p1, redrive, null, instantOf(AT))).toBe("not_unresolved");
    expect(port.listFailureOccurrences("inst-1", "unresolved")).toEqual([]);
    expect(port.findFailureOccurrence("inst-1", p1)).toMatchObject({ status: "resolved", redrivePacketId: redrive });
  });

  it("lists a damaged instance by name as 'mark' and refuses it as 'refuse'", () => {
    port.insert(NEW);
    port.insert({ ...NEW, instanceId: "inst-2" });
    db.prepare("UPDATE workflow_instances SET current_frontier_json = ? WHERE instance_id = 'inst-2'").run("{not json");
    expect(() => port.listAll("refuse")).toThrow(UnreadableRowError);
    const marked = port.listAll("mark");
    expect(marked.map((i) => i.instanceId).sort()).toEqual(["inst-1", "inst-2"]);
    expect(marked.find((i) => i.instanceId === "inst-2")?.unreadable).toEqual(["current_frontier_json"]);
    expect(port.listByStatus("active", "mark")).toHaveLength(2);
  });

  it("answers the instances that touch packets, newest first, by closure or by live frontier", () => {
    const live = mintQitemId(), closed = mintQitemId();
    port.insert({ ...NEW, instanceId: "old", createdAt: instantOf(new Date("2026-11-24T09:00:00.000Z")) });
    port.insert({ ...NEW, instanceId: "new", initialFrontier: [live] });
    new SqliteWorkflowStepTrails(db).append({ trailId: "t1", instanceId: "old", stepId: "s1", stepRole: "r", closedAt: instantOf(AT), closureReason: "handoff", closureEvidence: null, actorSession: "a@rig", identityProvenance: null, nextQitemId: null, priorQitemId: closed });
    expect(port.findInstancesTouchingPackets([live, closed]).map((r) => r.instanceId)).toEqual(["new", "old"]);
    expect(port.findInstancesTouchingPackets([])).toEqual([]);
    expect(port.findInstancesTouchingPackets([mintQitemId()])).toEqual([]);
  });

  it("reads the lifecycle obligation facts: closures oldest first, packets with their queue state", () => {
    port.insert(NEW);
    const packet = mintQitemId();
    port.insertFrontierBinding({ instanceId: "inst-1", packetId: packet, stepId: "s1", branchDrive: 0, hopCount: 0, hopsBaseline: 0, createdAt: instantOf(AT) });
    const trails = new SqliteWorkflowStepTrails(db);
    trails.append({ trailId: "t2", instanceId: "inst-1", stepId: "s0", stepRole: "r", closedAt: parseInstant("2026-11-24T10:00:02.000Z"), closureReason: "done", closureEvidence: { evidence_ref: "e" }, actorSession: "a@rig", identityProvenance: null, nextQitemId: null, priorQitemId: packet });
    trails.append({ trailId: "t1", instanceId: "inst-1", stepId: "s0", stepRole: "r", closedAt: parseInstant("2026-11-24T10:00:01.000Z"), closureReason: "failed", closureEvidence: null, actorSession: "a@rig", identityProvenance: null, nextQitemId: null, priorQitemId: packet });
    const facts = port.readLifecycleObligationFacts("inst-1");
    expect(facts.closures.map((c) => c.closureReason)).toEqual(["failed", "done"]);
    expect(facts.packets).toEqual([{ stepId: "s1", packetId: packet, queueState: null }]);
  });

  it("shares a connection only with the handle it was built on", () => {
    expect(sqliteConnectionOf(port).sharesConnectionWith(db)).toBe(true);
    const other = createDb();
    expect(sqliteConnectionOf(port).sharesConnectionWith(other)).toBe(false);
    other.close();
  });
});

describe("WorkflowInstanceStore.updateFrontier current step, over the SQLite port", () => {
  it.each([["blob", Buffer.from("malformed-version")], ["text", "abc"], ["real", 1.5]])("translates a %s stored version to a typed unavailable value", (_kind, raw) => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const store = new WorkflowInstanceStore(new SqliteWorkflowInstances(db), clockFrom(() => AT));
      const instance = store.create({ workflowName: "wf", workflowVersion: "1", createdBySession: "a@rig" });
      db.prepare("UPDATE workflow_instances SET version = ? WHERE instance_id = ?").run(raw, instance.instanceId);
      expect(store.getByIdOrThrow(instance.instanceId).version).toEqual({ kind: "unavailable", reason: "stored value is not an integer" });
    } finally { db.close(); }
  });
  it("reports an unreadable stored version without rendering its bytes and keeps numeric conflicts intact", () => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const store = new WorkflowInstanceStore(new SqliteWorkflowInstances(db), clockFrom(() => AT));
      const instance = store.create({ workflowName: "wf", workflowVersion: "1", createdBySession: "a@rig" });
      const blob = Buffer.from("malformed-version");
      db.prepare("UPDATE workflow_instances SET version = ? WHERE instance_id = ?").run(blob, instance.instanceId);
      const malformedExpected = store.getByIdOrThrow(instance.instanceId).version;
      expect(malformedExpected).toEqual({ kind: "unavailable", reason: "stored value is not an integer" });
      expect(() => { store.updateFrontier(instance.instanceId, [], "active", { expectedVersion: 2 }); }).toThrow("expected version 2, actual (unavailable)");
      expect(db.prepare("SELECT version FROM workflow_instances WHERE instance_id = ?").pluck().get(instance.instanceId)).toEqual(blob);
      db.prepare("UPDATE workflow_instances SET version = ? WHERE instance_id = ?").run(4, instance.instanceId);
      const update = (...args: Parameters<WorkflowInstanceStore["updateFrontier"]>): void => { store.updateFrontier(...args); };
      expect(() => { Reflect.apply(update, undefined, [instance.instanceId, [], "active", { expectedVersion: blob }]); }).toThrow("expected version (unavailable), actual 4");
      expect(db.prepare("SELECT version FROM workflow_instances WHERE instance_id = ?").pluck().get(instance.instanceId)).toBe(4);
      let numericError: unknown;
      try { store.updateFrontier(instance.instanceId, [], "active", { expectedVersion: 2 }); } catch (error) { numericError = error; }
      expect(numericError).toMatchObject({
        code: "instance_version_conflict",
        message: `workflow instance ${instance.instanceId} advanced concurrently: expected version 2, actual 4 — the losing writer's transaction rolls back whole; re-read and re-project against current state`,
        details: { instanceId: instance.instanceId, expectedVersion: 2, actualVersion: 4 },
      });
    } finally { db.close(); }
  });
  it("keeps the step by default, replaces it with text, empties it on 'clear' and keeps it on 'preserve'", () => {
    const db = createDb(); migrate(db, ALL_MIGRATIONS);
    const store = new WorkflowInstanceStore(new SqliteWorkflowInstances(db), clockFrom(() => AT));
    const inst = store.create({ workflowName: "wf", workflowVersion: "1", createdBySession: "a@rig", currentStepId: "s1" });
    store.updateFrontier(inst.instanceId, [], "active");
    expect(store.getByIdOrThrow(inst.instanceId).currentStepId).toBe("s1");
    store.updateFrontier(inst.instanceId, [], "active", { currentStepId: "s2" });
    expect(store.getByIdOrThrow(inst.instanceId).currentStepId).toBe("s2");
    store.updateFrontier(inst.instanceId, [], "active", { currentStepId: "preserve" });
    expect(store.getByIdOrThrow(inst.instanceId).currentStepId).toBe("s2");
    store.updateFrontier(inst.instanceId, [], "active", { currentStepId: "clear" });
    expect(store.getByIdOrThrow(inst.instanceId).currentStepId).toBeNull();
    db.close();
  });
});

describe("SqliteWorkflowInstances on the legacy schema", () => {
  let db: Database.Database;
  let port: SqliteWorkflowInstances;
  beforeEach(() => { db = createDb(); migrate(db, [coreSchema, workflowInstancesSchema]); port = new SqliteWorkflowInstances(db); });
  afterEach(() => db.close());

  it("reports the missing tables, writes without the later columns and applies a change unguarded", () => {
    expect(port.frontierBindingsAvailable).toBe(false);
    expect(port.failureOccurrencesAvailable).toBe(false);
    port.insert(NEW);
    expect(port.findById("inst-1")).toMatchObject({ version: 0, boundRig: null, resumeCount: 0 });
    expect(port.applyFrontierChange("inst-1", { ...CHANGE, expectedVersion: 9, resumeStamp: { resumeCount: 1, hopsBaseline: 1 } })).toBe("applied");
    expect(port.findFrontierBinding("inst-1", mintQitemId())).toBeNull();
    expect(port.listFrontierBindings("inst-1")).toEqual([]);
    expect(port.listFailureOccurrences("inst-1", undefined)).toEqual([]);
    expect(port.resolveFailureOccurrence("inst-1", "x", mintQitemId(), null, instantOf(AT))).toBe("unavailable");
    expect(port.findByLifecycleOperationKey("k")).toBeNull();
  });
});

describe("SqliteWorkflowStepTrails", () => {
  let db: Database.Database;
  let port: SqliteWorkflowStepTrails;
  beforeEach(() => { db = createDb(); migrate(db, ALL_MIGRATIONS); db.pragma("foreign_keys = OFF"); port = new SqliteWorkflowStepTrails(db); new SqliteWorkflowInstances(db).insert(NEW); });
  afterEach(() => db.close());

  const entry = (trailId: string, closedAtText: string) => ({ trailId, instanceId: "inst-1", stepId: "s1", stepRole: "r", closedAt: parseInstant(closedAtText), closureReason: "handoff" as const, closureEvidence: { a: 1 }, actorSession: "a@rig", identityProvenance: null, nextQitemId: null, priorQitemId: mintQitemId() });

  it("lists newest first with a limit, oldest first in append order even when the closed time goes back, and counts", () => {
    port.append(entry("t1", "2026-11-24T10:00:05.000Z"));
    port.append(entry("t2", "2026-11-24T10:00:01.000Z"));
    port.append(entry("t3", "2026-11-24T10:00:09.000Z"));
    expect(port.listNewestFirst("inst-1", 2).map((e) => e.trailId)).toEqual(["t3", "t1"]);
    expect(port.listInAppendOrder("inst-1").map((e) => e.trailId)).toEqual(["t1", "t2", "t3"]);
    expect(port.count("inst-1")).toBe(3);
    expect(port.count("other")).toBe(0);
    expect(port.listInAppendOrder("inst-1")[0]?.closureEvidence).toEqual({ a: 1 });
  });

  it("refuses by name a trail whose saved evidence is damaged", () => {
    port.append(entry("t1", "2026-11-24T10:00:05.000Z"));
    db.prepare("UPDATE workflow_step_trails SET closure_evidence_json = '{bad' WHERE trail_id = 't1'").run();
    expect(() => port.listInAppendOrder("inst-1")).toThrow(UnreadableRowError);
  });
});

/** An in-memory WorkflowInstances: the store class is driven with no SQL at all. */
class MemoryInstances implements WorkflowInstances {
  frontierBindingsAvailable = true;
  failureOccurrencesAvailable = true;
  version = 0;
  inserted: NewWorkflowInstance[] = [];
  conflictNext = false;
  resolution: "resolved" | "not_unresolved" | "unavailable" = "resolved";
  revisionOutcome: CommitLifecycleRevisionOutcome = { outcome: "not_found" };
  insert(i: NewWorkflowInstance) { this.inserted.push(i); }
  findById(id: string): StoredWorkflowInstance | null {
    const i = this.inserted.find((x) => x.instanceId === id);
    const times: Pick<StoredWorkflowInstance, "createdAt" | "completedAt"> = { createdAt: { at: i?.createdAt ?? null, text: i?.createdAt ?? "" }, completedAt: null };
    return i ? ({ instanceId: i.instanceId, version: this.version, ...times } as StoredWorkflowInstance) : null;
  }
  findByLifecycleOperationKey() { return null; }
  listByStatus() { return []; }
  listAll() { return []; }
  reviseLifecycle() { return false; }
  commitLifecycleRevision(input: CommitLifecycleRevisionInput): CommitLifecycleRevisionOutcome;
  commitLifecycleRevision(): CommitLifecycleRevisionOutcome {
    return this.revisionOutcome;
  }
  applyFrontierChange() { return this.conflictNext ? "version_conflict" as const : "applied" as const; }
  insertFrontierBinding() { return; }
  removeFrontierBinding() { return; }
  findFrontierBinding(instanceId: string, packetId: QitemId): StoredFrontierBinding | null { return { instanceId, packetId, createdAt: { at: instantOf(AT), text: AT.toISOString() } } as StoredFrontierBinding; }
  listFrontierBindings() { return []; }
  insertFailureOccurrence() { return; }
  findFailureOccurrence(instanceId: string, occurrenceId: string): StoredFailureOccurrence | null { return { instanceId, occurrenceId, failedAt: { at: instantOf(AT), text: AT.toISOString() }, resolvedAt: null } as StoredFailureOccurrence; }
  listFailureOccurrences() { return []; }
  resolveFailureOccurrence() { return this.resolution; }
  findLiveFrontierHolder() { return null; }
  findBoundRig() { return null; }
  findInstancesTouchingPackets() { return []; }
  readLifecycleObligationFacts() { return { closures: [], transitions: [], packets: [] }; }
  listLifecycleBound() { return []; }
  findRevisionReceipt() { return null; }
  findDamagedBindingNamingOperation() { return null; }
  findFrontierMembership() { return []; }
}

describe("WorkflowInstanceStore over a fake WorkflowInstances (no SQL)", () => {
  it("mints the id and the creation time itself and hands the port the domain's words", () => {
    const fake = new MemoryInstances();
    new WorkflowInstanceStore(fake, clockFrom(() => AT)).create({ workflowName: "wf", workflowVersion: "1", createdBySession: "a@rig", boundRig: "r" });
    expect(fake.inserted).toHaveLength(1);
    expect(fake.inserted[0]).toMatchObject({ workflowName: "wf", createdAt: AT.toISOString(), initialFrontier: [], currentStepId: null, boundRig: "r", lifecycle: null });
    expect(fake.inserted[0]?.instanceId).toMatch(/^[0-9A-Z]{26}$/);
  });

  it("turns a refused frontier change into the named conflict that carries the actual version", () => {
    const fake = new MemoryInstances();
    fake.inserted.push({ ...NEW });
    fake.version = 4;
    fake.conflictNext = true;
    const store = new WorkflowInstanceStore(fake, clockFrom(() => new Date()));
    let thrown: unknown;
    try { store.updateFrontier("inst-1", [], "active", { expectedVersion: 2 }); } catch (e) { thrown = e; }
    expect(thrown).toBeInstanceOf(WorkflowInstanceError);
    expect((thrown as WorkflowInstanceError).code).toBe("instance_version_conflict");
    expect((thrown as WorkflowInstanceError).details).toEqual({ instanceId: "inst-1", expectedVersion: 2, actualVersion: 4 });
    expect((thrown as WorkflowInstanceError).message).toContain("expected version 2, actual 4");
    fake.conflictNext = true;
    expect(() => { store.updateFrontier("inst-1", [], "active"); }).toThrow("expected version (unavailable), actual 4");
  });

  it("names the missing-schema refusals and the already-resolved failure", () => {
    const fake = new MemoryInstances();
    const store = new WorkflowInstanceStore(fake, clockFrom(() => new Date()));
    fake.frontierBindingsAvailable = false;
    fake.failureOccurrencesAvailable = false;
    expect(() => store.bindFrontierPacket({ instanceId: "i", packetId: "q" as QitemId, stepId: "s" })).toThrow(expect.objectContaining({ code: "frontier_bindings_unavailable" }));
    expect(() => store.recordFailureOccurrence({ instanceId: "i", failedPacketId: "q" as QitemId, stepId: "s" })).toThrow(expect.objectContaining({ code: "failure_occurrences_unavailable" }));
    fake.resolution = "not_unresolved";
    expect(() => { store.resolveFailureOccurrence("i", "o", "q" as QitemId); }).toThrow(expect.objectContaining({ code: "failure_occurrence_not_unresolved" }));
    fake.resolution = "unavailable";
    expect(() => { store.resolveFailureOccurrence("i", "o", "q" as QitemId); }).not.toThrow();
  });

  it("revises a lifecycle by throwing the named conflict when the port says the instance moved", () => {
    expect(() => { new WorkflowInstanceStore(new MemoryInstances(), clockFrom(() => new Date())).reviseLifecycle("i", 1, "2", "d", {}); }).toThrow(expect.objectContaining({ code: "instance_version_conflict" }));
  });

  it("maps every commitLifecycleRevision port outcome to its exact domain result or error", () => {
    const fake = new MemoryInstances();
    const store = new WorkflowInstanceStore(fake, clockFrom(() => new Date()));
    const sampleInput: CommitLifecycleRevisionInput = {
      instanceId: "inst-1",
      operationKey: "op-rev-1",
      expectedVersion: 2,
      workflowVersion: "2.0.0",
      compiledInputDigest: "digest-2",
      binding: { revisionHistory: [{ operationKey: "op-rev-1" }] },
      generatedSpec: {
        specId: "spec-1",
        write: {
          name: "wf",
          version: "2.0.0",
          purpose: null,
          targetRig: null,
          rolesJson: "{}",
          stepsJson: "[]",
          coordinationTerminalTurnRule: "hot_potato",
          sourcePath: "/mission/mission.yaml",
          sourceHash: "digest-2",
          cachedAt: instantOf(AT),
          specJson: "{}",
        },
      },
      event: {
        type: "workflow.revised",
        instanceId: "inst-1",
        workflowName: "wf",
        operationKey: "op-rev-1",
        compiledInputDigest: "digest-2",
        revisedBy: "owner@rig",
      },
    };

    fake.revisionOutcome = { outcome: "not_found" };
    expect(() => store.commitLifecycleRevision(sampleInput)).toThrow(expect.objectContaining({ code: "instance_not_found" }));

    fake.revisionOutcome = { outcome: "concurrent_operation" };
    expect(() => store.commitLifecycleRevision(sampleInput)).toThrow("Operation committed concurrently");

    fake.revisionOutcome = { outcome: "version_conflict", actualVersion: 5 };
    let conflictErr: unknown;
    try { store.commitLifecycleRevision(sampleInput); } catch (e) { conflictErr = e; }
    expect(conflictErr).toBeInstanceOf(WorkflowInstanceError);
    if (conflictErr instanceof WorkflowInstanceError) {
      expect(conflictErr.code).toBe("lifecycle_revision_conflict");
      expect(conflictErr.details).toEqual({ expectedVersion: 2, actualVersion: 5 });
    }

    fake.revisionOutcome = { outcome: "spec_identity_collision", cachedSourcePath: "/other/mission.yaml", cachedSourceHash: "digest-other" };
    let specErr: unknown;
    try { store.commitLifecycleRevision(sampleInput); } catch (e) { specErr = e; }
    expect(specErr).toBeInstanceOf(WorkflowSpecError);
    if (specErr instanceof WorkflowSpecError) {
      expect(specErr.code).toBe("generated_spec_identity_collision");
      expect(specErr.details).toMatchObject({ cachedSourcePath: "/other/mission.yaml", cachedSourceHash: "digest-other" });
    }

    const committedInstance: StoredWorkflowInstance = {
      instanceId: "inst-1",
      workflowName: "wf",
      workflowVersion: "2.0.0",
      createdBySession: "owner@rig",
      createdByProvenance: null,
      createdAt: { at: instantOf(AT), text: AT.toISOString() },
      status: "active",
      currentFrontier: [],
      currentStepId: "build",
      hopCount: 1,
      fallbackSynthesis: null,
      lastContinuationDecision: null,
      completedAt: null,
      version: 3,
      resumeCount: 0,
      hopsBaseline: 0,
      boundRig: null,
      lifecycleOperationKey: "entry",
      compiledInputDigest: "digest-2",
      lifecycleBinding: sampleInput.binding,
    };
    const committedEvent = { ...sampleInput.event, seq: 42, createdAt: AT.toISOString() };
    fake.revisionOutcome = { outcome: "committed", event: committedEvent, instance: committedInstance };
    const committed = store.commitLifecycleRevision(sampleInput);
    expect(committed.event).toEqual(committedEvent);
    expect(committed.instance.version).toBe(3);
    expect(committed.instance.createdAt).toBe(AT.toISOString());
  });
});

describe("SqliteWorkflowInstances.commitLifecycleRevision atomicity and refusal outcomes", () => {
  it("refuses concurrent_operation, not_found, version_conflict, and spec_identity_collision with zero DB writes, and rolls back spec + instance on event failure", () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    const instances = new SqliteWorkflowInstances(db);
    const specs = new SqliteWorkflowSpecs(db);
    instances.insert({
      ...NEW,
      lifecycle: { operationKey: "op-entry", compiledInputDigest: "digest-1", binding: { sources: [] } },
    });

    const mkInput = (overrides: Partial<CommitLifecycleRevisionInput> = {}): CommitLifecycleRevisionInput => ({
      instanceId: "inst-1",
      operationKey: "op-rev-1",
      expectedVersion: 0,
      workflowVersion: "2.0.0",
      compiledInputDigest: "digest-2",
      binding: { sources: [], revisionHistory: [{ operationKey: overrides.operationKey ?? "op-rev-1" }] },
      generatedSpec: {
        specId: "spec-v2",
        write: {
          name: "wf",
          version: "2.0.0",
          purpose: null,
          targetRig: null,
          rolesJson: "{}",
          stepsJson: "[]",
          coordinationTerminalTurnRule: "hot_potato",
          sourcePath: "/mission/mission.yaml",
          sourceHash: "digest-2",
          cachedAt: instantOf(AT),
          specJson: "{}",
        },
      },
      event: {
        type: "workflow.revised",
        instanceId: "inst-1",
        workflowName: "wf",
        operationKey: overrides.operationKey ?? "op-rev-1",
        compiledInputDigest: "digest-2",
        revisedBy: "owner@rig",
      },
      ...overrides,
    });

    const snap0 = db.serialize();
    expect(instances.commitLifecycleRevision(mkInput({ operationKey: "op-entry" }))).toEqual({ outcome: "concurrent_operation" });
    expect(instances.commitLifecycleRevision(mkInput({ instanceId: "missing" }))).toEqual({ outcome: "not_found" });
    expect(instances.commitLifecycleRevision(mkInput({ expectedVersion: 7 }))).toEqual({ outcome: "version_conflict", actualVersion: 0 });
    expect(db.serialize()).toEqual(snap0);

    // Spec identity collision (same name+version, different sourceHash) leaves DB untouched
    specs.add("spec-colliding", { ...mkInput().generatedSpec.write, sourceHash: "other-digest" });
    const snapCollision = db.serialize();
    expect(instances.commitLifecycleRevision(mkInput())).toEqual({
      outcome: "spec_identity_collision",
      cachedSourcePath: "/mission/mission.yaml",
      cachedSourceHash: "other-digest",
    });
    expect(db.serialize()).toEqual(snapCollision);

    // Trigger failure on events rolls back both workflow_instances and workflow_specs
    const inputV3 = mkInput({
      workflowVersion: "3.0.0",
      generatedSpec: { ...mkInput().generatedSpec, specId: "spec-v3", write: { ...mkInput().generatedSpec.write, version: "3.0.0" } },
    });
    db.exec("CREATE TRIGGER fail_rev_evt BEFORE INSERT ON events WHEN NEW.type = 'workflow.revised' BEGIN SELECT RAISE(ABORT, 'boom'); END");
    const snapBeforeFail = db.serialize();
    expect(() => instances.commitLifecycleRevision(inputV3)).toThrow("boom");
    expect(db.serialize()).toEqual(snapBeforeFail);
    expect(specs.findByNameVersion("wf", "3.0.0")).toBeUndefined();
    db.exec("DROP TRIGGER fail_rev_evt");

    // Clean commit writes workflow_instances, workflow_specs, and events atomically
    const res = instances.commitLifecycleRevision(inputV3);
    expect(res.outcome).toBe("committed");
    if (res.outcome !== "committed") return;
    expect(res.event.type).toBe("workflow.revised");
    expect(res.instance.version).toBe(1);
    expect(res.instance.workflowVersion).toBe("3.0.0");
    expect(specs.findByNameVersion("wf", "3.0.0")?.sourceHash).toBe("digest-2");
    // Second commit with same operationKey hits concurrent_operation via revision receipt
    expect(instances.commitLifecycleRevision(inputV3)).toEqual({ outcome: "concurrent_operation" });
    db.close();
  });
});

describe("WorkflowStepTrailLog over a fake WorkflowStepTrails (no SQL)", () => {
  it("mints the trail id and hands the port the entry it returns", () => {
    const seen: unknown[] = [];
    const log = new WorkflowStepTrailLog({ append: (e) => seen.push(e), listNewestFirst: () => [], listInAppendOrder: () => [], count: () => 0, listPriorPacketSteps: () => [] });
    const entry = log.record({ instanceId: "i", stepId: "s", stepRole: "r", closedAt: instantOf(AT), closureReason: "done", actorSession: "a", priorQitemId: "q" as QitemId });
    expect(seen).toEqual([entry]);
    expect(entry).toMatchObject({ closureEvidence: null, nextQitemId: null });
    expect(entry.trailId).toMatch(/^[0-9A-Z]{26}$/);
  });
});

describe("the domain files that held SQL hold none", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const FILES = ["workflow/workflow-instance-store.ts", "workflow/workflow-step-trail-log.ts", "workflow/workflow-frontier-guard.ts", "lifecycle-obligations.ts", "workflow/slice-workflow-binding.ts"];
  it.each(FILES)("%s has no SQL, no better-sqlite3 and no table name", (file) => {
    // Comments are prose and may name the table the adapter holds; the code is what is measured.
    const text = readFileSync(join(here, "../src/domain", file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(text.length).toBeGreaterThan(200);
    expect(text).not.toMatch(/better-sqlite3|\.prepare\(|\bSELECT\b|\bINSERT INTO\b|\bUPDATE\b\s+\w+\s+SET|workflow_(instances|step_trails|frontier_bindings|failure_occurrences)|queue_items/);
  });
  it("the two new adapters are where that SQL went", () => {
    for (const f of ["sqlite-workflow-instances.ts", "sqlite-workflow-step-trails.ts"]) {
      expect(readFileSync(join(here, "../src/adapters", f), "utf8")).toMatch(/\.prepare\(/);
    }
  });
});

describe("the runtime and the stores' connection", () => {
  it("WorkflowRuntime refuses an instance store or a trail store built on another connection (it runs their writes inside its own transaction)", () => {
    const a = createDb(); const b = createDb(); migrate(a, ALL_MIGRATIONS); migrate(b, ALL_MIGRATIONS);
    const bus = new EventBus(new SqliteRigEventLog(a));
    const queueRepo = composeQueueRepository(a, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true, transport: { send: () => Promise.resolve({ ok: true, verified: true }) } });
    const own = { workflowInstances: new SqliteWorkflowInstances(a), workflowStepTrails: new SqliteWorkflowStepTrails(a), workflowSpecs: new SqliteWorkflowSpecs(a) };
    const deps = { clock: clockFrom(() => new Date()), hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES, sessionNames: new SqliteSessionNameLookup(a), inventory: refusingSeatInventory(a), db: a, eventBus: bus, queueRepo, ...own };
    expect(() => composeWorkflowRuntime(deps)).not.toThrow();
    expect(() => composeWorkflowRuntime({ ...deps, workflowInstances: new SqliteWorkflowInstances(b) })).toThrow(/workflowInstances must be the store of the runtime's own connection/);
    expect(() => composeWorkflowRuntime({ ...deps, workflowStepTrails: new SqliteWorkflowStepTrails(b) })).toThrow(/workflowStepTrails must be the store of the runtime's own connection/);
    a.close(); b.close();
  });
});

// ---- F1 (verify-screen, U9a): every time that crosses these ports is an Instant (a write) or a StoredTime (a read), validated at the adapter. ----
describe("time fields at the ports", () => {
  let db: Database.Database;
  beforeEach(() => { db = createDb(); migrate(db, ALL_MIGRATIONS); db.pragma("foreign_keys = OFF"); });
  afterEach(() => db.close());

  const GOOD = "2026-11-24T10:00:00.000Z";
  // SQLite's own UTC spelling reads at its moment (workspaces-j4r2: one StoredTime meaning, storedInstantOf); an offset spelling is
  // damaged: no reading parses it, so its Instant is null. Neither is ever written: the write side mints canonical Instants only.
  const SQLITE = "2026-11-24 10:00:00";
  const DAMAGED = ["2026-11-24T10:00:00+01:00"];
  const momentOf = (text: string): Instant | null => (text === GOOD || text === SQLITE ? (GOOD as Instant) : null);
  const label = (text: string): string => (text === GOOD ? "canonical" : text === SQLITE ? "SQLite's UTC text" : `damaged ${JSON.stringify(text)}`);

  function expectStored(t: StoredTime | null, text: string | null): void {
    if (text === null) { expect(t).toBeNull(); return; }
    expect(t).not.toBeNull();
    expect(t?.text).toBe(text);
    expect(t?.at).toBe(momentOf(text));
  }

  for (const text of [GOOD, SQLITE, ...DAMAGED]) {
    it(`reads every time the instance port returns as a StoredTime, ${label(text)}: the text kept, the Instant only when a reading parses it`, () => {
      const port = new SqliteWorkflowInstances(db);
      const live = mintQitemId();
      port.insert({ ...NEW, initialFrontier: [live] });
      port.insertFrontierBinding({ instanceId: "inst-1", packetId: live, stepId: "s1", branchDrive: 0, hopCount: 0, hopsBaseline: 0, createdAt: instantOf(AT) });
      port.insertFailureOccurrence({ instanceId: "inst-1", failedPacketId: live, stepId: "s1", branchDrive: 0, hopCount: 0, hopsBaseline: 0, failureReason: null, failedAt: instantOf(AT) });
      db.prepare("UPDATE workflow_instances SET created_at = ?, completed_at = ?").run(text, text);
      db.prepare("UPDATE workflow_frontier_bindings SET created_at = ?").run(text);
      db.prepare("UPDATE workflow_failure_occurrences SET failed_at = ?, resolved_at = ?").run(text, text);
      // instance createdAt / completedAt (findById)
      const inst = port.findById("inst-1");
      expectStored(inst?.createdAt ?? null, text);
      expectStored(inst?.completedAt ?? null, text);
      // binding createdAt
      expectStored(port.findFrontierBinding("inst-1", live)?.createdAt ?? null, text);
      expectStored(port.listFrontierBindings("inst-1")[0]?.createdAt ?? null, text);
      // occurrence failedAt / resolvedAt
      const occ = port.findFailureOccurrence("inst-1", live);
      expectStored(occ?.failedAt ?? null, text);
      expectStored(occ?.resolvedAt ?? null, text);
      // the touching-packets read: createdAt / completedAt on the port's own type
      const touching = port.findInstancesTouchingPackets([live]);
      expect(touching).toHaveLength(1);
      expectStored(touching[0]?.createdAt ?? null, text);
      expectStored(touching[0]?.completedAt ?? null, text);
      // listings
      expectStored(port.listAll("refuse")[0]?.createdAt ?? null, text);
    });

    it(`reads a trail's closed time as a StoredTime through the trail port and the lifecycle facts, ${label(text)}`, () => {
      const port = new SqliteWorkflowInstances(db);
      port.insert(NEW);
      const trails = new SqliteWorkflowStepTrails(db);
      trails.append({ trailId: "t1", instanceId: "inst-1", stepId: "s0", stepRole: "r", closedAt: instantOf(AT), closureReason: "done", closureEvidence: null, actorSession: "a@rig", identityProvenance: null, nextQitemId: null, priorQitemId: mintQitemId() });
      db.prepare("UPDATE workflow_step_trails SET closed_at = ?").run(text);
      expectStored(trails.listNewestFirst("inst-1", 5)[0]?.closedAt ?? null, text);
      expectStored(trails.listInAppendOrder("inst-1")[0]?.closedAt ?? null, text);
      expectStored(port.readLifecycleObligationFacts("inst-1").closures[0]?.closedAt ?? null, text);
    });
  }

  it("serializes a time exactly as the store holds it: the store classes hand the shared types the stored text, damaged or not", () => {
    const port = new SqliteWorkflowInstances(db);
    const store = new WorkflowInstanceStore(port, clockFrom(() => AT));
    const created = store.create({ workflowName: "wf", workflowVersion: "1", createdBySession: "a@rig" });
    db.prepare("UPDATE workflow_instances SET created_at = ?, completed_at = ?").run("2026-11-24 10:00:00", "2026-11-24 11:00:00");
    const read = store.getByIdOrThrow(created.instanceId);
    expect(read.createdAt).toBe("2026-11-24 10:00:00");
    expect(read.completedAt).toBe("2026-11-24 11:00:00");
    expect(store.listAll("refuse")[0]?.createdAt).toBe("2026-11-24 10:00:00");
    const trails = new SqliteWorkflowStepTrails(db);
    const log = new WorkflowStepTrailLog(trails);
    log.record({ instanceId: created.instanceId, stepId: "s", stepRole: "r", closedAt: instantOf(AT), closureReason: "done", actorSession: "a", priorQitemId: mintQitemId() });
    db.prepare("UPDATE workflow_step_trails SET closed_at = ?").run("2026-11-24 12:00:00");
    expect(log.listForInstance(created.instanceId)[0]?.closedAt).toBe("2026-11-24 12:00:00");
    expect(log.listForInstanceInAppendOrder(created.instanceId)[0]?.closedAt).toBe("2026-11-24 12:00:00");
  });

  it("hands the shared binding, occurrence, slice binding and lifecycle receipt the stored time text, damaged or not", () => {
    const DMG = "2026-11-24 10:00:00";
    const port = new SqliteWorkflowInstances(db);
    const store = new WorkflowInstanceStore(port, clockFrom(() => AT));
    const live = mintQitemId();
    port.insert({ ...NEW, initialFrontier: [live] });
    store.bindFrontierPacket({ instanceId: "inst-1", packetId: live, stepId: "s1" });
    store.recordFailureOccurrence({ instanceId: "inst-1", failedPacketId: live, stepId: "s1" });
    store.resolveFailureOccurrence("inst-1", live, mintQitemId());
    new SqliteWorkflowStepTrails(db).append({ trailId: "t1", instanceId: "inst-1", stepId: "s1", stepRole: "r", closedAt: instantOf(AT), closureReason: "done", closureEvidence: { evidence_ref: "e1" }, actorSession: "a@rig", identityProvenance: null, nextQitemId: null, priorQitemId: mintQitemId() });
    db.prepare("UPDATE workflow_instances SET created_at = ?, completed_at = ?").run(DMG, DMG);
    db.prepare("UPDATE workflow_frontier_bindings SET created_at = ?").run(DMG);
    db.prepare("UPDATE workflow_failure_occurrences SET failed_at = ?, resolved_at = ?").run(DMG, DMG);
    db.prepare("UPDATE workflow_step_trails SET closed_at = ?").run(DMG);
    expect(store.getFrontierBinding("inst-1", live)?.createdAt).toBe(DMG);
    expect(store.listFrontierBindings("inst-1")[0]?.createdAt).toBe(DMG);
    expect(store.getFailureOccurrence("inst-1", live)).toMatchObject({ failedAt: DMG, resolvedAt: DMG });
    expect(store.listFailureOccurrences("inst-1")[0]).toMatchObject({ failedAt: DMG, resolvedAt: DMG });
    const slice = findSliceWorkflowBinding(port, [live]).primary;
    expect(slice?.createdAt).toBe(DMG);
    expect(slice?.completedAt).toBe(DMG);
    const [obligation] = lifecycleObligations(port, "inst-1", { graphSource: { requiredSteps: ["s1"] } }, [{ id: "s1" }], []);
    expect(obligation?.receipt?.closedAt).toBe(DMG);
  });

  it("a completed time that is not the canonical form is refused at the mint and never reaches the store; a minted Instant is stored and read back (FrontierChange.completedAt is an Instant)", () => {
    const store = new WorkflowInstanceStore(new SqliteWorkflowInstances(db), clockFrom(() => AT));
    const created = store.create({ workflowName: "wf", workflowVersion: "1", createdBySession: "a@rig" });
    for (const bad of ["2026-11-24 10:00:00", "2026-11-24T10:00:00+01:00", "tomorrow"]) {
      expect(() => { store.updateFrontier(created.instanceId, [], "completed", { completedAt: parseInstant(bad, "test.completedAt") }); }).toThrow(InvalidTimeValueError);
    }
    expect(store.getByIdOrThrow(created.instanceId).completedAt).toBeNull();
    store.updateFrontier(created.instanceId, [], "completed", { completedAt: parseInstant(GOOD, "test.completedAt") });
    expect(store.getByIdOrThrow(created.instanceId).completedAt).toBe(GOOD);
  });

  it("types the write side as Instant and the read side as StoredTime on every port-defined time field", () => {
    expectTypeOf<FrontierChange["completedAt"]>().toEqualTypeOf<Instant | null>();
    expectTypeOf<NewStepTrail["closedAt"]>().toEqualTypeOf<Instant>();
    expectTypeOf<StoredWorkflowInstance["createdAt"]>().toEqualTypeOf<StoredTime>();
    expectTypeOf<StoredWorkflowInstance["completedAt"]>().toEqualTypeOf<StoredTime | null>();
    expectTypeOf<StoredFrontierBinding["createdAt"]>().toEqualTypeOf<StoredTime>();
    expectTypeOf<StoredFailureOccurrence["failedAt"]>().toEqualTypeOf<StoredTime>();
    expectTypeOf<StoredFailureOccurrence["resolvedAt"]>().toEqualTypeOf<StoredTime | null>();
  });
});
