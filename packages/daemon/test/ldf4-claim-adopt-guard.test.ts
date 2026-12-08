// workspaces-ldf4.5 (Option 3b): explicit adoption guard (--adopt) on QueueRepository.claim
// and QueueRepository.update (and POST /api/queue/:id/claim, /update) for prior-node qitems.
//
// Threat line: "A replacement seat claiming or closing a removed predecessor node's qitem
// without explicit --adopt or coordinator --fallback silently misattributes work across node lifetimes."

import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { EventBus } from "../src/domain/event-bus.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { QueueRepositoryError } from "../src/domain/queue-repository.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { queueRoutes } from "../src/routes/queue.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";

const openDbs: Database.Database[] = [];

function setupWorld() {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  openDbs.push(db);

  const bus = new EventBus(new SqliteRigEventLog(db));
  const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
  const sessionRecords = new SqliteSessionRecords(db);
  const sessions = new SessionRegistry(sessionRecords);
  const directory = new DbSeatDirectory(db, sessionRecords);
  const queue = composeQueueRepository(db, bus, {
    validateRig: () => true,
    resolveOccupantGeneration: (s) => sessionRecords.currentGenerationOfSessionName(s),
  });
  queue.attachOutbox(new OutboxHandler(db), directory);

  const rig = rigs.createRig("openrig");
  const cos = rigs.addNode(rig.id, mintLogicalId("exec.cos"), { runtime: "claude-code" });
  const cosSession = sessions.registerSession(cos.id, mintSessionName("exec-cos@openrig"));
  forceSessionStatus(sessions, cosSession.id, "running");

  const oldNode = rigs.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "pi" });
  const oldSession = sessions.registerSession(oldNode.id, mintSessionName("build-impl@openrig"));
  forceSessionStatus(sessions, oldSession.id, "running");

  const goneNode = rigs.addNode(rig.id, mintLogicalId("build.gone"), { runtime: "pi" });
  const goneSession = sessions.registerSession(goneNode.id, mintSessionName("build-gone@openrig"));
  forceSessionStatus(sessions, goneSession.id, "running");

  const app = new Hono<{ Variables: { queueRepo: typeof queue } }>();
  app.use("*", async (c, next) => {
    c.set("queueRepo", queue);
    await next();
  });
  app.route("/api/queue", queueRoutes());

  return { db, rigs, sessions, queue, rig, cos, oldNode, goneNode, app };
}

afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
});

describe("workspaces-ldf4.5 (Option 3b): explicit --adopt guard on claim and update", () => {
  it("RED 1: refuses claim and update (HTTP 409 prior_node_qitem) on replaced/removed-node rows with actionable remedies", async () => {
    const { db, rigs, sessions, queue, rig, oldNode, goneNode, app } = setupWorld();

    const priorRow = await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "build-impl@openrig",
      body: "predecessor work",
    });
    const goneRow = await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "build-gone@openrig",
      body: "removed seat work",
    });

    // Replace build.impl with newNode; remove build.gone without replacement.
    rigs.deleteNode(oldNode.id);
    rigs.deleteNode(goneNode.id);
    const newNode = rigs.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "pi" });
    const newSession = sessions.registerSession(newNode.id, mintSessionName("build-impl@openrig"));
    forceSessionStatus(sessions, newSession.id, "running");

    // 1. Domain claim refused with QueueRepositoryError("prior_node_qitem").
    let caught: unknown;
    try {
      queue.claim({ qitemId: priorRow.qitemId, destinationSession: "build-impl@openrig" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(QueueRepositoryError);
    expect((caught as QueueRepositoryError).code).toBe("prior_node_qitem");
    expect((caught as QueueRepositoryError).message).toContain(oldNode.id);
    expect((caught as QueueRepositoryError).message).toContain(`rig queue fallback ${priorRow.qitemId} --destination`);
    expect((caught as QueueRepositoryError).message).toContain(`rig queue claim ${priorRow.qitemId} --adopt`);

    // 2. HTTP POST /:id/claim without adopt -> 409 prior_node_qitem.
    const claimRes = await app.request(`/api/queue/${priorRow.qitemId}/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "build-impl@openrig" },
      body: JSON.stringify({}),
    });
    expect(claimRes.status).toBe(409);
    const claimBody = (await claimRes.json()) as { error: string; message: string; what_to_do: string; priorNodeId: string; destinationNodeStatus: string };
    expect(claimBody.error).toBe("prior_node_qitem");
    expect(claimBody.priorNodeId).toBe(oldNode.id);
    expect(claimBody.destinationNodeStatus).toBe("replaced");
    expect(claimBody.what_to_do).toContain(`rig queue fallback ${priorRow.qitemId} --destination`);
    expect(claimBody.what_to_do).toContain(`rig queue claim ${priorRow.qitemId} --adopt`);

    // 3. HTTP POST /:id/update (closing AND note-only) by replacement seat without adopt -> 409 prior_node_qitem.
    const closeRes = await app.request(`/api/queue/${priorRow.qitemId}/update`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "build-impl@openrig" },
      body: JSON.stringify({ state: "done", closureReason: "no-follow-on", transitionNote: "attempt silent close" }),
    });
    expect(closeRes.status).toBe(409);
    expect(((await closeRes.json()) as { error: string }).error).toBe("prior_node_qitem");

    const noteRes = await app.request(`/api/queue/${priorRow.qitemId}/update`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "build-impl@openrig" },
      body: JSON.stringify({ transitionNote: "attempt silent note" }),
    });
    expect(noteRes.status).toBe(409);
    expect(((await noteRes.json()) as { error: string }).error).toBe("prior_node_qitem");

    // 4. Removed seat row: claim/update refused even with adopt=true because no live seat node exists.
    const removedAdoptRes = await app.request(`/api/queue/${goneRow.qitemId}/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "build-gone@openrig" },
      body: JSON.stringify({ adopt: true }),
    });
    expect(removedAdoptRes.status).toBe(409);
    expect(((await removedAdoptRes.json()) as { error: string }).error).toBe("prior_node_qitem");

    // Row state must remain untouched ("pending") and destination_node_id unchanged.
    const stored = db
      .prepare("SELECT state, destination_node_id, destination_node_recorded FROM queue_items WHERE qitem_id = ?")
      .get(priorRow.qitemId) as { state: string; destination_node_id: string | null; destination_node_recorded: number };
    expect(stored).toEqual({ state: "pending", destination_node_id: oldNode.id, destination_node_recorded: 1 });
  });

  it("RED 2: --adopt on claim and update succeeds, re-stamps destination_node_id to live node, and logs adopted-from-node:<oldNodeId>", async () => {
    const { db, rigs, sessions, queue, rig, oldNode, app } = setupWorld();

    const rowForClaim = await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "build-impl@openrig",
      body: "adopt on claim",
    });
    const rowForUpdate = await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "build-impl@openrig",
      body: "adopt on update",
    });

    rigs.deleteNode(oldNode.id);
    const newNode = rigs.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "pi" });
    const newSession = sessions.registerSession(newNode.id, mintSessionName("build-impl@openrig"));
    forceSessionStatus(sessions, newSession.id, "running");

    // 1. POST /:id/claim with { adopt: true } succeeds, re-stamps destination_node_id, logs adopted-from-node:<oldNodeId>.
    const claimRes = await app.request(`/api/queue/${rowForClaim.qitemId}/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "build-impl@openrig" },
      body: JSON.stringify({ adopt: true }),
    });
    expect(claimRes.status).toBe(200);
    const claimedBody = (await claimRes.json()) as { state: string };
    expect(claimedBody.state).toBe("in-progress");

    const storedAfterClaim = db
      .prepare("SELECT destination_node_id, destination_node_recorded FROM queue_items WHERE qitem_id = ?")
      .get(rowForClaim.qitemId) as { destination_node_id: string | null; destination_node_recorded: number };
    expect(storedAfterClaim).toEqual({ destination_node_id: newNode.id, destination_node_recorded: 1 });

    const claimTransitions = queue.listTransitions(rowForClaim.qitemId);
    expect(claimTransitions.at(-1)?.transitionNote).toContain(`adopted-from-node:${oldNode.id}`);

    // Subsequent update on the adopted row succeeds WITHOUT --adopt because destination_node_id is now current.
    const followUpRes = await app.request(`/api/queue/${rowForClaim.qitemId}/update`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "build-impl@openrig" },
      body: JSON.stringify({ state: "done", closureReason: "no-follow-on", transitionNote: "finished adopted work" }),
    });
    expect(followUpRes.status).toBe(200);

    // 2. POST /:id/update with { adopt: true } directly on a replaced-node row re-stamps and logs adoption.
    const updateRes = await app.request(`/api/queue/${rowForUpdate.qitemId}/update`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "build-impl@openrig" },
      body: JSON.stringify({
        state: "done",
        closureReason: "no-follow-on",
        transitionNote: "completed after adopt",
        adopt: true,
      }),
    });
    expect(updateRes.status).toBe(200);
    const storedAfterUpdate = db
      .prepare("SELECT state, destination_node_id, destination_node_recorded FROM queue_items WHERE qitem_id = ?")
      .get(rowForUpdate.qitemId) as { state: string; destination_node_id: string | null; destination_node_recorded: number };
    expect(storedAfterUpdate).toEqual({ state: "done", destination_node_id: newNode.id, destination_node_recorded: 1 });
    const updateNote = queue.listTransitions(rowForUpdate.qitemId).at(-1)?.transitionNote ?? "";
    expect(updateNote).toContain(`adopted-from-node:${oldNode.id}`);
    expect(updateNote).toContain("completed after adopt");
  });

  it("RED 3: allows planned handover (same nodeId), legacy unrecorded rows, coordinator cancel/fallback, and daemon-internal system updates without --adopt", async () => {
    const { db, rigs, sessions, queue, rig, oldNode, app } = setupWorld();

    // 1. Planned handover: same nodeId, new occupant generation -> claims cleanly without adopt.
    const handoverRow = await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "build-impl@openrig",
      body: "planned handover work",
    });
    sessions.mintOccupantTenure(oldNode.id, "handover", null);
    const claimedHandover = queue.claim({ qitemId: handoverRow.qitemId, destinationSession: "build-impl@openrig" });
    expect(claimedHandover.state).toBe("in-progress");
    expect(queue.listTransitions(handoverRow.qitemId).at(-1)?.transitionNote).toBe("claimed");

    // 2. Legacy unrecorded row (destination_node_recorded = 0) -> claims & updates cleanly even after seat replacement.
    const legacyId = mintQitemId("qitem-legacy-unrecorded");
    db.prepare(
      `INSERT INTO queue_items(
        qitem_id, ts_created, ts_updated, source_session, destination_session,
        state, priority, tags, body, destination_node_id, destination_node_recorded
      ) VALUES (?, '2026-12-08T10:00:00.000Z', '2026-12-08T10:00:00.000Z', 'exec-cos@openrig', 'build-impl@openrig',
        'pending', 'routine', '[]', 'legacy work', NULL, 0)`,
    ).run(legacyId);

    const cancelRow = await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "build-impl@openrig",
      body: "coordinator will cancel",
    });
    const fallbackRow = await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "build-impl@openrig",
      body: "coordinator will fallback",
    });
    const systemRow = await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "build-impl@openrig",
      body: "daemon system updates",
    });

    // Replace build.impl.
    rigs.deleteNode(oldNode.id);
    const newNode = rigs.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "pi" });
    const newSession = sessions.registerSession(newNode.id, mintSessionName("build-impl@openrig"));
    forceSessionStatus(sessions, newSession.id, "running");

    // Legacy row still claims & updates without --adopt.
    expect(queue.claim({ qitemId: legacyId, destinationSession: "build-impl@openrig" }).state).toBe("in-progress");
    expect(
      queue.update({
        qitemId: legacyId,
        actorSession: "build-impl@openrig",
        state: "done",
        closureReason: "no-follow-on",
      }).state,
    ).toBe("done");

    // Coordinator cancel via HTTP without --adopt succeeds.
    const cancelRes = await app.request(`/api/queue/${cancelRow.qitemId}/update`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "exec-cos@openrig" },
      body: JSON.stringify({ state: "canceled", transitionNote: "superseded after seat replacement" }),
    });
    expect(cancelRes.status).toBe(200);

    // Fallback succeeds and re-stamps destination_node_id to fallback seat's node.
    const rerouted = queue.routeToFallback(fallbackRow.qitemId, "exec-cos@openrig", "predecessor removed");
    expect(rerouted.destinationSession).toBe("exec-cos@openrig");

    // Daemon-internal system actors and viaWorkflowVerb updates are never blocked on prior-node rows.
    expect(() =>
      queue.update({ qitemId: systemRow.qitemId, actorSession: "daemon@kernel", transitionNote: "system note" }),
    ).not.toThrow();
    expect(() =>
      queue.update({ qitemId: systemRow.qitemId, actorSession: "watchdog@system", transitionNote: "watchdog note" }),
    ).not.toThrow();
    expect(() =>
      queue.update({ qitemId: systemRow.qitemId, actorSession: "wake-ladder@system", transitionNote: "ladder note" }),
    ).not.toThrow();
    expect(() =>
      queue.update({
        qitemId: systemRow.qitemId,
        actorSession: "exec-cos@openrig",
        state: "done",
        closureReason: "no-follow-on",
        viaWorkflowVerb: true,
      }),
    ).not.toThrow();
  });
});
