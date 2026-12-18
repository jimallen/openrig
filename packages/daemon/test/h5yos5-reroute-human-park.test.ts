import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
// workspaces-h5yos.5: re-routing a workflow packet that is parked on a human-class session (human@kernel/host, *@external)
// re-parks the successor on the same human. A packet parked before h5yos.3 can carry no summary or evidence_ref, and the
// re-park then failed inside the queue write (human_route_fields_required, an HTTP 500) or carried the gap onto the successor.
// The rule (the h5yos.3 waiting-exit rule, applied to re-route):
// - the summary is the packet's own, else the actor's --reason, and is never invented; with neither, the re-route refuses
//   with reroute_park_summary_required (HTTP 400) before any write;
// - the evidence is the packet's own, else the instance's trace (`rig workflow trace <instance>`).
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
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import type { WorkflowRuntime } from "../src/domain/workflow/workflow-runtime.js";
import { composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { workflowStores } from "./helpers/workflow-stores.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { Hono } from "hono";
import { setContextValue } from "./helpers/context.js";
import { workflowRoutes } from "../src/routes/workflow.js";

const EXTERNAL = "mike@external";
const KERNEL_HUMAN = "human@kernel";

const spec = `workflow:
  id: h5yos5-reroute
  version: '1'
  objective: route the change through review
  entry:
    role: anyone
  roles:
    anyone:
      preferred_targets:
        - anyone@rig
  steps:
    - id: act
      actor_role: anyone
      objective: build the change
      allowed_exits:
        - handoff
        - waiting
        - done
  invariants:
    allowed_exits:
      - handoff
      - waiting
      - done
`;

interface Row { state: string; blocked_on: string | null; summary: string | null; evidence_ref: string | null; destination_session: string }

describe("h5yos.5 re-route of a packet parked on a human", () => {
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
    folder = mkdtempSync(join(tmpdir(), "h5yos5-"));
  });
  afterEach(() => { db.close(); rmSync(folder, { recursive: true, force: true }); });

  const row = (id: string) => db.prepare("SELECT state, blocked_on, summary, evidence_ref, destination_session FROM queue_items WHERE qitem_id = ?").get(id) as Row;
  const count = () => (db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n;
  const codeOf = async (work: () => Promise<unknown>): Promise<string> => {
    try { await work(); return "ok"; } catch (err) { return (err as { code?: string }).code ?? String(err); }
  };

  /** A frontier packet parked on `blocker` as rows were before h5yos.3: written straight to the row, as an old daemon left it. */
  const legacyPark = async (blocker: string, fields: { summary: string | null; evidenceRef: string | null }) => {
    const path = join(folder, "spec.yaml");
    writeFileSync(path, spec);
    const inst = await runtime.instantiate({ specPath: path, rootObjective: "h5yos5", createdBySession: "ops@rig" });
    db.prepare("UPDATE queue_items SET state = 'blocked', blocked_on = ?, summary = ?, evidence_ref = ? WHERE qitem_id = ?")
      .run(blocker, fields.summary, fields.evidenceRef, inst.entryQitemId);
    return { instanceId: inst.instance.instanceId, packetId: inst.entryQitemId };
  };

  it.each([KERNEL_HUMAN, EXTERNAL])("a packet parked on %s with no summary or evidence re-routes with the actor's reason and the trace", async (human) => {
    const { instanceId, packetId } = await legacyPark(human, { summary: null, evidenceRef: null });
    const routed = await runtime.route({ instanceId, toSession: "other@rig", actorSession: "ops@rig", reason: "Approve the release budget?" });
    expect(row(routed.newPacketId)).toEqual({ state: "blocked", blocked_on: human, summary: "Approve the release budget?", evidence_ref: `rig workflow trace ${instanceId}`, destination_session: "other@rig" });
    expect(row(packetId).state).toBe("handed-off");
  });

  it.each([KERNEL_HUMAN, EXTERNAL])("a packet parked on %s keeps its own summary over the reason, and gains the trace when it has no evidence", async (human) => {
    const { instanceId } = await legacyPark(human, { summary: "Pick the vendor?", evidenceRef: null });
    const routed = await runtime.route({ instanceId, toSession: "other@rig", actorSession: "ops@rig", reason: "the owner is away" });
    expect(row(routed.newPacketId)).toMatchObject({ blocked_on: human, summary: "Pick the vendor?", evidence_ref: `rig workflow trace ${instanceId}` });
  });

  it.each([KERNEL_HUMAN, EXTERNAL])("a packet parked on %s with no summary and no reason refuses before any write", async (human) => {
    const { instanceId, packetId } = await legacyPark(human, { summary: null, evidenceRef: null });
    const before = count();
    await expect(runtime.route({ instanceId, toSession: "other@rig", actorSession: "ops@rig" })).rejects.toMatchObject({
      code: "reroute_park_summary_required",
      message: `packet ${packetId} is parked on ${human}, a human, and has no summary of what is asked of them: pass --reason naming it`,
    });
    expect(await codeOf(() => runtime.route({ instanceId, toSession: "other@rig", actorSession: "ops@rig", reason: "   " }))).toBe("reroute_park_summary_required");
    expect(count()).toBe(before);
    expect(row(packetId)).toMatchObject({ state: "blocked", blocked_on: human, summary: null, evidence_ref: null, destination_session: "anyone@rig" });
  });

  it("over HTTP: the re-route of a packet parked on human@kernel succeeds, and with nothing to say it is a 400, never a 500", async () => {
    const app = new Hono();
    app.use("*", async (c, next) => { setContextValue(c, "workflowRuntime", runtime); setContextValue(c, "eventBus", bus); await next(); });
    app.route("/workflow", workflowRoutes());
    const { instanceId } = await legacyPark(KERNEL_HUMAN, { summary: null, evidenceRef: null });
    const route = (body: Record<string, string>) => app.request(`/workflow/${instanceId}/route`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const refused = await route({ toSession: "other@rig", actorSession: "ops@rig" });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: "reroute_park_summary_required" });
    const ok = await route({ toSession: "other@rig", actorSession: "ops@rig", reason: "Approve the release budget?" });
    expect(ok.status).toBe(200);
  });

  it("control: a packet parked with both fields keeps them; the reason changes neither", async () => {
    const { instanceId } = await legacyPark(KERNEL_HUMAN, { summary: "Pick the vendor?", evidenceRef: "docs/vendors.md" });
    const routed = await runtime.route({ instanceId, toSession: "other@rig", actorSession: "ops@rig", reason: "the owner is away" });
    expect(row(routed.newPacketId)).toMatchObject({ blocked_on: KERNEL_HUMAN, summary: "Pick the vendor?", evidence_ref: "docs/vendors.md" });
  });

  it("control: a packet parked on a non-human blocker re-routes and gains no summary or evidence", async () => {
    const { instanceId } = await legacyPark("external-gate", { summary: null, evidenceRef: null });
    const routed = await runtime.route({ instanceId, toSession: "other@rig", actorSession: "ops@rig", reason: "the owner is away" });
    expect(row(routed.newPacketId)).toMatchObject({ state: "blocked", blocked_on: "external-gate", summary: null, evidence_ref: null });
  });

  it("control: a packet no longer blocked, with a stale human blocked_on, re-routes without a park or a refusal", async () => {
    const { instanceId } = await legacyPark(KERNEL_HUMAN, { summary: null, evidenceRef: null });
    db.prepare("UPDATE queue_items SET state = 'in-progress' WHERE state = 'blocked'").run();
    const routed = await runtime.route({ instanceId, toSession: "other@rig", actorSession: "ops@rig" });
    expect(row(routed.newPacketId)).toMatchObject({ state: "pending", summary: null, evidence_ref: null, destination_session: "other@rig" });
  });

  it("control: an unparked packet re-routes with no summary or evidence and no refusal", async () => {
    const path = join(folder, "spec.yaml");
    writeFileSync(path, spec);
    const inst = await runtime.instantiate({ specPath: path, rootObjective: "h5yos5", createdBySession: "ops@rig" });
    const routed = await runtime.route({ instanceId: inst.instance.instanceId, toSession: "other@rig", actorSession: "ops@rig" });
    expect(row(routed.newPacketId)).toMatchObject({ summary: null, evidence_ref: null, destination_session: "other@rig" });
  });
});
