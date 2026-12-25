import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
// workspaces-ldf4.5 (Option 3b): explicit adoption guard (--adopt) on QueueRepository.claim
// and QueueRepository.update (and POST /api/queue/:id/claim, /update) for prior-node qitems.
//
// Threat line: "A replacement seat claiming or closing a removed predecessor node's qitem
// without explicit --adopt or coordinator --fallback silently misattributes work across node lifetimes."

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { nodeHealthPolicyFiles } from "../src/adapters/node-health-files.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { EventBus } from "../src/domain/event-bus.js";
import { HealthProjectionService } from "../src/domain/health/health-detectors.js";
import { HealthDiagnosisService } from "../src/domain/health/health-diagnosis.js";
import { HealthPolicyStore } from "../src/domain/health/health-policy.js";
import { adaptQueueTransitionEvidence, boundHealthEvidence, deriveHealthSourceFreshness } from "../src/domain/health/health-projection.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { QueueRepositoryError } from "../src/domain/queue-repository.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { parseInstant, type Instant } from "../src/domain/time-values.js";
import { healthDiagnosisRoutes } from "../src/routes/health-diagnosis.js";
import { queueRoutes } from "../src/routes/queue.js";
import { createStuckSweepStatus, runStuckSweep, STUCK_SWEEP_FINDING_TAG } from "../src/domain/queue/queue-stuck-sweep.js";
import { composeRunWakeLadderTick } from "../src/adapters/sqlite-wake-ladder-composition.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { setContextValue } from "./helpers/context.js";
import { delegatedPostureFixture } from "./helpers/delegated-posture.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { SYSTEM_FALLBACK_ACTOR } from "../src/domain/queue/fallback-actor.js";
import { must } from "./helpers/must.js";

const openDbs: Database.Database[] = [];
const tempDirs: string[] = [];

function setupWorld() {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  openDbs.push(db);

  const bus = new EventBus(new SqliteRigEventLog(db));
  const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
  const sessionRecords = new SqliteSessionRecords(db);
  const sessions = new SessionRegistry(sessionRecords);
  const directory = new DbSeatDirectory(db, sessionRecords);
  const queue = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock,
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

  const app: Hono<{ Variables: { queueRepo: typeof queue } }> = new Hono();
  app.use("*", async (c, next) => {
    c.set("queueRepo", queue);
    await next();
  });
  app.route("/api/queue", queueRoutes());

  return { db, rigs, sessions, queue, rig, cos, oldNode, goneNode, app };
}

afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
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
    const rerouted = queue.routeToFallback(fallbackRow.qitemId, "exec-cos@openrig", "predecessor removed", SYSTEM_FALLBACK_ACTOR);
    expect(rerouted.destinationSession).toBe("exec-cos@openrig");

    // Daemon-internal callers (explicit viaDaemonInternal) and viaWorkflowVerb updates are never blocked on prior-node rows.
    expect(() =>
      queue.update({ qitemId: systemRow.qitemId, actorSession: "daemon@kernel", viaDaemonInternal: true, transitionNote: "system note" }),
    ).not.toThrow();
    expect(() =>
      queue.update({ qitemId: systemRow.qitemId, actorSession: "watchdog@system", viaDaemonInternal: true, transitionNote: "watchdog note" }),
    ).not.toThrow();
    expect(() =>
      queue.update({ qitemId: systemRow.qitemId, actorSession: "wake-ladder@system", viaDaemonInternal: true, transitionNote: "ladder note" }),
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

  it("RED 4 (F2 / P3): refuses prior-node mutations by a seat in a rig named 'system' and rejects spoofed HTTP viaDaemonInternal / system actor strings", async () => {
    const { db, rigs, sessions, queue, app } = setupWorld();

    // Rig literally named "system" — rig names are not reserved.
    const systemRig = rigs.createRig("system");
    const oldSysNode = rigs.addNode(systemRig.id, mintLogicalId("build.impl"), { runtime: "pi" });
    const oldSysSession = sessions.registerSession(oldSysNode.id, mintSessionName("build-impl@system"));
    forceSessionStatus(sessions, oldSysSession.id, "running");

    const sysRow = await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "build-impl@system",
      body: "predecessor work in rig named system",
    });

    // Replace build.impl in rig "system".
    rigs.deleteNode(oldSysNode.id);
    const newSysNode = rigs.addNode(systemRig.id, mintLogicalId("build.impl"), { runtime: "pi" });
    const newSysSession = sessions.registerSession(newSysNode.id, mintSessionName("build-impl@system"));
    forceSessionStatus(sessions, newSysSession.id, "running");

    // P3a: build-impl@system closing its predecessor's row via HTTP without --adopt MUST be refused (409).
    const closeRes = await app.request(`/api/queue/${sysRow.qitemId}/update`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "build-impl@system" },
      body: JSON.stringify({ state: "done", closureReason: "no-follow-on", transitionNote: "P3 silent close" }),
    });
    expect(closeRes.status).toBe(409);
    expect(((await closeRes.json()) as { error: string }).error).toBe("prior_node_qitem");

    // P3b: build-impl@system claiming its predecessor's row without --adopt MUST be refused (409).
    const claimRes = await app.request(`/api/queue/${sysRow.qitemId}/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "build-impl@system" },
      body: JSON.stringify({}),
    });
    expect(claimRes.status).toBe(409);
    expect(((await claimRes.json()) as { error: string }).error).toBe("prior_node_qitem");

    // P3c: HTTP body attempting to smuggle viaDaemonInternal / viaWorkflowVerb MUST be ignored (409).
    const spoofRes = await app.request(`/api/queue/${sysRow.qitemId}/update`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "build-impl@system" },
      body: JSON.stringify({
        state: "done",
        closureReason: "no-follow-on",
        viaDaemonInternal: true,
        viaWorkflowVerb: true,
      }),
    });
    expect(spoofRes.status).toBe(409);
    expect(((await spoofRes.json()) as { error: string }).error).toBe("prior_node_qitem");

    // P3d: literal system actor strings ("daemon@kernel", "system:health") without viaDaemonInternal MUST NOT bypass close guard.
    for (const actor of ["daemon@kernel", "system:health", "watchdog@system"]) {
      const strRes = await app.request(`/api/queue/${sysRow.qitemId}/update`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": actor },
        body: JSON.stringify({ state: "done", closureReason: "no-follow-on" }),
      });
      expect(strRes.status).toBe(409);
      expect(((await strRes.json()) as { error: string }).error).toBe("prior_node_qitem");
    }

    // P3e: explicit --adopt succeeds and re-stamps destination_node_id to newSysNode.id.
    const adoptRes = await app.request(`/api/queue/${sysRow.qitemId}/update`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "build-impl@system" },
      body: JSON.stringify({
        state: "done",
        closureReason: "no-follow-on",
        transitionNote: "explicit adopt in system rig",
        adopt: true,
      }),
    });
    expect(adoptRes.status).toBe(200);
    const stored = db
      .prepare("SELECT state, destination_node_id FROM queue_items WHERE qitem_id = ?")
      .get(sysRow.qitemId) as { state: string; destination_node_id: string | null };
    expect(stored).toEqual({ state: "done", destination_node_id: newSysNode.id });
    expect(queue.listTransitions(sysRow.qitemId).at(-1)?.transitionNote).toContain(`adopted-from-node:${oldSysNode.id}`);
  });

  it("RED 5 (F1 / P6 & P7 + sweep-tick survival): runStuckSweep closes resolved findings addressed to a replaced seat (source != dest and source == dest) and the sweep tick survives", async () => {
    const { rigs, sessions, queue, rig, oldNode } = setupWorld();

    // Underlying obligation already closed so its stuck-sweep findings are resolved and due to close.
    const resolvedWork = await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "exec-cos@openrig",
      body: "already resolved work",
    });
    queue.update({
      qitemId: resolvedWork.qitemId,
      actorSession: "exec-cos@openrig",
      state: "done",
      closureReason: "no-follow-on",
    });

    // P6 finding: sourceSession != destinationSession, destination seat will be replaced.
    const p6Finding = await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "build-impl@openrig",
      body: "stuck finding P6",
      tags: [STUCK_SWEEP_FINDING_TAG, `stuck-sweep:unclaimed-obligation:${resolvedWork.qitemId}`],
    });
    // P7 finding: sourceSession == destinationSession, seat will be replaced.
    const p7Finding = await queue.create({
      sourceSession: "build-impl@openrig",
      destinationSession: "build-impl@openrig",
      body: "stuck finding P7",
      tags: [STUCK_SWEEP_FINDING_TAG, `stuck-sweep:overdue-claim:${resolvedWork.qitemId}`],
    });
    // Third finding addressed to live exec-cos@openrig to prove the tick completes all findings without aborting.
    const liveFinding = await queue.create({
      sourceSession: "build-impl@openrig",
      destinationSession: "exec-cos@openrig",
      body: "stuck finding on live seat",
      tags: [STUCK_SWEEP_FINDING_TAG, `stuck-sweep:undelivered-wake:${resolvedWork.qitemId}`],
    });

    // Replace build.impl@openrig so p6Finding and p7Finding now point at a replaced node.
    rigs.deleteNode(oldNode.id);
    const newNode = rigs.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "pi" });
    const newSession = sessions.registerSession(newNode.id, mintSessionName("build-impl@openrig"));
    forceSessionStatus(sessions, newSession.id, "running");

    const status = createStuckSweepStatus(queueClock(() => new Date()));
    const result = await runStuckSweep({ clock: queueClock(() => new Date()),
      hostRegistryPath: testHostRegistryPath,
      loopYield: nodeLoopYield, credentialFiles: NO_CREDENTIAL_FILES,
      queueRepo: queue,
      status,
      log: () => undefined,
    });

    expect(result.error).toBeUndefined();
    expect(result.outcome).toBe("findings");
    expect(status.snapshot().lastOutcome).toBe("findings");
    expect(queue.getById(p6Finding.qitemId)?.state).toBe("done");
    expect(queue.getById(p7Finding.qitemId)?.state).toBe("done");
    expect(queue.getById(liveFinding.qitemId)?.state).toBe("done");
    const closedIds = result.findings.filter((f) => f.action === "closed").map((f) => f.findingQitemId);
    expect(closedIds).toEqual(expect.arrayContaining([p6Finding.qitemId, p7Finding.qitemId, liveFinding.qitemId]));
  });

  it("RED 6 (F1 / P6 & P7): runWakeLadderTick retires resolved wake-escalation and prompt-refusal aggregates addressed to a replaced seat (source != dest and source == dest)", async () => {
    const { db, rigs, sessions, queue, rig, oldNode } = setupWorld();

    // Underlying obligation is already terminal, so wake-escalation aggregates targeting it are due for retirement (:688).
    const closedObligation = await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "exec-cos@openrig",
      body: "resolved baton",
    });
    queue.update({
      qitemId: closedObligation.qitemId,
      actorSession: "exec-cos@openrig",
      state: "done",
      closureReason: "no-follow-on",
    });

    // P6 wake-escalation aggregate (source != dest) + P7 wake-escalation aggregate (source == dest).
    const p6WakeAgg = await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "build-impl@openrig",
      body: "wake escalation P6",
      tags: ["wake-escalation", `recovery-for:${closedObligation.qitemId}`],
    });
    const p7WakeAgg = await queue.create({
      sourceSession: "build-impl@openrig",
      destinationSession: "build-impl@openrig",
      body: "wake escalation P7",
      tags: ["wake-escalation", `recovery-for:${closedObligation.qitemId}`],
    });

    // P6 & P7 prompt-refusal aggregates (no open refusal episode -> retired at queue-wake-ladder.ts:1138).
    const p6PromptAgg = await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "build-impl@openrig",
      body: "prompt refusal P6",
      tags: [
        "wake-escalation",
        "wake-prompt-refusal",
        "prompt-destination:build-gone@openrig",
        "prompt-episode:build-gone@openrig|1",
      ],
    });
    const p7PromptAgg = await queue.create({
      sourceSession: "build-impl@openrig",
      destinationSession: "build-impl@openrig",
      body: "prompt refusal P7",
      tags: [
        "wake-escalation",
        "wake-prompt-refusal",
        "prompt-destination:build-gone@openrig",
        "prompt-episode:build-gone@openrig|2",
      ],
    });

    // Replace build.impl@openrig so all 4 aggregates now target a replaced node.
    rigs.deleteNode(oldNode.id);
    const newNode = rigs.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "pi" });
    const newSession = sessions.registerSession(newNode.id, mintSessionName("build-impl@openrig"));
    forceSessionStatus(sessions, newSession.id, "running");

    const tickResult = await composeRunWakeLadderTick({ clock: queueClock(() => new Date()),
      db,
      queueRepo: queue,
      attemptWake: () => Promise.resolve("verified"),
      resolveOrchestrator: () => "exec-cos@openrig",
      log: () => undefined,
    });

    expect(tickResult.error).toBeUndefined();
    expect(tickResult.outcome).not.toBe("failed");
    expect(queue.getById(p6WakeAgg.qitemId)?.state).toBe("done");
    expect(queue.getById(p7WakeAgg.qitemId)?.state).toBe("done");
    expect(queue.getById(p6PromptAgg.qitemId)?.state).toBe("done");
    expect(queue.getById(p7PromptAgg.qitemId)?.state).toBe("done");
  });

  it("RED 7 (F3 / T1): stuck-sweep resolution loop isolates a throwing finding close, closes all remaining findings, and reports failure on tick outcome", async () => {
    const { db, queue } = setupWorld();

    const resolvedWork = await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "exec-cos@openrig",
      body: "already resolved work",
    });
    queue.update({
      qitemId: resolvedWork.qitemId,
      actorSession: "exec-cos@openrig",
      state: "done",
      closureReason: "no-follow-on",
    });

    const f0 = await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "exec-cos@openrig",
      body: "finding 0",
      tags: [STUCK_SWEEP_FINDING_TAG, `stuck-sweep:unclaimed-obligation:${resolvedWork.qitemId}`],
    });
    const f1 = await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "exec-cos@openrig",
      body: "finding 1 (injected transition insert failure)",
      tags: [STUCK_SWEEP_FINDING_TAG, `stuck-sweep:overdue-claim:${resolvedWork.qitemId}`],
    });
    const f2 = await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "exec-cos@openrig",
      body: "finding 2 (must still be closed)",
      tags: [STUCK_SWEEP_FINDING_TAG, `stuck-sweep:undelivered-wake:${resolvedWork.qitemId}`],
    });

    // Inject a SQLite failure on f1's transition insert (verify-sec T1 shape).
    db.exec(
      `CREATE TRIGGER fail_f1_transition BEFORE INSERT ON queue_transitions
       WHEN NEW.qitem_id = '${f1.qitemId}'
       BEGIN SELECT RAISE(ABORT, 'injected transition insert failure'); END;`,
    );

    const status = createStuckSweepStatus(queueClock(() => new Date()));
    const result = await runStuckSweep({ clock: queueClock(() => new Date()),
      hostRegistryPath: testHostRegistryPath,
      loopYield: nodeLoopYield, credentialFiles: NO_CREDENTIAL_FILES,
      queueRepo: queue,
      status,
      log: () => undefined,
    });

    expect(queue.getById(f0.qitemId)?.state).toBe("done");
    expect(queue.getById(f1.qitemId)?.state).toBe("pending");
    expect(queue.getById(f2.qitemId)?.state).toBe("done");
    expect(result.outcome).toBe("failed");
    expect(result.error).toContain(f1.qitemId);
    expect(status.snapshot().lastOutcome).toBe("failed");
    expect(status.snapshot().lastError).toContain(f1.qitemId);
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ findingQitemId: f0.qitemId, action: "closed" }),
        expect.objectContaining({ findingQitemId: f1.qitemId, action: "close-failed" }),
        expect.objectContaining({ findingQitemId: f2.qitemId, action: "closed" }),
      ]),
    );
  });

  it("RED 8 (F3): wake-ladder retirement loops (:688 and :1138) isolate a throwing aggregate close, retire all remaining aggregates, and report failure on tick outcome", async () => {
    const { db, queue } = setupWorld();

    const closedObligation = await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "exec-cos@openrig",
      body: "resolved baton",
    });
    queue.update({
      qitemId: closedObligation.qitemId,
      actorSession: "exec-cos@openrig",
      state: "done",
      closureReason: "no-follow-on",
    });

    const w0 = await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "exec-cos@openrig",
      body: "wake agg 0",
      tags: ["wake-escalation", `recovery-for:${closedObligation.qitemId}`],
    });
    const w1 = await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "exec-cos@openrig",
      body: "wake agg 1 (injected fail)",
      tags: ["wake-escalation", `recovery-for:${closedObligation.qitemId}`],
    });
    const w2 = await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "exec-cos@openrig",
      body: "wake agg 2 (must still retire)",
      tags: ["wake-escalation", `recovery-for:${closedObligation.qitemId}`],
    });

    const p0 = await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "exec-cos@openrig",
      body: "prompt agg 0",
      tags: ["wake-escalation", "wake-prompt-refusal", "prompt-destination:build-gone@openrig", "prompt-episode:build-gone@openrig|10"],
    });
    const p1 = await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "exec-cos@openrig",
      body: "prompt agg 1 (injected fail)",
      tags: ["wake-escalation", "wake-prompt-refusal", "prompt-destination:build-gone@openrig", "prompt-episode:build-gone@openrig|11"],
    });
    const p2 = await queue.create({
      sourceSession: "exec-cos@openrig",
      destinationSession: "exec-cos@openrig",
      body: "prompt agg 2 (must still retire)",
      tags: ["wake-escalation", "wake-prompt-refusal", "prompt-destination:build-gone@openrig", "prompt-episode:build-gone@openrig|12"],
    });

    db.exec(
      `CREATE TRIGGER fail_w1_p1_transition BEFORE INSERT ON queue_transitions
       WHEN NEW.qitem_id IN ('${w1.qitemId}', '${p1.qitemId}')
       BEGIN SELECT RAISE(ABORT, 'injected transition insert failure'); END;`,
    );

    const tickResult = await composeRunWakeLadderTick({ clock: queueClock(() => new Date()),
      db,
      queueRepo: queue,
      attemptWake: () => Promise.resolve("verified"),
      resolveOrchestrator: () => "exec-cos@openrig",
      log: () => undefined,
    });

    expect(queue.getById(w0.qitemId)?.state).toBe("done");
    expect(queue.getById(w1.qitemId)?.state).toBe("pending");
    expect(queue.getById(w2.qitemId)?.state).toBe("done");
    expect(queue.getById(p0.qitemId)?.state).toBe("done");
    expect(queue.getById(p1.qitemId)?.state).toBe("pending");
    expect(queue.getById(p2.qitemId)?.state).toBe("done");
    expect(tickResult.outcome).toBe("failed");
    expect(tickResult.error).toContain(w1.qitemId);
    expect(tickResult.error).toContain(p1.qitemId);
  });

  it("RED 9 (N1): HTTP POST /api/health-diagnosis/evaluate { apply: true } from a replacement seat on its own prior-node diagnosis row is refused (no viaDaemonInternal on HTTP path)", async () => {
    const { rigs, sessions, queue, rig, oldNode } = setupWorld();
    const home = mkdtempSync(join(tmpdir(), "ldf4-health-diag-"));
    tempDirs.push(home);

    let now = "2026-12-08T18:00:00.000Z";
    const clock = { now: () => parseInstant(now) };
    const policy = new HealthPolicyStore(() => ({ warningPercent: 95, criticalPercent: 99 }), nodeHealthPolicyFiles(home), clock);
    const currentPolicy = policy.read().policy;
    policy.apply(
      { ...currentPolicy, diagnosis: { ...currentPolicy.diagnosis, enabled: true, owner: "build-impl@openrig", cooldownSeconds: 60 } },
      "exec-cos@openrig",
    );

    const makeObservation = (ts: string) => ({
      kind: "coordination-lineage" as const,
      scope: { type: "rig" as const, rigId: mintRigId("openrig") },
      episodeStartedAt: "2026-12-08T18:00:00.000Z",
      lastObservedAt: ts,
      lineageId: mintQitemId("lineage-n1"),
      coordinationTransitions: 257,
      productStateChanges: 0,
      boundedAuthority: false,
      reviewReturns: 0,
      candidateChanges: 0,
      newRiskClasses: 0,
      source: boundHealthEvidence(
        [
          adaptQueueTransitionEvidence(
            {
              transitionId: 1,
              qitemId: mintQitemId("lineage-n1"),
              ts: ts as Instant,
              state: "in-progress",
              actorSession: "build-impl@openrig",
              identityProvenance: "transport:v1",
            },
            0,
          ),
        ],
        { source: "mixed", startedAt: ts, endedAt: ts, limit: 200, retentionSeconds: 86400 },
        deriveHealthSourceFreshness({ evaluatedAt: ts, newestSourceAt: ts, maxAgeSeconds: 600, available: true }),
      ),
    });

    const projection = new HealthProjectionService({ read: () => [makeObservation(now)] }, () => policy.read(), delegatedPostureFixture, clock);
    const service = new HealthDiagnosisService({
      queue,
      projection,
      policy,
      clock,
      authority: () => [{ path: "project/SPEC.md", state: "unavailable" as const }],
    });

    // Create the diagnosis row while oldNode owns build-impl@openrig.
    await service.evaluate("exec-cos@openrig", true);
    const diagRows = queue.list({ destinationSession: "build-impl@openrig", tag: "health-diagnosis", limit: 10 });
    expect(diagRows).toHaveLength(1);
    const diagId = must(diagRows[0]).qitemId;
    const transitionsBefore = queue.listTransitions(diagId).length;

    // Replace build.impl@openrig so diagId now belongs to replaced oldNode.
    rigs.deleteNode(oldNode.id);
    const newNode = rigs.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "pi" });
    const newSession = sessions.registerSession(newNode.id, mintSessionName("build-impl@openrig"));
    forceSessionStatus(sessions, newSession.id, "running");

    // Advance past cooldown so evaluate(..., true) attempts to represent (receipt write at health-diagnosis.ts:161) on diagId.
    now = "2026-12-08T18:05:00.000Z";

    const diagApp = new Hono();
    diagApp.use("*", async (c, next) => {
      setContextValue(c, "healthDiagnosis", service);
      setContextValue(c, "healthPolicy", policy);
      await next();
    });
    diagApp.route("/api/health-diagnosis", healthDiagnosisRoutes());

    const res = await diagApp.request("/api/health-diagnosis/evaluate", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "build-impl@openrig" },
      body: JSON.stringify({ apply: true }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("health_diagnosis_refused");
    expect(body.message).toContain(`belongs to replaced node ${oldNode.id}`);
    expect(queue.listTransitions(diagId)).toHaveLength(transitionsBefore);
  });
});
