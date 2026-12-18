import { systemClock } from "../src/adapters/system-clock.js";
import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { SqlitePsProjectionFacts } from "../src/adapters/sqlite-ps-projection-facts.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeRestoreOrchestrator } from "../src/adapters/sqlite-restore-composition.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
// OPR.0.3.3.19 - rig archive affordance.
//
// THE load-bearing test is AC-8: archive is non-destructive (retains the rigs
// row + topology + snapshots, restore stays reachable) and is explicitly
// contrasted against `down --delete`, which removes the rigs row and makes
// RestoreOrchestrator return `rig_not_found`. Archive MUST NOT take the delete path.
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import type { CheckpointStore } from "../src/domain/checkpoint-store.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { PsProjectionService } from "../src/domain/ps-projection.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import type { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

function mockTmux(): TmuxAdapter {
  return stubOf<TmuxAdapter>({
    createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    getPaneCommand: vi.fn(() => Promise.resolve(null)),
    capturePaneContent: vi.fn(() => Promise.resolve("")),
    listSessions: () => Promise.resolve([]),
    listWindows: () => Promise.resolve([]),
    listPanes: () => Promise.resolve([]),
    hasSession: () => Promise.resolve(false),
  });
}

function mockClaudeResume(): ClaudeResumeAdapter {
  return stubOf<ClaudeResumeAdapter>({
    canResume: vi.fn(() => false),
    resume: vi.fn(() => Promise.resolve({ ok: true as const })),
  });
}

function mockCodexResume(): CodexResumeAdapter {
  return stubOf<CodexResumeAdapter>({
    canResume: vi.fn(() => false),
    resume: vi.fn(() => Promise.resolve({ ok: true as const })),
  });
}

describe("rig archive affordance (OPR.0.3.3.19)", () => {
  let db: Database.Database;
  let composedRigRepo: ReturnType<typeof composeRigRepository>;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let snapshotRepo: SnapshotRepository;
  let checkpointStore: CheckpointStore;
  let snapshotCapture: SnapshotCapture;

  beforeEach(() => {
    db = createFullTestDb();
    composedRigRepo = composeRigRepository(db); rigRepo = composedRigRepo.repository;
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    eventBus = new EventBus(new SqliteRigEventLog(db));
    snapshotRepo = new SqliteSnapshotRepository(db);
    checkpointStore = new SqliteCheckpointStore(db);
    snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
  });

  afterEach(() => { db.close(); });

  function createOrchestrator() {
    const tmux = mockTmux();
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    return composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
      db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher, tmuxAdapter: tmux,
      claudeResume: mockClaudeResume(),
      codexResume: mockCodexResume(),
    })).orchestrator;
  }

  /** Build a rig with two nodes + one edge so retention is observable. */
  function seedRigWithTopology(name: string): string {
    const rig = rigRepo.createRig(name);
    const a = rigRepo.addNode(rig.id, mintLogicalId("orchestrator"), { role: "orchestrator", runtime: "claude-code" });
    const b = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "codex" });
    rigRepo.addEdge(rig.id, a.id, b.id, "delegates_to");
    return rig.id;
  }

  function rowCount(table: string, rigCol: string, rigId: string): number {
    return (db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${rigCol} = ?`).get(rigId) as { c: number }).c;
  }

  it("AC-8 (load-bearing): archive RETAINS row + topology + snapshots and keeps restore reachable; down --delete REMOVES the row and breaks restore (rig_not_found)", async () => {
    const orch = createOrchestrator();
    const archiveRig = seedRigWithTopology("archive-me");
    const deleteRig = seedRigWithTopology("delete-me");
    const snapA = snapshotCapture.captureSnapshot(mintRigId(archiveRig), "manual");
    const snapB = snapshotCapture.captureSnapshot(mintRigId(deleteRig), "manual");

    // --- ARCHIVE PATH: non-destructive ---
    expect(rigRepo.archiveRig(mintRigId(archiveRig))).toBe(true);
    // rigs row + topology rows + snapshot all retained on disk.
    expect(rigRepo.getRig(mintRigId(archiveRig))).not.toBeNull();
    expect(rowCount("rigs", "id", archiveRig)).toBe(1);
    expect(rowCount("nodes", "rig_id", archiveRig)).toBe(2);
    expect(rowCount("edges", "rig_id", archiveRig)).toBe(1);
    expect(rowCount("snapshots", "rig_id", archiveRig)).toBeGreaterThan(0);
    // restore is REACHABLE - it does NOT return rig_not_found, because the row exists.
    const restoreArchived = await orch.restore(snapA.id);
    expect(!restoreArchived.ok && restoreArchived.code === "rig_not_found").toBe(false);
    // unarchive returns it to the default view; still non-destructive.
    expect(rigRepo.unarchiveRig(mintRigId(archiveRig))).toBe(true);
    expect(rigRepo.getRig(mintRigId(archiveRig))).not.toBeNull();

    // --- DELETE PATH (the contrast): destructive ---
    rigRepo.deleteRig(mintRigId(deleteRig));
    expect(rigRepo.getRig(mintRigId(deleteRig))).toBeNull();
    expect(rowCount("rigs", "id", deleteRig)).toBe(0);
    // restore now breaks with rig_not_found - the row is gone.
    const restoreDeleted = await orch.restore(snapB.id);
    expect(restoreDeleted.ok).toBe(false);
    if (!restoreDeleted.ok) {
      expect(restoreDeleted.code).toBe("rig_not_found");
    }
  });

  describe("repository archive methods + filters", () => {
    it("archiveRig/unarchiveRig flip the flag and are idempotent", () => {
      const rigId = rigRepo.createRig("r1").id;
      expect(rigRepo.archiveRig(rigId)).toBe(true);
      expect(rigRepo.archiveRig(rigId)).toBe(false); // already archived
      expect(rigRepo.unarchiveRig(rigId)).toBe(true);
      expect(rigRepo.unarchiveRig(rigId)).toBe(false); // already active
    });

    it("listRigs / getRigSummaries default-exclude archived; includeArchived / archivedOnly opt in", () => {
      const active = rigRepo.createRig("active").id;
      const archived = rigRepo.createRig("archived").id;
      rigRepo.archiveRig(archived);

      // default excludes archived
      expect(rigRepo.listRigs().map((r) => r.id)).toEqual([active]);
      expect(rigRepo.getRigSummaries().map((s) => s.id)).toEqual([active]);
      // includeArchived returns both
      expect(rigRepo.listRigs({ includeArchived: true }).map((r) => r.id).sort()).toEqual([active, archived].sort());
      // archivedOnly returns only archived
      expect(rigRepo.listRigs({ archivedOnly: true }).map((r) => r.id)).toEqual([archived]);
      const onlyArchived = rigRepo.getRigSummaries({ archivedOnly: true });
      expect(onlyArchived.map((s) => s.id)).toEqual([archived]);
      expect(must(onlyArchived[0]).archivedAt).not.toBeNull();
    });
  });

  describe("ps-projection archive filter", () => {
    it("getEntries default-excludes archived; includeArchived / archivedOnly opt in; carries isArchived", () => {
      const active = rigRepo.createRig("active").id;
      const archived = rigRepo.createRig("archived").id;
      rigRepo.archiveRig(archived);
      const ps = new PsProjectionService({ clock: systemClock, facts: new SqlitePsProjectionFacts(db), inventory: inventoryOver(db) });

      expect(ps.getEntries().map((e) => e.rigId)).toEqual([active]);
      expect(ps.getEntries({ includeArchived: true }).map((e) => e.rigId).sort()).toEqual([active, archived].sort());
      const only = ps.getEntries({ archivedOnly: true });
      expect(only.map((e) => e.rigId)).toEqual([archived]);
      expect(must(only[0]).isArchived).toBe(true);
      expect(must(only[0]).archivedAt).not.toBeNull();
    });
  });

  describe("AC-4 host-scoped (no cross-host leak)", () => {
    it("archive is local to the host that owns the rigs row; a 2nd host node is unaffected and needs no rework", () => {
      // Two independent daemon DBs == two host nodes. V0.4 multi-host nests each
      // rig set under its own host node; today there is one localhost, but the
      // archive flag lives on the LOCAL rigs row, so it is keyed by host by
      // construction and can never cross the host boundary. We do NOT build any
      // multi-host table/registry here (out of scope) - two repositories suffice
      // to simulate two hosts and prove no cross-host leak.
      const dbHostA = db; // host A (from beforeEach)
      const repoA = rigRepo;
      const dbHostB = createFullTestDb(); // host B
      const repoB = new RigRepository(new SqliteRigRepositoryRecords(dbHostB));
      try {
        const a1 = repoA.createRig("shared-name").id;
        repoA.createRig("a-active");
        const b1 = repoB.createRig("shared-name").id;
        repoB.createRig("b-active");

        // Archive a rig under host A only.
        expect(repoA.archiveRig(a1)).toBe(true);

        // Host A: default hides it; archivedOnly shows only it.
        expect(repoA.getRigSummaries().some((s) => s.id === a1)).toBe(false);
        expect(repoA.getRigSummaries({ archivedOnly: true }).map((s) => s.id)).toEqual([a1]);

        // Host B is UNAFFECTED: the same-named rig stays active + visible, and
        // host B has NO archived rigs at all - the flag never crossed hosts.
        expect(repoB.getRigSummaries().some((s) => s.id === b1)).toBe(true);
        expect(repoB.getRigSummaries({ archivedOnly: true })).toEqual([]);

        // Same guarantee at the ps-projection seam (the CLI/UI default read).
        const psA = new PsProjectionService({ clock: systemClock, facts: new SqlitePsProjectionFacts(dbHostA), inventory: inventoryOver(dbHostA) });
        const psB = new PsProjectionService({ clock: systemClock, facts: new SqlitePsProjectionFacts(dbHostB), inventory: inventoryOver(dbHostB) });
        expect(psA.getEntries().some((e) => e.rigId === a1)).toBe(false);
        expect(psA.getEntries({ archivedOnly: true }).map((e) => e.rigId)).toEqual([a1]);
        expect(psB.getEntries({ archivedOnly: true })).toEqual([]);
      } finally {
        dbHostB.close();
      }
    });
  });
});
