import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// workspaces-ldf4.4: HTTP queue read surfaces (GET /api/queue/list, GET /api/queue/:qitemId,
// GET /api/queue/whoami) surface destinationNodeId & destinationNodeStatus across all 5 states,
// exclude prior-seat rows from a replacement seat's unlabelled next/held/recent/currentWork,
// and keep routes/queue.ts free of raw SQL.
import fs from "node:fs";
import nodePath from "node:path";
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteInboxEntries } from "../src/adapters/sqlite-inbox-entries.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { EventBus } from "../src/domain/event-bus.js";
import { InboxHandler } from "../src/domain/inbox-handler.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import type { NodeId } from "../src/domain/node-id.js";
import type { RigRepository } from "../src/domain/rig-repository.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { queueRoutes } from "../src/routes/queue.js";
import { setContextValue } from "./helpers/context.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";

const RIG = "demo";
const WORKER_LOGICAL = "worker";
const WORKER_SEAT = mintSessionName(`worker@${RIG}`);
const ORCH_SEAT = mintSessionName(`exec-cos@${RIG}`);
const GHOST_SEAT = mintSessionName(`ghost@${RIG}`);

interface EnrichedQueueRow {
  qitemId: string;
  destinationSession: string;
  state: string;
  destinationNodeId: string | null;
  destinationNodeStatus: string;
}

describe("workspaces-ldf4.4 — queue HTTP API destinationNodeId / destinationNodeStatus and whoami separation", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let queueRepo: ComposedQueueRepository;
  let app: Hono;

  function createRunningSeat(
    rigId: ReturnType<RigRepository["createRig"]>["id"],
    logical: string,
    sessName: string,
    role = "engineer",
  ): NodeId {
    const node = rigRepo.addNode(rigId, mintLogicalId(logical), { role, runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName(sessName));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: sessName });
    sessionRegistry.mintOccupantTenure(node.id, "initial", `gen-${node.id}-1`);
    return node.id;
  }

  function deleteNodeDirectly(nodeId: NodeId): void {
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(nodeId);
    db.prepare("DELETE FROM sessions WHERE node_id = ?").run(nodeId);
    db.prepare("DELETE FROM nodes WHERE id = ?").run(nodeId);
  }

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    const composedRigRepo = composeRigRepository(db);
    rigRepo = composedRigRepo.repository;
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    queueRepo = composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    const outboxPorts = testOutboxPorts(db);
    queueRepo.attachOutbox(outboxPorts.outbox, outboxPorts.seatDirectory);
    const inboxHandler = new InboxHandler(new SqliteInboxEntries(db, eventBus, queueRepo), systemClock);

    app = new Hono();
    app.use("*", async (c, next) => {
      setContextValue(c, "eventBus", eventBus);
      setContextValue(c, "queueRepo", queueRepo);
      setContextValue(c, "rigRepo", rigRepo);
      setContextValue(c, "inboxHandler", inboxHandler);
      setContextValue(c, "outboxHandler", outboxPorts.outbox);
      await next();
    });
    app.route("/api/queue", queueRoutes());
  });

  afterEach(() => db.close());

  it("surfaces destinationNodeId and all 5 destinationNodeStatus states on GET /api/queue/list and GET /api/queue/:qitemId", async () => {
    const rig = rigRepo.createRig(RIG);
    createRunningSeat(rig.id, "exec.cos", ORCH_SEAT, "orchestrator");
    const oldNodeId = createRunningSeat(rig.id, WORKER_LOGICAL, WORKER_SEAT);

    // 1. Live seat -> "current"
    const liveItem = await queueRepo.create({
      sourceSession: ORCH_SEAT,
      destinationSession: WORKER_SEAT,
      body: "task for original node",
      nudge: false,
    });
    // 2. Unrecorded pre-migration row -> "unrecorded"
    const legacyItem = await queueRepo.create({
      sourceSession: ORCH_SEAT,
      destinationSession: WORKER_SEAT,
      body: "legacy pre-149 row",
      nudge: false,
    });
    db.prepare("UPDATE queue_items SET destination_node_id = NULL, destination_node_recorded = 0 WHERE qitem_id = ?")
      .run(legacyItem.qitemId);
    // 3. No local node at admission -> "no_local_node"
    const ghostItem = await queueRepo.create({
      sourceSession: ORCH_SEAT,
      destinationSession: GHOST_SEAT,
      body: "addressed before seat existed",
      nudge: false,
    });

    // Check while oldNodeId is live:
    const showLive = (await (await app.request(`/api/queue/${liveItem.qitemId}`)).json()) as EnrichedQueueRow;
    expect(showLive.destinationNodeId).toBe(oldNodeId);
    expect(showLive.destinationNodeStatus).toBe("current");

    // Planned handover (new occupant tenure on SAME nodeId) stays "current":
    sessionRegistry.mintOccupantTenure(oldNodeId, "handover", `gen-${oldNodeId}-2`);
    const showHandover = (await (await app.request(`/api/queue/${liveItem.qitemId}`)).json()) as EnrichedQueueRow;
    expect(showHandover.destinationNodeId).toBe(oldNodeId);
    expect(showHandover.destinationNodeStatus).toBe("current");

    const showLegacy = (await (await app.request(`/api/queue/${legacyItem.qitemId}`)).json()) as EnrichedQueueRow;
    expect(showLegacy.destinationNodeId).toBeNull();
    expect(showLegacy.destinationNodeStatus).toBe("unrecorded");

    const showGhost = (await (await app.request(`/api/queue/${ghostItem.qitemId}`)).json()) as EnrichedQueueRow;
    expect(showGhost.destinationNodeId).toBeNull();
    expect(showGhost.destinationNodeStatus).toBe("no_local_node");

    // 4. Remove oldNodeId with no replacement -> "removed"
    deleteNodeDirectly(oldNodeId);
    const showRemoved = (await (await app.request(`/api/queue/${liveItem.qitemId}`)).json()) as EnrichedQueueRow;
    expect(showRemoved.destinationNodeId).toBe(oldNodeId);
    expect(showRemoved.destinationNodeStatus).toBe("removed");

    const listRemoved = (await (await app.request(`/api/queue/list?rig=${RIG}&compact=1`)).json()) as EnrichedQueueRow[];
    const removedRow = listRemoved.find((r) => r.qitemId === liveItem.qitemId);
    expect(removedRow).toMatchObject({
      destinationNodeId: oldNodeId,
      destinationNodeStatus: "removed",
    });

    // 5. Replacement node takes worker@demo -> old row becomes "replaced", new row is "current"
    const newNodeId = createRunningSeat(rig.id, WORKER_LOGICAL, WORKER_SEAT);
    const freshItem = await queueRepo.create({
      sourceSession: ORCH_SEAT,
      destinationSession: WORKER_SEAT,
      body: "task for replacement node",
      nudge: false,
    });
    // Also a human attention item to verify ?attention=1 path enriches too:
    const humanItem = await queueRepo.create({
      sourceSession: WORKER_SEAT,
      destinationSession: "human@kernel",
      summary: "Decision needed on demo task",
      evidenceRef: "handoffs/demo-decision.md",
      body: "decision needed",
      nudge: false,
    });

    const showReplaced = (await (await app.request(`/api/queue/${liveItem.qitemId}`)).json()) as EnrichedQueueRow;
    expect(showReplaced.destinationNodeId).toBe(oldNodeId);
    expect(showReplaced.destinationNodeStatus).toBe("replaced");

    const listAll = (await (await app.request(`/api/queue/list?rig=${RIG}`)).json()) as EnrichedQueueRow[];
    const byId = new Map(listAll.map((r) => [r.qitemId, r]));
    expect(byId.get(liveItem.qitemId)).toMatchObject({ destinationNodeId: oldNodeId, destinationNodeStatus: "replaced" });
    expect(byId.get(freshItem.qitemId)).toMatchObject({ destinationNodeId: newNodeId, destinationNodeStatus: "current" });
    expect(byId.get(legacyItem.qitemId)).toMatchObject({ destinationNodeId: null, destinationNodeStatus: "unrecorded" });
    expect(byId.get(ghostItem.qitemId)).toMatchObject({ destinationNodeId: null, destinationNodeStatus: "no_local_node" });

    const attentionList = (await (await app.request("/api/queue/list?attention=1")).json()) as EnrichedQueueRow[];
    const attnRow = attentionList.find((r) => r.qitemId === humanItem.qitemId);
    expect(attnRow).toMatchObject({ destinationNodeId: null, destinationNodeStatus: "no_local_node" });
  });

  it("excludes replaced/removed rows from GET /api/queue/whoami unlabelled recent/currentWork/next/held and surfaces them in priorSeatItems", async () => {
    const rig = rigRepo.createRig(RIG);
    createRunningSeat(rig.id, "exec.cos", ORCH_SEAT, "orchestrator");
    const oldNodeId = createRunningSeat(rig.id, WORKER_LOGICAL, WORKER_SEAT);

    const oldPending = await queueRepo.create({
      sourceSession: ORCH_SEAT,
      destinationSession: WORKER_SEAT,
      body: "old pending",
      tags: ["mission:old-pending"],
      nudge: false,
    });
    const oldBlocked = await queueRepo.create({
      sourceSession: ORCH_SEAT,
      destinationSession: WORKER_SEAT,
      body: "old blocked",
      nudge: false,
    });
    queueRepo.claim({ qitemId: oldBlocked.qitemId, destinationSession: WORKER_SEAT });
    queueRepo.update({ qitemId: oldBlocked.qitemId, state: "blocked", blockedOn: "external:ci", actorSession: WORKER_SEAT });

    const oldInProgress = await queueRepo.create({
      sourceSession: ORCH_SEAT,
      destinationSession: WORKER_SEAT,
      body: "old in-progress",
      nudge: false,
    });
    queueRepo.claim({ qitemId: oldInProgress.qitemId, destinationSession: WORKER_SEAT });

    // Replace seat: oldNodeId -> newNodeId
    deleteNodeDirectly(oldNodeId);
    const newNodeId = createRunningSeat(rig.id, WORKER_LOGICAL, WORKER_SEAT);

    // Current seat's own new pending item:
    const newPending = await queueRepo.create({
      sourceSession: ORCH_SEAT,
      destinationSession: WORKER_SEAT,
      body: "new seat pending work",
      tags: ["mission:new-work"],
      nudge: false,
    });

    const res = await app.request(`/api/queue/whoami?session=${encodeURIComponent(WORKER_SEAT)}&candidates=1`);
    expect(res.status).toBe(200);
    const payload = (await res.json()) as {
      asDestination: {
        pending: number;
        inProgress: number;
        blocked: number;
        recent: EnrichedQueueRow[];
      };
      priorSeatItems: EnrichedQueueRow[];
      workCandidates: {
        next: { qitemId: string | null; destinationNodeId?: string | null; destinationNodeStatus?: string }[];
        held: { qitemId: string | null; destinationNodeId?: string | null; destinationNodeStatus?: string }[];
        unknown: { qitemId: string | null }[];
      };
    };

    // Current-seat surfaces carry ONLY newPending, enriched with destinationNodeId/Status:
    expect(payload.asDestination.pending).toBe(1);
    expect(payload.asDestination.inProgress).toBe(0);
    expect(payload.asDestination.blocked).toBe(0);
    expect(payload.asDestination.recent.map((r) => r.qitemId)).toEqual([newPending.qitemId]);
    expect(payload.asDestination.recent[0]).toMatchObject({
      destinationNodeId: newNodeId,
      destinationNodeStatus: "current",
    });

    // workCandidates.next / held / unknown exclude all replaced rows:
    expect(payload.workCandidates.next.map((r) => r.qitemId)).toEqual([newPending.qitemId]);
    expect(payload.workCandidates.next[0]).toMatchObject({
      destinationNodeId: newNodeId,
      destinationNodeStatus: "current",
    });
    expect(payload.workCandidates.held).toEqual([]);
    expect(payload.workCandidates.unknown).toEqual([]);

    // Replaced rows are surfaced explicitly in priorSeatItems with oldNodeId + "replaced":
    const priorIds = payload.priorSeatItems.map((r) => r.qitemId).sort();
    expect(priorIds).toEqual([oldBlocked.qitemId, oldInProgress.qitemId, oldPending.qitemId].sort());
    for (const row of payload.priorSeatItems) {
      expect(row.destinationNodeId).toBe(oldNodeId);
      expect(row.destinationNodeStatus).toBe("replaced");
    }

    // N1: Without candidates=1 and with recentLimit=1 (smaller than the 3 prior-seat items),
    // asDestination.pending and asDestination.blocked still exclude ALL prior-seat rows.
    const cappedRes = await app.request(`/api/queue/whoami?session=${encodeURIComponent(WORKER_SEAT)}&recentLimit=1`);
    expect(cappedRes.status).toBe(200);
    const capped = (await cappedRes.json()) as {
      asDestination: { pending: number; inProgress: number; blocked: number; recent: EnrichedQueueRow[] };
    };
    expect(capped.asDestination.pending).toBe(1);
    expect(capped.asDestination.inProgress).toBe(0);
    expect(capped.asDestination.blocked).toBe(0);
    expect(capped.asDestination.recent.map((r) => r.qitemId)).toEqual([newPending.qitemId]);
  });

  // workspaces-pocg.34 F603: a seat's current work excludes prior-node rows in the domain, so a caller that is not the HTTP route (no
  // route filter) still sees only the seat's own rows, and the prior rows are named, not dropped.
  it("pocg.34 F603: QueueRepository.whoami and listInProgressForDestination answer the current node's work, and name the prior-node rows", async () => {
    const rig = rigRepo.createRig(RIG);
    createRunningSeat(rig.id, "exec.cos", ORCH_SEAT, "orchestrator");
    const oldNodeId = createRunningSeat(rig.id, WORKER_LOGICAL, WORKER_SEAT);
    const oldPending = await queueRepo.create({ sourceSession: ORCH_SEAT, destinationSession: WORKER_SEAT, body: "old pending", nudge: false });
    const oldInProgress = await queueRepo.create({ sourceSession: ORCH_SEAT, destinationSession: WORKER_SEAT, body: "old in-progress", nudge: false });
    queueRepo.claim({ qitemId: oldInProgress.qitemId, destinationSession: WORKER_SEAT });
    deleteNodeDirectly(oldNodeId);
    const newNodeId = createRunningSeat(rig.id, WORKER_LOGICAL, WORKER_SEAT);
    const newInProgress = await queueRepo.create({ sourceSession: ORCH_SEAT, destinationSession: WORKER_SEAT, body: "new in-progress", nudge: false });
    queueRepo.claim({ qitemId: newInProgress.qitemId, destinationSession: WORKER_SEAT });

    expect(queueRepo.listInProgressForDestination(WORKER_SEAT).map((r) => r.qitemId)).toEqual([newInProgress.qitemId]);
    const position = queueRepo.whoami(WORKER_SEAT, { recentLimit: 25 });
    expect(position.asDestination.recent.map((r) => r.qitemId)).toEqual([newInProgress.qitemId]);
    expect(position.asDestination.recent[0]).toMatchObject({ destinationNodeId: newNodeId, destinationNodeStatus: "current" });
    expect(position.inProgress.map((r) => r.qitemId)).toEqual([newInProgress.qitemId]);
    expect(position.prior.map((r) => r.qitemId).sort()).toEqual([oldInProgress.qitemId, oldPending.qitemId].sort());
    for (const row of position.prior) expect(row).toMatchObject({ destinationNodeId: oldNodeId, destinationNodeStatus: "replaced" });
  });

  // workspaces-43k2.65 F429: whoami's counts are the domain's, the same rule countOpenFor (the idle-seat alert) applies. Distinct counts per
  // state on the current node, beside prior-node rows in every state, so a swapped or prior-including count cannot pass.
  it("F429: whoami's per-state counts are QueueRepository.currentDestinationCounts and sum to countOpenFor", async () => {
    const rig = rigRepo.createRig(RIG);
    createRunningSeat(rig.id, "exec.cos", ORCH_SEAT, "orchestrator");
    const oldNodeId = createRunningSeat(rig.id, WORKER_LOGICAL, WORKER_SEAT);
    const make = async (body: string, state: "pending" | "in-progress" | "blocked") => {
      const item = await queueRepo.create({ sourceSession: ORCH_SEAT, destinationSession: WORKER_SEAT, body, nudge: false });
      if (state !== "pending") queueRepo.claim({ qitemId: item.qitemId, destinationSession: WORKER_SEAT });
      if (state === "blocked") queueRepo.update({ qitemId: item.qitemId, state: "blocked", blockedOn: "external:ci", actorSession: WORKER_SEAT });
    };
    for (const state of ["pending", "in-progress", "blocked"] as const) await make(`old ${state}`, state);
    deleteNodeDirectly(oldNodeId);
    createRunningSeat(rig.id, WORKER_LOGICAL, WORKER_SEAT);
    await make("new pending", "pending");
    for (let i = 0; i < 2; i++) await make(`new in-progress ${String(i)}`, "in-progress");
    for (let i = 0; i < 3; i++) await make(`new blocked ${String(i)}`, "blocked");

    const expected = { pending: 1, inProgress: 2, blocked: 3 };
    expect(queueRepo.currentDestinationCounts(WORKER_SEAT)).toEqual(expected);
    expect(queueRepo.countOpenFor(WORKER_SEAT)).toBe(6);
    for (const query of ["", "&candidates=1", "&recentLimit=1"]) {
      const res = await app.request(`/api/queue/whoami?session=${encodeURIComponent(WORKER_SEAT)}${query}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { asDestination: { pending: number; inProgress: number; blocked: number } };
      expect({ pending: body.asDestination.pending, inProgress: body.asDestination.inProgress, blocked: body.asDestination.blocked }, query).toEqual(expected);
    }
  });

  // workspaces-43k2.65 (battery M9 survivor): the per-state counts read through the SAME seat directory countOpenFor does. The repo's
  // attached directory knows far seats (FarSeatDirectory: a far seat is live, its fate is its own daemon's); a bare local directory does
  // not. A far destination therefore separates the two.
  it("F429: for a far-seat destination too, currentDestinationCounts agrees with countOpenFor", async () => {
    const rig = rigRepo.createRig(RIG);
    createRunningSeat(rig.id, "exec.cos", ORCH_SEAT, "orchestrator");
    const far = "far:otherhost:worker@farrig";  // the far-seat form parseFarSeat reads
    // Pending rows only: a far row cannot be claimed here without --adopt (it is not this daemon's seat), and the directory decides
    // the row's class the same way in every state.
    for (let i = 0; i < 3; i++) await queueRepo.create({ sourceSession: ORCH_SEAT, destinationSession: far, body: `far ${String(i)}`, nudge: false });
    expect(queueRepo.list({ destinationSession: far, state: ["pending"], limit: 10 })).toHaveLength(3);  // control: the rows exist
    const counts = queueRepo.currentDestinationCounts(far);
    expect(counts.pending + counts.inProgress + counts.blocked).toBe(queueRepo.countOpenFor(far));
  });

  it("keeps packages/daemon/src/routes/queue.ts free of raw SQL queries", () => {
    const routePath = nodePath.resolve(import.meta.dirname, "../src/routes/queue.ts");
    const source = fs.readFileSync(routePath, "utf8");
    expect(source).not.toMatch(/better-sqlite3/);
    expect(source).not.toMatch(/\.prepare\s*\(/);
    expect(source).not.toMatch(/\bSELECT\s+.+\s+FROM\s+(queue_items|nodes|sessions|rigs)\b/i);
  });
});
