import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// workspaces-43k2.25 (H): write ownership and identity pins for F134, F135, F136, F139, F144.
// Pins current behavior AND enforces each ownership/identity invariant:
//   - F134: SqliteRigTeardownStorage clears bindings through SqliteSeatWriter.clearBinding (never raw deleteSeatBindingRow).
//   - F135: PodRigInstantiator.updateNodeResolvedConfig clears effort_choice through SeatWriter.changeEffort (never rigRepo.setNodeEffortChoice).
//   - F136: QueueRepository exposes transitionLog read-only (no .append); queue-wake-ladder writes markers through QueueRepository.
//   - F139: SqliteSessionRecords.tenureLedgerAvailable checks schema without "" as NodeId.
//   - F144: GET /api/rigs/:rigId/nodes/:logicalId/preview resolves maybe-node-id seatRef before minting LogicalId.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SqliteRigTeardownStorage } from "../src/adapters/sqlite-rig-teardown.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { composeQueueRepository, sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { effortPrecedence } from "../src/domain/seat-effort.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { seatId } from "../src/domain/seat/seat.js";
import { specSourceTrustOf } from "../src/domain/recorded-spec-source-judge.js";
import type { GuardedRigSpecFsOps } from "../src/domain/agent-resolver.js";
import type { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { ComposedNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { nodeSpecSourceFiles } from "../src/adapters/node-guarded-file-reader.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { nodesRoutes } from "../src/routes/sessions.js";
import { PreviewRateLimiter } from "../src/domain/preview/preview-rate-limiter.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { setContextValue } from "./helpers/context.js";
import { podRigInstantiatorOverSqlite } from "./helpers/pod-instantiator.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { fixedHostEnvironment, testSharedDocsRigsRoot } from "./helpers/host-environment.js";
import { must } from "./helpers/must.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(HERE, "../src");

function readSrc(rel: string): string {
  return readFileSync(path.join(SRC_DIR, rel), "utf8");
}

describe("workspaces-43k2.25 F134 — SqliteRigTeardownStorage clears bindings through SeatWriter.clearBinding", () => {
  it("commitStoppedSeat stops the session row and clears the seat binding atomically", () => {
    const db = createFullTestDb();
    try {
      const rigRepo = composeRigRepository(db).repository;
      const rig = rigRepo.createRig("teardown-f134-a");
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.worker"), { runtime: "claude-code", cwd: "/tmp/w" });
      const sessions = new SqliteSessionRecords(db);
      const registry = new SessionRegistry(sessions);
      const writer = new SqliteSeatWriter(db, registry);
      const seat = seatId(rig.id, node.logicalId);
      const sess = registry.registerSession(node.id, mintSessionName("dev-worker@teardown-f134-a"));
      expect(writer.bindTo(seat, { tmuxSession: "dev-worker@teardown-f134-a", tmuxWindow: "0", tmuxPane: "%1" })).toEqual({ kind: "done" });
      expect(sessions.bindingOf(node.id)?.tmuxSession).toBe("dev-worker@teardown-f134-a");

      const storage = new SqliteRigTeardownStorage(db);
      const clearSpy = vi.spyOn(SqliteSeatWriter.prototype, "clearBinding");
      try {
        storage.commitStoppedSeat({ sessionId: sess.id, nodeId: node.id }, sessions);
        expect(clearSpy).toHaveBeenCalledWith(seat);
      } finally {
        clearSpy.mockRestore();
      }
      expect(sessions.bindingOf(node.id)).toBeNull();
      const row = db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(sess.id) as { status: string; intentionally_stopped: number };
      expect(row).toEqual({ status: "exited", intentionally_stopped: 1 });
    } finally {
      db.close();
    }
  });

  it("commitAlreadyStoppedSeatIfUnchanged clears binding via SeatWriter.clearBinding when unchanged and preserves binding when rebound", () => {
    const db = createFullTestDb();
    try {
      const rigRepo = composeRigRepository(db).repository;
      const rig = rigRepo.createRig("teardown-f134-b");
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.worker"), { runtime: "claude-code", cwd: "/tmp/w" });
      const sessions = new SqliteSessionRecords(db);
      const registry = new SessionRegistry(sessions);
      const writer = new SqliteSeatWriter(db, registry);
      const seat = seatId(rig.id, node.logicalId);
      const sess = registry.registerSession(node.id, mintSessionName("dev-worker@teardown-f134-b"));
      expect(writer.bindTo(seat, { tmuxSession: "dev-worker@teardown-f134-b", tmuxWindow: "0", tmuxPane: "%2" })).toEqual({ kind: "done" });
      sessions.transition(sess.id, "exited");
      const expectedBinding = sessions.bindingOf(node.id);

      const storage = new SqliteRigTeardownStorage(db);
      // Rebound mismatch: returns false and keeps the binding untouched
      expect(storage.commitAlreadyStoppedSeatIfUnchanged({
        rigId: rig.id,
        sessionId: sess.id,
        nodeId: node.id,
        expectedBinding: null,
      }, sessions)).toBe(false);
      expect(sessions.bindingOf(node.id)?.tmuxPane).toBe("%2");

      // Matching binding: commits stop + clears binding through SeatWriter.clearBinding
      const clearSpy = vi.spyOn(SqliteSeatWriter.prototype, "clearBinding");
      try {
        expect(storage.commitAlreadyStoppedSeatIfUnchanged({
          rigId: rig.id,
          sessionId: sess.id,
          nodeId: node.id,
          expectedBinding,
        }, sessions)).toBe(true);
        expect(clearSpy).toHaveBeenCalledWith(seat);
      } finally {
        clearSpy.mockRestore();
      }
      expect(sessions.bindingOf(node.id)).toBeNull();
    } finally {
      db.close();
    }
  });

  it("structural pin: adapters/sqlite-rig-teardown.ts does not import or call deleteSeatBindingRow directly", () => {
    const src = readSrc("adapters/sqlite-rig-teardown.ts");
    expect(src).not.toContain("deleteSeatBindingRow");
  });
});

describe("workspaces-43k2.25 F135 — PodRigInstantiator routes effort_choice clear through the SeatWriter", () => {
  it("when specRefreshChoice decides 'clear', the launch's seat config clears effort_choice through SeatWriter.recordSpecLaunchConfig and audits node.effort_changed", () => {
    const db = createFullTestDb();
    try {
      const composedRigRepo = composeRigRepository(db);
      const rigRepo = composedRigRepo.repository;
      const rig = rigRepo.createRig("effort-f135");
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.worker"), { runtime: "claude-code", effort: "medium", cwd: "/tmp/w" });
      composedRigRepo.connection.setNodeEffortChoice(node.id, "high");

      const sessions = new SqliteSessionRecords(db);
      const sessionRegistry = new SessionRegistry(sessions);
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const podRepo = new SqlitePodRepository(db);
      const inventory = inventoryOver(db);

      const instantiator = podRigInstantiatorOverSqlite(withSeatEffortReads({
        catalogPathJudgeIo: NODE_PATH_JUDGE_IO,
        env: process.env,
        host: fixedHostEnvironment(),
        catalogGitReads: NODE_CATALOG_GIT_READS,
        catalogTreeReads: NODE_CATALOG_TREE_READS,
        specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { io: NODE_PATH_JUDGE_IO }, testSharedDocsRigsRoot),
        db,
        inventory,
        composedRigRepo,
        podRepo,
        sessionRegistry,
        sessionRecords: sessions,
        eventBus,
        nodeLauncher: stubOf<ComposedNodeLauncher>({ sharesConnectionWith: (handle: unknown) => handle === db }),
        startupOrchestrator: stubOf<StartupOrchestrator>({}),
        fsOps: stubOf<GuardedRigSpecFsOps>({}),
        adapters: {},
        tmuxAdapter: stubOf<TmuxAdapter>({}),
      }));

      // workspaces-43k2.34: the clear now rides the launch's one seat-config command (SeatWriter.recordSpecLaunchConfig), with its event.
      const recordSpy = vi.spyOn(SqliteSeatWriter.prototype, "recordSpecLaunchConfig");
      const policySpy = vi.spyOn(effortPrecedence, "specRefreshChoice").mockReturnValue("clear");
      try {
        const record = Reflect.get(instantiator, "recordSpecLaunchConfig") as (
          seat: ReturnType<typeof seatId>,
          nodeId: typeof node.id,
          resolved: { restorePolicy: string; resolvedSpecName: string; resolvedSpecVersion: string; resolvedSpecHash: string; effort?: string | undefined },
          member: Record<string, never>,
        ) => { ok: boolean; warning?: string | null };
        const outcome = record.call(instantiator, seatId(rig.id, node.logicalId), node.id, {
          restorePolicy: "checkpoint_only",
          resolvedSpecName: "worker",
          resolvedSpecVersion: "1.0.0",
          resolvedSpecHash: "sha256:abc",
          effort: "low",
        }, {});
        expect(outcome).toEqual({ ok: true, warning: null });
        expect(recordSpy).toHaveBeenCalledTimes(1);
        expect(recordSpy.mock.calls[0]?.[0]).toEqual(seatId(rig.id, node.logicalId));
        expect(recordSpy.mock.calls[0]?.[1].clearSavedChoice).toMatchObject({ type: "node.effort_changed", from: "high", to: null });
      } finally {
        policySpy.mockRestore();
        recordSpy.mockRestore();
      }

      const refreshed = must(must(rigRepo.getRig(rig.id)).nodes.find((n) => n.id === node.id));
      expect(refreshed.effort).toBe("low");
      expect(refreshed.effortChoice ?? null).toBeNull();
      const events = db.prepare("SELECT payload FROM events WHERE type = 'node.effort_changed' AND node_id = ?").all(node.id) as { payload: string }[];
      expect(events).toHaveLength(1);
      expect(JSON.parse(must(events[0]).payload)).toMatchObject({ from: "high", to: null });
    } finally {
      db.close();
    }
  });

  it("structural pin: domain/rigspec-instantiator.ts never calls setNodeEffortChoice directly", () => {
    const src = readSrc("domain/rigspec-instantiator.ts");
    expect(src).not.toContain("setNodeEffortChoice");
  });
});

describe("workspaces-43k2.25 F136 — QueueRepository owns transitionLog writes (no public .append bypass)", () => {
  it("QueueRepository.recordWakeLadderMarker writes ladder markers and retains claim blocker for in-progress rows", async () => {
    const db = createFullTestDb();
    try {
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const repo = composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const item = await repo.create({
        sourceSession: "exec-cos@openrig",
        destinationSession: "verify-qa@openrig",
        body: "test F136",
      });
      repo.update({
        qitemId: item.qitemId,
        state: "in-progress",
        actorSession: "verify-qa@openrig",
      });
      // Simulate a retained claim blocker on the latest in-progress transition row.
      sqliteQueuePorts(db).transitions.append({
        qitemId: item.qitemId,
        state: "in-progress",
        actorSession: "verify-qa@openrig",
        closureTarget: "blocker-f136",
        transitionNote: "claim with gate",
      });

      repo.recordWakeLadderMarker({ qitemId: item.qitemId, state: "in-progress" }, "wake-ladder@system", "wake-ladder-attempt 1/3");

      const transitions = repo.transitionLog.listForQitem(item.qitemId);
      const marker = transitions.at(-1);
      expect(marker?.actorSession).toBe("wake-ladder@system");
      expect(marker?.transitionNote).toBe("wake-ladder-attempt 1/3");
      expect(marker?.closureTarget).toBe("blocker-f136");
    } finally {
      db.close();
    }
  });

  it("structural pin: QueueRepository exposes transitionLog read-only and domain/queue-wake-ladder.ts has zero .transitionLog.append calls", () => {
    const repoSrc = readSrc("domain/queue-repository.ts");
    const ladderSrc = readSrc("domain/queue-wake-ladder.ts");
    expect(repoSrc).toMatch(/readonly transitionLog:\s*Omit<QueueTransitions,\s*"append">/);
    expect(ladderSrc).not.toContain("transitionLog.append");
  });
});

describe("workspaces-43k2.25 F139 — SqliteSessionRecords.tenureLedgerAvailable checks schema without '' as NodeId", () => {
  it("returns true when occupant_tenures exists, false when dropped, and false when db is closed", () => {
    const db = createFullTestDb();
    const records = new SqliteSessionRecords(db);
    expect(records.tenureLedgerAvailable()).toBe(true);
    db.exec("DROP TABLE applied_launch_observation_invalidations; DROP TABLE applied_launch_observations; DROP TABLE occupant_tenures;");
    expect(records.tenureLedgerAvailable()).toBe(false);
    db.close();
    expect(records.tenureLedgerAvailable()).toBe(false);
  });

  it("structural pin: adapters/sqlite-session-records.ts contains no empty-string NodeId cast", () => {
    const src = readSrc("adapters/sqlite-session-records.ts");
    expect(src).not.toMatch(/""\s+as\s+NodeId|''\s+as\s+NodeId/);
  });
});

describe("workspaces-43k2.25 F144 — routes/sessions.ts preview resolves maybe-node-id before minting LogicalId", () => {
  function buildPreviewApp() {
    const calls: { sessionName: string; lines?: number | undefined }[] = [];
    const transport = {
      capture(sessionName: string, opts?: { lines?: number }) {
        calls.push({ sessionName, lines: opts?.lines });
        return Promise.resolve({ ok: true, sessionName, content: "preview ok", lines: opts?.lines ?? 50 });
      },
    };
    const rigRepo = {
      getRig: (id: string) =>
        id === "r-f144"
          ? {
              nodes: [
                {
                  logicalId: "dev.worker",
                  id: "01M9NODEULID00000000000001",
                  binding: { tmuxSession: "dev-worker@r-f144" },
                },
              ],
            }
          : null,
    };
    const app = new Hono();
    app.use("*", async (c, next) => {
      setContextValue(c, "rigRepo", rigRepo);
      setContextValue(c, "sessionTransport", transport);
      setContextValue(c, "previewRateLimiter", new PreviewRateLimiter(1000, nodeMonotonicClock));
      await next();
    });
    app.route("/api/rigs/:rigId/nodes", nodesRoutes);
    return { app, calls };
  }

  it("resolves preview by logicalId, by node.id ULID, and 404s unknown refs naming the raw seatRef", async () => {
    const { app } = buildPreviewApp();
    const byLogical = await app.request("/api/rigs/r-f144/nodes/dev.worker/preview?lines=25");
    expect(byLogical.status).toBe(200);
    expect(await byLogical.json()).toMatchObject({ sessionName: "dev-worker@r-f144", content: "preview ok", lines: 25 });

    const byNodeId = await app.request("/api/rigs/r-f144/nodes/01M9NODEULID00000000000001/preview?lines=30");
    expect(byNodeId.status).toBe(200);
    expect(await byNodeId.json()).toMatchObject({ sessionName: "dev-worker@r-f144", content: "preview ok", lines: 30 });

    const missing = await app.request("/api/rigs/r-f144/nodes/01M9MISSINGULID00000000000/preview");
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'Node "01M9MISSINGULID00000000000" not found in rig "r-f144".' });
  });

  it("structural pin: /:logicalId/preview handler does not mint LogicalId from the unverified seatRef parameter", () => {
    const src = readSrc("routes/sessions.ts");
    const start = src.indexOf('nodesRoutes.get("/:logicalId/preview"');
    const end = src.indexOf('nodesRoutes.delete("/:logicalId"', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const handler = src.slice(start, end);
    expect(handler).not.toContain("mintLogicalId(");
  });
});
