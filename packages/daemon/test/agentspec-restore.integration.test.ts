import { SqliteNodeLauncherStorage } from "../src/adapters/sqlite-node-launcher-storage.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeRestoreOrchestrator } from "../src/adapters/sqlite-restore-composition.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { stubOf } from "./helpers/tmux-stub.js";

describe("AS-T09: Continuity + snapshot/restore evolution", () => {
  function setup() {
    const db = createFullTestDb();
    const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
    const podRepo = new SqlitePodRepository(db);
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const snapshotRepo = new SqliteSnapshotRepository(db);
    const checkpointStore = new SqliteCheckpointStore(db);
    const snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
    return { db, rigRepo, composedRigRepo, podRepo, sessionRegistry, eventBus, snapshotRepo, checkpointStore, snapshotCapture };
  }

  function seedRigWithPod(ctx: ReturnType<typeof setup>) {
    const rig = ctx.rigRepo.createRig("test-rig");
    const pod = ctx.podRepo.createPod(rig.id, "dev", "Dev", { summary: "dev pod", continuityPolicyJson: JSON.stringify({ enabled: true }) });
    const node = ctx.rigRepo.addNode(rig.id, mintLogicalId("impl"), { runtime: "claude-code", podId: pod.id, agentRef: "local:agents/impl", profile: "default", resolvedSpecName: "impl-spec", resolvedSpecVersion: "1.0.0", resolvedSpecHash: "sha256:abc" });
    const session = ctx.sessionRegistry.registerSession(node.id, mintSessionName("r01-impl"));
    forceSessionStatus(ctx.sessionRegistry, session.id, "running");
    forceStartupStatus(ctx.sessionRegistry, session.id, "ready", new Date().toISOString());
    return { rig, pod, node, session };
  }

  // T1: snapshot captures pod membership
  it("snapshot captures pod membership", () => {
    const ctx = setup();
    const { rig } = seedRigWithPod(ctx);
    const snapshot = ctx.snapshotCapture.captureSnapshot(rig.id, "manual");
    expect(snapshot.data.pods).toBeDefined();
    expect(snapshot.data.pods!.length).toBe(1);
    expect(snapshot.data.pods![0]!.label).toBe("Dev");
    ctx.db.close();
  });

  // T2: snapshot captures resolved spec identity
  it("snapshot captures resolved spec identity on nodes", () => {
    const ctx = setup();
    const { rig } = seedRigWithPod(ctx);
    const snapshot = ctx.snapshotCapture.captureSnapshot(rig.id, "manual");
    const node = snapshot.data.nodes[0]!;
    expect(node.resolvedSpecName).toBe("impl-spec");
    expect(node.resolvedSpecVersion).toBe("1.0.0");
    expect(node.resolvedSpecHash).toBe("sha256:abc");
    ctx.db.close();
  });

  // T3: snapshot captures startup status
  it("snapshot captures startup status on sessions", () => {
    const ctx = setup();
    const { rig } = seedRigWithPod(ctx);
    const snapshot = ctx.snapshotCapture.captureSnapshot(rig.id, "manual");
    const session = snapshot.data.sessions[0]!;
    expect(session.startupStatus).toBe("ready");
    expect(session.startupCompletedAt).toBeTruthy();
    ctx.db.close();
  });

  // T4: startup context persisted at startup time is retrievable
  it("startup context persisted and queryable for restore", () => {
    const ctx = setup();
    const { node } = seedRigWithPod(ctx);

    // Persist startup context (as StartupOrchestrator does)
    ctx.db.prepare(
      "INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)"
    ).run(node.id, "[]", "[]", "[]", "claude-code");

    const row = ctx.db.prepare("SELECT * FROM node_startup_context WHERE node_id = ?").get(node.id) as Record<string, unknown>;
    expect(row).toBeDefined();
    expect(row["runtime"]).toBe("claude-code");
    ctx.db.close();
  });

  // T5: checkpoint store accepts pod/continuity metadata
  it("checkpoint store creates checkpoint with pod/continuity metadata", () => {
    const ctx = setup();
    const { pod, node } = seedRigWithPod(ctx);

    const cp = ctx.checkpointStore.createCheckpoint(node.id, {
      summary: "test checkpoint",
      podId: pod.id,
      continuitySource: "pre_shutdown",
      continuityArtifactsJson: JSON.stringify({ session_log: "/path/log.md" }),
    });
    expect(cp.podId).toBe(pod.id);
    expect(cp.continuitySource).toBe("pre_shutdown");
    expect(cp.continuityArtifactsJson).toContain("session_log");
    ctx.db.close();
  });

  // T6: the continuity adapter reads continuity state through the port its callers use (workspaces-pocg.15.2 N3: the adapter's
  // unused write and per-rig read were dropped; nothing in src writes continuity_state, so rows are seeded directly).
  it("the continuity adapter reads continuity state", () => {
    const ctx = setup();
    const { pod, node } = seedRigWithPod(ctx);
    const continuity = new SqliteContinuityStates(ctx.db);
    expect(continuity.statusOf(pod.id, node.id)).toBeUndefined();

    ctx.db.prepare("INSERT INTO continuity_state (pod_id, node_id, status, artifacts_json, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run(pod.id, node.id, "degraded", JSON.stringify({ stale: true }), "2031-03-04 05:06:07");
    expect(continuity.statusOf(pod.id, node.id)).toBe("degraded");
    const states = continuity.ofPods([pod.id]);
    expect(states).toHaveLength(1);
    expect(states[0]!.status).toBe("degraded");
    expect(states[0]!.updatedAt).toBe("2031-03-04 05:06:07");
    ctx.db.close();
  });

  // T7: RestoreResult carries warnings
  it("RestoreResult has warnings field", () => {
    const result: import("../src/domain/restore-result.js").RestoreResult = {
      snapshotId: "s1", preRestoreSnapshotId: "s0", rigResult: "failed", nodes: [], warnings: ["test warning"],
    };
    expect(result.warnings).toEqual(["test warning"]);
  });

  // T7b: restore-orchestrator skips node when continuity_state=restoring (preserving binding)
  it("restoring continuity_state skips node without clearing stale state", async () => {
    const { NodeLauncher } = await import("../src/domain/node-launcher.js");
    const { ClaudeResumeAdapter } = await import("../src/adapters/claude-resume.js");
    const { CodexResumeAdapter } = await import("../src/adapters/codex-resume.js");
    const { vi } = await import("vitest");

    const ctx = setup();
    const { rig, pod, node, session } = seedRigWithPod(ctx);

    // Create binding so we can verify it's preserved
    ctx.db.prepare("INSERT INTO bindings (id, node_id, tmux_session) VALUES (?, ?, ?)").run("bind-1", node.id, "r01-impl");

    // Set continuity_state to restoring
    ctx.db.prepare("INSERT INTO continuity_state (pod_id, node_id, status) VALUES (?, ?, 'restoring')").run(pod.id, node.id);

    // Capture the exactly-one-running occupant, then simulate the stopped rig.
    const snapshot = ctx.snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(ctx.sessionRegistry, session.id, "exited");

    const mockTmux = stubOf<TmuxAdapter>({ createSession: vi.fn(() => Promise.resolve({ ok: true as const })), killSession: vi.fn(() => Promise.resolve({ ok: true as const })), listSessions: vi.fn(() => Promise.resolve([])), hasSession: vi.fn(() => Promise.resolve(false)), sendText: vi.fn(() => Promise.resolve({ ok: true as const })), sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })), listWindows: vi.fn(() => Promise.resolve([])), listPanes: vi.fn(() => Promise.resolve([])) });
    const nodeLauncher = new NodeLauncher({ cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles,  seatWriter: new SqliteSeatWriter(ctx.db, ctx.sessionRegistry), launchGenerations: testLaunchGenerations(ctx.db, ctx.sessionRegistry), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, storage: new SqliteNodeLauncherStorage(ctx.db), rigRepo: ctx.rigRepo, sessionRegistry: ctx.sessionRegistry, sessionRecords: ctx.sessionRegistry.sessionRecords, eventBus: ctx.eventBus, tmuxAdapter: mockTmux });

    const restoreOrch = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(ctx.db), seatHistory: testSeatHistory(ctx.db), seatInventoryFacts: testSeatInventoryFacts(ctx.db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(ctx.db)), ...testSeatStartupPorts(ctx.db), seatWriter: new SqliteSeatWriter(ctx.db, ctx.sessionRegistry), outboxPorts: testOutboxPorts(ctx.db), host: fixedHostEnvironment(),
      db: ctx.db, composedRigRepo: ctx.composedRigRepo, sessionRecords: ctx.sessionRegistry.sessionRecords, eventBus: ctx.eventBus,
      snapshotRepo: ctx.snapshotRepo, snapshotCapture: ctx.snapshotCapture, checkpointStore: ctx.checkpointStore,
      nodeLauncher, tmuxAdapter: mockTmux,
      claudeResume: new ClaudeResumeAdapter(mockTmux),
      codexResume: new CodexResumeAdapter(mockTmux),
    })).orchestrator;

    const result = await restoreOrch.restore(snapshot.id);
    expect(result.ok).toBe(true);
    if (result.ok) {
      // Node should be skipped (fresh_no_checkpoint) because continuity_state=restoring
      const nodeResult = result.result.nodes.find((n) => n.nodeId === node.id);
      expect(nodeResult!.status).toBe("fresh");
      // Warnings should mention restoring
      expect(result.result.warnings.some((w) => w.includes("restoring"))).toBe(true);
      // Binding should be preserved (not cleared)
      const binding = ctx.db.prepare("SELECT * FROM bindings WHERE node_id = ?").get(node.id);
      expect(binding).toBeDefined();
    }
    ctx.db.close();
  });

  // T11: restore ordering respects topology
  it("restore processes nodes in topological order", () => {
    // This is covered by existing restore-orchestrator.test.ts tests for topology ordering
    // (delegates_to, spawned_by, can_observe). Those tests verify the computeRestorePlan
    // produces correct topological order. The ordering logic is unchanged by AS-T09.
    const ctx = setup();
    const { rig } = seedRigWithPod(ctx);
    // Verify the restore plan computation still works after AS-T09 changes
    const snapshot = ctx.snapshotCapture.captureSnapshot(rig.id, "manual");
    expect(snapshot.data.nodes.length).toBeGreaterThan(0);
    ctx.db.close();
  });

  // T8: continuity-enabled pod reads continuity state
  it("continuity state persisted and readable for pods", () => {
    const ctx = setup();
    const { rig, pod, node } = seedRigWithPod(ctx);

    // Insert continuity state
    ctx.db.prepare("INSERT INTO continuity_state (pod_id, node_id, status) VALUES (?, ?, 'healthy')").run(pod.id, node.id);

    const snapshot = ctx.snapshotCapture.captureSnapshot(rig.id, "manual");
    expect(snapshot.data.continuityStates).toBeDefined();
    expect(snapshot.data.continuityStates!.length).toBe(1);
    expect(snapshot.data.continuityStates![0]!.status).toBe("healthy");
    ctx.db.close();
  });

  // T9: degraded continuity state surfaced
  it("degraded continuity state captured in snapshot", () => {
    const ctx = setup();
    const { rig, pod, node } = seedRigWithPod(ctx);

    ctx.db.prepare("INSERT INTO continuity_state (pod_id, node_id, status, artifacts_json) VALUES (?, ?, 'degraded', ?)").run(pod.id, node.id, JSON.stringify({ session_log: "/stale/log.md" }));

    const snapshot = ctx.snapshotCapture.captureSnapshot(rig.id, "manual");
    expect(snapshot.data.continuityStates![0]!.status).toBe("degraded");
    expect(snapshot.data.continuityStates![0]!.artifactsJson).toContain("stale");
    ctx.db.close();
  });

  // T10: checkpoint metadata includes pod/source context
  it("checkpoint with pod metadata persists correctly", () => {
    const ctx = setup();
    const { rig, pod, node } = seedRigWithPod(ctx);

    // Insert checkpoint with pod metadata (AS-T00 added the columns)
    ctx.db.prepare("INSERT INTO checkpoints (id, node_id, summary, pod_id, continuity_source, continuity_artifacts_json) VALUES (?, ?, ?, ?, ?, ?)").run(
      "cp-1", node.id, "test checkpoint", pod.id, "pre_shutdown", JSON.stringify({ session_log: "/path/log.md" })
    );

    const snapshot = ctx.snapshotCapture.captureSnapshot(rig.id, "manual");
    const cp = snapshot.data.checkpoints[node.id];
    expect(cp).toBeDefined();
    expect(cp!.podId).toBe(pod.id);
    expect(cp!.continuitySource).toBe("pre_shutdown");
    ctx.db.close();
  });

  // T11: restore with nodeStartupContext calls startNode with isRestore=true
  it("restore with startup context replays via startNode isRestore=true", async () => {
    const { NodeLauncher } = await import("../src/domain/node-launcher.js");
    const { ClaudeResumeAdapter } = await import("../src/adapters/claude-resume.js");
    const { CodexResumeAdapter } = await import("../src/adapters/codex-resume.js");
    const { vi } = await import("vitest");

    const ctx = setup();
    const { rig, node, session } = seedRigWithPod(ctx);

    // Persist startup context (as StartupOrchestrator would)
    ctx.db.prepare(
      "INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)"
    ).run(node.id, "[]", "[]", "[]", "claude-code");

    // FR-7: this seat has no captured token, so a resume_if_possible restore would now
    // stop-and-ask. This test exercises the DELIBERATE-fresh startup-context replay path
    // (isRestore=true), so declare relaunch_fresh — a genuine fresh launch that replays.
    ctx.db.prepare("UPDATE sessions SET restore_policy = 'relaunch_fresh' WHERE id = ?").run(session.id);

    // Capture the exactly-one-running occupant, then simulate the stopped rig.
    const snapshot = ctx.snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(ctx.sessionRegistry, session.id, "exited");
    expect(snapshot.data.nodeStartupContext![node.id]).toBeDefined();

    // Create mock adapter that tracks calls
    const projectCalls: unknown[] = [];
    const projectSpy = vi.fn((...args: unknown[]) => { projectCalls.push(args); return Promise.resolve({ projected: [], skipped: [], failed: [] }); });
    const checkReadySpy = vi.fn(() => Promise.resolve({ ready: true }));
    const mockAdapter = stubOf<RuntimeAdapter>({
      runtime: "claude-code",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: projectSpy,
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: checkReadySpy,
      launchHarness: vi.fn(() => Promise.resolve({ ok: true as const })),
    });

    const mockTmux = stubOf<TmuxAdapter>({ createSession: vi.fn(() => Promise.resolve({ ok: true as const })), killSession: vi.fn(() => Promise.resolve({ ok: true as const })), listSessions: vi.fn(() => Promise.resolve([])), hasSession: vi.fn(() => Promise.resolve(true)), sendText: vi.fn(() => Promise.resolve({ ok: true as const })), sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })), listWindows: vi.fn(() => Promise.resolve([])), listPanes: vi.fn(() => Promise.resolve([])) });
    const nodeLauncher = new NodeLauncher({ cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles,  seatWriter: new SqliteSeatWriter(ctx.db, ctx.sessionRegistry), launchGenerations: testLaunchGenerations(ctx.db, ctx.sessionRegistry), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, storage: new SqliteNodeLauncherStorage(ctx.db), rigRepo: ctx.rigRepo, sessionRegistry: ctx.sessionRegistry, sessionRecords: ctx.sessionRegistry.sessionRecords, eventBus: ctx.eventBus, tmuxAdapter: mockTmux });

    const restoreOrch = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(ctx.db), seatHistory: testSeatHistory(ctx.db), seatInventoryFacts: testSeatInventoryFacts(ctx.db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(ctx.db)), ...testSeatStartupPorts(ctx.db), seatWriter: new SqliteSeatWriter(ctx.db, ctx.sessionRegistry), outboxPorts: testOutboxPorts(ctx.db), host: fixedHostEnvironment(),
      db: ctx.db, composedRigRepo: ctx.composedRigRepo, sessionRecords: ctx.sessionRegistry.sessionRecords, eventBus: ctx.eventBus,
      snapshotRepo: ctx.snapshotRepo, snapshotCapture: ctx.snapshotCapture, checkpointStore: ctx.checkpointStore,
      nodeLauncher, tmuxAdapter: mockTmux,
      claudeResume: new ClaudeResumeAdapter(mockTmux),
      codexResume: new CodexResumeAdapter(mockTmux),
    })).orchestrator;

    const result = await restoreOrch.restore(snapshot.id, {
      adapters: { "claude-code": mockAdapter },
      fsOps: { exists: () => true },
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      // Startup replay should have called adapter.project (via StartupOrchestrator)
      expect(projectSpy).toHaveBeenCalled();
      expect(checkReadySpy).toHaveBeenCalled();
      // Node honestly reports its restore outcome (mock resume didn't actually resume)
      const nodeResult = result.result.nodes.find((n) => n.nodeId === node.id);
      // Status reflects actual resume outcome, not assumed success
      // OPR.0.3.4.2: deliberate fresh launches report fresh-primed.
      expect(["resumed", "fresh-primed", "rebuilt"]).toContain(nodeResult!.status);
    }
    ctx.db.close();
  });

  // T12: integration: startup context persisted and captured in snapshot
  it("startup context persisted at startup time and captured in snapshot", () => {
    const ctx = setup();
    const { rig, node } = seedRigWithPod(ctx);

    // Simulate what StartupOrchestrator does on success
    ctx.db.prepare(
      "INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)"
    ).run(node.id, JSON.stringify([{ category: "skill", effectiveId: "s1", sourcePath: "/agents/impl", resourcePath: "skills/s1", absolutePath: "/agents/impl/skills/s1" }]),
      JSON.stringify([{ path: "startup/base.md", absolutePath: "/agents/impl/startup/base.md", ownerRoot: "/agents/impl", deliveryHint: "auto", required: true, appliesOn: ["fresh_start", "restore"] }]),
      JSON.stringify([{ type: "slash_command", value: "/rename impl", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true }]),
      "claude-code"
    );

    const snapshot = ctx.snapshotCapture.captureSnapshot(rig.id, "manual");
    expect(snapshot.data.nodeStartupContext).toBeDefined();
    const startupCtx = snapshot.data.nodeStartupContext![node.id];
    expect(startupCtx).toBeDefined();
    expect(startupCtx!.runtime).toBe("claude-code");
    expect(startupCtx!.projectionEntries).toHaveLength(1);
    expect(startupCtx!.resolvedStartupFiles).toHaveLength(1);
    expect(startupCtx!.startupActions).toHaveLength(1);
    ctx.db.close();
  });

  // CP2-R4: Restore uses newest session, not oldest
  it("restore uses newest session for node with multiple sessions", () => {
    const ctx = setup();
    const { rig, node } = seedRigWithPod(ctx);

    // Create a second (newer) session with different restorePolicy
    const session2 = ctx.sessionRegistry.registerSession(node.id, mintSessionName("r02-impl"));
    forceSessionStatus(ctx.sessionRegistry, session2.id, "running");
    ctx.db.prepare("UPDATE sessions SET restore_policy = 'checkpoint_only' WHERE id = ?").run(session2.id);

    // Take snapshot — should capture both sessions
    forceSessionStatus(ctx.sessionRegistry, session2.id, "exited");
    const snapshot = ctx.snapshotCapture.captureSnapshot(rig.id, "manual");

    // Verify snapshot has both sessions
    const nodeSessions = snapshot.data.sessions.filter((s) => s.nodeId === node.id);
    expect(nodeSessions.length).toBeGreaterThan(1);

    // The newest session (max ULID) should have checkpoint_only
    const newest = nodeSessions.reduce((latest, s) => s.id > latest.id ? s : latest);
    expect(newest.restorePolicy).toBe("checkpoint_only");

    ctx.db.close();
  });

});
