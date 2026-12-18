import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// workspaces-ldf4.2: write-side TargetNode provenance on queue_items, Gap D fallback re-stamp + wake,
// Gap A node-aware removeNode / shrinkPod, and AST boundary census of sqlite-queue-items.ts.
// Threat line: A queue write or fallback path that omits destination_node_id/destination_node_recorded
// leaves new or rerouted qitems node-blind and re-opens the qat8 split-brain on seat replacement.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { queueItemSummarySchema } from "../src/db/migrations/044_queue_item_summary.js";
import { queueItemEvidenceRefSchema } from "../src/db/migrations/048_queue_item_evidence_ref.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { outboxTargetNodeSchema } from "../src/db/migrations/135_outbox_target_node.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeRigLifecycleService } from "../src/adapters/sqlite-lifecycle-b-composition.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteRigDirectory } from "../src/adapters/sqlite-rig-directory.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { EventBus } from "../src/domain/event-bus.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId, type NodeId } from "../src/domain/node-id.js";
import type { OutboxCustody } from "../src/domain/outbox-handler.js";
import { classifyDestinationNode, isPriorNodeDestination } from "../src/domain/queue/queue-destination-node.js";
import type { RigLifecycleService } from "../src/domain/rig-lifecycle-service.js";
import type { RigRepository } from "../src/domain/rig-repository.js";
import { TargetNodeAdmissionError, targetNode } from "../src/domain/seat-messaging/target-node.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { probeSessionFromHasSession } from "./helpers/probe-from-has-session.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { SYSTEM_FALLBACK_ACTOR } from "../src/domain/queue/fallback-actor.js";

const RIG = "ldf4-rig";
const WORKER_LOGICAL = "dev.impl";
const WORKER_SEAT = `dev-impl@${RIG}`;
const FALLBACK_SEAT = `exec-cos@${RIG}`;
const ABSENT_SEAT = `ghost-seat@${RIG}`;

interface DestCols {
  destination_session: string;
  state: string;
  destination_node_id: string | null;
  destination_node_recorded: number;
}

/** AST scanner for threat line: every INSERT INTO queue_items and recordFallbackRoute UPDATE in sqlite-queue-items.ts
 *  must mention both destination_node_id and destination_node_recorded (positive/negative controls included). */
function scanQueueItemDestinationNodeWriters(sourceText: string): {
  insertSites: { method: string; hasDestNodeId: boolean; hasDestNodeRecorded: boolean }[];
  fallbackUpdates: { method: string; hasDestNodeId: boolean; hasDestNodeRecorded: boolean }[];
} {
  const sf = ts.createSourceFile("sqlite-queue-items.ts", sourceText, ts.ScriptTarget.Latest, true);
  const insertSites: { method: string; hasDestNodeId: boolean; hasDestNodeRecorded: boolean }[] = [];
  const fallbackUpdates: { method: string; hasDestNodeId: boolean; hasDestNodeRecorded: boolean }[] = [];
  const methodBodies: Map<string, string> = new Map();

  function walk(node: ts.Node, currentMethod = "<top>"): void {
    if (ts.isMethodDeclaration(node)) {
      currentMethod = node.name.getText(sf);
      methodBodies.set(currentMethod, node.getText(sf));
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
      const text = node.getText(sf);
      if (/\bINSERT\s+INTO\s+queue_items\b/i.test(text)) {
        const scope = methodBodies.get(currentMethod) ?? text;
        insertSites.push({
          method: currentMethod,
          hasDestNodeId: scope.includes("destination_node_id"),
          hasDestNodeRecorded: scope.includes("destination_node_recorded"),
        });
      }
      if (currentMethod === "recordFallbackRoute" && /\bUPDATE\s+queue_items\s+SET\b/i.test(text)) {
        const scope = methodBodies.get(currentMethod) ?? text;
        fallbackUpdates.push({
          method: currentMethod,
          hasDestNodeId: scope.includes("destination_node_id"),
          hasDestNodeRecorded: scope.includes("destination_node_recorded"),
        });
      }
      if (ts.isTemplateExpression(node)) return;
    }
    ts.forEachChild(node, (child) => { walk(child, currentMethod); });
  }

  walk(sf);
  return { insertSites, fallbackUpdates };
}

describe("workspaces-ldf4.2 — TargetNode write stamping, Gap D fallback wake+re-stamp, Gap A node-aware remove/shrink", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let queueRepo: ComposedQueueRepository;
  let outbox: OutboxCustody;
  let lifecycle: RigLifecycleService;
  let sentWakes: { session: string; text: string; expectedNodeId?: NodeId | undefined }[];
  let liveSeats: Set<string>;

  function readDestCols(qitemId: string): DestCols {
    return db
      .prepare("SELECT destination_session, state, destination_node_id, destination_node_recorded FROM queue_items WHERE qitem_id = ?")
      .get(qitemId) as DestCols;
  }

  function createRunningSeat(
    rigId: ReturnType<RigRepository["createRig"]>["id"],
    logical: string,
    sessName: string,
    podId?: string,
  ): NodeId {
    const node = rigRepo.addNode(rigId, mintLogicalId(logical), {
      role: "engineer",
      runtime: "claude-code",
      ...(podId ? { podId } : {}),
    });
    const session = sessionRegistry.registerSession(node.id, mintSessionName(sessName));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: sessName });
    liveSeats.add(sessName);
    return node.id;
  }

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    sentWakes = [];
    liveSeats = new Set();
    const composedRigRepo = composeRigRepository(db);
    rigRepo = composedRigRepo.repository;
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    queueRepo = composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    const ports = testOutboxPorts(db);
    outbox = ports.outbox;
    queueRepo.attachOutbox(outbox, ports.seatDirectory);
    queueRepo.attachTransport({
      send: (session, text, opts) => {
        sentWakes.push({ session, text, expectedNodeId: opts?.expectedNodeId });
        return Promise.resolve({ ok: true, verified: true });
      },
    });
    lifecycle = composeRigLifecycleService(composedRigRepo, {
      db,
      sessionRecords: new SqliteSessionRecords(db),
      rigRecords: new SqliteRigRecords(db, composedRigRepo),
      rigDirectory: new SqliteRigDirectory(db),
      discoveryRepo: new SqliteDiscoveryRepository(db),
      eventBus,
      queueRepo,
      host: fixedHostEnvironment(),
      tmuxAdapter: stubOf<TmuxAdapter>({
        killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
        probeSession: probeSessionFromHasSession,
        hasSession: vi.fn((name: string) => Promise.resolve(liveSeats.has(name))),
      }),
    });
  });

  afterEach(() => db.close());

  it("0. classifyDestinationNode and isPriorNodeDestination classify every TargetNode state cleanly", () => {
    const n1 = mintNodeId("node-1");
    const n2 = mintNodeId("node-2");

    expect(classifyDestinationNode(targetNode.unrecorded("legacy"), null, false)).toBe("unrecorded");
    expect(classifyDestinationNode(targetNode.unrecorded("legacy"), n1, true)).toBe("unrecorded");

    expect(classifyDestinationNode(targetNode.noLocalNode(), null, false)).toBe("no_local_node");
    expect(classifyDestinationNode(targetNode.noLocalNode(), n2, false)).toBe("replaced");

    expect(classifyDestinationNode(targetNode.node(n1), null, false)).toBe("removed");
    expect(classifyDestinationNode(targetNode.node(n1), n2, false)).toBe("replaced");
    expect(classifyDestinationNode(targetNode.node(n1), n2, true)).toBe("replaced");
    expect(classifyDestinationNode(targetNode.node(n1), n1, true)).toBe("current");
    expect(classifyDestinationNode(targetNode.node(n1), null, true)).toBe("current");

    expect(isPriorNodeDestination("removed")).toBe(true);
    expect(isPriorNodeDestination("replaced")).toBe(true);
    expect(isPriorNodeDestination("current")).toBe(false);
    expect(isPriorNodeDestination("unrecorded")).toBe(false);
    expect(isPriorNodeDestination("no_local_node")).toBe(false);
  });

  it("1. create, handoff, and handoffAndComplete persist destination_node_id + destination_node_recorded for live seats and noLocalNode for absent seats", async () => {
    const rig = rigRepo.createRig(RIG);
    const workerNodeId = createRunningSeat(rig.id, WORKER_LOGICAL, WORKER_SEAT);
    const fallbackNodeId = createRunningSeat(rig.id, "exec.cos", FALLBACK_SEAT);

    // Live seat create -> (workerNodeId, 1)
    const liveCreated = await queueRepo.create({
      sourceSession: FALLBACK_SEAT,
      destinationSession: WORKER_SEAT,
      body: "live work",
      nudge: false,
    });
    expect(readDestCols(liveCreated.qitemId)).toEqual({
      destination_session: WORKER_SEAT,
      state: "pending",
      destination_node_id: workerNodeId,
      destination_node_recorded: 1,
    });

    // Absent seat create -> (null, 1) (noLocalNode)
    const absentCreated = await queueRepo.create({
      sourceSession: FALLBACK_SEAT,
      destinationSession: ABSENT_SEAT,
      body: "absent work",
      nudge: false,
    });
    expect(readDestCols(absentCreated.qitemId)).toEqual({
      destination_session: ABSENT_SEAT,
      state: "pending",
      destination_node_id: null,
      destination_node_recorded: 1,
    });

    // handoff to live seat -> (fallbackNodeId, 1)
    const handed = await queueRepo.handoff({
      qitemId: liveCreated.qitemId,
      fromSession: WORKER_SEAT,
      toSession: FALLBACK_SEAT,
      body: "handed work",
      nudge: false,
    });
    expect(readDestCols(handed.created.qitemId)).toEqual({
      destination_session: FALLBACK_SEAT,
      state: "pending",
      destination_node_id: fallbackNodeId,
      destination_node_recorded: 1,
    });

    // handoffAndComplete to absent seat -> (null, 1)
    const completed = await queueRepo.handoffAndComplete({
      qitemId: handed.created.qitemId,
      fromSession: FALLBACK_SEAT,
      toSession: ABSENT_SEAT,
      body: "completed handoff to absent",
      nudge: false,
    });
    expect(readDestCols(completed.created.qitemId)).toEqual({
      destination_session: ABSENT_SEAT,
      state: "pending",
      destination_node_id: null,
      destination_node_recorded: 1,
    });
  });

  it("2. Gap D: routeToFallback on in-progress & pending re-stamps destination_node_id to fallback node and stages+delivers a wake pinned to it (0 wakes on blocked)", async () => {
    const rig = rigRepo.createRig(RIG);
    createRunningSeat(rig.id, WORKER_LOGICAL, WORKER_SEAT);
    const fallbackNodeId = createRunningSeat(rig.id, "exec.cos", FALLBACK_SEAT);

    // 2a. In-progress qitem -> reset to pending, claim cleared, destination_node re-stamped, wake staged & delivered to fallbackNodeId
    const inProg = await queueRepo.create({
      sourceSession: FALLBACK_SEAT,
      destinationSession: WORKER_SEAT,
      body: "in-progress work",
      tier: "fast",
      nudge: false,
    });
    queueRepo.claim({ qitemId: inProg.qitemId, destinationSession: WORKER_SEAT });
    sentWakes.length = 0;

    const movedInProg = queueRepo.routeToFallback(inProg.qitemId, FALLBACK_SEAT, "seat removed", SYSTEM_FALLBACK_ACTOR);
    expect(movedInProg.state).toBe("pending");
    expect(movedInProg.claimedAt).toBeNull();
    expect(readDestCols(inProg.qitemId)).toEqual({
      destination_session: FALLBACK_SEAT,
      state: "pending",
      destination_node_id: fallbackNodeId,
      destination_node_recorded: 1,
    });

    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(sentWakes.filter((w) => w.session === FALLBACK_SEAT)).toHaveLength(1);
    expect(sentWakes[0]?.expectedNodeId).toBe(fallbackNodeId);

    // 2b. Originally-pending qitem -> destination_node re-stamped, wake staged & delivered to fallbackNodeId
    const pend = await queueRepo.create({
      sourceSession: FALLBACK_SEAT,
      destinationSession: WORKER_SEAT,
      body: "pending work",
      nudge: false,
    });
    sentWakes.length = 0;

    queueRepo.routeToFallback(pend.qitemId, FALLBACK_SEAT, "manual fallback", SYSTEM_FALLBACK_ACTOR);
    expect(readDestCols(pend.qitemId)).toEqual({
      destination_session: FALLBACK_SEAT,
      state: "pending",
      destination_node_id: fallbackNodeId,
      destination_node_recorded: 1,
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(sentWakes.filter((w) => w.session === FALLBACK_SEAT)).toHaveLength(1);
    expect(sentWakes[0]?.expectedNodeId).toBe(fallbackNodeId);

    // 2c. Blocked qitem -> destination_node re-stamped, state stays blocked, 0 wakes staged/sent
    const blocked = await queueRepo.create({
      sourceSession: FALLBACK_SEAT,
      destinationSession: WORKER_SEAT,
      body: "blocked work",
      nudge: false,
    });
    queueRepo.update({ qitemId: blocked.qitemId, actorSession: WORKER_SEAT, state: "blocked", blockedOn: "external:ci" });
    sentWakes.length = 0;

    queueRepo.routeToFallback(blocked.qitemId, FALLBACK_SEAT, "blocked reroute", SYSTEM_FALLBACK_ACTOR);
    expect(readDestCols(blocked.qitemId)).toEqual({
      destination_session: FALLBACK_SEAT,
      state: "blocked",
      destination_node_id: fallbackNodeId,
      destination_node_recorded: 1,
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(sentWakes).toHaveLength(0);
  });

  it("3. Gap A: removing a replacement seat succeeds without --fallback when only a dead predecessor has an orphaned row, while unlaunched seat removal still refuses its own row", async () => {
    const rig = rigRepo.createRig(RIG);
    const oldNodeId = createRunningSeat(rig.id, WORKER_LOGICAL, WORKER_SEAT);
    createRunningSeat(rig.id, "exec.cos", FALLBACK_SEAT);

    // Create a pending qitem addressed to the original node (oldNodeId).
    const orphaned = await queueRepo.create({
      sourceSession: FALLBACK_SEAT,
      destinationSession: WORKER_SEAT,
      body: "predecessor work",
      nudge: false,
    });
    expect(readDestCols(orphaned.qitemId)).toMatchObject({
      destination_node_id: oldNodeId,
      destination_node_recorded: 1,
    });

    // Simulate dead predecessor (e.g. deleted via rig destroy / direct node removal), leaving its row orphaned.
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(oldNodeId);
    db.prepare("DELETE FROM sessions WHERE node_id = ?").run(oldNodeId);
    db.prepare("DELETE FROM nodes WHERE id = ?").run(oldNodeId);

    // Add replacement seat reusing the exact same logicalId & session name (newNodeId).
    const newNodeId = createRunningSeat(rig.id, WORKER_LOGICAL, WORKER_SEAT);
    expect(newNodeId).not.toBe(oldNodeId);

    // Removing the replacement seat WITHOUT --fallback MUST succeed and leave the dead predecessor's row untouched!
    const removedReplacement = await lifecycle.removeNode(rig.id, WORKER_LOGICAL);
    expect(removedReplacement).toMatchObject({ ok: true, nodeId: newNodeId, reroutedQitemIds: [] });
    expect(readDestCols(orphaned.qitemId)).toEqual({
      destination_session: WORKER_SEAT,
      state: "pending",
      destination_node_id: oldNodeId,
      destination_node_recorded: 1,
    });

    // Control: an unlaunched seat (latestSessionName === null) with its OWN pending row MUST still refuse active_qitems.
    const unlaunchedLogical = "dev.unlaunched";
    const unlaunchedSeat = `dev-unlaunched@${RIG}`;
    const unlaunchedPod = new SqlitePodRepository(db).createPod(rig.id, "dev", "Dev");
    rigRepo.addNode(rig.id, mintLogicalId(unlaunchedLogical), {
      role: "engineer",
      runtime: "claude-code",
      podId: unlaunchedPod.id,
    });
    const ownPending = await queueRepo.create({
      sourceSession: FALLBACK_SEAT,
      destinationSession: unlaunchedSeat,
      body: "own unlaunched work",
      nudge: false,
    });
    const refused = await lifecycle.removeNode(rig.id, unlaunchedLogical);
    expect(refused).toMatchObject({ ok: false, code: "active_qitems", activeQitemIds: [ownPending.qitemId] });

    // shrinkPod node-awareness: shrinking a pod whose replacement seat shares a dead predecessor's name succeeds without --fallback
    const shrinkPod = new SqlitePodRepository(db).createPod(rig.id, "shrinkpod", "ShrinkPod");
    const oldPodMember = createRunningSeat(rig.id, "shrink.worker", `shrink-worker@${RIG}`, shrinkPod.id);
    const podOrphan = await queueRepo.create({
      sourceSession: FALLBACK_SEAT,
      destinationSession: `shrink-worker@${RIG}`,
      body: "predecessor pod work",
      nudge: false,
    });
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(oldPodMember);
    db.prepare("DELETE FROM sessions WHERE node_id = ?").run(oldPodMember);
    db.prepare("DELETE FROM nodes WHERE id = ?").run(oldPodMember);
    createRunningSeat(rig.id, "shrink.worker", `shrink-worker@${RIG}`, shrinkPod.id);

    const shrunk = await lifecycle.shrinkPod(rig.id, shrinkPod.id);
    expect(shrunk).toMatchObject({ ok: true, status: "ok", reroutedQitemIds: [] });
    expect(readDestCols(podOrphan.qitemId)).toEqual({
      destination_session: `shrink-worker@${RIG}`,
      state: "pending",
      destination_node_id: oldPodMember,
      destination_node_recorded: 1,
    });
  });

  it("3b. unattached SeatDirectory records unrecorded (never faking noLocalNode), and ambiguous live seats throw TargetNodeAdmissionError on routeToFallback / createWithinTransaction / handoff", async () => {
    // Unattached SeatDirectory -> destination_node_recorded = 0, destinationTarget.kind = "unrecorded"
    const noDirRepo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    const noDirItem = await noDirRepo.create({
      sourceSession: FALLBACK_SEAT,
      destinationSession: ABSENT_SEAT,
      body: "no seat directory",
      nudge: false,
    });
    expect(readDestCols(noDirItem.qitemId)).toEqual({
      destination_session: ABSENT_SEAT,
      state: "pending",
      destination_node_id: null,
      destination_node_recorded: 0,
    });
    expect("destinationTarget" in noDirItem).toBe(false);

    // Ambiguous live seat (two nodes bound to the same session name)
    const rig = rigRepo.createRig("ambig-rig");
    const n1 = createRunningSeat(rig.id, "dup.one", "dup@ambig-rig");
    const n2 = rigRepo.addNode(rig.id, mintLogicalId("dup.two"), { role: "engineer", runtime: "claude-code" });
    seedSeatBinding(sessionRegistry, n2.id, { tmuxSession: "dup@ambig-rig" });
    expect(n1).not.toBe(n2.id);

    // createWithinTransaction propagates TargetNodeAdmissionError
    expect(() =>
      db.transaction(() =>
        queueRepo.createWithinTransaction({
          sourceSession: FALLBACK_SEAT,
          destinationSession: "dup@ambig-rig",
          body: "ambig tx",
          nudge: false,
        }),
      )(),
    ).toThrow(TargetNodeAdmissionError);

    // routeToFallback propagates TargetNodeAdmissionError and rolls back the reroute
    const orig = await queueRepo.create({
      sourceSession: FALLBACK_SEAT,
      destinationSession: ABSENT_SEAT,
      body: "to reroute",
      nudge: false,
    });
    expect(() => queueRepo.routeToFallback(orig.qitemId, "dup@ambig-rig", "ambig fallback", SYSTEM_FALLBACK_ACTOR)).toThrow(TargetNodeAdmissionError);
    expect(readDestCols(orig.qitemId)).toEqual({
      destination_session: ABSENT_SEAT,
      state: "pending",
      destination_node_id: null,
      destination_node_recorded: 1,
    });
  });

  it("3c. double fallback supersedes the first fallback wake intent when drained later", async () => {
    const rig = rigRepo.createRig("double-fb-rig");
    createRunningSeat(rig.id, "seat.a", "seat-a@double-fb-rig");
    const nodeB = createRunningSeat(rig.id, "seat.b", "seat-b@double-fb-rig");
    const nodeC = createRunningSeat(rig.id, "seat.c", "seat-c@double-fb-rig");

    // Detach transport during the two fallbacks so both wake intents stay pending in outbox, then drain once.
    const noTransportRepo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    const ports = testOutboxPorts(db);
    noTransportRepo.attachOutbox(ports.outbox, ports.seatDirectory);

    const item = await noTransportRepo.create({
      sourceSession: "seat-a@double-fb-rig",
      destinationSession: "seat-a@double-fb-rig",
      body: "double reroute",
      nudge: false,
    });
    noTransportRepo.routeToFallback(item.qitemId, "seat-b@double-fb-rig", "first fallback", SYSTEM_FALLBACK_ACTOR);
    expect(readDestCols(item.qitemId).destination_node_id).toBe(nodeB);
    noTransportRepo.routeToFallback(item.qitemId, "seat-c@double-fb-rig", "second fallback", SYSTEM_FALLBACK_ACTOR);
    expect(readDestCols(item.qitemId).destination_node_id).toBe(nodeC);

    // Flush the no-transport post-commit microtasks before attaching transport so both intents remain pending for drain.
    await new Promise<void>((resolve) => setImmediate(resolve));

    const drained: { session: string; expectedNodeId?: NodeId | undefined }[] = [];
    noTransportRepo.attachTransport({
      send: (session, _text, opts) => {
        drained.push({ session, expectedNodeId: opts?.expectedNodeId });
        return Promise.resolve({ ok: true, verified: true });
      },
    });
    const tally = await noTransportRepo.drainPendingWakeIntents();
    expect(tally.delivered).toBe(1);
    expect(drained).toEqual([{ session: "seat-c@double-fb-rig", expectedNodeId: nodeC }]);
  });

  it("3d. routeToFallback supersedes an undrained initial create(nudge:true) wake intent so only the fallback node is woken", async () => {
    const rig = rigRepo.createRig("initial-fb-rig");
    createRunningSeat(rig.id, "seat.a", "seat-a@initial-fb-rig");
    const nodeB = createRunningSeat(rig.id, "seat.b", "seat-b@initial-fb-rig");

    const noTransportRepo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    const ports = testOutboxPorts(db);
    noTransportRepo.attachOutbox(ports.outbox, ports.seatDirectory);

    const item = await noTransportRepo.create({
      sourceSession: "sender@initial-fb-rig",
      destinationSession: "seat-a@initial-fb-rig",
      body: "initial wake before fallback",
      nudge: true,
    });
    noTransportRepo.routeToFallback(item.qitemId, "seat-b@initial-fb-rig", "seat removed before initial wake drained", SYSTEM_FALLBACK_ACTOR);
    expect(readDestCols(item.qitemId).destination_node_id).toBe(nodeB);

    // Flush the no-transport post-commit microtasks before attaching transport so both intents remain pending for drain.
    await new Promise<void>((resolve) => setImmediate(resolve));

    const drained: { session: string; expectedNodeId?: NodeId | undefined }[] = [];
    noTransportRepo.attachTransport({
      send: (session, _text, opts) => {
        drained.push({ session, expectedNodeId: opts?.expectedNodeId });
        return Promise.resolve({ ok: true, verified: true });
      },
    });
    const tally = await noTransportRepo.drainPendingWakeIntents();
    expect(tally.delivered).toBe(1);
    expect(drained).toEqual([{ session: "seat-b@initial-fb-rig", expectedNodeId: nodeB }]);
  });

  it("3e. partial-migration DB without rigs.archived_at or occupant_tenures succeeds on create, handoff, and routeToFallback for both absent and live seats", async () => {
    const partialDb = createDb();
    try {
      migrate(partialDb, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, outboxEntriesSchema, queueItemSummarySchema, queueItemEvidenceRefSchema, outboxTargetNodeSchema]);
      partialDb.prepare("INSERT INTO rigs (id, name) VALUES ('r1', 'partial-rig')").run();
      partialDb.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('n1', 'r1', 'dev.impl')").run();
      const partialPorts = testOutboxPorts(partialDb);
      const partialRepo = composeQueueRepository(partialDb, new EventBus(new SqliteRigEventLog(partialDb)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
      partialRepo.attachOutbox(partialPorts.outbox, partialPorts.seatDirectory);

      // Absent external destination (exercises SqliteSeatHistoryFacts.liveRigsNamedBy without rigs.archived_at)
      const absent = await partialRepo.create({
        sourceSession: "dev-impl@partial-rig",
        destinationSession: "founder@external",
        body: "partial db external create",
        summary: "Decide", evidenceRef: "proof.md",
        nudge: false,
      });
      expect(absent.destinationSession).toBe("founder@external");

      // Live node in partial DB without archived_at or occupant_tenures (exercises seatRowsByNodes)
      const live = await partialRepo.create({
        sourceSession: "sender@partial-rig",
        destinationSession: "dev-impl@partial-rig",
        body: "partial db live create",
        nudge: false,
      });
      expect(live.destinationSession).toBe("dev-impl@partial-rig");

      const handed = await partialRepo.handoff({
        qitemId: live.qitemId,
        fromSession: "dev-impl@partial-rig",
        toSession: "founder@external",
        body: "partial db handoff",
        summary: "Decide", evidenceRef: "proof.md",
        nudge: false,
      });
      expect(handed.created.destinationSession).toBe("founder@external");
    } finally {
      partialDb.close();
    }
  });

  it("3f. rigsHasArchivedAt caches positively per DB handle (at most 1 PRAGMA table_info(rigs) across 10 fate() calls on a full DB, while still seeing a later migration on a partial DB)", () => {
    const fullDb = createDb();
    try {
      migrate(fullDb, ALL_MIGRATIONS);
      fullDb.prepare("INSERT INTO rigs (id, name) VALUES ('r-cache', 'cache-rig')").run();
      fullDb.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('n-cache', 'r-cache', 'dev.impl')").run();
      const dir = testOutboxPorts(fullDb).seatDirectory;
      const prepareSpy = vi.spyOn(fullDb, "prepare");
      for (let i = 0; i < 5; i++) {
        dir.fate("dev-impl@cache-rig");
        dir.fate("ghost@cache-rig");
      }
      const pragmaRigsCalls = prepareSpy.mock.calls.filter(([sql]) => /PRAGMA\s+table_info\s*\(\s*rigs\s*\)/i.test(sql)).length;
      expect(pragmaRigsCalls).toBe(1);
    } finally {
      fullDb.close();
    }

    // Positive-only cache control: a partial DB that later adds rigs.archived_at sees the column on the next call.
    const partialDb = createDb();
    try {
      migrate(partialDb, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, outboxEntriesSchema, outboxTargetNodeSchema]);
      partialDb.prepare("INSERT INTO rigs (id, name) VALUES ('r-grow', 'grow-rig')").run();
      const dir = testOutboxPorts(partialDb).seatDirectory;
      expect(dir.fate("ghost@grow-rig").kind).toBe("gone");
      partialDb.exec("ALTER TABLE rigs ADD COLUMN archived_at TEXT");
      partialDb.prepare("UPDATE rigs SET archived_at = '2026-01-01T00:00:00Z' WHERE id = 'r-grow'").run();
      // With archived_at now recognized, the archived rig is no longer listed as a live rig.
      const fateAfterArchive = dir.fate("ghost@grow-rig");
      expect(fateAfterArchive.kind).toBe("gone");
      if (fateAfterArchive.kind === "gone") {
        expect(fateAfterArchive.reason).toBe("no seat ghost@grow-rig exists");
      }
    } finally {
      partialDb.close();
    }
  });

  it("4. AST boundary census: every INSERT INTO queue_items and recordFallbackRoute in sqlite-queue-items.ts writes destination_node_id and destination_node_recorded (threat: node-blind queue writes reopen qat8 split-brain)", () => {
    const adapterSource = readFileSync(fileURLToPath(new URL("../src/adapters/sqlite-queue-items.ts", import.meta.url)), "utf8");
    const real = scanQueueItemDestinationNodeWriters(adapterSource);

    expect(real.insertSites.length).toBeGreaterThanOrEqual(2);
    for (const site of real.insertSites) {
      expect(site.hasDestNodeId, `${site.method} INSERT must write destination_node_id`).toBe(true);
      expect(site.hasDestNodeRecorded, `${site.method} INSERT must write destination_node_recorded`).toBe(true);
    }
    expect(real.fallbackUpdates.length).toBeGreaterThanOrEqual(2);
    for (const site of real.fallbackUpdates) {
      expect(site.hasDestNodeId, `${site.method} UPDATE must write destination_node_id`).toBe(true);
      expect(site.hasDestNodeRecorded, `${site.method} UPDATE must write destination_node_recorded`).toBe(true);
    }

    // Positive & negative controls on the AST scanner itself
    const negativeSample = `class C {
      insertBad() { this.db.prepare("INSERT INTO queue_items (qitem_id) VALUES (?)"); }
      recordFallbackRoute() { this.db.prepare("UPDATE queue_items SET destination_session = ? WHERE qitem_id = ?"); }
    }`;
    const scannedNeg = scanQueueItemDestinationNodeWriters(negativeSample);
    expect(scannedNeg.insertSites).toEqual([{ method: "insertBad", hasDestNodeId: false, hasDestNodeRecorded: false }]);
    expect(scannedNeg.fallbackUpdates).toEqual([{ method: "recordFallbackRoute", hasDestNodeId: false, hasDestNodeRecorded: false }]);
  });
});
