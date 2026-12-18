// workspaces-kf3p5: Seat Aggregate invariants (94vtc F260, F261).
// Deterministic behavioral tests (zero sleeps) proving:
//   - F260 (SEAT-INV-ROW-OWNERSHIP): SeatWriter audited commands verify seat-row ownership via
//     planSessionRowWrite / planSessionRowsWrite and check StatusTransitionResult.ok before mutating
//     bindings, nodes, or appending events (rolling back completely on refusal).
//   - F261 (SEAT-INV-1 on restore): SeatWriter.restoreSessionRow and SessionRegistry.restoreStatus
//     refuse restoring a closed/superseded row to a live status while another live session exists
//     on the seat; RestoreOrchestrator.rollbackToZeroSession / restoreNodeState fail loudly when
//     supersedeCurrent or restoreSessionRow fails instead of leaving 2 live rows.
import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRestoreOrchestrator } from "../src/adapters/sqlite-restore-composition.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { planRestoreDuplicateAfterFailedKill, planRestoreSessionRow, planSessionRowsWrite, seatId, seatViolations } from "../src/domain/seat/seat.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName, deriveSessionName } from "../src/domain/session-name.js";
import { parseInstant } from "../src/domain/time-values.js";
import type { RigEvent } from "../src/domain/rig-event-types.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { ClaudeSeatResume, CodexSeatResume } from "../src/domain/seat-resume-ports.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { must } from "./helpers/must.js";

const opened: Database.Database[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const db of opened.splice(0)) {
    if (db.open) db.close();
  }
});

function createTwoSeatFixture() {
  const db = createFullTestDb();
  opened.push(db);
  const composedRigRepo = composeRigRepository(db);
  const rigRepo = composedRigRepo.repository;
  const rig = rigRepo.createRig("kf3p5-rig");
  const nodeA = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex", cwd: "/seat-a" });
  const nodeB = rigRepo.addNode(rig.id, mintLogicalId("dev.qa"), { runtime: "codex", cwd: "/seat-b" });
  const sessionRecords = new SqliteSessionRecords(db);
  const registry = new SessionRegistry(sessionRecords);
  const reader = new SqliteSeatReader(db);
  const writer = new SqliteSeatWriter(db, registry);

  const sA = registry.registerSession(nodeA.id, mintSessionName("dev-impl@kf3p5-rig"));
  db.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run(sA.id);
  db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('b-a', ?, 'tmux', 'dev-impl@kf3p5-rig', '%1')").run(nodeA.id);

  const sB = registry.registerSession(nodeB.id, mintSessionName("dev-qa@kf3p5-rig"));
  db.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run(sB.id);
  db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('b-b', ?, 'tmux', 'dev-qa@kf3p5-rig', '%2')").run(nodeB.id);

  const seatA = seatId(rig.id, nodeA.logicalId);
  const seatB = seatId(rig.id, nodeB.logicalId);
  const events = () => db.prepare("SELECT type, payload FROM events ORDER BY seq").all() as { type: string; payload: string }[];
  const sessionRow = (id: string) => db.prepare("SELECT status, startup_status, intentionally_stopped FROM sessions WHERE id = ?").get(id) as { status: string; startup_status: string; intentionally_stopped: number };
  const nodeRow = (id: string) => db.prepare("SELECT occupant_lifecycle, continuity_outcome FROM nodes WHERE id = ?").get(id) as { occupant_lifecycle: string | null; continuity_outcome: string | null };
  const bindingCount = (id: string) => (db.prepare("SELECT COUNT(*) AS n FROM bindings WHERE node_id = ?").get(id) as { n: number }).n;

  return {
    db, composedRigRepo, rigRepo, rig, nodeA, nodeB, sA, sB,
    seatA, seatB, sessionRecords, registry, reader, writer,
    events, sessionRow, nodeRow, bindingCount,
  };
}

describe("workspaces-kf3p5: Seat Aggregate invariants (F260, F261)", () => {
  describe("F260: SeatWriter audited commands enforce seat-row ownership and transition refusal rollback", () => {
    it("F260a: recordManagedStop rejects a foreign sessionId without mutating either seat, bindings, or events", () => {
      const f = createTwoSeatFixture();
      const ev: RigEvent = {
        type: "session.stopped",
        rigId: f.rig.id,
        nodeId: f.nodeA.id,
        sessionName: "dev-qa@kf3p5-rig",
        reason: "foreign-stop",
        operator: null,
      };
      expect(() => f.writer.recordManagedStop(f.seatA, f.sB.id, true, ev)).toThrow(/not a session of seat dev\.impl/);
      expect(f.sessionRow(f.sB.id)).toMatchObject({ status: "running", intentionally_stopped: 0 });
      expect(f.sessionRow(f.sA.id)).toMatchObject({ status: "running", intentionally_stopped: 0 });
      expect(f.bindingCount(f.nodeA.id)).toBe(1);
      expect(f.bindingCount(f.nodeB.id)).toBe(1);
      expect(f.events()).toEqual([]);
      expect(seatViolations(must(f.reader.seat(f.seatA)))).toEqual([]);
      expect(seatViolations(must(f.reader.seat(f.seatB)))).toEqual([]);
    });

    it("F260a-refused: recordManagedStop rolls back binding delete and event when transition is refused", () => {
      const f = createTwoSeatFixture();
      vi.spyOn(f.sessionRecords, "markIntentionallyStopped").mockReturnValue({ ok: false, reason: "injected stop refusal" });
      const ev: RigEvent = {
        type: "session.stopped",
        rigId: f.rig.id,
        nodeId: f.nodeA.id,
        sessionName: "dev-impl@kf3p5-rig",
        reason: "refused-stop",
        operator: null,
      };
      expect(() => f.writer.recordManagedStop(f.seatA, f.sA.id, true, ev)).toThrow(/injected stop refusal/);
      expect(f.sessionRow(f.sA.id)).toMatchObject({ status: "running", intentionally_stopped: 0 });
      expect(f.bindingCount(f.nodeA.id)).toBe(1);
      expect(f.events()).toEqual([]);
    });

    it("F260b: recordOlderSessionEnds rejects a foreign sessionId and rolls back earlier owned rows + events", () => {
      const f = createTwoSeatFixture();
      const evA: RigEvent = {
        type: "session.stopped",
        rigId: f.rig.id,
        nodeId: f.nodeA.id,
        sessionName: "dev-impl@kf3p5-rig",
        reason: "older-a",
        operator: null,
      };
      const evB: RigEvent = {
        type: "session.stopped",
        rigId: f.rig.id,
        nodeId: f.nodeA.id,
        sessionName: "dev-qa@kf3p5-rig",
        reason: "older-b",
        operator: null,
      };
      expect(() => f.writer.recordOlderSessionEnds(f.seatA, [
        { sessionId: f.sA.id, outcome: "stopped", event: evA },
        { sessionId: f.sB.id, outcome: "stopped", event: evB },
      ], null)).toThrow(/not a session of seat dev\.impl/);
      expect(f.sessionRow(f.sA.id)).toMatchObject({ status: "running", intentionally_stopped: 0 });
      expect(f.sessionRow(f.sB.id)).toMatchObject({ status: "running", intentionally_stopped: 0 });
      expect(f.events()).toEqual([]);
    });

    it("F260b-refused: recordOlderSessionEnds rolls back all rows and events when a transition is refused", () => {
      const f = createTwoSeatFixture();
      const sA2 = f.registry.registerSession(f.nodeA.id, mintSessionName("dev-impl2@kf3p5-rig"));
      f.db.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run(sA2.id);
      // Row 1 (markIntentionallyStopped) writes first; row 2 (transition to exited) refuses -> row 1 + ev1 must roll back.
      const realTransition = f.sessionRecords.transition.bind(f.sessionRecords);
      vi.spyOn(f.sessionRecords, "transition").mockImplementation((id, to, opts) => {
        if (id === sA2.id) return { ok: false, reason: "injected older-end refusal" };
        return realTransition(id, to, opts);
      });
      const ev1: RigEvent = {
        type: "session.stopped",
        rigId: f.rig.id,
        nodeId: f.nodeA.id,
        sessionName: "dev-impl@kf3p5-rig",
        reason: "older-1",
        operator: null,
      };
      const cleaned: RigEvent = {
        type: "session.cleaned",
        rigId: f.rig.id,
        nodeId: f.nodeA.id,
        sessionName: "dev-impl@kf3p5-rig",
        reason: "cleaned",
        operator: null,
        actions: { sessionsExited: ["dev-impl2@kf3p5-rig"], bindingCleared: false },
      };
      expect(() => f.writer.recordOlderSessionEnds(f.seatA, [
        { sessionId: f.sA.id, outcome: "stopped", event: ev1 },
        { sessionId: sA2.id, outcome: "stale" },
      ], cleaned)).toThrow(/injected older-end refusal/);
      expect(f.sessionRow(f.sA.id)).toMatchObject({ status: "running", intentionally_stopped: 0 });
      expect(f.sessionRow(sA2.id).status).toBe("running");
      expect(f.events()).toEqual([]);
    });

    it("F260c: cleanStaleOccupants rejects a foreign sessionId and rolls back owned row, binding, and event", () => {
      const f = createTwoSeatFixture();
      const cleaned: RigEvent = {
        type: "session.cleaned",
        rigId: f.rig.id,
        nodeId: f.nodeA.id,
        sessionName: "dev-impl@kf3p5-rig",
        reason: "clean",
        operator: null,
        actions: { sessionsExited: ["dev-impl@kf3p5-rig", "dev-qa@kf3p5-rig"], bindingCleared: true },
      };
      expect(() => f.writer.cleanStaleOccupants(f.seatA, [f.sA.id, f.sB.id], cleaned)).toThrow(/not a session of seat dev\.impl/);
      expect(f.sessionRow(f.sA.id).status).toBe("running");
      expect(f.sessionRow(f.sB.id).status).toBe("running");
      expect(f.bindingCount(f.nodeA.id)).toBe(1);
      expect(f.events()).toEqual([]);
    });

    it("F260c-refused: cleanStaleOccupants rolls back binding delete and event when transition is refused", () => {
      const f = createTwoSeatFixture();
      vi.spyOn(f.sessionRecords, "transition").mockReturnValue({ ok: false, reason: "injected clean refusal" });
      const cleaned: RigEvent = {
        type: "session.cleaned",
        rigId: f.rig.id,
        nodeId: f.nodeA.id,
        sessionName: "dev-impl@kf3p5-rig",
        reason: "clean",
        operator: null,
        actions: { sessionsExited: ["dev-impl@kf3p5-rig"], bindingCleared: true },
      };
      expect(() => f.writer.cleanStaleOccupants(f.seatA, [f.sA.id], cleaned)).toThrow(/injected clean refusal/);
      expect(f.bindingCount(f.nodeA.id)).toBe(1);
      expect(f.events()).toEqual([]);
    });

    it("F260d: recordFailedFreshLaunch rejects foreign sessionId and refused startup transition with full rollback", () => {
      const f = createTwoSeatFixture();
      const failEv: RigEvent = {
        type: "seat.fresh_launch_failed",
        rigId: f.rig.id,
        nodeId: f.nodeA.id,
        logicalId: f.nodeA.logicalId,
        sessionName: "dev-impl@kf3p5-rig",
        sessionId: f.sB.id,
        supersededSessionIds: [],
        retiringGeneration: null,
        newGeneration: null,
        model: null,
        effort: null,
        startupPolicyHash: "h",
        reason: "fail",
        operator: null,
        errors: ["err"],
      };
      const beforeNodeA = f.nodeRow(f.nodeA.id);
      expect(() => f.writer.recordFailedFreshLaunch(f.seatA, f.sB.id, "stopped", failEv)).toThrow(/not a session of seat dev\.impl/);
      expect(f.sessionRow(f.sB.id).status).toBe("running");
      expect(f.bindingCount(f.nodeA.id)).toBe(1);
      expect(f.nodeRow(f.nodeA.id)).toEqual(beforeNodeA);
      expect(f.events()).toEqual([]);

      // Owned session with refused startup transition rolls back node update + event
      vi.spyOn(f.sessionRecords, "transitionStartup").mockReturnValue({ ok: false, reason: "injected startup refusal" });
      expect(() => f.writer.recordFailedFreshLaunch(f.seatA, f.sA.id, "attention", { ...failEv, sessionId: f.sA.id })).toThrow(/injected startup refusal/);
      expect(f.nodeRow(f.nodeA.id)).toEqual(beforeNodeA);
      expect(f.events()).toEqual([]);
    });

    it("F260e: recordFreshLaunch rejects a foreign sessionId without mutating nodes or appending events", () => {
      const f = createTwoSeatFixture();
      const beforeNodeA = f.nodeRow(f.nodeA.id);
      expect(() => f.writer.recordFreshLaunch(f.seatA, {
        sessionId: f.sB.id,
        previousOccupant: null,
        launchedAt: parseInstant("2026-12-18T11:00:00.000Z"),
        event: {
          type: "seat.fresh_launched",
          rigId: f.rig.id,
          nodeId: f.nodeA.id,
          logicalId: f.nodeA.logicalId,
          sessionName: "dev-impl@kf3p5-rig",
          sessionId: f.sB.id,
          supersededSessionIds: [],
          retiringGeneration: null,
          newGeneration: "gen-1",
          model: null,
          effort: null,
          startupPolicyHash: "h",
          reason: "fresh",
          operator: null,
          status: "ready",
        },
        skills: {
          seat: { rigId: f.rig.id, nodeId: f.nodeA.id, logicalId: f.nodeA.logicalId, sessionName: mintSessionName("dev-impl@kf3p5-rig") },
          after: { kind: "unknown" },
        },
      })).toThrow(/not a session of seat dev\.impl/);
      expect(f.nodeRow(f.nodeA.id)).toEqual(beforeNodeA);
      expect(f.events()).toEqual([]);
    });
  });

  describe("F261: SEAT-INV-1 enforced on restoreSessionRow, SessionRegistry.restoreStatus, and RestoreOrchestrator rollback", () => {
    it("F261a: SeatWriter.restoreSessionRow refuses live restore when seat already holds another live session", () => {
      const f = createTwoSeatFixture();
      const older = f.registry.registerSession(f.nodeA.id, mintSessionName("dev-impl-old@kf3p5-rig"));
      f.db.prepare("UPDATE sessions SET status = 'superseded' WHERE id = ?").run(older.id);

      for (const liveTarget of ["running", "idle", "unknown"] as const) {
        const res = f.writer.restoreSessionRow(f.seatA, older.id, liveTarget);
        expect(res.kind).toBe("refused");
        if (res.kind === "refused") expect(res.reason).toContain("SEAT-INV-1");
        expect(f.sessionRow(older.id).status).toBe("superseded");
      }
      expect(seatViolations(must(f.reader.seat(f.seatA)))).toEqual([]);

      // Positive control 1: restoring a non-live status (detached) while another row is live is allowed.
      expect(f.writer.restoreSessionRow(f.seatA, older.id, "detached")).toEqual({ kind: "done" });
      expect(f.sessionRow(older.id).status).toBe("detached");

      // Positive control 2: once the live row is superseded (and its binding cleared), restoring older to running succeeds.
      expect(f.writer.supersedeCurrent(f.seatA)).toEqual({ kind: "done" });
      expect(f.writer.clearBinding(f.seatA)).toEqual({ kind: "done" });
      expect(f.writer.restoreSessionRow(f.seatA, older.id, "running")).toEqual({ kind: "done" });
      expect(f.sessionRow(older.id).status).toBe("running");
      expect(seatViolations(must(f.reader.seat(f.seatA)))).toEqual([]);
    });

    it("F261d: restoreDuplicateAfterFailedKill (OF-68 F8) allows same-name duplicate live restore, refuses different-name or foreign rows", () => {
      const f = createTwoSeatFixture();
      const sameNameDup = f.registry.registerSession(f.nodeA.id, mintSessionName("dev-impl@kf3p5-rig"));
      f.db.prepare("UPDATE sessions SET status = 'exited', intentionally_stopped = 1 WHERE id = ?").run(sameNameDup.id);
      const diffNameRow = f.registry.registerSession(f.nodeA.id, mintSessionName("dev-impl-other@kf3p5-rig"));
      f.db.prepare("UPDATE sessions SET status = 'exited', intentionally_stopped = 1 WHERE id = ?").run(diffNameRow.id);

      // Different session name while sA is live -> refused by SEAT-INV-1 even on the narrow compensation method.
      const diffRes = f.writer.restoreDuplicateAfterFailedKill(f.seatA, diffNameRow.id, "running");
      expect(diffRes.kind).toBe("refused");
      if (diffRes.kind === "refused") expect(diffRes.reason).toContain("SEAT-INV-1");
      expect(f.sessionRow(diffNameRow.id)).toMatchObject({ status: "exited", intentionally_stopped: 1 });

      // Foreign session id -> refused by SEAT-INV-ROW-OWNERSHIP.
      const foreignRes = f.writer.restoreDuplicateAfterFailedKill(f.seatA, f.sB.id, "running");
      expect(foreignRes.kind).toBe("refused");
      if (foreignRes.kind === "refused") expect(foreignRes.reason).toContain("not a session of seat dev.impl");

      // Same session name as existing live row (OF-68 F8 failed kill rollback) -> allowed, clearing stop intent.
      expect(f.writer.restoreDuplicateAfterFailedKill(f.seatA, sameNameDup.id, "running")).toEqual({ kind: "done" });
      expect(f.sessionRow(sameNameDup.id)).toMatchObject({ status: "running", intentionally_stopped: 0 });
    });

    it("F260/F261 pure domain plans in Seat aggregate enforce ownership and SEAT-INV-1 without I/O", () => {
      const f = createTwoSeatFixture();
      const older = f.registry.registerSession(f.nodeA.id, mintSessionName("dev-impl-old@kf3p5-rig"));
      f.db.prepare("UPDATE sessions SET status = 'superseded' WHERE id = ?").run(older.id);
      const sameDup = f.registry.registerSession(f.nodeA.id, mintSessionName("dev-impl@kf3p5-rig"));
      f.db.prepare("UPDATE sessions SET status = 'exited', intentionally_stopped = 1 WHERE id = ?").run(sameDup.id);
      const seat = must(f.reader.seat(f.seatA));

      expect(planSessionRowsWrite(seat, [f.sA.id, older.id])).toEqual({ kind: "rows", sessionIds: [f.sA.id, older.id] });
      expect(planSessionRowsWrite(seat, [f.sA.id, f.sB.id]).kind).toBe("refused");
      expect(planRestoreSessionRow(seat, older.id, "running").kind).toBe("refused");
      expect(planRestoreSessionRow(seat, older.id, "detached")).toEqual({ kind: "restore", sessionId: older.id, status: "detached" });
      expect(planRestoreDuplicateAfterFailedKill(seat, older.id, "running").kind).toBe("refused");
      expect(planRestoreDuplicateAfterFailedKill(seat, sameDup.id, "running")).toEqual({ kind: "restore", sessionId: sameDup.id, status: "running" });
    });

    it("F261b: SessionRegistry.restoreStatus refuses live restore when another live row exists on the same node", () => {
      const f = createTwoSeatFixture();
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const older = f.registry.registerSession(f.nodeA.id, mintSessionName("dev-impl-old@kf3p5-rig"));
      f.db.prepare("UPDATE sessions SET status = 'superseded' WHERE id = ?").run(older.id);

      const res = f.registry.restoreStatus(older.id, "running");
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toContain("SEAT-INV-1");
      expect(f.sessionRow(older.id).status).toBe("superseded");
      expect(seatViolations(must(f.reader.seat(f.seatA)))).toEqual([]);
    });

    it("F261c: RestoreOrchestrator.rollbackToZeroSession fails loudly when supersedeCurrent refuses, never leaving 2 live rows", async () => {
      const db = createFullTestDb();
      opened.push(db);
      const composedRigRepo = composeRigRepository(db);
      const rigRepo = composedRigRepo.repository;
      const rig = rigRepo.createRig("f261-rollback-rig");
      const logical = mintLogicalId("seat-r");
      const node = rigRepo.addNode(rig.id, logical, { runtime: "claude-code", cwd: "/tmp" });
      const derived = deriveSessionName("f261-rollback-rig", logical);

      const sessionRecords = new SqliteSessionRecords(db);
      const sessionRegistry = new SessionRegistry(sessionRecords);
      const reader = new SqliteSeatReader(db);
      const seatWriter = new SqliteSeatWriter(db, sessionRegistry);
      const eventBus = new EventBus(new SqliteRigEventLog(db));

      // Seed a live prior session with a Claude token + snapshot.
      const priorSession = sessionRegistry.registerSession(node.id, derived);
      forceSessionStatus(sessionRegistry, priorSession.id, "running");
      updateResumeToken(sessionRegistry, priorSession.id, "claude_id", "tok-f261-1", "hook");
      seedSeatBinding(sessionRegistry, node.id, { tmuxSession: derived, tmuxPane: "%5" });

      const snapshotRepo = new SqliteSnapshotRepository(db);
      const checkpointStore = new SqliteCheckpointStore(db);
      const snapshotCapture = new SqliteSnapshotCapture({
        db,
        composedRigRepo,
        sessionRegistry,
        sessionRecords,
        eventBus,
        snapshotRepo,
        checkpointStore,
        continuityStates: new SqliteContinuityStates(db),
        podRepo: new SqlitePodRepository(db),
      });
      const snap = snapshotCapture.captureSnapshot(rig.id, "manual");

      const liveTmux: Set<string> = new Set();
      const tmux = stubOf<TmuxAdapter>({
        hasSession: vi.fn((name: string) => Promise.resolve(liveTmux.has(name))),
        probeSession: vi.fn((name: string) => Promise.resolve(liveTmux.has(name) ? { state: "present" as const } : { state: "absent" as const })),
        createSession: vi.fn((name: string) => {
          liveTmux.add(name);
          return Promise.resolve({ ok: true as const });
        }),
        listPanes: vi.fn(() => Promise.resolve([{ id: "%9", index: 0, cwd: "/tmp", width: 80, height: 24, active: true }])),
        killSession: vi.fn((name: string) => {
          liveTmux.delete(name);
          return Promise.resolve({ ok: true as const });
        }),
        getPaneCommand: vi.fn(() => Promise.resolve("claude")),
      });

      const nodeLauncher = composeNodeLauncher(composedRigRepo, {
        db,
        sessionRegistry,
        sessionRecords,
        seatWriter,
        launchGenerations: testLaunchGenerations(db),
        eventBus,
        tmuxAdapter: tmux,
        host: fixedHostEnvironment(),
        credentialFiles: TMP_CREDENTIAL_FILES,
      });

      // Inject a supersedeCurrent refusal during rollbackToZeroSession so the newly launched session stays live.
      vi.spyOn(seatWriter, "supersedeCurrent").mockReturnValue({ kind: "refused", reason: "injected supersede failure" });

      const composed = composeRestoreOrchestrator(withSeatEffortReads({
        db,
        composedRigRepo,
        nodeLauncher,
        seatHistory: testSeatHistory(db),
        seatInventoryFacts: testSeatInventoryFacts(db),
        launchObservations: new SqliteAppliedLaunchObservations(db),
        nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
        ...testSeatStartupPorts(db),
        seatWriter,
        outboxPorts: testOutboxPorts(db),
        host: fixedHostEnvironment(),
        sessionRecords,
        eventBus,
        snapshotRepo,
        snapshotCapture,
        checkpointStore,
        tmuxAdapter: tmux,
        claudeResume: stubOf<ClaudeSeatResume>({
          canResume: () => true,
          resume: () => Promise.resolve({ ok: false, code: "resume_failed", message: "conversation not found" }),
        }),
        codexResume: stubOf<CodexSeatResume>({ canResume: () => false }),
      }));

      const res = await composed.orchestrator.restore(snap.id);
      expect(res.ok, JSON.stringify(res)).toBe(true);
      if (!res.ok) return;
      const nodeRes = must(res.result.nodes[0]);
      // Must fail loudly (status === "failed"), NOT silently claim "awaiting-decision" with 2 live rows.
      expect(nodeRes.status).toBe("failed");
      expect(nodeRes.error).toContain("injected supersede failure");
      const seatAfter = must(reader.seat(seatId(rig.id, logical)));
      expect(seatViolations(seatAfter)).toEqual([]);
    });
  });
});
