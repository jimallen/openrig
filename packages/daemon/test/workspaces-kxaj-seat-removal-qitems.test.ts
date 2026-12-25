import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
// workspaces-kxaj (ldf4 gaps A & D):
// - Gap A: rig remove and rig shrink must include composeSeatName(logicalId, rigName) in the
//   active-qitem check when a seat has no latest session (never launched / unbound), while
//   preserving #174/#141 ownership isolation for archived duplicates.
// - Gap D: --fallback / routeToFallback moving an in-progress qitem must return it to pending
//   with claimed_at, closure_required_at, and claimed_by_generation_uuid cleared and fallback
//   recorded in chain_of_record, so the fallback seat can claim it and stuck-sweep does not
//   blame it for the removed seat's stale claim.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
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
import type { NodeId } from "../src/domain/node-id.js";
import { runStuckSweep } from "../src/domain/queue/queue-stuck-sweep.js";
import type { RigLifecycleService } from "../src/domain/rig-lifecycle-service.js";
import type { RigRepository } from "../src/domain/rig-repository.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { probeSessionFromHasSession } from "./helpers/probe-from-has-session.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { SYSTEM_FALLBACK_ACTOR } from "../src/domain/queue/fallback-actor.js";
import { must } from "./helpers/must.js";

const RIG = "kxaj-rig";
const WORKER_LOGICAL = "dev.impl";
const WORKER_SEAT = `dev-impl@${RIG}`;
const FALLBACK_SEAT = `exec-cos@${RIG}`;

describe("workspaces-kxaj — seat removal active-qitem check (Gap A) and fallback claim reset (Gap D)", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let queueRepo: ComposedQueueRepository;
  let lifecycle: RigLifecycleService;
  let killSession: ReturnType<typeof vi.fn<TmuxAdapter["killSession"]>>;
  let generations: Map<string, string>;

  function createRunningSeat(rigId: ReturnType<RigRepository["createRig"]>["id"], logical: string, sessName: string, podId?: string): NodeId {
    const node = rigRepo.addNode(rigId, mintLogicalId(logical), { role: "engineer", runtime: "claude-code", ...(podId ? { podId } : {}) });
    const session = sessionRegistry.registerSession(node.id, mintSessionName(sessName));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: sessName });
    generations.set(sessName, `gen-${node.id}`);
    return node.id;
  }

  beforeEach(() => {
    db = createFullTestDb();
    generations = new Map();
    const composedRigRepo = composeRigRepository(db);
    rigRepo = composedRigRepo.repository;
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    queueRepo = composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock,
      validateRig: () => true,
      resolveOccupantGeneration: (sn) => generations.get(sn) ?? null,
    });
    killSession = vi.fn<TmuxAdapter["killSession"]>(() => Promise.resolve({ ok: true as const }));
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
        killSession,
        probeSession: probeSessionFromHasSession,
        hasSession: vi.fn((name: string) => Promise.resolve(name === FALLBACK_SEAT)),
      }),
    });
  });

  afterEach(() => db.close());

  describe("Gap A — unlaunched seats (latestSessionName === null) checked via composeSeatName", () => {
    it("rig remove refuses an unlaunched seat with pending qitems when --fallback is omitted", async () => {
      const rig = rigRepo.createRig(RIG);
      rigRepo.addNode(rig.id, mintLogicalId(WORKER_LOGICAL), { role: "engineer", runtime: "claude-code" });
      createRunningSeat(rig.id, "exec.cos", FALLBACK_SEAT);

      const pending = await queueRepo.create({
        sourceSession: FALLBACK_SEAT,
        destinationSession: WORKER_SEAT,
        body: "pending work for never-launched seat",
        nudge: false,
      });

      const result = await lifecycle.removeNode(rig.id, WORKER_LOGICAL);

      expect(result).toMatchObject({ ok: false, code: "active_qitems", activeQitemIds: [pending.qitemId] });
      expect(!result.ok && result.error).toContain(WORKER_SEAT);
      expect(must(rigRepo.getRig(rig.id)).nodes.some((n) => n.logicalId === mintLogicalId(WORKER_LOGICAL))).toBe(true);
      expect(queueRepo.getById(pending.qitemId)).toMatchObject({ destinationSession: WORKER_SEAT, state: "pending" });
    });

    it("rig remove with --fallback reroutes an unlaunched seat's pending qitems and removes the seat", async () => {
      const rig = rigRepo.createRig(RIG);
      rigRepo.addNode(rig.id, mintLogicalId(WORKER_LOGICAL), { role: "engineer", runtime: "claude-code" });
      createRunningSeat(rig.id, "exec.cos", FALLBACK_SEAT);

      const pending = await queueRepo.create({
        sourceSession: FALLBACK_SEAT,
        destinationSession: WORKER_SEAT,
        body: "pending work for never-launched seat",
        nudge: false,
      });

      const result = await lifecycle.removeNode(rig.id, WORKER_LOGICAL, { fallbackDestination: FALLBACK_SEAT });

      expect(result).toMatchObject({ ok: true, reroutedQitemIds: [pending.qitemId], fallbackDestination: FALLBACK_SEAT });
      expect(must(rigRepo.getRig(rig.id)).nodes.some((n) => n.logicalId === mintLogicalId(WORKER_LOGICAL))).toBe(false);
      expect(queueRepo.getById(pending.qitemId)).toMatchObject({
        destinationSession: FALLBACK_SEAT,
        state: "pending",
        chainOfRecord: [`fallback-from:${WORKER_SEAT}`],
      });
    });

    it("rig shrink refuses a pod containing an unlaunched seat with pending qitems when --fallback is omitted", async () => {
      const rig = rigRepo.createRig(RIG);
      const pod = new SqlitePodRepository(db).createPod(rig.id, "dev", "Dev");
      rigRepo.addNode(rig.id, mintLogicalId(WORKER_LOGICAL), { role: "engineer", runtime: "claude-code", podId: pod.id });
      createRunningSeat(rig.id, "exec.cos", FALLBACK_SEAT);

      const pending = await queueRepo.create({
        sourceSession: FALLBACK_SEAT,
        destinationSession: WORKER_SEAT,
        body: "pending work for unlaunched pod member",
        nudge: false,
      });

      const result = await lifecycle.shrinkPod(rig.id, pod.id);

      expect(result).toMatchObject({ ok: false, code: "active_qitems", activeQitemIds: [pending.qitemId] });
      expect(must(rigRepo.getRig(rig.id)).nodes.some((n) => n.logicalId === mintLogicalId(WORKER_LOGICAL))).toBe(true);
      expect(queueRepo.getById(pending.qitemId)).toMatchObject({ destinationSession: WORKER_SEAT, state: "pending" });
    });

    it("rig shrink with --fallback reroutes an unlaunched pod member's pending qitems and removes the pod", async () => {
      const rig = rigRepo.createRig(RIG);
      const pod = new SqlitePodRepository(db).createPod(rig.id, "dev", "Dev");
      rigRepo.addNode(rig.id, mintLogicalId(WORKER_LOGICAL), { role: "engineer", runtime: "claude-code", podId: pod.id });
      createRunningSeat(rig.id, "exec.cos", FALLBACK_SEAT);

      const pending = await queueRepo.create({
        sourceSession: FALLBACK_SEAT,
        destinationSession: WORKER_SEAT,
        body: "pending work for unlaunched pod member",
        nudge: false,
      });

      const result = await lifecycle.shrinkPod(rig.id, pod.id, { fallbackDestination: FALLBACK_SEAT });

      expect(result).toMatchObject({ ok: true, status: "ok", reroutedQitemIds: [pending.qitemId], fallbackDestination: FALLBACK_SEAT });
      expect(must(rigRepo.getRig(rig.id)).nodes.some((n) => n.logicalId === mintLogicalId(WORKER_LOGICAL))).toBe(false);
      expect(queueRepo.getById(pending.qitemId)).toMatchObject({
        destinationSession: FALLBACK_SEAT,
        state: "pending",
        chainOfRecord: [`fallback-from:${WORKER_SEAT}`],
      });
    });

    it("control (#174/#141): removing or shrinking an unlaunched archived duplicate does not block on or steal the live seat's qitems", async () => {
      const stale = rigRepo.createRig(RIG);
      const stalePod = new SqlitePodRepository(db).createPod(stale.id, "dev", "Dev");
      rigRepo.addNode(stale.id, mintLogicalId(WORKER_LOGICAL), { role: "engineer", runtime: "claude-code", podId: stalePod.id });
      rigRepo.archiveRig(stale.id);

      const live = rigRepo.createRig(RIG);
      createRunningSeat(live.id, WORKER_LOGICAL, WORKER_SEAT);

      const liveWork = await queueRepo.create({
        sourceSession: FALLBACK_SEAT,
        destinationSession: WORKER_SEAT,
        body: "live seat work",
        nudge: false,
      });

      const shrunk = await lifecycle.shrinkPod(stale.id, stalePod.id);
      expect(shrunk).toMatchObject({ ok: true, status: "ok", reroutedQitemIds: [] });
      expect(queueRepo.getById(liveWork.qitemId)).toMatchObject({ destinationSession: WORKER_SEAT, state: "pending" });
    });
  });

  describe("Gap D — --fallback resets an in-progress qitem to pending with claim cleared", () => {
    it("rig remove --fallback returns an in-progress qitem to pending, clears claim & generation, lets fallback claim it, and avoids stale-claim stuck-sweep blame", async () => {
      const rig = rigRepo.createRig(RIG);
      createRunningSeat(rig.id, WORKER_LOGICAL, WORKER_SEAT);
      const fallbackNodeId = createRunningSeat(rig.id, "exec.cos", FALLBACK_SEAT);

      const claimed = await queueRepo.create({
        sourceSession: FALLBACK_SEAT,
        destinationSession: WORKER_SEAT,
        body: "in-progress work on removed seat",
        tier: "fast",
        nudge: false,
      });
      queueRepo.claim({ qitemId: claimed.qitemId, destinationSession: WORKER_SEAT });
      const beforeRow = db.prepare(
        "SELECT state, claimed_at, closure_required_at, claimed_by_generation_uuid FROM queue_items WHERE qitem_id = ?",
      ).get(claimed.qitemId) as { state: string; claimed_at: string | null; closure_required_at: string | null; claimed_by_generation_uuid: string | null };
      expect(beforeRow.state).toBe("in-progress");
      expect(beforeRow.claimed_at).not.toBeNull();
      expect(beforeRow.closure_required_at).not.toBeNull();
      expect(beforeRow.claimed_by_generation_uuid).toMatch(/^gen-/);

      const removed = await lifecycle.removeNode(rig.id, WORKER_LOGICAL, { fallbackDestination: FALLBACK_SEAT });
      expect(removed).toMatchObject({ ok: true, reroutedQitemIds: [claimed.qitemId] });

      const afterRow = db.prepare(
        "SELECT destination_session, state, claimed_at, closure_required_at, claimed_by_generation_uuid, chain_of_record FROM queue_items WHERE qitem_id = ?",
      ).get(claimed.qitemId) as {
        destination_session: string;
        state: string;
        claimed_at: string | null;
        closure_required_at: string | null;
        claimed_by_generation_uuid: string | null;
        chain_of_record: string | null;
      };
      expect(afterRow).toEqual({
        destination_session: FALLBACK_SEAT,
        state: "pending",
        claimed_at: null,
        closure_required_at: null,
        claimed_by_generation_uuid: null,
        chain_of_record: JSON.stringify([`fallback-from:${WORKER_SEAT}`]),
      });
      expect(queueRepo.listTransitions(claimed.qitemId).at(-1)).toMatchObject({
        state: "pending",
        actorSession: "system:queue-fallback",
      });

      // Stuck sweep does NOT blame the fallback seat with overdue-claim or stalled-after-claim.
      const sweep = await runStuckSweep({
        queueRepo,
        loopYield: nodeLoopYield, credentialFiles: NO_CREDENTIAL_FILES,
        hostRegistryPath: () => "/nonexistent/hosts.yaml",
        clock: queueClock(new Date(Date.now() + 20 * 60_000)),
      });
      expect(sweep.findings.filter((f) => f.qitemId === claimed.qitemId && (f.kind === "overdue-claim" || f.kind === "stalled-after-claim"))).toEqual([]);

      // Fallback seat can now claim the moved qitem cleanly and gets its own generation stamp.
      const reclaimed = queueRepo.claim({ qitemId: claimed.qitemId, destinationSession: FALLBACK_SEAT });
      expect(reclaimed.state).toBe("in-progress");
      const reclaimedGen = db.prepare("SELECT claimed_by_generation_uuid FROM queue_items WHERE qitem_id = ?").get(claimed.qitemId) as { claimed_by_generation_uuid: string | null };
      expect(reclaimedGen.claimed_by_generation_uuid).toBe(`gen-${fallbackNodeId}`);
    });

    it("rig shrink --fallback returns an in-progress qitem to pending with claim cleared so fallback can claim it", async () => {
      const rig = rigRepo.createRig(RIG);
      const pod = new SqlitePodRepository(db).createPod(rig.id, "dev", "Dev");
      createRunningSeat(rig.id, WORKER_LOGICAL, WORKER_SEAT, pod.id);
      const fallbackNodeId = createRunningSeat(rig.id, "exec.cos", FALLBACK_SEAT);

      const claimed = await queueRepo.create({
        sourceSession: FALLBACK_SEAT,
        destinationSession: WORKER_SEAT,
        body: "in-progress work on shrunk pod member",
        tier: "fast",
        nudge: false,
      });
      queueRepo.claim({ qitemId: claimed.qitemId, destinationSession: WORKER_SEAT });

      const shrunk = await lifecycle.shrinkPod(rig.id, pod.id, { fallbackDestination: FALLBACK_SEAT });
      expect(shrunk).toMatchObject({ ok: true, status: "ok", reroutedQitemIds: [claimed.qitemId] });

      const afterRow = db.prepare(
        "SELECT destination_session, state, claimed_at, closure_required_at, claimed_by_generation_uuid, chain_of_record FROM queue_items WHERE qitem_id = ?",
      ).get(claimed.qitemId) as {
        destination_session: string;
        state: string;
        claimed_at: string | null;
        closure_required_at: string | null;
        claimed_by_generation_uuid: string | null;
        chain_of_record: string | null;
      };
      expect(afterRow).toEqual({
        destination_session: FALLBACK_SEAT,
        state: "pending",
        claimed_at: null,
        closure_required_at: null,
        claimed_by_generation_uuid: null,
        chain_of_record: JSON.stringify([`fallback-from:${WORKER_SEAT}`]),
      });

      const reclaimed = queueRepo.claim({ qitemId: claimed.qitemId, destinationSession: FALLBACK_SEAT });
      expect(reclaimed.state).toBe("in-progress");
      const reclaimedGen = db.prepare("SELECT claimed_by_generation_uuid FROM queue_items WHERE qitem_id = ?").get(claimed.qitemId) as { claimed_by_generation_uuid: string | null };
      expect(reclaimedGen.claimed_by_generation_uuid).toBe(`gen-${fallbackNodeId}`);
    });

    it("control: --fallback preserves state on pending and blocked qitems while recording chain_of_record", async () => {
      const rig = rigRepo.createRig(RIG);
      createRunningSeat(rig.id, WORKER_LOGICAL, WORKER_SEAT);
      createRunningSeat(rig.id, "exec.cos", FALLBACK_SEAT);

      const pending = await queueRepo.create({ sourceSession: FALLBACK_SEAT, destinationSession: WORKER_SEAT, body: "pending", nudge: false });
      const blocked = await queueRepo.create({ sourceSession: FALLBACK_SEAT, destinationSession: WORKER_SEAT, body: "blocked", nudge: false });
      queueRepo.update({ qitemId: blocked.qitemId, actorSession: WORKER_SEAT, state: "blocked", blockedOn: "external:ci" });

      const removed = await lifecycle.removeNode(rig.id, WORKER_LOGICAL, { fallbackDestination: FALLBACK_SEAT });
      expect(removed.ok).toBe(true);
      expect(queueRepo.getById(pending.qitemId)).toMatchObject({
        destinationSession: FALLBACK_SEAT,
        state: "pending",
        chainOfRecord: [`fallback-from:${WORKER_SEAT}`],
      });
      expect(queueRepo.getById(blocked.qitemId)).toMatchObject({
        destinationSession: FALLBACK_SEAT,
        state: "blocked",
        blockedOn: "external:ci",
        chainOfRecord: [`fallback-from:${WORKER_SEAT}`],
      });
    });

    it("routeToFallback clears in-progress claim on pre-063 schema without claimed_by_generation_uuid column", async () => {
      const pre063 = createDb();
      try {
        migrate(pre063, ALL_MIGRATIONS.filter((m) => m.name !== "063_occupant_generation_stamps.sql"));
        const bus = new EventBus(new SqliteRigEventLog(pre063));
        const repo = composeQueueRepository(pre063, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
        const item = await repo.create({ sourceSession: FALLBACK_SEAT, destinationSession: WORKER_SEAT, body: "pre-063 work", tier: "fast", nudge: false });
        repo.claim({ qitemId: item.qitemId, destinationSession: WORKER_SEAT });

        const moved = repo.routeToFallback(item.qitemId, FALLBACK_SEAT, "pre-063 fallback", SYSTEM_FALLBACK_ACTOR);
        expect(moved).toMatchObject({
          destinationSession: FALLBACK_SEAT,
          state: "pending",
          claimedAt: null,
          closureRequiredAt: null,
          chainOfRecord: [`fallback-from:${WORKER_SEAT}`],
        });
        expect(repo.claim({ qitemId: item.qitemId, destinationSession: FALLBACK_SEAT }).state).toBe("in-progress");
      } finally {
        pre063.close();
      }
    });
  });
});
