// workspaces-jjsga (P1 wide): Rig Lifecycle consistency RED/GREEN proofs for 94vtc findings
// F263, F264, F265, F272, and F273 using deterministic promise-barrier interleavings (no sleeps).
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import BetterSqlite3 from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { composeRigRepository, type ComposedRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SqliteRigDirectory } from "../src/adapters/sqlite-rig-directory.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteRigMaterializationStore } from "../src/adapters/sqlite-rig-materialization-store.js";
import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSeatDeliveryGuardStorage } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { NodeDeliveryLeaseScope } from "../src/adapters/node-delivery-lease-scope.js";
import { composeRigLifecycleService } from "../src/adapters/sqlite-lifecycle-b-composition.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SeatDeliveryGuard } from "../src/domain/seat-delivery-guard.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import {
  archiveRigRecord,
  broadcastOver,
  rigRecordTransitionsOver,
} from "../src/domain/rig-record-lifecycle.js";
import { createTestApp } from "./helpers/test-app.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { deriveSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise: Promise<T> = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

function makeGuard(db: BetterSqlite3.Database, rigRepo: RigRepository): SeatDeliveryGuard {
  const resolveNode = (id: ReturnType<typeof mintNodeId>) => {
    for (const rig of rigRepo.listRigs()) {
      const full = rigRepo.getRig(rig.id);
      const node = full?.nodes.find((n) => n.id === id);
      if (node && full) {
        return {
          nodeId: node.id,
          session: deriveSessionName(full.rig.name, node.logicalId),
          occupant: null,
          pane: null,
        };
      }
    }
    return null;
  };
  return new SeatDeliveryGuard(
    new SqliteSeatDeliveryGuardStorage(db),
    (target) => resolveNode(mintNodeId(target)),
    new NodeDeliveryLeaseScope(),
    systemClock,
    resolveNode,
  );
}

describe("workspaces-jjsga: Rig Lifecycle consistency invariants (F263, F264, F265, F272, F273)", () => {
  let db: BetterSqlite3.Database;
  let composedRig: ComposedRigRepository;
  let rigRepo: RigRepository;
  let rigRecords: SqliteRigRecords;
  let podRepo: SqlitePodRepository;
  let sessionRecords: SqliteSessionRecords;
  let sessionRegistry: SessionRegistry;
  let seatWriter: SqliteSeatWriter;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    composedRig = composeRigRepository(db);
    rigRepo = composedRig.repository;
    rigRecords = new SqliteRigRecords(db, composedRig);
    podRepo = new SqlitePodRepository(db);
    sessionRecords = new SqliteSessionRecords(db);
    sessionRegistry = new SessionRegistry(sessionRecords);
    seatWriter = new SqliteSeatWriter(db, sessionRegistry);
    eventBus = new EventBus(new SqliteRigEventLog(db));
    tmpDir = mkdtempSync(join(tmpdir(), "jjsga-lifecycle-"));
  });

  function makeLifecycleService(tmux: TmuxAdapter) {
    const queueRepo = composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const discoveryRepo = new SqliteDiscoveryRepository(db);
    return composeRigLifecycleService(composedRig, {
      db,
      rigRecords,
      rigDirectory: new SqliteRigDirectory(db),
      sessionRecords,
      discoveryRepo,
      queueRepo,
      eventBus,
      tmuxAdapter: tmux,
      host: fixedHostEnvironment(),
    });
  }

  afterEach(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function eventTypes(type?: string): string[] {
    const rows = type
      ? (db.prepare("SELECT type FROM events WHERE type = ? ORDER BY seq").all(type) as { type: string }[])
      : (db.prepare("SELECT type FROM events ORDER BY seq").all() as { type: string }[]);
    return rows.map((r) => r.type);
  }

  describe("F263: archived-rig invariant holds across concurrent archiveRigRecord, commitNodeLaunch, and materializeTopology", () => {
    it("F263a: archiveRigRecord serializes on rig-wide lifecycle lease while launchNodeById awaits tmux and refuses live_rig once launch commits", async () => {
      const rig = rigRepo.createRig("f263-rig");
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "stub", cwd: tmpDir });
      const guard = makeGuard(db, rigRepo);

      const enteredTmux = deferred();
      const releaseTmux = deferred();
      const tmux = stubOf<TmuxAdapter>({
        deliveryGuard: guard,
        createSession: vi.fn(async () => {
          enteredTmux.resolve();
          await releaseTmux.promise;
          return { ok: true as const };
        }),
        listPanes: vi.fn(() => Promise.resolve([{ id: "%1", index: 0, cwd: tmpDir, width: 80, height: 24, active: true }])),
        killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
      });

      const launchGenerations = testLaunchGenerations(db);
      const launcher = composeNodeLauncher(composedRig, {
        db,
        sessionRegistry,
        sessionRecords,
        seatWriter,
        eventBus,
        tmuxAdapter: tmux,
        host: fixedHostEnvironment(),
        cwdFs: nodeCwdFs,
        launchGenerations,
        clock: systemClock,
        credentialFiles: NO_CREDENTIAL_FILES,
      });

      const launchPromise = launcher.launchNodeById(rig.id, node.id);
      try {
        await Promise.race([
          enteredTmux.promise,
          launchPromise.then((res) => { throw new Error(`launch exited before createSession: ${JSON.stringify(res)}`); }),
        ]);

        let archiveSettled = false;
        const archivePromise = archiveRigRecord(
          {
            rigs: {
              find: (id) => {
                const found = rigRepo.getRig(id);
                return found ? { name: found.rig.name, nodeIds: found.nodes.map((n) => n.id) } : null;
              },
            },
            states: {
              seats: (id) => {
                const sessions = sessionRecords.sessionsOfRig(id);
                return [{ lifecycleState: sessions.some((s) => s.status === "running") ? "running" : "detached" }];
              },
            },
            transitions: rigRecordTransitionsOver(rigRecords),
            broadcast: broadcastOver(eventBus),
            lifecycleGuard: guard,
          },
          rig.id,
          { force: false },
        ).then((outcome) => {
          archiveSettled = true;
          return outcome;
        });

        await flushMicrotasks();
        // INV-RIG-LIFECYCLE-LEASE: archive MUST wait for the in-flight launch lease to finish.
        expect(archiveSettled).toBe(false);
        expect(rigRepo.findRigById(rig.id)?.archived).toBe(false);

        releaseTmux.resolve();
        const [launchOutcome, archiveOutcome] = await Promise.all([launchPromise, archivePromise]);
        expect(launchOutcome.ok).toBe(true);
        expect(archiveOutcome).toEqual({ kind: "live_rig", rigName: "f263-rig", lifecycleState: "running" });
        expect(rigRepo.findRigById(rig.id)?.archived).toBe(false);
      } finally {
        releaseTmux.resolve();
        await launchPromise.catch(() => undefined);
      }
    });

    it("F263b: SqliteNodeLauncherStorage.commitNodeLaunch re-checks rigs.archived_at inside its transaction and NodeLauncher cleans up tmux", async () => {
      const rig = rigRepo.createRig("f263-commit-rig");
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "stub", cwd: tmpDir });

      const enteredTmux = deferred();
      const releaseTmux = deferred();
      const killSession = vi.fn(() => Promise.resolve({ ok: true as const }));
      const tmux = stubOf<TmuxAdapter>({
        createSession: vi.fn(async () => {
          enteredTmux.resolve();
          await releaseTmux.promise;
          return { ok: true as const };
        }),
        listPanes: vi.fn(() => Promise.resolve([{ id: "%1", index: 0, cwd: tmpDir, width: 80, height: 24, active: true }])),
        killSession,
      });

      const launchGenerations = testLaunchGenerations(db);
      const launcher = composeNodeLauncher(composedRig, {
        db,
        sessionRegistry,
        sessionRecords,
        seatWriter,
        eventBus,
        tmuxAdapter: tmux,
        host: fixedHostEnvironment(),
        cwdFs: nodeCwdFs,
        launchGenerations,
        clock: systemClock,
        credentialFiles: NO_CREDENTIAL_FILES,
      });

      const launchPromise = launcher.launchNodeById(rig.id, node.id);
      try {
        await Promise.race([
          enteredTmux.promise,
          launchPromise.then((res) => { throw new Error(`launch exited before createSession: ${JSON.stringify(res)}`); }),
        ]);

        // Simulate an archive committing before commitNodeLaunch executes (e.g. without deliveryGuard).
        rigRecords.archiveRig(rig.id);
        releaseTmux.resolve();

        const outcome = await launchPromise;
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) expect(outcome.code).toBe("rig_archived");
        expect(killSession).toHaveBeenCalledTimes(1);
        expect(sessionRecords.sessionsOfRig(rig.id)).toEqual([]);
        expect(sessionRecords.bindingOf(node.id)).toBeNull();
        expect(eventTypes("node.launched")).toEqual([]);
      } finally {
        releaseTmux.resolve();
        await launchPromise.catch(() => undefined);
      }
    });

    it("F263c: SqliteRigMaterializationStore.materializeTopology re-checks archived_at inside its transaction and refuses without creating pods or nodes", () => {
      const store = new SqliteRigMaterializationStore(
        db,
        composedRig,
        rigRecords,
        podRepo,
        eventBus,
      );
      const rig = rigRepo.createRig("f263-mat-rig");
      rigRecords.archiveRig(rig.id);

      const outcome = store.materializeTopology({
        name: "f263-mat-rig",
        version: "0.2",
        targetRigId: rig.id,
        pods: [
          {
            id: "dev",
            label: "Dev",
            members: [
              {
                logicalId: mintLogicalId("dev.impl"),
                options: { ok: true, value: { runtime: "stub", cwd: tmpDir } },
                attachment: { ok: true, value: undefined },
              },
            ],
            edges: [],
          },
        ],
        edges: [],
      });

      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.conflict.kind).toBe("rig_archived");
      expect(podRepo.getPodsForRig(rig.id)).toEqual([]);
      expect(rigRepo.getRig(rig.id)?.nodes).toEqual([]);
      expect(eventTypes("node.added")).toEqual([]);
      expect(eventTypes("pod.created")).toEqual([]);
    });
  });

  describe("F264: RigLifecycleService.releaseRig acquires rig-wide lifecycle lease and re-checks contains_launched_nodes after awaits", () => {
    it("F264a: releaseRig holds a rig-wide lifecycle lease across all nodes (including non-claimed seats) during unclaim awaits", async () => {
      const rig = rigRepo.createRig("f264-lease-rig");
      const claimedNode = rigRepo.addNode(rig.id, mintLogicalId("dev.claimed"), { runtime: "stub", cwd: tmpDir });
      const idleNode = rigRepo.addNode(rig.id, mintLogicalId("dev.idle"), { runtime: "stub", cwd: tmpDir });
      const claimedSess = sessionRegistry.registerClaimedSession(claimedNode.id, "claimed-sess");
      db.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run(claimedSess.id);
      seedSeatBinding(sessionRegistry, claimedNode.id, { tmuxSession: "claimed-sess" });

      const guard = makeGuard(db, rigRepo);
      const enteredClear = deferred();
      const releaseClear = deferred();
      const tmux = stubOf<TmuxAdapter>({
        deliveryGuard: guard,
        clearSeatIdentity: vi.fn(async () => {
          enteredClear.resolve();
          await releaseClear.promise;
        }),
      });

      const service = makeLifecycleService(tmux);

      const releasePromise = service.releaseRig(rig.id, { delete: true });
      try {
        await Promise.race([
          enteredClear.promise,
          releasePromise.then((res) => { throw new Error(`releaseRig exited before clearSeatIdentity: ${JSON.stringify(res)}`); }),
        ]);

        // INV-RIG-LIFECYCLE-LEASE: while releaseRig is awaiting tmux clear on claimedNode,
        // idleNode MUST ALSO be under the rig-wide lifecycle lease.
        let idleLeaseAcquired = false;
        const contender = guard.lifecycle([idleNode.id], () => {
          idleLeaseAcquired = true;
          return Promise.resolve();
        });
        await flushMicrotasks();
        expect(idleLeaseAcquired).toBe(false);

        releaseClear.resolve();
        const releaseOutcome = await releasePromise;
        expect(releaseOutcome.ok).toBe(true);
        if (releaseOutcome.ok) expect(releaseOutcome.deleted).toBe(true);
        // Contender wakes only after releaseRig's rig-wide lease finishes deleting the rig.
        await expect(contender).rejects.toThrow(/Cannot establish managed input target/);
        expect(idleLeaseAcquired).toBe(false);
      } finally {
        releaseClear.resolve();
        await releasePromise.catch(() => undefined);
      }
    });

    it("F264b: releaseRig re-checks contains_launched_nodes after unclaim awaits before deleting the rig", async () => {
      const rig = rigRepo.createRig("f264-recheck-rig");
      const claimedNode = rigRepo.addNode(rig.id, mintLogicalId("dev.claimed"), { runtime: "stub", cwd: tmpDir });
      const otherNode = rigRepo.addNode(rig.id, mintLogicalId("dev.other"), { runtime: "stub", cwd: tmpDir });
      const claimedSess = sessionRegistry.registerClaimedSession(claimedNode.id, "claimed-sess-2");
      db.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run(claimedSess.id);
      seedSeatBinding(sessionRegistry, claimedNode.id, { tmuxSession: "claimed-sess-2" });

      const enteredClear = deferred();
      const releaseClear = deferred();
      const tmux = stubOf<TmuxAdapter>({
        clearSeatIdentity: vi.fn(async () => {
          enteredClear.resolve();
          await releaseClear.promise;
        }),
      });

      const service = makeLifecycleService(tmux);

      const releasePromise = service.releaseRig(rig.id, { delete: true });
      try {
        await Promise.race([
          enteredClear.promise,
          releasePromise.then((res) => { throw new Error(`releaseRig exited before clearSeatIdentity: ${JSON.stringify(res)}`); }),
        ]);

        // A launched session appears on otherNode while releaseRig awaits clearSeatIdentity.
        const launchedSess = sessionRegistry.registerSession(otherNode.id, mintSessionName("dev-other@f264-recheck-rig"));
        db.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run(launchedSess.id);
        releaseClear.resolve();

        const outcome = await releasePromise;
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) expect(outcome.code).toBe("contains_launched_nodes");
        expect(rigRepo.getRig(rig.id)).not.toBeNull();
        expect(eventTypes("rig.deleted")).toEqual([]);
      } finally {
        releaseClear.resolve();
        await releasePromise.catch(() => undefined);
      }
    });
  });

  describe("F265: DELETE /api/rigs/:id re-reads nodes and rig existence after guard.lifecycle wait", () => {
    it("F265a: DELETE waits for a seat added while waiting on guard.lifecycle before deleting the rig", async () => {
      const rig = rigRepo.createRig("f265-add-rig");
      const nodeA = rigRepo.addNode(rig.id, mintLogicalId("dev.a"), { runtime: "stub", cwd: tmpDir });
      const guard = makeGuard(db, rigRepo);
      const tmux = stubOf<TmuxAdapter>({ deliveryGuard: guard });
      const { app } = createTestApp(db, { tmux });

      const enteredA = deferred();
      const releaseA = deferred();
      const holdA = guard.lifecycle([nodeA.id], async () => {
        enteredA.resolve();
        await releaseA.promise;
      });
      await enteredA.promise;

      let deleteSettled = false;
      const deleteReq = Promise.resolve(app.request(`/api/rigs/${rig.id}`, { method: "DELETE" })).then((res) => {
        deleteSettled = true;
        return res;
      });
      await flushMicrotasks();
      expect(deleteSettled).toBe(false);

      // While DELETE waits on nodeA, nodeB is added and immediately holds its own lifecycle lease.
      const nodeB = rigRepo.addNode(rig.id, mintLogicalId("dev.b"), { runtime: "stub", cwd: tmpDir });
      const enteredB = deferred();
      const releaseB = deferred();
      const holdB = guard.lifecycle([nodeB.id], async () => {
        enteredB.resolve();
        await releaseB.promise;
      });
      await enteredB.promise;

      // Release nodeA: DELETE MUST re-read nodes, see nodeB, and wait for holdB!
      releaseA.resolve();
      await holdA;
      await flushMicrotasks();
      expect(deleteSettled).toBe(false);
      expect(rigRepo.getRig(rig.id)).not.toBeNull();

      releaseB.resolve();
      await holdB;
      const res = await deleteReq;
      expect(res.status).toBe(204);
      expect(rigRepo.getRig(rig.id)).toBeNull();
      expect(eventTypes("rig.deleted")).toHaveLength(1);
    });

    it("F265b: two concurrent DELETE /api/rigs/:id requests serialize and emit exactly one rig.deleted event", async () => {
      const rig = rigRepo.createRig("f265-double-rig");
      const nodeA = rigRepo.addNode(rig.id, mintLogicalId("dev.a"), { runtime: "stub", cwd: tmpDir });
      const guard = makeGuard(db, rigRepo);
      const tmux = stubOf<TmuxAdapter>({ deliveryGuard: guard });
      const { app } = createTestApp(db, { tmux });

      const enteredA = deferred();
      const releaseA = deferred();
      const holdA = guard.lifecycle([nodeA.id], async () => {
        enteredA.resolve();
        await releaseA.promise;
      });
      await enteredA.promise;

      const req1 = app.request(`/api/rigs/${rig.id}`, { method: "DELETE" });
      const req2 = app.request(`/api/rigs/${rig.id}`, { method: "DELETE" });
      await flushMicrotasks();

      releaseA.resolve();
      await holdA;
      const [res1, res2] = await Promise.all([req1, req2]);
      expect(res1.status).toBe(204);
      expect(res2.status).toBe(204);
      expect(eventTypes("rig.deleted")).toHaveLength(1);
    });
  });

  describe("F272: SqliteRigRecords emits delete events only when changes > 0", () => {
    it("deleteRig on an absent or already-deleted rig emits zero rig.deleted events", () => {
      const rig = rigRepo.createRig("f272-rig");
      rigRecords.deleteRig(rig.id);
      expect(eventTypes("rig.deleted")).toHaveLength(1);

      rigRecords.deleteRig(rig.id);
      rigRecords.deleteRig(mintRigId("absent-rig"));
      expect(eventTypes("rig.deleted")).toHaveLength(1);
    });

    it("removeNode on an absent or already-removed node emits zero events", () => {
      const rig = rigRepo.createRig("f272-node-rig");
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "stub", cwd: tmpDir });
      const first = rigRecords.removeNode(rig.id, node.id, ["dev-impl@f272-node-rig"]);
      expect(first.length).toBeGreaterThan(0);
      const countAfterFirst = eventTypes().length;

      const second = rigRecords.removeNode(rig.id, node.id, ["dev-impl@f272-node-rig"]);
      expect(second).toEqual([]);
      expect(eventTypes()).toHaveLength(countAfterFirst);
    });

    it("deletePod on an absent or already-deleted pod emits zero pod.deleted events", () => {
      const rig = rigRepo.createRig("f272-pod-rig");
      const pod = podRepo.createPod(rig.id, "dev", "Dev");
      rigRecords.deletePod(rig.id, pod.id);
      expect(eventTypes("pod.deleted")).toHaveLength(1);

      rigRecords.deletePod(rig.id, pod.id);
      rigRecords.deletePod(rig.id, "absent-pod");
      expect(eventTypes("pod.deleted")).toHaveLength(1);
    });
  });

  describe("F273: RigLifecycleService.removeNode emits session.detached only for live sessions", () => {
    it.each(["exited", "detached", "superseded"] as const)(
      "does not emit session.detached when removing a launched seat whose latest session is already %s",
      async (status) => {
        const rig = rigRepo.createRig(`f273-${status}-rig`);
        const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "stub", cwd: tmpDir });
        const sess = sessionRegistry.registerSession(node.id, mintSessionName(`dev-impl@f273-${status}-rig`));
        db.prepare("UPDATE sessions SET status = ? WHERE id = ?").run(status, sess.id);

        const tmux = stubOf<TmuxAdapter>({
          killSession: vi.fn(() => Promise.resolve({ ok: false as const, code: "session_not_found" as const, message: "not found" })),
        });
      const service = makeLifecycleService(tmux);

      const result = await service.removeNode(rig.id, node.logicalId);
        expect(result.ok).toBe(true);
        if (result.ok) expect(result.sessionsKilled).toBe(0);
        expect(eventTypes("session.detached")).toEqual([]);
        expect(eventTypes("node.removed")).toHaveLength(1);
      },
    );

    it("still emits session.detached when removing a launched seat whose latest session is running", async () => {
      const rig = rigRepo.createRig("f273-live-rig");
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "stub", cwd: tmpDir });
      const sess = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@f273-live-rig"));
      db.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run(sess.id);

      const tmux = stubOf<TmuxAdapter>({
        killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
      });
      const service = makeLifecycleService(tmux);

      const result = await service.removeNode(rig.id, node.logicalId);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.sessionsKilled).toBe(1);
      expect(eventTypes("session.detached")).toHaveLength(1);
      expect(eventTypes("node.removed")).toHaveLength(1);
    });
  });
});
