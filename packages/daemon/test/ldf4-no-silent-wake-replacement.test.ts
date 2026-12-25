import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
// workspaces-ldf4.3: end-to-end S4 split-brain regression + planned-handover positive control +
// maybeNudge expectedNodeId guard pin across all 5 consumers:
//   1. rig ps currentInProgressForSessions (sqlite-queue-items + routes/rigs + routes/sessions)
//   2. queue-wake-ladder runWakeLadderTick + QueueRepository.maybeNudge expectedNodeId
//   3. idle-gate-qitem watchdog policy
//   4. diagnoseRigParked + parked-owner-consumer
//   5. queue-stuck-sweep (routes prior-seat findings to orch/sender, never wakes replacement seat)
//
// Threat line: If any projection, watchdog, wake-ladder retry, or stuck-sweep path ignores
// destination_node_id, a replacement seat reusing a removed seat's name gets silently woken
// or misattributed for work qat8 already refused.
import { systemClock } from "../src/adapters/system-clock.js";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeQueueRepository, sqliteQueuePorts, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { composeIdleGateQitemPolicy } from "../src/adapters/sqlite-policy-composition.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { createSqliteWakeLadderStorage } from "../src/adapters/sqlite-wake-ladder-composition.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import type { ArbitratedSeatState } from "../src/domain/activity-taxonomy.js";
import { EventBus } from "../src/domain/event-bus.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import type { NodeId } from "../src/domain/node-id.js";
import { diagnoseRigParked } from "../src/domain/parked-query.js";
import { makeParkedOwnerConsumerPolicy, makeRigAnchor } from "../src/domain/policies/parked-owner-consumer.js";
import type { PolicyJob } from "../src/domain/policies/types.js";
import { classifyDestinationNodeViaDirectory } from "../src/domain/queue/queue-destination-node.js";
import { runStuckSweep, STUCK_SWEEP_ORPHAN_SINK, STUCK_SWEEP_PRIOR_SEAT_TAG } from "../src/domain/queue/queue-stuck-sweep.js";
import { runWakeLadderTick } from "../src/domain/queue-wake-ladder.js";
import type { RigRepository } from "../src/domain/rig-repository.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";

const RIG = "demo";
const WORKER_LOGICAL = "worker";
const WORKER_SEAT = mintSessionName(`worker@${RIG}`);
const ORCH_SEAT = mintSessionName(`exec-cos@${RIG}`);

function makePolicyJob(jobId: string, policy: string, session: string): PolicyJob {
  return {
    jobId,
    policy,
    target: { session },
    intervalSeconds: 60,
    activeWakeIntervalSeconds: null,
    scanIntervalSeconds: null,
    context: {},
    lastEvaluationAt: null,
    lastFireAt: null,
    lastEvaluationMatchesLastFire: false,
    registeredBySession: ORCH_SEAT,
    registeredAt: null,
    watchedFilePath: null,
    thresholdBytes: null,
    requiresJobId: null,
    lastFiredGeneration: null,
    occupantGeneration: null,
    currentGenerationTranscriptPending: false,
    requiredReceiptSatisfied: true,
    requiredReceiptDeferred: false,
  };
}

function idleState(seatNodeId: NodeId): ArbitratedSeatState {
  return {
    seatNodeId,
    activity: "idle-at-prompt",
    needsInput: { count: 0, reason: null },
    needsInputEvidence: null,
    decidedBy: "lifecycle-hooks",
    seq: 1,
    changedAt: "2026-12-08T12:00:00.000Z",
    rungs: [],
    lastSwap: null,
  };
}

describe("workspaces-ldf4.3 — block silent auto-wakes, watchdogs, and ps/parked projection on removed-node qitems", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let queueRepo: ComposedQueueRepository;
  let sentWakes: { session: string; text: string; expectedNodeId?: NodeId | undefined }[];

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
    sentWakes = [];
    const composedRigRepo = composeRigRepository(db);
    rigRepo = composedRigRepo.repository;
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    queueRepo = composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    const outboxPorts = testOutboxPorts(db);
    queueRepo.attachOutbox(outboxPorts.outbox, outboxPorts.seatDirectory);
    queueRepo.attachTransport({
      send: (session, text, opts) => {
        sentWakes.push({ session, text, expectedNodeId: opts?.expectedNodeId });
        return Promise.resolve({ ok: true, verified: true });
      },
    });
  });

  afterEach(() => db.close());

  it("S4 split-brain: replaced node (oldNodeId -> newNodeId) is excluded from ps, idle-gate, parked/parked-owner-consumer, wake-ladder retries, and stuck-sweep never addresses replacement seat", async () => {
    const rig = rigRepo.createRig(RIG);
    createRunningSeat(rig.id, "exec.cos", ORCH_SEAT, "orchestrator");
    const oldNodeId = createRunningSeat(rig.id, WORKER_LOGICAL, WORKER_SEAT);

    // Seed all 4 qitem classes addressed to worker@demo (oldNodeId):
    // (a) in-progress work
    const inProgress = await queueRepo.create({
      sourceSession: ORCH_SEAT,
      destinationSession: WORKER_SEAT,
      body: "old in-progress work",
      tier: "fast",
      nudge: false,
    });
    queueRepo.claim({ qitemId: inProgress.qitemId, destinationSession: WORKER_SEAT });

    // (b) pending gate:* work
    const gateItem = await queueRepo.create({
      sourceSession: ORCH_SEAT,
      destinationSession: WORKER_SEAT,
      body: "old gate review",
      tags: ["gate:code-review"],
      nudge: false,
    });

    // (c) handed-off failed-initial-wake baton (wake-ladder candidate)
    const seedSrc = await queueRepo.create({
      sourceSession: ORCH_SEAT,
      destinationSession: ORCH_SEAT,
      body: "seed",
      nudge: false,
    });
    const handed = await queueRepo.handoff({
      qitemId: seedSrc.qitemId,
      fromSession: ORCH_SEAT,
      toSession: WORKER_SEAT,
      body: "old failed-wake baton",
      nudge: false,
    });
    const failedBatonId = handed.created.qitemId;
    queueRepo.recordNudgeAttempt(failedBatonId, "failed:tmux no session");

    // (d) old pending unclaimed obligation (aged past threshold for stuck-sweep)
    const oldPending = await queueRepo.create({
      sourceSession: ORCH_SEAT,
      destinationSession: WORKER_SEAT,
      body: "old pending work",
      nudge: false,
    });

    // Replace worker@demo: delete oldNodeId, create newNodeId reusing the exact same name.
    deleteNodeDirectly(oldNodeId);
    const newNodeId = createRunningSeat(rig.id, WORKER_LOGICAL, WORKER_SEAT);
    expect(newNodeId).not.toBe(oldNodeId);
    expect(queueRepo.destinationTargetOf(gateItem.qitemId)).toEqual({ kind: "node", nodeId: oldNodeId });
    expect(queueRepo.destinationTargetOf(oldPending.qitemId)).toEqual({ kind: "node", nodeId: oldNodeId });

    // 1. rig ps currentInProgressForSessions for newNodeId returns []
    const psRows = queueRepo.itemReads.currentInProgressForSessions(
      [WORKER_SEAT],
      3,
      new Map([[WORKER_SEAT, newNodeId]]),
    );
    expect(psRows).toEqual([]);

    // 2. idle-gate-qitem returns skip (no "send") for replacement worker@demo
    const ports = sqliteQueuePorts(db);
    const idlePolicy = composeIdleGateQitemPolicy({
      db,
      queueItems: ports.items,
      queueTransitions: ports.transitions,
      watchdogJobs: new SqliteWatchdogJobs(db, systemClock),
      seatActivity: { getSeatStateBySession: () => idleState(newNodeId) },
    });
    const gateJob = makePolicyJob("job-idle-gate-worker", "idle-gate-qitem", WORKER_SEAT);
    const gateEval = await idlePolicy.evaluate(gateJob);
    expect(gateEval.action).toBe("skip");

    // 3. diagnoseRigParked & parked-owner-consumer report parked: false, openCount: 0, and 0 sends for replacement worker@demo
    const parkedDeps = {
      getSeatState: (id: NodeId) => idleState(id),
      getStructuralActivity: () => null,
      listOpenObligations: (destination: string, limit: number) => {
        const listed = queueRepo.list({ destinationSession: destination, state: ["pending", "in-progress", "blocked"], limit });
        const targets = queueRepo.destinationTargetsByIds(listed.map((r) => r.qitemId));
        return {
          rows: listed.map((r) => ({
            qitemId: r.qitemId,
            state: r.state as "pending" | "in-progress" | "blocked",
            summary: r.summary ?? null,
            destinationTarget: targets.get(r.qitemId),
          })),
          limit,
        };
      },
      getParkWake: (id: typeof oldPending.qitemId) => queueRepo.getParkWakeStatus(id),
    };
    const rigParked = diagnoseRigParked(parkedDeps, [{ seatNodeId: newNodeId, sessionName: WORKER_SEAT }]);
    expect(rigParked.parked).toBe(false);
    expect(rigParked.seats[0]?.parked).toBe(false);
    expect(rigParked.seats[0]?.obligations.openCount).toBe(0);

    const consumerPolicy = makeParkedOwnerConsumerPolicy({
      diagnoseRig: () => ({
        seats: rigParked.seats.map((s) => ({
          ...s,
          obligations: {
            ...s.obligations,
            items: s.obligations.items.map((i) => ({ qitemId: i.qitemId, state: i.state, summary: i.summary ?? null })),
          },
        })),
      }),
      history: { listForJob: () => [], countForJob: () => 0 },
      rows: {
        listTransitions: (id) => queueRepo.listTransitions(id).map((t) => ({ ts: t.tsText, transitionNote: t.transitionNote ?? null })),
        appendNote: () => ({ ok: true }),
        recordNudgeResult: () => { return; },
        listOpenIds: (dest) => queueRepo.list({ destinationSession: dest, state: ["pending", "in-progress", "blocked"], limit: 500 }).map((r) => r.qitemId),
      },
    });
    const consumerEval = await consumerPolicy.evaluate(
      makePolicyJob("job-parked-owner", "parked-owner-consumer", makeRigAnchor(RIG)),
    );
    expect(consumerEval.action).toBe("skip");

    // 4. runWakeLadderTick skips the failed-wake baton (actions: [], 0 sends to worker@demo)
    sentWakes.length = 0;
    const ladder = await runWakeLadderTick({
      storage: createSqliteWakeLadderStorage(db),
      queueRepo,
      clock: queueClock(new Date(Date.now() + 10 * 60_000)),
      retryIntervalSeconds: 60,
      retryCap: 3,
      resolveOrchestrator: () => ORCH_SEAT,
    });
    expect(ladder.outcome).toBe("clean");
    expect(ladder.actions).toEqual([]);
    expect(sentWakes).toEqual([]);

    // 5. runStuckSweep surfaces orphaned work to ORCH_SEAT / sender with 0 findings addressed to WORKER_SEAT (and tagged prior-seat)
    sentWakes.length = 0;
    const sweep = await runStuckSweep({
      queueRepo,
      loopYield: nodeLoopYield, credentialFiles: NO_CREDENTIAL_FILES,
      hostRegistryPath: () => "/nonexistent/hosts.yaml",
      clock: queueClock(new Date(Date.now() + 2 * 60 * 60_000)),
      unclaimedAgeMinutes: 5,
      resolveOrchestrator: () => ORCH_SEAT,
    });
    expect(sweep.outcome).toBe("findings");
    expect(sweep.findings.length).toBeGreaterThan(0);
    for (const f of sweep.findings) {
      const findingRow = queueRepo.getById(f.findingQitemId);
      expect(findingRow?.destinationSession, `finding ${f.findingQitemId} must never address replacement seat`).not.toBe(WORKER_SEAT);
      expect(findingRow?.destinationSession).toBe(ORCH_SEAT);
      expect(findingRow?.tags).toContain("prior-seat");
    }
    expect(sentWakes.filter((w) => w.session === WORKER_SEAT)).toEqual([]);
  });

  it("Positive control (planned handover: same nodeId, new occupant generation): ps, idle-gate, parked, and wake-ladder ALL treat the row as current and pass expectedNodeId", async () => {
    const rig = rigRepo.createRig(RIG);
    createRunningSeat(rig.id, "exec.cos", ORCH_SEAT, "orchestrator");
    const sameNodeId = createRunningSeat(rig.id, WORKER_LOGICAL, WORKER_SEAT);

    // Seed in-progress, gate:*, and failed-wake baton for sameNodeId
    const inProgress = await queueRepo.create({
      sourceSession: ORCH_SEAT,
      destinationSession: WORKER_SEAT,
      body: "current in-progress",
      tier: "fast",
      nudge: false,
    });
    queueRepo.claim({ qitemId: inProgress.qitemId, destinationSession: WORKER_SEAT });

    const gateItem = await queueRepo.create({
      sourceSession: ORCH_SEAT,
      destinationSession: WORKER_SEAT,
      body: "current gate review",
      tags: ["gate:code-review"],
      nudge: false,
    });

    const seedSrc = await queueRepo.create({
      sourceSession: ORCH_SEAT,
      destinationSession: ORCH_SEAT,
      body: "seed",
      nudge: false,
    });
    const handed = await queueRepo.handoff({
      qitemId: seedSrc.qitemId,
      fromSession: ORCH_SEAT,
      toSession: WORKER_SEAT,
      body: "current failed baton",
      nudge: false,
    });
    queueRepo.recordNudgeAttempt(handed.created.qitemId, "failed:tmux transient");

    const heldItem = await queueRepo.create({
      sourceSession: ORCH_SEAT,
      destinationSession: WORKER_SEAT,
      body: "current blocked row",
      nudge: false,
    });
    queueRepo.update({
      qitemId: heldItem.qitemId,
      actorSession: WORKER_SEAT,
      state: "blocked",
      blockedOn: "external:owned-window",
    });

    // Planned handover: SAME nodeId, NEW occupant generation!
    sessionRegistry.mintOccupantTenure(sameNodeId, "handover", `gen-${sameNodeId}-2`);

    // 1. ps still projects inProgress
    const psRows = queueRepo.itemReads.currentInProgressForSessions(
      [WORKER_SEAT],
      3,
      new Map([[WORKER_SEAT, sameNodeId]]),
    );
    expect(psRows.map((r) => r.qitemId)).toEqual([inProgress.qitemId]);

    // 2. idle-gate-qitem still returns action: "send" for gateItem
    const ports = sqliteQueuePorts(db);
    const idlePolicy = composeIdleGateQitemPolicy({
      db,
      queueItems: ports.items,
      queueTransitions: ports.transitions,
      watchdogJobs: new SqliteWatchdogJobs(db, systemClock),
      seatActivity: { getSeatStateBySession: () => idleState(sameNodeId) },
    });
    const gateEval = await idlePolicy.evaluate(
      makePolicyJob("job-idle-gate-same", "idle-gate-qitem", WORKER_SEAT),
    );
    expect(gateEval.action).toBe("send");
    expect(queueRepo.destinationTargetOf(gateItem.qitemId)).toEqual({ kind: "node", nodeId: sameNodeId });

    // 3. diagnoseRigParked still reports parked: true for sameNodeId
    const rigParked = diagnoseRigParked(
      {
        getSeatState: (id: NodeId) => idleState(id),
        getStructuralActivity: () => null,
        listOpenObligations: (destination: string, limit: number) => {
          const listed = queueRepo.list({ destinationSession: destination, state: ["pending", "in-progress", "blocked"], limit });
          const targets = queueRepo.destinationTargetsByIds(listed.map((r) => r.qitemId));
          return {
            rows: listed.map((r) => ({
              qitemId: r.qitemId,
              state: r.state as "pending" | "in-progress" | "blocked",
              summary: r.summary ?? null,
              destinationTarget: targets.get(r.qitemId),
            })),
            limit,
          };
        },
        getParkWake: (id) => queueRepo.getParkWakeStatus(id),
      },
      [{ seatNodeId: sameNodeId, sessionName: WORKER_SEAT }],
    );
    expect(rigParked.parked).toBe(true);
    expect(rigParked.seats[0]?.obligations.openCount).toBe(3);
    expect(rigParked.seats[0]?.obligations.heldCount).toBe(1);
    // N1: diagnoseSeatParked strips internal destinationTarget on BOTH items and held so GET /api/activity/parked JSON stays unchanged.
    for (const item of must(rigParked.seats[0]).obligations.items) {
      expect("destinationTarget" in item).toBe(false);
    }
    for (const held of must(rigParked.seats[0]).obligations.held) {
      expect("destinationTarget" in held).toBe(false);
    }

    // 4. runWakeLadderTick retries the failed baton AND passes expectedNodeId: sameNodeId into maybeNudge/transport!
    sentWakes.length = 0;
    const ladder = await runWakeLadderTick({
      storage: createSqliteWakeLadderStorage(db),
      queueRepo,
      clock: queueClock(new Date(Date.now() + 10 * 60_000)),
      retryIntervalSeconds: 60,
      retryCap: 3,
      resolveOrchestrator: () => ORCH_SEAT,
    });
    expect(ladder.outcome).toBe("actions");
    expect(ladder.actions).toContainEqual({ qitemId: handed.created.qitemId, action: "retry", target: WORKER_SEAT });
    expect(sentWakes).toHaveLength(1);
    expect(sentWakes[0]?.session).toBe(WORKER_SEAT);
    expect(sentWakes[0]?.expectedNodeId).toBe(sameNodeId);
  });

  it("noLocalNode row created while absent is excluded once a live seat later takes the name (ps, idle-gate, parked, wake-ladder)", async () => {
    const rig = rigRepo.createRig(RIG);
    createRunningSeat(rig.id, "exec.cos", ORCH_SEAT, "orchestrator");

    // Create in-progress & gate:* rows while worker@demo does NOT exist yet -> stamped noLocalNode!
    const absentInProg = await queueRepo.create({
      sourceSession: ORCH_SEAT,
      destinationSession: WORKER_SEAT,
      body: "absent in-progress",
      nudge: false,
    });
    queueRepo.claim({ qitemId: absentInProg.qitemId, destinationSession: WORKER_SEAT });
    const absentGate = await queueRepo.create({
      sourceSession: ORCH_SEAT,
      destinationSession: WORKER_SEAT,
      body: "absent gate",
      tags: ["gate:spec-review"],
      nudge: false,
    });
    expect(queueRepo.destinationTargetOf(absentInProg.qitemId)).toEqual({ kind: "noLocalNode" });
    expect(queueRepo.destinationTargetOf(absentGate.qitemId)).toEqual({ kind: "noLocalNode" });

    // Now a new live seat takes worker@demo!
    const newNodeId = createRunningSeat(rig.id, WORKER_LOGICAL, WORKER_SEAT);

    expect(
      queueRepo.itemReads.currentInProgressForSessions([WORKER_SEAT], 3, new Map([[WORKER_SEAT, newNodeId]])),
    ).toEqual([]);

    const ports = sqliteQueuePorts(db);
    const idlePolicy = composeIdleGateQitemPolicy({
      db,
      queueItems: ports.items,
      queueTransitions: ports.transitions,
      watchdogJobs: new SqliteWatchdogJobs(db, systemClock),
      seatActivity: { getSeatStateBySession: () => idleState(newNodeId) },
    });
    const gateEval = await idlePolicy.evaluate(
      makePolicyJob("job-absent-gate", "idle-gate-qitem", WORKER_SEAT),
    );
    expect(gateEval.action).toBe("skip");

    const rigParked = diagnoseRigParked(
      {
        getSeatState: (id: NodeId) => idleState(id),
        getStructuralActivity: () => null,
        listOpenObligations: (destination: string, limit: number) => {
          const listed = queueRepo.list({ destinationSession: destination, state: ["pending", "in-progress", "blocked"], limit });
          const targets = queueRepo.destinationTargetsByIds(listed.map((r) => r.qitemId));
          return {
            rows: listed.map((r) => ({
              qitemId: r.qitemId,
              state: r.state as "pending" | "in-progress" | "blocked",
              summary: r.summary ?? null,
              destinationTarget: targets.get(r.qitemId),
            })),
            limit,
          };
        },
        getParkWake: (id) => queueRepo.getParkWakeStatus(id),
      },
      [{ seatNodeId: newNodeId, sessionName: WORKER_SEAT }],
    );
    expect(rigParked.parked).toBe(false);
    expect(rigParked.seats[0]?.obligations.openCount).toBe(0);
  });

  it("queue-stuck-sweep without orchestrator routes prior-seat finding to distinct sender, and suppresses wake when self-addressed", async () => {
    const rig = rigRepo.createRig(RIG);
    const oldNodeId = createRunningSeat(rig.id, WORKER_LOGICAL, WORKER_SEAT);

    // 1. Distinct sender, no orchestrator -> routes to sender (NOT replacement worker@demo), tagged prior-seat
    const fromSender = await queueRepo.create({
      sourceSession: "sender@demo",
      destinationSession: WORKER_SEAT,
      body: "orphaned from distinct sender",
      nudge: false,
    });
    // 2. Self-addressed, no orchestrator -> recorded with nudge:false (0 wakes to replacement worker@demo), tagged prior-seat
    const selfItem = await queueRepo.create({
      sourceSession: WORKER_SEAT,
      destinationSession: WORKER_SEAT,
      body: "orphaned self-addressed",
      nudge: false,
    });

    deleteNodeDirectly(oldNodeId);
    const newNodeId = createRunningSeat(rig.id, WORKER_LOGICAL, WORKER_SEAT);

    sentWakes.length = 0;
    const sweep = await runStuckSweep({
      queueRepo,
      loopYield: nodeLoopYield, credentialFiles: NO_CREDENTIAL_FILES,
      hostRegistryPath: () => "/nonexistent/hosts.yaml",
      clock: queueClock(new Date(Date.now() + 2 * 60 * 60_000)),
      unclaimedAgeMinutes: 5,
      resolveOrchestrator: () => null,
    });
    expect(sweep.outcome).toBe("findings");

    const senderFinding = sweep.findings.find((f) => f.qitemId === fromSender.qitemId);
    expect(senderFinding).toBeDefined();
    const senderRow = queueRepo.getById(must(senderFinding).findingQitemId);
    expect(senderRow?.destinationSession).toBe("sender@demo");
    expect(senderRow?.tags).toContain(STUCK_SWEEP_PRIOR_SEAT_TAG);

    const selfFinding = sweep.findings.find((f) => f.qitemId === selfItem.qitemId);
    expect(selfFinding).toBeDefined();
    const selfRow = queueRepo.getById(must(selfFinding).findingQitemId);
    expect(selfRow?.destinationSession).toBe(STUCK_SWEEP_ORPHAN_SINK);
    expect(selfRow?.destinationSession).not.toBe(WORKER_SEAT);
    expect(queueRepo.destinationTargetOf(must(selfFinding).findingQitemId)).toEqual({ kind: "noLocalNode" });
    expect(selfRow?.tags).toContain(STUCK_SWEEP_PRIOR_SEAT_TAG);

    // Flush microtasks and confirm 0 wakes were sent to the replacement worker@demo or orphan sink
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(sentWakes.filter((w) => w.session === WORKER_SEAT || w.session === STUCK_SWEEP_ORPHAN_SINK)).toEqual([]);

    // Second consecutive tick: idempotent — refreshes the same human@kernel finding, never duplicates it
    const sweep2 = await runStuckSweep({
      queueRepo,
      loopYield: nodeLoopYield, credentialFiles: NO_CREDENTIAL_FILES,
      hostRegistryPath: () => "/nonexistent/hosts.yaml",
      clock: queueClock(new Date(Date.now() + 2 * 60 * 60_000 + 10 * 60_000)),
      unclaimedAgeMinutes: 5,
      resolveOrchestrator: () => null,
    });
    const selfFinding2 = sweep2.findings.find((f) => f.qitemId === selfItem.qitemId);
    expect(selfFinding2).toBeDefined();
    expect(selfFinding2?.findingQitemId).toBe(must(selfFinding).findingQitemId);
    expect(selfFinding2?.action).toBe("refreshed");
    const sinkFindings = queueRepo.list({
      destinationSession: STUCK_SWEEP_ORPHAN_SINK,
      state: ["pending", "in-progress", "blocked"],
    });
    expect(sinkFindings.map((r) => r.qitemId)).toEqual([must(selfFinding).findingQitemId]);
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(sentWakes.filter((w) => w.session === WORKER_SEAT || w.session === STUCK_SWEEP_ORPHAN_SINK)).toEqual([]);

    // Replacement seat must NOT be credited in rig parked or blocked on rig remove by the finding row!
    const postSweepParked = diagnoseRigParked(
      {
        getSeatState: (id: NodeId) => idleState(id),
        getStructuralActivity: () => null,
        listOpenObligations: (destination: string, limit: number) => {
          const listed = queueRepo.list({ destinationSession: destination, state: ["pending", "in-progress", "blocked"], limit });
          const targets = queueRepo.destinationTargetsByIds(listed.map((r) => r.qitemId));
          return {
            rows: listed.map((r) => ({
              qitemId: r.qitemId,
              state: r.state as "pending" | "in-progress" | "blocked",
              summary: r.summary ?? null,
              destinationTarget: targets.get(r.qitemId),
            })),
            limit,
          };
        },
        getParkWake: (id) => queueRepo.getParkWakeStatus(id),
      },
      [{ seatNodeId: newNodeId, sessionName: WORKER_SEAT }],
    );
    expect(postSweepParked.parked).toBe(false);
    expect(postSweepParked.seats[0]?.obligations.openCount).toBe(0);
    expect(queueRepo.itemReads.activeIdsForDestinations([WORKER_SEAT], [newNodeId])).toEqual([]);
  });

  it("classifyDestinationNodeViaDirectory classifies unrecorded, noLocalNode (absent vs replaced), and node (current, removed, replaced)", () => {
    const rig = rigRepo.createRig(RIG);
    const oldNodeId = createRunningSeat(rig.id, WORKER_LOGICAL, WORKER_SEAT);
    const dir = testOutboxPorts(db).seatDirectory;

    expect(classifyDestinationNodeViaDirectory(dir, WORKER_SEAT, targetNode.unrecorded("legacy"))).toBe("unrecorded");
    expect(classifyDestinationNodeViaDirectory(dir, WORKER_SEAT, targetNode.node(oldNodeId))).toBe("current");
    expect(classifyDestinationNodeViaDirectory(dir, WORKER_SEAT, targetNode.noLocalNode())).toBe("replaced");
    expect(classifyDestinationNodeViaDirectory(dir, "nobody@demo", targetNode.noLocalNode())).toBe("no_local_node");

    deleteNodeDirectly(oldNodeId);
    expect(classifyDestinationNodeViaDirectory(dir, WORKER_SEAT, targetNode.node(oldNodeId))).toBe("removed");

    createRunningSeat(rig.id, WORKER_LOGICAL, WORKER_SEAT);
    expect(classifyDestinationNodeViaDirectory(dir, WORKER_SEAT, targetNode.node(oldNodeId))).toBe("replaced");
  });
});
