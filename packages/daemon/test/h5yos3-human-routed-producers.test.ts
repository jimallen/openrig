import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
import { clockReading } from "./helpers/clock-reading.js";
// workspaces-h5yos.3: workflow and Mission Control producers either carry a truthful summary and evidence_ref when an item
// goes to, or parks on, a human-class session (human@kernel/host, *@external), or refuse clearly before any write.
// - A human never owns an ordinary workflow step: entry, serial and DAG projection, resume and re-route refuse with
//   step_owner_is_human (humans join a workflow through a gate or a waiting exit).
// - The waiting exit parked on a human takes the actor's resultNote (else the packet's summary) and the packet's evidence
//   (else `rig workflow trace <instance>`); with no summary it refuses with waiting_on_human_summary_required.
// - Mission Control route/handoff/hold to a human take the caller's summary/evidence, else the source's; evidence falls
//   back to `rig queue show <source>`; a missing summary refuses with human_route_fields_required.
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import type { WorkflowRuntime } from "../src/domain/workflow/workflow-runtime.js";
import { composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { workflowStores } from "./helpers/workflow-stores.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { SqliteMissionControlActionStore } from "../src/adapters/sqlite-mission-control-action-store.js";
import { SqliteMissionControlWriteStore } from "../src/adapters/sqlite-mission-control-write-store.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { Hono } from "hono";
import { setContextValue } from "./helpers/context.js";
import { workflowRoutes } from "../src/routes/workflow.js";
import { missionControlRoutes } from "../src/routes/mission-control.js";
import { must } from "./helpers/must.js";

const EXTERNAL = "mike@external";
const KERNEL_HUMAN = "human@kernel";

const serialSpec = (nextTarget: string, entryTarget = "anyone@rig") => `workflow:
  id: h5yos3-serial
  version: '1'
  objective: route the change through review
  entry:
    role: anyone
  roles:
    anyone:
      preferred_targets:
        - ${entryTarget}
    next:
      preferred_targets:
        - ${nextTarget}
  steps:
    - id: act
      actor_role: anyone
      objective: build the change
      allowed_exits:
        - handoff
        - waiting
    - id: follow
      actor_role: next
      objective: review the change
      allowed_exits:
        - done
        - failed
  invariants:
    allowed_exits:
      - handoff
      - waiting
      - done
      - failed
`;

const dagSpec = (reviewerTarget: string) => `workflow:
  id: h5yos3-dag
  version: '1'
  objective: route the change through a graph review
  roles:
    worker:
      preferred_targets: ["worker@rig"]
    reviewer:
      preferred_targets: ["${reviewerTarget}"]
  entry:
    role: worker
  steps:
    - id: step-a
      actor_role: worker
      depends_on: []
      allowed_exits: [handoff]
    - id: step-b
      actor_role: reviewer
      depends_on: [step-a]
      allowed_exits: [done]
`;

const gatedSpec = `workflow:
  id: h5yos3-gated
  version: '1'
  objective: sign off the change
  entry:
    role: anyone
  roles:
    anyone:
      preferred_targets:
        - anyone@rig
  steps:
    - id: signoff
      actor_role: anyone
      objective: get the sign-off
      gate:
        target: ${KERNEL_HUMAN}
        summary: "Sign off the change"
        evidence_ref: proof/PROOF.md
      allowed_exits:
        - done
  invariants:
    allowed_exits:
      - done
`;

// A gate whose target names a ROLE compiles to that role's handler seat as the packet's owner (no park): R1 F1, verify-qa.
const handlerGateSerialSpec = (approver: string, gated: "entry" | "next") => `workflow:
  id: h5yos3-handler-serial
  version: '1'
  objective: route the change through an approver
  entry:
    role: anyone
  roles:
    anyone:
      preferred_targets:
        - anyone@rig
    approver:
      preferred_targets:
        - ${approver}
  steps:
    - id: act
      actor_role: anyone
      objective: build the change
${gated === "entry" ? "      gate:\n        target: approver\n" : ""}      allowed_exits:
        - handoff
    - id: approve
      actor_role: anyone
      objective: approve the change
${gated === "next" ? "      gate:\n        target: approver\n" : ""}      allowed_exits:
        - done
  invariants:
    allowed_exits:
      - handoff
      - done
`;

const handlerGateDagSpec = (approver: string) => `workflow:
  id: h5yos3-handler-dag
  version: '1'
  objective: route the change through a graph approver
  roles:
    worker:
      preferred_targets: ["worker@rig"]
    approver:
      preferred_targets: ["${approver}"]
  entry:
    role: worker
  steps:
    - id: step-a
      actor_role: worker
      depends_on: []
      allowed_exits: [handoff]
    - id: step-b
      actor_role: worker
      depends_on: [step-a]
      gate:
        target: approver
      allowed_exits: [done]
`;

describe("h5yos.3 workflow producers and human-class sessions", () => {
  let db: Database.Database;
  let bus: EventBus;
  let runtime: WorkflowRuntime;
  let folder: string;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    bus = new EventBus(new SqliteRigEventLog(db));
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
    const queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    queueRepo.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
    runtime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()), ...workflowStores(db), hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES, exceptionDial: { hostDefault: () => null, humanFallbackSeat: "human@host" }, db, inventory: inventoryOver(db), workflowSpecs: new SqliteWorkflowSpecs(db), eventBus: bus, queueRepo });
    folder = mkdtempSync(join(tmpdir(), "h5yos3-"));
  });
  afterEach(() => { db.close(); rmSync(folder, { recursive: true, force: true }); });

  const specFile = (name: string, content: string) => { const path = join(folder, name); writeFileSync(path, content); return path; };
  const rowsTo = (session: string) => (db.prepare("SELECT qitem_id FROM queue_items WHERE destination_session = ?").all(session) as { qitem_id: string }[]).length;
  const item = (id: string) => db.prepare("SELECT state, blocked_on, summary, evidence_ref FROM queue_items WHERE qitem_id = ?").get(id) as { state: string; blocked_on: string | null; summary: string | null; evidence_ref: string | null };
  const codeOf = async (work: () => Promise<unknown>): Promise<string> => {
    try { await work(); return "ok"; } catch (err) { return (err as { code?: string }).code ?? String(err); }
  };

  it.each([EXTERNAL, KERNEL_HUMAN])("entry owned by %s: instantiate refuses step_owner_is_human and writes nothing", async (human) => {
    const path = specFile("entry.yaml", serialSpec("next@rig", human));
    expect(await codeOf(() => runtime.instantiate({ specPath: path, rootObjective: "h5yos3", createdBySession: "ops@rig" }))).toBe("step_owner_is_human");
    expect(rowsTo(human)).toBe(0);
    expect((db.prepare("SELECT COUNT(*) AS n FROM workflow_instances").get() as { n: number }).n).toBe(0);
  });

  it.each([EXTERNAL, KERNEL_HUMAN])("serial projection to a step owned by %s refuses step_owner_is_human; the current packet stays open", async (human) => {
    const inst = await runtime.instantiate({ specPath: specFile("serial.yaml", serialSpec(human)), rootObjective: "h5yos3", createdBySession: "ops@rig" });
    expect(await codeOf(() => runtime.project({ instanceId: inst.instance.instanceId, currentPacketId: inst.entryQitemId, exit: "handoff", actorSession: "anyone@rig", resultNote: "built" }))).toBe("step_owner_is_human");
    expect(rowsTo(human)).toBe(0);
    expect(item(inst.entryQitemId).state).not.toBe("handed-off");
  });

  it("DAG projection to a successor owned by an external human refuses step_owner_is_human", async () => {
    const inst = await runtime.instantiate({ specPath: specFile("dag.yaml", dagSpec(EXTERNAL)), rootObjective: "h5yos3", createdBySession: "ops@rig" });
    expect(await codeOf(() => runtime.project({ instanceId: inst.instance.instanceId, currentPacketId: inst.entryQitemId, exit: "handoff", actorSession: "worker@rig", resultNote: "a done" }))).toBe("step_owner_is_human");
    expect(rowsTo(EXTERNAL)).toBe(0);
  });

  it.each([EXTERNAL, KERNEL_HUMAN])("re-route to %s refuses step_owner_is_human; the packet stays with its owner", async (human) => {
    const inst = await runtime.instantiate({ specPath: specFile("serial.yaml", serialSpec("next@rig")), rootObjective: "h5yos3", createdBySession: "ops@rig" });
    expect(await codeOf(() => runtime.route({ instanceId: inst.instance.instanceId, toSession: human, actorSession: "ops@rig", reason: "hand it over" }))).toBe("step_owner_is_human");
    expect(rowsTo(human)).toBe(0);
    expect(item(inst.entryQitemId).state).not.toBe("handed-off");
  });

  it.each([EXTERNAL, KERNEL_HUMAN])("a gated entry whose handler role resolves to %s: instantiate refuses step_owner_is_human and writes nothing", async (human) => {
    expect(await codeOf(() => runtime.instantiate({ specPath: specFile("handler-entry.yaml", handlerGateSerialSpec(human, "entry")), rootObjective: "h5yos3", createdBySession: "ops@rig" }))).toBe("step_owner_is_human");
    expect(rowsTo(human)).toBe(0);
    expect((db.prepare("SELECT COUNT(*) AS n FROM workflow_instances").get() as { n: number }).n).toBe(0);
  });

  it.each([EXTERNAL, KERNEL_HUMAN])("serial projection to a gated step whose handler role resolves to %s refuses step_owner_is_human", async (human) => {
    const inst = await runtime.instantiate({ specPath: specFile("handler-next.yaml", handlerGateSerialSpec(human, "next")), rootObjective: "h5yos3", createdBySession: "ops@rig" });
    expect(await codeOf(() => runtime.project({ instanceId: inst.instance.instanceId, currentPacketId: inst.entryQitemId, exit: "handoff", actorSession: "anyone@rig", resultNote: "built" }))).toBe("step_owner_is_human");
    expect(rowsTo(human)).toBe(0);
    expect(item(inst.entryQitemId).state).not.toBe("handed-off");
  });

  it.each([EXTERNAL, KERNEL_HUMAN])("DAG projection to a gated successor whose handler role resolves to %s refuses step_owner_is_human", async (human) => {
    const inst = await runtime.instantiate({ specPath: specFile("handler-dag.yaml", handlerGateDagSpec(human)), rootObjective: "h5yos3", createdBySession: "ops@rig" });
    expect(await codeOf(() => runtime.project({ instanceId: inst.instance.instanceId, currentPacketId: inst.entryQitemId, exit: "handoff", actorSession: "worker@rig", resultNote: "a done" }))).toBe("step_owner_is_human");
    expect(rowsTo(human)).toBe(0);
  });

  it("control: a handler-role gate resolving to an agent seat routes the entry, serial and DAG packets to it", async () => {
    const entry = await runtime.instantiate({ specPath: specFile("handler-entry-ok.yaml", handlerGateSerialSpec("approver@rig", "entry")), rootObjective: "h5yos3", createdBySession: "ops@rig" });
    expect(rowsTo("approver@rig")).toBe(1);
    expect(item(entry.entryQitemId).state).not.toBe("blocked");
    const serial = await runtime.instantiate({ specPath: specFile("handler-next-ok.yaml", handlerGateSerialSpec("approver@rig", "next").replace("h5yos3-handler-serial", "h5yos3-handler-serial-ok")), rootObjective: "h5yos3", createdBySession: "ops@rig" });
    await runtime.project({ instanceId: serial.instance.instanceId, currentPacketId: serial.entryQitemId, exit: "handoff", actorSession: "anyone@rig", resultNote: "built" });
    expect(rowsTo("approver@rig")).toBe(2);
    const dag = await runtime.instantiate({ specPath: specFile("handler-dag-ok.yaml", handlerGateDagSpec("approver@rig")), rootObjective: "h5yos3", createdBySession: "ops@rig" });
    await runtime.project({ instanceId: dag.instance.instanceId, currentPacketId: dag.entryQitemId, exit: "handoff", actorSession: "worker@rig", resultNote: "a done" });
    expect(rowsTo("approver@rig")).toBe(3);
  });

  // A failed step whose cached role now resolves to a human: the state an instance made before this change could be in.
  it("resume of a failed step whose role resolves to an external human refuses step_owner_is_human", async () => {
    const inst = await runtime.instantiate({ specPath: specFile("serial.yaml", serialSpec("next@rig")), rootObjective: "h5yos3", createdBySession: "ops@rig" });
    const projected = await runtime.project({ instanceId: inst.instance.instanceId, currentPacketId: inst.entryQitemId, exit: "handoff", actorSession: "anyone@rig", resultNote: "built" });
    await runtime.project({ instanceId: inst.instance.instanceId, currentPacketId: must(projected.nextQitemId), exit: "failed", actorSession: "next@rig", resultNote: "broke" });
    const row = db.prepare("SELECT spec_json FROM workflow_specs WHERE name = 'h5yos3-serial'").get() as { spec_json: string };
    db.prepare("UPDATE workflow_specs SET spec_json = ?, roles_json = ? WHERE name = 'h5yos3-serial'").run(
      row.spec_json.replace('"next@rig"', JSON.stringify(EXTERNAL)),
      JSON.stringify({ anyone: { preferred_targets: ["anyone@rig"] }, next: { preferred_targets: [EXTERNAL] } }),
    );
    expect(await codeOf(() => runtime.resume({ instanceId: inst.instance.instanceId, actorSession: "ops@rig" }))).toBe("step_owner_is_human");
    expect(rowsTo(EXTERNAL)).toBe(0);
  });

  // The gate compiles a human target to a park on the human (the owner stays the step's role seat); re-route has no gate path,
  // so a gated step's packet re-routed to a human is a human owning the step, refused like any other.
  it("a gated entry parks on the human; re-routing its packet to an external human refuses step_owner_is_human", async () => {
    const inst = await runtime.instantiate({ specPath: specFile("gated.yaml", gatedSpec), rootObjective: "h5yos3", createdBySession: "ops@rig" });
    expect(item(inst.entryQitemId)).toMatchObject({ state: "blocked", blocked_on: KERNEL_HUMAN, summary: "Sign off the change" });
    expect(await codeOf(() => runtime.route({ instanceId: inst.instance.instanceId, toSession: EXTERNAL, actorSession: "ops@rig" }))).toBe("step_owner_is_human");
    expect(rowsTo(EXTERNAL)).toBe(0);
  });

  it("resume of a failed graph occurrence whose role resolves to an external human refuses step_owner_is_human", async () => {
    const spec = dagSpec("reviewer@rig").replace("allowed_exits: [handoff]", "allowed_exits: [handoff, failed]");
    const inst = await runtime.instantiate({ specPath: specFile("dag.yaml", spec), rootObjective: "h5yos3", createdBySession: "ops@rig" });
    await runtime.project({ instanceId: inst.instance.instanceId, currentPacketId: inst.entryQitemId, exit: "failed", actorSession: "worker@rig", resultNote: "transient" });
    const row = db.prepare("SELECT spec_json FROM workflow_specs WHERE name = 'h5yos3-dag'").get() as { spec_json: string };
    db.prepare("UPDATE workflow_specs SET spec_json = ?, roles_json = ? WHERE name = 'h5yos3-dag'").run(
      row.spec_json.replace('"worker@rig"', JSON.stringify(EXTERNAL)),
      JSON.stringify({ worker: { preferred_targets: [EXTERNAL] }, reviewer: { preferred_targets: ["reviewer@rig"] } }),
    );
    expect(await codeOf(() => runtime.resume({ instanceId: inst.instance.instanceId, occurrenceId: inst.entryQitemId, decision: "retry-once", actorSession: "ops@rig" }))).toBe("step_owner_is_human");
    expect(rowsTo(EXTERNAL)).toBe(0);
  });

  it.each([EXTERNAL, KERNEL_HUMAN])("waiting on %s parks with the actor's resultNote as summary and the workflow trace as evidence", async (human) => {
    const inst = await runtime.instantiate({ specPath: specFile("serial.yaml", serialSpec("next@rig")), rootObjective: "h5yos3", createdBySession: "ops@rig" });
    expect(await codeOf(() => runtime.project({ instanceId: inst.instance.instanceId, currentPacketId: inst.entryQitemId, exit: "waiting", blockedOn: human, actorSession: "anyone@rig", resultNote: "Approve the release budget?" }))).toBe("ok");
    expect(item(inst.entryQitemId)).toEqual({ state: "blocked", blocked_on: human, summary: "Approve the release budget?", evidence_ref: `rig workflow trace ${inst.instance.instanceId}` });
  });

  it.each([EXTERNAL, KERNEL_HUMAN])("waiting on %s with no resultNote and no packet summary refuses waiting_on_human_summary_required", async (human) => {
    const inst = await runtime.instantiate({ specPath: specFile("serial.yaml", serialSpec("next@rig")), rootObjective: "h5yos3", createdBySession: "ops@rig" });
    expect(await codeOf(() => runtime.project({ instanceId: inst.instance.instanceId, currentPacketId: inst.entryQitemId, exit: "waiting", blockedOn: human, actorSession: "anyone@rig" }))).toBe("waiting_on_human_summary_required");
    expect(item(inst.entryQitemId).state).not.toBe("blocked");
  });

  it("waiting on an external human with no resultNote keeps the packet's own summary and evidence", async () => {
    const inst = await runtime.instantiate({ specPath: specFile("serial.yaml", serialSpec("next@rig")), rootObjective: "h5yos3", createdBySession: "ops@rig" });
    db.prepare("UPDATE queue_items SET summary = ?, evidence_ref = ? WHERE qitem_id = ?").run("Pick the vendor?", "docs/vendors.md", inst.entryQitemId);
    await runtime.project({ instanceId: inst.instance.instanceId, currentPacketId: inst.entryQitemId, exit: "waiting", blockedOn: EXTERNAL, actorSession: "anyone@rig" });
    expect(item(inst.entryQitemId)).toEqual({ state: "blocked", blocked_on: EXTERNAL, summary: "Pick the vendor?", evidence_ref: "docs/vendors.md" });
  });

  it("waiting on an external human: the actor's resultNote wins over the packet's own summary", async () => {
    const inst = await runtime.instantiate({ specPath: specFile("serial.yaml", serialSpec("next@rig")), rootObjective: "h5yos3", createdBySession: "ops@rig" });
    db.prepare("UPDATE queue_items SET summary = ? WHERE qitem_id = ?").run("older ask", inst.entryQitemId);
    await runtime.project({ instanceId: inst.instance.instanceId, currentPacketId: inst.entryQitemId, exit: "waiting", blockedOn: EXTERNAL, actorSession: "anyone@rig", resultNote: "Pick the vendor by Friday?" });
    expect(item(inst.entryQitemId).summary).toBe("Pick the vendor by Friday?");
  });

  it("over HTTP: waiting on a human with no summary is a 400 and re-route to a human is a 400", async () => {
    const app = new Hono();
    app.use("*", async (c, next) => { setContextValue(c, "workflowRuntime", runtime); setContextValue(c, "eventBus", bus); await next(); });
    app.route("/workflow", workflowRoutes());
    const inst = await runtime.instantiate({ specPath: specFile("serial.yaml", serialSpec("next@rig")), rootObjective: "h5yos3", createdBySession: "ops@rig" });
    const waiting = await app.request("/workflow/project", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ instanceId: inst.instance.instanceId, currentPacketId: inst.entryQitemId, actorSession: "anyone@rig", exit: "waiting", blockedOn: EXTERNAL }) });
    expect(waiting.status).toBe(400);
    expect(await waiting.json()).toMatchObject({ error: "waiting_on_human_summary_required" });
    const routed = await app.request(`/workflow/${inst.instance.instanceId}/route`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ toSession: EXTERNAL, actorSession: "ops@rig" }) });
    expect(routed.status).toBe(400);
    expect(await routed.json()).toMatchObject({ error: "step_owner_is_human" });
  });

  it("waiting on a non-human blocker gains no summary or evidence", async () => {
    const inst = await runtime.instantiate({ specPath: specFile("serial.yaml", serialSpec("next@rig")), rootObjective: "h5yos3", createdBySession: "ops@rig" });
    await runtime.project({ instanceId: inst.instance.instanceId, currentPacketId: inst.entryQitemId, exit: "waiting", blockedOn: "external-gate", actorSession: "anyone@rig", resultNote: "waiting on the vendor" });
    expect(item(inst.entryQitemId)).toEqual({ state: "blocked", blocked_on: "external-gate", summary: null, evidence_ref: null });
  });

  it("bound-rig instantiate recognizes an @external human gate as human rather than an uncovered role (L557 M14 :763)", async () => {
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime) VALUES ('n-l557', 'r-1', 'dev.worker', 'worker', 'codex')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s-l557', 'n-l557', 'dev-worker@rig', 'running')").run();
    const spec = `workflow:
  id: l557-bound-ext-gate
  version: '1'
  objective: external human sign-off on a bound rig
  entry:
    role: worker
  roles:
    worker:
      preferred_targets:
        - dev-worker@rig
  steps:
    - id: signoff
      actor_role: worker
      objective: get external approval
      gate:
        target: ${EXTERNAL}
        summary: "Approve on bound rig?"
        evidence_ref: proof/PROOF.md
      allowed_exits:
        - done
  invariants:
    allowed_exits:
      - done
`;
    const inst = await runtime.instantiate({
      specPath: specFile("l557-bound-ext.yaml", spec),
      rootObjective: "l557-m14",
      createdBySession: "ops@rig",
      targetRig: "rig",
    });
    expect(item(inst.entryQitemId)).toMatchObject({ state: "blocked", blocked_on: EXTERNAL, summary: "Approve on bound rig?" });
  });

  it("bound-rig instantiate still checks harness pin on a non-entry @external human gate's actor_role targets (L557 M14 :737)", async () => {
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, role, runtime) VALUES ('n-l557h', 'r-1', 'dev.worker', 'worker', 'codex')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s-l557h', 'n-l557h', 'dev-worker@rig', 'running')").run();
    const spec = `workflow:
  id: l557-bound-ext-harness
  version: '1'
  objective: external human gate with unsatisfied harness pin
  entry:
    role: worker
  roles:
    worker:
      preferred_targets:
        - dev-worker@rig
  steps:
    - id: act
      actor_role: worker
      objective: build first
      allowed_exits:
        - handoff
    - id: signoff
      actor_role: worker
      harness: claude-code
      objective: get external approval
      gate:
        target: ${EXTERNAL}
        summary: "Approve on bound rig?"
        evidence_ref: proof/PROOF.md
      allowed_exits:
        - done
  invariants:
    allowed_exits:
      - handoff
      - done
`;
    expect(await codeOf(() => runtime.instantiate({
      specPath: specFile("l557-bound-ext-harness.yaml", spec),
      rootObjective: "l557-m14-harness",
      createdBySession: "ops@rig",
      targetRig: "rig",
    }))).toBe("harness_pin_unsatisfied");
  });

  it("serial resume of a failed gated step whose role resolves to an external human still refuses step_owner_is_human (L565 M1)", async () => {
    const spec = `workflow:
  id: l565-serial-gated
  version: '1'
  objective: serial resume gated human owner refusal
  entry:
    role: anyone
  roles:
    anyone:
      preferred_targets:
        - anyone@rig
    next:
      preferred_targets:
        - next@rig
  steps:
    - id: act
      actor_role: anyone
      objective: build the change
      allowed_exits:
        - handoff
    - id: signoff
      actor_role: next
      objective: get sign-off
      gate:
        target: ${KERNEL_HUMAN}
        summary: "Sign off?"
        evidence_ref: proof/PROOF.md
      allowed_exits:
        - done
        - failed
  invariants:
    allowed_exits:
      - handoff
      - done
      - failed
`;
    const inst = await runtime.instantiate({ specPath: specFile("l565-serial-gated.yaml", spec), rootObjective: "l565-m1", createdBySession: "ops@rig" });
    const projected = await runtime.project({ instanceId: inst.instance.instanceId, currentPacketId: inst.entryQitemId, exit: "handoff", actorSession: "anyone@rig", resultNote: "built" });
    await runtime.project({ instanceId: inst.instance.instanceId, currentPacketId: must(projected.nextQitemId), exit: "failed", actorSession: "next@rig", resultNote: "broke" });
    const row = db.prepare("SELECT spec_json FROM workflow_specs WHERE name = 'l565-serial-gated'").get() as { spec_json: string };
    db.prepare("UPDATE workflow_specs SET spec_json = ?, roles_json = ? WHERE name = 'l565-serial-gated'").run(
      row.spec_json.replace('"next@rig"', JSON.stringify(EXTERNAL)),
      JSON.stringify({ anyone: { preferred_targets: ["anyone@rig"] }, next: { preferred_targets: [EXTERNAL] } }),
    );
    expect(await codeOf(() => runtime.resume({ instanceId: inst.instance.instanceId, actorSession: "ops@rig" }))).toBe("step_owner_is_human");
    expect(rowsTo(EXTERNAL)).toBe(0);
  });

  it("failure-occurrence resume of a failed gated DAG step whose role resolves to an external human still refuses step_owner_is_human (L565 M2)", async () => {
    const spec = `workflow:
  id: l565-dag-gated
  version: '1'
  objective: dag resume gated human owner refusal
  roles:
    worker:
      preferred_targets: ["worker@rig"]
    reviewer:
      preferred_targets: ["reviewer@rig"]
  entry:
    role: worker
  steps:
    - id: step-a
      actor_role: worker
      depends_on: []
      gate:
        target: ${KERNEL_HUMAN}
        summary: "Sign off step A?"
        evidence_ref: proof/PROOF.md
      allowed_exits: [handoff, failed]
    - id: step-b
      actor_role: reviewer
      depends_on: [step-a]
      allowed_exits: [done]
`;
    const inst = await runtime.instantiate({ specPath: specFile("l565-dag-gated.yaml", spec), rootObjective: "l565-m2", createdBySession: "ops@rig" });
    await runtime.project({ instanceId: inst.instance.instanceId, currentPacketId: inst.entryQitemId, exit: "failed", actorSession: "worker@rig", resultNote: "transient" });
    const row = db.prepare("SELECT spec_json FROM workflow_specs WHERE name = 'l565-dag-gated'").get() as { spec_json: string };
    db.prepare("UPDATE workflow_specs SET spec_json = ?, roles_json = ? WHERE name = 'l565-dag-gated'").run(
      row.spec_json.replace('"worker@rig"', JSON.stringify(EXTERNAL)),
      JSON.stringify({ worker: { preferred_targets: [EXTERNAL] }, reviewer: { preferred_targets: ["reviewer@rig"] } }),
    );
    expect(await codeOf(() => runtime.resume({ instanceId: inst.instance.instanceId, occurrenceId: inst.entryQitemId, decision: "retry-once", actorSession: "ops@rig" }))).toBe("step_owner_is_human");
    expect(rowsTo(EXTERNAL)).toBe(0);
  });

  it("DAG waiting exit parked on an external human forwards summary and evidence_ref onto the packet (L568 M9)", async () => {
    const spec = dagSpec("reviewer@rig").replace("allowed_exits: [handoff]", "allowed_exits: [handoff, waiting]");
    const inst = await runtime.instantiate({ specPath: specFile("l568-dag-waiting.yaml", spec), rootObjective: "l568-m9", createdBySession: "ops@rig" });
    expect(await codeOf(() => runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: inst.entryQitemId,
      exit: "waiting",
      blockedOn: EXTERNAL,
      actorSession: "worker@rig",
      resultNote: "Approve DAG branch?",
    }))).toBe("ok");
    expect(item(inst.entryQitemId)).toEqual({
      state: "blocked",
      blocked_on: EXTERNAL,
      summary: "Approve DAG branch?",
      evidence_ref: `rig workflow trace ${inst.instance.instanceId}`,
    });
  });
});

describe("h5yos.3 Mission Control route/handoff/hold to a human-class session", () => {
  let db: Database.Database;
  let queueRepo: ComposedQueueRepository;
  let contract: MissionControlWriteContract;
  let bus: EventBus;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
    bus = new EventBus(new SqliteRigEventLog(db));
    queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    queueRepo.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
    const actionLog = new MissionControlActionLog(new SqliteMissionControlActionStore(db));
    contract = new MissionControlWriteContract({ clock: clockReading(() => new Date()), store: new SqliteMissionControlWriteStore({ db, eventBus: bus, queueRepo, actionLog }), queueRepo });
  });
  afterEach(() => db.close());

  const agentItem = async (fields: { summary?: string; evidenceRef?: string } = {}) =>
    (await queueRepo.create({ sourceSession: "src@rig", destinationSession: "dst@rig", body: "agent work", ...fields })).qitemId;
  const successorOf = (source: string) => db.prepare("SELECT destination_session, summary, evidence_ref FROM queue_items WHERE chain_of_record LIKE ?").get(`%${source}%`) as { destination_session: string; summary: string | null; evidence_ref: string | null } | undefined;
  const item = (id: string) => db.prepare("SELECT state, blocked_on, summary, evidence_ref FROM queue_items WHERE qitem_id = ?").get(id) as { state: string; blocked_on: string | null; summary: string | null; evidence_ref: string | null };
  const codeOf = async (work: () => Promise<unknown>): Promise<string> => {
    try { await work(); return "ok"; } catch (err) { return (err as { code?: string }).code ?? String(err); }
  };

  it.each(["route", "handoff"] as const)("%s to an external human with no summary anywhere refuses human_route_fields_required and writes nothing", async (verb) => {
    const source = await agentItem();
    expect(await codeOf(() => contract.act({ verb, qitemId: mintQitemId(source), actorSession: "ops@rig", destinationSession: EXTERNAL }))).toBe("human_route_fields_required");
    expect(successorOf(source)).toBeUndefined();
    expect(item(source).state).toBe("pending");
  });

  it.each(["route", "handoff"] as const)("%s to an external human uses the caller's summary and points evidence at the source item", async (verb) => {
    const source = await agentItem();
    await contract.act({ verb, qitemId: mintQitemId(source), actorSession: "ops@rig", destinationSession: EXTERNAL, summary: "Sign off the vendor contract?" });
    expect(successorOf(source)).toEqual({ destination_session: EXTERNAL, summary: "Sign off the vendor contract?", evidence_ref: `rig queue show ${source}` });
  });

  it("route to a human takes the caller's evidence over the source's", async () => {
    const source = await agentItem({ summary: "Approve the plan?", evidenceRef: "docs/plan.md" });
    await contract.act({ verb: "route", qitemId: mintQitemId(source), actorSession: "ops@rig", destinationSession: EXTERNAL, evidenceRef: "docs/plan-v2.md" });
    expect(successorOf(source)).toEqual({ destination_session: EXTERNAL, summary: "Approve the plan?", evidence_ref: "docs/plan-v2.md" });
  });

  it("route to a human takes the caller's summary over the source's", async () => {
    const source = await agentItem({ summary: "older ask", evidenceRef: "docs/plan.md" });
    await contract.act({ verb: "route", qitemId: mintQitemId(source), actorSession: "ops@rig", destinationSession: EXTERNAL, summary: "Approve plan v2?" });
    expect(successorOf(source)).toEqual({ destination_session: EXTERNAL, summary: "Approve plan v2?", evidence_ref: "docs/plan.md" });
  });

  it("over HTTP: hold on a human with no summary is a 400; the body's summary and evidenceRef reach the parked item", async () => {
    const app = new Hono();
    app.use("*", async (c, next) => { setContextValue(c, "missionControlWriteContract", contract); setContextValue(c, "eventBus", bus); await next(); });
    app.route("/api/mission-control", missionControlRoutes());
    const source = await agentItem();
    const post = (body: Record<string, unknown>) => app.request("/api/mission-control/action", { method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "ops@rig" }, body: JSON.stringify({ verb: "hold", qitemId: source, reason: EXTERNAL, ...body }) });
    const refused = await post({});
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: "human_route_fields_required", missingFields: ["summary"] });
    expect((await post({ summary: "Which vendor do we keep?", evidenceRef: "docs/vendors.md" })).status).toBe(200);
    expect(item(source)).toEqual({ state: "blocked", blocked_on: EXTERNAL, summary: "Which vendor do we keep?", evidence_ref: "docs/vendors.md" });
  });

  it("route to a human keeps the source's own summary and evidence when the caller gives none", async () => {
    const source = await agentItem({ summary: "Approve the plan?", evidenceRef: "docs/plan.md" });
    await contract.act({ verb: "route", qitemId: mintQitemId(source), actorSession: "ops@rig", destinationSession: KERNEL_HUMAN });
    expect(successorOf(source)).toEqual({ destination_session: KERNEL_HUMAN, summary: "Approve the plan?", evidence_ref: "docs/plan.md" });
  });

  it("hold on an external human: no summary refuses; with one, the parked item carries it and the source pointer", async () => {
    const source = await agentItem();
    expect(await codeOf(() => contract.act({ verb: "hold", qitemId: mintQitemId(source), actorSession: "ops@rig", reason: EXTERNAL }))).toBe("human_route_fields_required");
    expect(item(source).state).toBe("pending");
    await contract.act({ verb: "hold", qitemId: mintQitemId(source), actorSession: "ops@rig", reason: EXTERNAL, summary: "Which vendor do we keep?" });
    expect(item(source)).toEqual({ state: "blocked", blocked_on: EXTERNAL, summary: "Which vendor do we keep?", evidence_ref: `rig queue show ${source}` });
  });

  it("route to an agent gains no summary or evidence", async () => {
    const source = await agentItem();
    await contract.act({ verb: "route", qitemId: mintQitemId(source), actorSession: "ops@rig", destinationSession: "other@rig" });
    expect(successorOf(source)).toEqual({ destination_session: "other@rig", summary: null, evidence_ref: null });
  });
});
