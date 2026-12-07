import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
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
// OPR.0.5.7.1 — D1 ORDERING HOLE (R2 bought blocker, baton 0efd154d):
// restoreNodeWithCompensation consults continuity_state BEFORE the D1
// active-occupant resolution. A pod node with continuity_state=restoring
// short-circuits to status "fresh" with a skip warning, so a PRESENT
// authoritative relation in null/missing/dangling state is never resolved —
// and launchStatusIsRunning classifies "fresh" as running. That silently
// bypasses A1's loud-failure semantics: the seat reads healthy while the
// occupant truth is ambiguous. This fixture pins the required order: the
// A1 ambiguity failure fires FIRST — shared wording, zero resume, zero
// NodeLauncher, zero replacement occupant.

import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { CheckpointStore } from "../src/domain/checkpoint-store.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { SqliteNodeLauncherStorage } from "../src/adapters/sqlite-node-launcher-storage.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { ClaudeResumeAdapter, ResumeResult } from "../src/adapters/claude-resume.js";
import type { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { stubOf } from "./helpers/tmux-stub.js";

const ULID_OLD = "01ARZ3NDEKTSV4RRFFQ69G5AAA";
const ULID_NEW = "01ARZ3NDEKTSV4RRFFQ69G5ZZZ";

function mockTmux(): TmuxAdapter {
  return stubOf<TmuxAdapter>({
    createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    getPaneCommand: vi.fn(() => Promise.resolve("claude")),
    capturePaneContent: vi.fn(() => Promise.resolve("")),
    listSessions: () => Promise.resolve([]),
    listWindows: () => Promise.resolve([]),
    listPanes: () => Promise.resolve([]),
    hasSession: () => Promise.resolve(false),
  });
}

function mockClaudeResume(result?: ResumeResult): ClaudeResumeAdapter {
  return stubOf<ClaudeResumeAdapter>({
    canResume: vi.fn((type: string | null) => type === "claude_name" || type === "claude_id"),
    resume: vi.fn(() => Promise.resolve(result ?? { ok: true as const })),
  });
}

function mockCodexResume(): CodexResumeAdapter {
  return stubOf<CodexResumeAdapter>({
    canResume: vi.fn(() => false),
    resume: vi.fn(() => Promise.resolve({ ok: true as const })),
  });
}

describe("OPR.0.5.7.1 — D1 ambiguity precedes the continuity_state=restoring skip", () => {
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

  afterEach(() => {
    db.close();
  });

  it("pod node with continuity_state=restoring AND a present ambiguous relation fails LOUDLY — never a silent 'fresh' skip", async () => {
    const rig = rigRepo.createRig("r77");
    db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)")
      .run("pod-r77", rig.id, "dev", "Dev");
    const node = rigRepo.addNode(rig.id, mintLogicalId("seat"), { role: "worker", runtime: "claude-code", podId: "pod-r77" });
    const sess = sessionRegistry.registerSession(node.id, mintSessionName("r77-seat"));
    db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, restore_policy = ? WHERE id = ?")
      .run("claude_name", "tok-seed", "resume_if_possible", sess.id);
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, sess.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    // The live continuity state that triggers the bypass under repair.
    db.prepare("INSERT INTO continuity_state (pod_id, node_id, status) VALUES (?, ?, 'restoring')")
      .run("pod-r77", node.id);

    // A PRESENT authoritative relation in an ambiguous state: two running
    // rows, explicit null (the A1 loud case).
    interface SnapSession { nodeId: string; id: string; status: string; resumeToken?: string | null; [k: string]: unknown }
    const data = JSON.parse(JSON.stringify(snap.data)) as { sessions: SnapSession[]; activeOccupantsByNode?: unknown; activeSessionIdByNode?: Record<string, string | null> };
    const template = data.sessions.find((s) => s.nodeId === node.id)!;
    data.sessions = [
      { ...template, id: ULID_OLD, status: "running", resumeToken: "tok-a" },
      { ...template, id: ULID_NEW, status: "running", resumeToken: "tok-b" },
    ];
    delete data.activeOccupantsByNode;
    data.activeSessionIdByNode = { [node.id]: null };
    db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), snap.id);

    const tmux = mockTmux();
    const claude = mockClaudeResume();
    const nodeLauncher = new NodeLauncher({ cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles,  seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db, sessionRegistry), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, storage: new SqliteNodeLauncherStorage(db), rigRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux });
    const orch = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
      db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher, tmuxAdapter: tmux,
      claudeResume: claude, codexResume: mockCodexResume(),
    })).orchestrator;
    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (result.ok) {
      const seat = result.result.nodes.find((n) => n.logicalId === "seat");
      // base: the restoring short-circuit returns status "fresh" + a skip
      // warning before the resolver ever runs (candidate ~:796-816).
      expect(seat?.status).toBe("failed");
      const err = seat && "error" in seat ? String(seat.error) : "";
      expect(err).toMatch(/Active-occupant ambiguity/); // the SHARED wording
      expect(err).toContain(ULID_OLD);
      expect(err).toContain(ULID_NEW);
    }
    // Zero resume, zero NodeLauncher, zero replacement occupant.
    expect(Reflect.get(claude, "resume")).not.toHaveBeenCalled();
    expect(Reflect.get(tmux, "createSession")).not.toHaveBeenCalled();
  });
});
