import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeRestoreOrchestrator } from "../src/adapters/sqlite-restore-composition.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { specSourceTrustOf } from "../src/domain/recorded-spec-source-judge.js";
import { nodeSpecSourceFiles } from "../src/adapters/node-guarded-file-reader.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { podRigInstantiatorOverSqlite } from "./helpers/pod-instantiator.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { resolveNodeConfig, type ResolutionContext } from "../src/domain/profile-resolver.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { mockShellCommand } from "./helpers/shell-command-mock.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import type { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import type { ResolvedAgentSpec } from "../src/domain/agent-resolver.js";
import type { RigSpecPodMember } from "../src/domain/types.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";
import { lexicalAgentFs } from "./helpers/lexical-agent-fs.js";
import { probeSessionFromHasSession } from "./helpers/probe-from-has-session.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment, testSharedDocsRigsRoot, launchHostOf } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
// OF-69: launch refuses a seat folder that does not exist, so the fixture seats get a real one.
const WORKSPACE = existingRigRoot("workspace");

function setup() {
  const db = createFullTestDb();
  const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
  const podRepo = new SqlitePodRepository(db);
  const sessionRegistry = new SessionRegistry(db, new SqliteSessionRecords(db));
  const eventBus = new EventBus(db, new SqliteRigEventLog(db));
  const snapshotRepo = new SqliteSnapshotRepository(db);
  const checkpointStore = new SqliteCheckpointStore(db);
  const snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), rigRepo, sessionRegistry, sessionRecords: new SqliteSessionRecords(sessionRegistry.db), eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
  return { db, rigRepo, composedRigRepo, podRepo, sessionRegistry, eventBus, snapshotRepo, checkpointStore, snapshotCapture };
}

function mockFs() {
  const store: Record<string, string> = {};
  return {
    readFile: (p: string) => store[p] ?? "",
    writeFile: (p: string, c: string) => { store[p] = c; },
    exists: (p: string) => p in store,
    mkdirp: () => {},
    copyFile: () => {},
    listFiles: () => [],
  };
}

function mockResolvedSpec(preferences?: { runtime?: string; model?: string; effort?: string }): ResolvedAgentSpec {
  return {
    spec: {
      name: "worker-agent",
      version: "1.0.0",
      imports: [],
      startup: { files: [], actions: [] },
      profiles: {
        reasoner: {
          preferences,
          uses: { skills: [], guidance: [], subagents: [], plugins: [], runtimeResources: [] },
        },
      },
      resources: { skills: [], guidance: [], subagents: [], plugins: [], runtimeResources: [] },
    },
    sourcePath: "/agents/worker",
    hash: "sha256:test1234",
  };
}

describe("Effort Lifecycle E2E: profile -> launch -> snapshot -> restore (#75)", () => {
  it("Claude: resolves effort from profile, persists on node, launches with --effort, snapshots, and restores with effort", async () => {
    const ctx = setup();
    const rig = ctx.rigRepo.createRig("e2e-rig");
    const pod = ctx.podRepo.createPod(rig.id, "dev", "Dev", {});

    const member: RigSpecPodMember = {
      id: "analyst",
      agentRef: "local:agents/analyst",
      profile: "reasoner",
      runtime: "claude-code",
      cwd: WORKSPACE,
    };

    // 1. Profile resolution: effort resolves from profile preferences
    const resCtx: ResolutionContext = { catalogPathJudgeIo: NODE_PATH_JUDGE_IO,
      homedir: fixedHostEnvironment().homeDir(), catalogGitReads: NODE_CATALOG_GIT_READS, pluginHome: "/fixture/home/.openrig", env: {}, catalogTreeReads: NODE_CATALOG_TREE_READS,
      baseSpec: mockResolvedSpec({ runtime: "claude-code", model: "claude-3-7-sonnet-20250219", effort: "high" }),
      importedSpecs: [],
      collisions: [],
      profileName: "reasoner",
      member,
      pod: { id: "dev", label: "Dev", members: [member], edges: [] },
      rig: { version: "0.2", name: "e2e-rig", pods: [], edges: [] },
    };
    const configResult = resolveNodeConfig(resCtx);
    expect(configResult.ok).toBe(true);
    if (!configResult.ok) throw new Error("Config resolution failed");
    expect(configResult.config.effort).toBe("high");

    // 2. Add node persisting effective effort into SQLite
    const node = ctx.rigRepo.addNode(rig.id, mintLogicalId("analyst"), {
      runtime: "claude-code",
      agentRef: member.agentRef,
      profile: member.profile,
      model: configResult.config.model,
      effort: configResult.config.effort,
      cwd: configResult.config.cwd,
    });

    // Verify database column effort was populated
    const dbNode = ctx.rigRepo.getRig(rig.id)!.nodes.find((n) => n.id === node.id);
    expect(dbNode).toBeDefined();
    expect(dbNode!.effort).toBe("high");

    // 3. Launch verification: Claude runtime adapter includes --effort high
    const tmux = mockShellCommand({
      sendText: vi.fn(async () => ({ ok: true as const })),
      sendKeys: vi.fn(async () => ({ ok: true as const })),
      createSession: vi.fn(async () => ({ ok: true as const })),
      killSession: vi.fn(async () => ({ ok: true as const })),
      listSessions: vi.fn(async () => []),
      probeSession: probeSessionFromHasSession, hasSession: vi.fn(async () => true),
      listWindows: vi.fn(async () => []),
      listPanes: vi.fn(async () => []),
      getPaneCommand: vi.fn(async () => "claude"),
    } as unknown as TmuxAdapter);

    const claudeAdapter = new ClaudeCodeAdapter({
      tmux,
      fsOps: mockFs(),
      sleep: async () => {},
      sessionIdFactory: () => "sess-123",
    });

    const launchResult = await claudeAdapter.launchHarness({
      id: "bind-1",
      rigId: rig.id,
      nodeId: node.id,
      logicalId: "analyst",
      runtime: "claude-code",
      sessionName: "dev-analyst@e2e-rig",
      tmuxSession: mintSessionName("e2e-session"),
      tmuxPane: "%0",
      updatedAt: timeTextOf(""),
      cwd: WORKSPACE,
      model: dbNode!.model ?? undefined,
      effort: dbNode!.effort ?? undefined,
    }, { name: "analyst" });
    expect(launchResult.ok).toBe(true);
    const lastClaudeCmd = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as string;
    expect(lastClaudeCmd).toContain("--effort 'high'");
    expect(lastClaudeCmd).toContain("--model 'claude-3-7-sonnet-20250219'");

    // Register running session and snapshot
    const session = ctx.sessionRegistry.registerSession(node.id, mintSessionName("dev-analyst@e2e-rig"));
    forceSessionStatus(ctx.sessionRegistry, session.id, "running");
    forceStartupStatus(ctx.sessionRegistry, session.id, "ready", new Date().toISOString());
    ctx.db.prepare("UPDATE sessions SET resume_type = 'claude_name', resume_token = 'tok-123' WHERE id = ?").run(session.id);

    // 4. Snapshot capture captures node.effort
    const snapshot = ctx.snapshotCapture.captureSnapshot(rig.id, "manual");
    expect(snapshot.data.nodes).toHaveLength(1);
    expect(snapshot.data.nodes[0]!.effort).toBe("high");

    // 5. Restore: verify effort is passed through to ClaudeResumeAdapter
    const mockClaudeResume = {
      canResume: vi.fn(() => true),
      resume: vi.fn(async (...args: unknown[]) => ({ ok: true, code: "resumed" })),
    } as unknown as ClaudeResumeAdapter;

    const mockCodexResume = {
      canResume: vi.fn(() => false),
      resume: vi.fn(),
    } as unknown as CodexResumeAdapter;

    const mockTmux = {
      createSession: vi.fn(async () => ({ ok: true })),
      killSession: vi.fn(async () => ({ ok: true })),
      listSessions: vi.fn(async () => []),
      probeSession: probeSessionFromHasSession, hasSession: vi.fn(async () => false),
      sendText: vi.fn(async () => ({ ok: true })),
      sendKeys: vi.fn(async () => ({ ok: true })),
      listWindows: vi.fn(async () => []),
      listPanes: vi.fn(async () => []),
      getPaneCommand: vi.fn(async () => "claude"),
    } as any;

    const nodeLauncher = new NodeLauncher({ seatWriter: new SqliteSeatWriter(ctx.db, ctx.sessionRegistry), launchGenerations: testLaunchGenerations(ctx.db, ctx.sessionRegistry), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, db: ctx.db, rigRepo: ctx.rigRepo, sessionRegistry: ctx.sessionRegistry, sessionRecords: new SqliteSessionRecords(ctx.sessionRegistry.db), eventBus: ctx.eventBus, tmuxAdapter: mockTmux });
    const restoreOrch = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(ctx.db), seatHistory: testSeatHistory(ctx.db), seatInventoryFacts: testSeatInventoryFacts(ctx.db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(ctx.db)), ...testSeatStartupPorts(ctx.db), seatWriter: new SqliteSeatWriter(ctx.db, ctx.sessionRegistry), outboxPorts: testOutboxPorts(ctx.db), host: fixedHostEnvironment(),
      db: ctx.db,
      composedRigRepo: ctx.composedRigRepo,
      sessionRecords: new SqliteSessionRecords(ctx.sessionRegistry.db),
      eventBus: ctx.eventBus,
      snapshotRepo: ctx.snapshotRepo,
      snapshotCapture: ctx.snapshotCapture,
      checkpointStore: ctx.checkpointStore,
      nodeLauncher,
      tmuxAdapter: mockTmux,
      claudeResume: mockClaudeResume,
      codexResume: mockCodexResume,
    })).orchestrator;

    const restoreResult = await restoreOrch.restore(snapshot.id);
    expect(restoreResult.ok).toBe(true);

    // Verify claudeResume.resume was called with effort === "high"
    expect(mockClaudeResume.resume).toHaveBeenCalled();
    const resumeCalls = (mockClaudeResume.resume as any).mock.calls;
    expect(resumeCalls).toHaveLength(1);
    // (sessionName, resumeType, resumeToken, cwd, resolvedPosture, model, permissionMode, nodeId, effort)
    const passedEffort = resumeCalls[0]![8];
    expect(passedEffort).toBe("high");

    ctx.db.close();
  });

  it("Codex: resolves effort from profile, persists on node, launches with -c model_reasoning_effort, snapshots, and restores with effort", async () => {
    const ctx = setup();
    const rig = ctx.rigRepo.createRig("e2e-codex-rig");
    const pod = ctx.podRepo.createPod(rig.id, "dev", "Dev", {});

    const member: RigSpecPodMember = {
      id: "coder",
      agentRef: "local:agents/coder",
      profile: "reasoner",
      runtime: "codex",
      cwd: WORKSPACE,
    };

    const resCtx: ResolutionContext = { catalogPathJudgeIo: NODE_PATH_JUDGE_IO,
      homedir: fixedHostEnvironment().homeDir(), catalogGitReads: NODE_CATALOG_GIT_READS, pluginHome: "/fixture/home/.openrig", env: {}, catalogTreeReads: NODE_CATALOG_TREE_READS,
      baseSpec: mockResolvedSpec({ runtime: "codex", model: "o3-mini", effort: "medium" }),
      importedSpecs: [],
      collisions: [],
      profileName: "reasoner",
      member,
      pod: { id: "dev", label: "Dev", members: [member], edges: [] },
      rig: { version: "0.2", name: "e2e-codex-rig", pods: [], edges: [] },
    };
    const configResult = resolveNodeConfig(resCtx);
    expect(configResult.ok).toBe(true);
    if (!configResult.ok) throw new Error("Config resolution failed");
    expect(configResult.config.effort).toBe("medium");

    const node = ctx.rigRepo.addNode(rig.id, mintLogicalId("coder"), {
      runtime: "codex",
      agentRef: member.agentRef,
      profile: member.profile,
      model: configResult.config.model,
      effort: configResult.config.effort,
      cwd: configResult.config.cwd,
    });

    const dbNode = ctx.rigRepo.getRig(rig.id)!.nodes.find((n) => n.id === node.id);
    expect(dbNode!.effort).toBe("medium");

    // Launch verification: Codex runtime adapter includes -c model_reasoning_effort="medium"
    const codexTmux = mockShellCommand({
      sendText: vi.fn(async () => ({ ok: true as const })),
      sendKeys: vi.fn(async () => ({ ok: true as const })),
      createSession: vi.fn(async () => ({ ok: true as const })),
      killSession: vi.fn(async () => ({ ok: true as const })),
      listSessions: vi.fn(async () => []),
      probeSession: probeSessionFromHasSession, hasSession: vi.fn(async () => true),
      listWindows: vi.fn(async () => []),
      listPanes: vi.fn(async () => []),
      getPaneCommand: vi.fn(async () => "codex"),
      capturePaneContent: vi.fn(async () => "OpenAI Codex (v0.0.0)\n› Ask Codex to do anything"),
    } as unknown as TmuxAdapter);

    const codexAdapter = new CodexRuntimeAdapter({
      tmux: codexTmux,
      fsOps: mockFs(),
      listProcesses: () => [],
      sleep: async () => {},
    });

    const launchResult = await codexAdapter.launchHarness({
      id: "bind-2",
      rigId: rig.id,
      nodeId: node.id,
      logicalId: "coder",
      runtime: "codex",
      sessionName: "dev-coder@e2e-codex-rig",
      tmuxSession: mintSessionName("e2e-session"),
      tmuxPane: "%0",
      updatedAt: timeTextOf(""),
      cwd: WORKSPACE,
      model: dbNode!.model ?? undefined,
      effort: dbNode!.effort ?? undefined,
    }, { name: "coder" });
    expect(launchResult.ok).toBe(true);
    const lastCodexCmd = (codexTmux.sendText as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as string;
    expect(lastCodexCmd).toContain('model_reasoning_effort="medium"');
    expect(lastCodexCmd).toContain("-m 'o3-mini'");

    // Register running session and snapshot
    const session = ctx.sessionRegistry.registerSession(node.id, mintSessionName("dev-coder@e2e-codex-rig"));
    forceSessionStatus(ctx.sessionRegistry, session.id, "running");
    forceStartupStatus(ctx.sessionRegistry, session.id, "ready", new Date().toISOString());
    ctx.db.prepare("UPDATE sessions SET resume_type = 'codex_id', resume_token = 'sess-codex-1' WHERE id = ?").run(session.id);

    const snapshot = ctx.snapshotCapture.captureSnapshot(rig.id, "manual");
    expect(snapshot.data.nodes[0]!.effort).toBe("medium");

    // Restore verification: verify effort is passed through to CodexResumeAdapter
    const mockClaudeResume = { canResume: vi.fn(() => false), resume: vi.fn() } as unknown as ClaudeResumeAdapter;
    const mockCodexResume = {
      canResume: vi.fn(() => true),
      resume: vi.fn(async (...args: unknown[]) => ({ ok: true, code: "resumed" })),
    } as unknown as CodexResumeAdapter;

    const mockTmux = {
      createSession: vi.fn(async () => ({ ok: true })),
      killSession: vi.fn(async () => ({ ok: true })),
      listSessions: vi.fn(async () => []),
      probeSession: probeSessionFromHasSession, hasSession: vi.fn(async () => false),
      sendText: vi.fn(async () => ({ ok: true })),
      sendKeys: vi.fn(async () => ({ ok: true })),
      listWindows: vi.fn(async () => []),
      listPanes: vi.fn(async () => []),
      getPaneCommand: vi.fn(async () => "codex"),
    } as any;

    const nodeLauncher = new NodeLauncher({ seatWriter: new SqliteSeatWriter(ctx.db, ctx.sessionRegistry), launchGenerations: testLaunchGenerations(ctx.db, ctx.sessionRegistry), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, db: ctx.db, rigRepo: ctx.rigRepo, sessionRegistry: ctx.sessionRegistry, sessionRecords: new SqliteSessionRecords(ctx.sessionRegistry.db), eventBus: ctx.eventBus, tmuxAdapter: mockTmux });
    const restoreOrch = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(ctx.db), seatHistory: testSeatHistory(ctx.db), seatInventoryFacts: testSeatInventoryFacts(ctx.db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(ctx.db)), ...testSeatStartupPorts(ctx.db), seatWriter: new SqliteSeatWriter(ctx.db, ctx.sessionRegistry), outboxPorts: testOutboxPorts(ctx.db), host: fixedHostEnvironment(),
      db: ctx.db,
      composedRigRepo: ctx.composedRigRepo,
      sessionRecords: new SqliteSessionRecords(ctx.sessionRegistry.db),
      eventBus: ctx.eventBus,
      snapshotRepo: ctx.snapshotRepo,
      snapshotCapture: ctx.snapshotCapture,
      checkpointStore: ctx.checkpointStore,
      nodeLauncher,
      tmuxAdapter: mockTmux,
      claudeResume: mockClaudeResume,
      codexResume: mockCodexResume,
    })).orchestrator;

    const restoreResult = await restoreOrch.restore(snapshot.id);
    expect(restoreResult.ok).toBe(true);

    expect(mockCodexResume.resume).toHaveBeenCalled();
    const resumeCalls = (mockCodexResume.resume as any).mock.calls;
    expect(resumeCalls).toHaveLength(1);
    // (sessionName, resumeType, resumeToken, cwd, codexConfigProfile, resolvedPosture, model, effort)
    const passedEffort = resumeCalls[0]![7];
    expect(passedEffort).toBe("medium");

    ctx.db.close();
  });
});

describe("Effort clear: removing effort from resolved config clears stored node value (#75-clear)", () => {
  it("setNodeEffort then clearNodeEffort produces NULL in the DB", () => {
    const ctx = (() => {
      const db = createFullTestDb();
      const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
      return { db, rigRepo };
    })();

    // Set up rig + node with effort = "high"
    const rig = ctx.rigRepo.createRig("clear-test-rig");
    const node = ctx.rigRepo.addNode(rig.id, mintLogicalId("worker"), {
      runtime: "claude-code",
      agentRef: "agents/worker.yaml",
      profile: "default",
      cwd: "/tmp",
      effort: "high",
    });

    const before = ctx.rigRepo.getRig(rig.id)!.nodes.find((n) => n.id === node.id);
    expect(before!.effort).toBe("high");

    // Now simulate updateNodeResolvedConfig with effort absent — should call clearNodeEffort
    ctx.rigRepo.clearNodeEffort(node.id);

    const after = ctx.rigRepo.getRig(rig.id)!.nodes.find((n) => n.id === node.id);
    expect(after!.effort).toBeNull();

    ctx.db.close();
  });

  it("high → removed → relaunch: clearing effort updates DB and subsequent launch/restore omits effort flag", async () => {
    const ctx = setup();
    const rig = ctx.rigRepo.createRig("relaunch-rig");
    ctx.podRepo.createPod(rig.id, "dev", "Dev", {});

    const member: RigSpecPodMember = {
      id: "analyst",
      agentRef: "local:agents/analyst",
      profile: "reasoner",
      runtime: "claude-code",
      cwd: WORKSPACE,
    };

    // 1. Initial launch with effort = "high"
    const node = ctx.rigRepo.addNode(rig.id, mintLogicalId("analyst"), {
      runtime: "claude-code",
      agentRef: member.agentRef,
      profile: member.profile,
      model: "claude-3-7-sonnet-20250219",
      effort: "high",
      cwd: WORKSPACE,
    });

    const tmux = mockShellCommand({
      sendText: vi.fn(async () => ({ ok: true as const })),
      sendKeys: vi.fn(async () => ({ ok: true as const })),
      createSession: vi.fn(async () => ({ ok: true as const })),
      killSession: vi.fn(async () => ({ ok: true as const })),
      listSessions: vi.fn(async () => []),
      probeSession: probeSessionFromHasSession, hasSession: vi.fn(async () => true),
      listWindows: vi.fn(async () => []),
      listPanes: vi.fn(async () => []),
      getPaneCommand: vi.fn(async () => "claude"),
    } as unknown as TmuxAdapter);

    const claudeAdapter = new ClaudeCodeAdapter({
      tmux,
      fsOps: mockFs(),
      sleep: async () => {},
      sessionIdFactory: () => "sess-1",
    });

    // Launch with initial high effort
    await claudeAdapter.launchHarness({
      id: "bind-1",
      rigId: rig.id,
      nodeId: node.id,
      logicalId: "analyst",
      runtime: "claude-code",
      sessionName: "dev-analyst@relaunch-rig",
      tmuxSession: mintSessionName("relaunch-session"),
      tmuxPane: "%0",
      updatedAt: timeTextOf(""),
      cwd: WORKSPACE,
      model: "claude-3-7-sonnet-20250219",
      effort: "high",
    }, { name: "analyst" });

    expect((tmux.sendText as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]).toContain("--effort 'high'");

    // 2. Config refresh: effort is removed from the resolved config
    const nodeLauncher = new NodeLauncher({ seatWriter: new SqliteSeatWriter(ctx.db, ctx.sessionRegistry), launchGenerations: testLaunchGenerations(ctx.db, ctx.sessionRegistry), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, db: ctx.db, rigRepo: ctx.rigRepo, sessionRegistry: ctx.sessionRegistry, sessionRecords: new SqliteSessionRecords(ctx.sessionRegistry.db), eventBus: ctx.eventBus, tmuxAdapter: tmux });
    const instantiator = podRigInstantiatorOverSqlite(withSeatEffortReads({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, env: process.env, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { io: NODE_PATH_JUDGE_IO }, testSharedDocsRigsRoot),
      db: ctx.db, inventory: inventoryOver(ctx.db),
      rigRepo: ctx.rigRepo,
      podRepo: ctx.podRepo,
      sessionRegistry: ctx.sessionRegistry, sessionRecords: new SqliteSessionRecords(ctx.sessionRegistry.db),
      eventBus: ctx.eventBus,
      nodeLauncher,
      startupOrchestrator: {} as any,
      fsOps: lexicalAgentFs(mockFs()),
      adapters: { "claude-code": claudeAdapter },
      tmuxAdapter: tmux,
    }));

    // Invoke updateNodeResolvedConfig with effort absent (cleared)
    (instantiator as any).updateNodeResolvedConfig(node.id, {
      restorePolicy: "checkpoint_only",
      resolvedSpecName: "worker-agent",
      resolvedSpecVersion: "1.0.0",
      resolvedSpecHash: "sha256:newhash",
      effort: undefined,
    });

    // Verify stored effort is now null in DB
    const refreshedNode = ctx.rigRepo.getRig(rig.id)!.nodes.find((n) => n.id === node.id)!;
    expect(refreshedNode.effort).toBeNull();

    // 3. Relaunch: launch harness again using refreshed node state
    vi.mocked(tmux.sendText).mockClear();
    await claudeAdapter.launchHarness({
      id: "bind-2",
      rigId: rig.id,
      nodeId: node.id,
      logicalId: "analyst",
      runtime: "claude-code",
      sessionName: "dev-analyst@relaunch-rig",
      tmuxSession: mintSessionName("relaunch-session"),
      tmuxPane: "%0",
      updatedAt: timeTextOf(""),
      cwd: WORKSPACE,
      model: refreshedNode.model ?? undefined,
      effort: refreshedNode.effort ?? undefined,
    }, { name: "analyst" });

    const relaunchCmd = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as string;
    expect(relaunchCmd).not.toContain("--effort");

    // 4. Fresh restore: snapshot and restore should also omit effort
    const session = ctx.sessionRegistry.registerSession(node.id, mintSessionName("dev-analyst@relaunch-rig"));
    forceSessionStatus(ctx.sessionRegistry, session.id, "running");
    forceStartupStatus(ctx.sessionRegistry, session.id, "ready", new Date().toISOString());
    // A resumable session. The node above is `checkpoint_only`, which a new session now inherits (it used to fall back to the
    // column default, which is what let this fixture resume); this test is about the effort passed to a resume, so say so.
    ctx.db.prepare("UPDATE sessions SET resume_type = 'claude_name', resume_token = 'tok-456', restore_policy = 'resume_if_possible' WHERE id = ?").run(session.id);

    const snapshot = ctx.snapshotCapture.captureSnapshot(rig.id, "manual");
    expect(snapshot.data.nodes[0]!.effort).toBeNull();

    const mockClaudeResume = {
      canResume: vi.fn(() => true),
      resume: vi.fn(async (...args: unknown[]) => ({ ok: true, code: "resumed" })),
    } as unknown as ClaudeResumeAdapter;

    const mockTmux = {
      createSession: vi.fn(async () => ({ ok: true })),
      killSession: vi.fn(async () => ({ ok: true })),
      listSessions: vi.fn(async () => []),
      probeSession: probeSessionFromHasSession, hasSession: vi.fn(async () => false),
      sendText: vi.fn(async () => ({ ok: true })),
      sendKeys: vi.fn(async () => ({ ok: true })),
      listWindows: vi.fn(async () => []),
      listPanes: vi.fn(async () => []),
      getPaneCommand: vi.fn(async () => "claude"),
    } as any;

    const restoreNodeLauncher = new NodeLauncher({ seatWriter: new SqliteSeatWriter(ctx.db, ctx.sessionRegistry), launchGenerations: testLaunchGenerations(ctx.db, ctx.sessionRegistry), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, db: ctx.db, rigRepo: ctx.rigRepo, sessionRegistry: ctx.sessionRegistry, sessionRecords: new SqliteSessionRecords(ctx.sessionRegistry.db), eventBus: ctx.eventBus, tmuxAdapter: mockTmux });
    const restoreOrch = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(ctx.db), seatHistory: testSeatHistory(ctx.db), seatInventoryFacts: testSeatInventoryFacts(ctx.db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(ctx.db)), ...testSeatStartupPorts(ctx.db), seatWriter: new SqliteSeatWriter(ctx.db, ctx.sessionRegistry), outboxPorts: testOutboxPorts(ctx.db), host: fixedHostEnvironment(),
      db: ctx.db,
      composedRigRepo: ctx.composedRigRepo,
      sessionRecords: new SqliteSessionRecords(ctx.sessionRegistry.db),
      eventBus: ctx.eventBus,
      snapshotRepo: ctx.snapshotRepo,
      snapshotCapture: ctx.snapshotCapture,
      checkpointStore: ctx.checkpointStore,
      nodeLauncher: restoreNodeLauncher,
      tmuxAdapter: mockTmux,
      claudeResume: mockClaudeResume,
      codexResume: { canResume: vi.fn(() => false), resume: vi.fn() },
    })).orchestrator;

    const restoreResult = await restoreOrch.restore(snapshot.id);
    expect(restoreResult.ok).toBe(true);

    const resumeCalls = (mockClaudeResume.resume as any).mock.calls;
    expect(resumeCalls).toHaveLength(1);
    const passedEffort = resumeCalls[0]![8];
    expect(passedEffort ?? undefined).toBeUndefined();

    ctx.db.close();
  });
});


// OPR.0.7.0.7, the decided rule (latest wins): a seat's latest explicit effort choice sticks until cleared,
// through restores and spec refreshes. Both ask one seam (seat-effort.ts); neither deletes the choice, and a
// restore that launches a value other than the snapshot's says so.
describe("Effort precedence, latest wins: a choice saved after the snapshot (OPR.0.7.0.7)", () => {
  it("restore launches the seat's saved choice, not the snapshot's effort, says so, and keeps the choice", async () => {
    const ctx = setup();
    const rig = ctx.rigRepo.createRig("prec-rig");
    const node = ctx.rigRepo.addNode(rig.id, mintLogicalId("coder"), { runtime: "codex", model: "o3-mini", effort: "medium", cwd: WORKSPACE });
    const session = ctx.sessionRegistry.registerSession(node.id, mintSessionName("coder@prec-rig"));
    forceSessionStatus(ctx.sessionRegistry, session.id, "running");
    forceStartupStatus(ctx.sessionRegistry, session.id, "ready", new Date().toISOString());
    ctx.db.prepare("UPDATE sessions SET resume_type = 'codex_id', resume_token = 'sess-codex-1' WHERE id = ?").run(session.id);
    const snapshot = ctx.snapshotCapture.captureSnapshot(rig.id, "manual");
    ctx.rigRepo.setNodeEffortChoice(node.id, "high");

    const mockCodexResume = { canResume: vi.fn(() => true), resume: vi.fn(async () => ({ ok: true, code: "resumed" })) } as unknown as CodexResumeAdapter;
    const mockTmux = {
      createSession: vi.fn(async () => ({ ok: true })), killSession: vi.fn(async () => ({ ok: true })),
      listSessions: vi.fn(async () => []), probeSession: probeSessionFromHasSession, hasSession: vi.fn(async () => false),
      sendText: vi.fn(async () => ({ ok: true })), sendKeys: vi.fn(async () => ({ ok: true })),
      listWindows: vi.fn(async () => []), listPanes: vi.fn(async () => []), getPaneCommand: vi.fn(async () => "codex"),
    } as any;
    const nodeLauncher = new NodeLauncher({ seatWriter: new SqliteSeatWriter(ctx.db, ctx.sessionRegistry), launchGenerations: testLaunchGenerations(ctx.db, ctx.sessionRegistry), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, db: ctx.db, rigRepo: ctx.rigRepo, sessionRegistry: ctx.sessionRegistry, sessionRecords: new SqliteSessionRecords(ctx.sessionRegistry.db), eventBus: ctx.eventBus, tmuxAdapter: mockTmux });
    const restoreOrch = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(ctx.db), seatHistory: testSeatHistory(ctx.db), seatInventoryFacts: testSeatInventoryFacts(ctx.db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(ctx.db)), ...testSeatStartupPorts(ctx.db), seatWriter: new SqliteSeatWriter(ctx.db, ctx.sessionRegistry), outboxPorts: testOutboxPorts(ctx.db), host: fixedHostEnvironment(),
      db: ctx.db, composedRigRepo: ctx.composedRigRepo, sessionRecords: new SqliteSessionRecords(ctx.sessionRegistry.db), eventBus: ctx.eventBus,
      snapshotRepo: ctx.snapshotRepo, snapshotCapture: ctx.snapshotCapture, checkpointStore: ctx.checkpointStore,
      nodeLauncher, tmuxAdapter: mockTmux,
      claudeResume: { canResume: vi.fn(() => false), resume: vi.fn() },
      codexResume: mockCodexResume,
    })).orchestrator;

    const result = await restoreOrch.restore(snapshot.id);
    expect(result.ok).toBe(true);
    expect((mockCodexResume.resume as any).mock.calls[0]![7]).toBe("high");
    expect(JSON.stringify(result)).toContain("this restore launched the seat's saved choice high, not medium from the snapshot");
    expect(ctx.rigRepo.getRig(rig.id)!.nodes.find((n) => n.id === node.id)!.effortChoice).toBe("high");
    ctx.db.close();
  });

  it("Claude: snapshot authored medium, then high saved on the live node: an ordinary restore launches high, says so, keeps it", async () => {
    const ctx = setup();
    const rig = ctx.rigRepo.createRig("prec-claude");
    const node = ctx.rigRepo.addNode(rig.id, mintLogicalId("analyst"), { runtime: "claude-code", model: "opus", effort: "medium", cwd: WORKSPACE });
    const session = ctx.sessionRegistry.registerSession(node.id, mintSessionName("analyst@prec-claude"));
    forceSessionStatus(ctx.sessionRegistry, session.id, "running");
    forceStartupStatus(ctx.sessionRegistry, session.id, "ready", new Date().toISOString());
    ctx.db.prepare("UPDATE sessions SET resume_type = 'claude_name', resume_token = 'tok-prec' WHERE id = ?").run(session.id);
    const snapshot = ctx.snapshotCapture.captureSnapshot(rig.id, "manual");
    expect(snapshot.data.nodes[0]!.effort).toBe("medium");
    ctx.rigRepo.setNodeEffortChoice(node.id, "high");

    const mockClaudeResume = { canResume: vi.fn(() => true), resume: vi.fn(async () => ({ ok: true, code: "resumed" })) } as unknown as ClaudeResumeAdapter;
    const mockTmux = {
      createSession: vi.fn(async () => ({ ok: true })), killSession: vi.fn(async () => ({ ok: true })),
      listSessions: vi.fn(async () => []), probeSession: probeSessionFromHasSession, hasSession: vi.fn(async () => false),
      sendText: vi.fn(async () => ({ ok: true })), sendKeys: vi.fn(async () => ({ ok: true })),
      listWindows: vi.fn(async () => []), listPanes: vi.fn(async () => []), getPaneCommand: vi.fn(async () => "claude"),
    } as any;
    const nodeLauncher = new NodeLauncher({ seatWriter: new SqliteSeatWriter(ctx.db, ctx.sessionRegistry), launchGenerations: testLaunchGenerations(ctx.db, ctx.sessionRegistry), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, db: ctx.db, rigRepo: ctx.rigRepo, sessionRegistry: ctx.sessionRegistry, sessionRecords: new SqliteSessionRecords(ctx.sessionRegistry.db), eventBus: ctx.eventBus, tmuxAdapter: mockTmux });
    const restoreOrch = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(ctx.db), seatHistory: testSeatHistory(ctx.db), seatInventoryFacts: testSeatInventoryFacts(ctx.db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(ctx.db)), ...testSeatStartupPorts(ctx.db), seatWriter: new SqliteSeatWriter(ctx.db, ctx.sessionRegistry), outboxPorts: testOutboxPorts(ctx.db), host: fixedHostEnvironment(),
      db: ctx.db, composedRigRepo: ctx.composedRigRepo, sessionRecords: new SqliteSessionRecords(ctx.sessionRegistry.db), eventBus: ctx.eventBus,
      snapshotRepo: ctx.snapshotRepo, snapshotCapture: ctx.snapshotCapture, checkpointStore: ctx.checkpointStore,
      nodeLauncher, tmuxAdapter: mockTmux,
      claudeResume: mockClaudeResume,
      codexResume: { canResume: vi.fn(() => false), resume: vi.fn() },
    })).orchestrator;

    const result = await restoreOrch.restore(snapshot.id);
    expect(result.ok).toBe(true);
    // (sessionName, resumeType, resumeToken, cwd, resolvedPosture, model, permissionMode, nodeId, effort)
    expect((mockClaudeResume.resume as any).mock.calls[0]![8]).toBe("high");
    expect(JSON.stringify(result)).toContain("this restore launched the seat's saved choice high, not medium from the snapshot");
    expect(ctx.rigRepo.getRig(rig.id)!.nodes.find((n) => n.id === node.id)!.effortChoice).toBe("high");
    ctx.db.close();
  });

  for (const runtime of ["claude-code", "codex"] as const) {
    it(`${runtime}: a seat removed and grown back (new node id, same logical id) keeps its latest choice on restore`, async () => {
      const ctx = setup();
      const rig = ctx.rigRepo.createRig(`regrow-${runtime}`);
      const opts = { runtime, model: runtime === "codex" ? "o3-mini" : "opus", effort: "medium", cwd: WORKSPACE };
      const old = ctx.rigRepo.addNode(rig.id, mintLogicalId("seat"), opts);
      const first = ctx.sessionRegistry.registerSession(old.id, mintSessionName(`seat@regrow-${runtime}`));
      forceSessionStatus(ctx.sessionRegistry, first.id, "running");
      forceStartupStatus(ctx.sessionRegistry, first.id, "ready", new Date().toISOString());
      ctx.db.prepare("UPDATE sessions SET resume_type = ?, resume_token = 'tok-regrow' WHERE id = ?")
        .run(runtime === "codex" ? "codex_id" : "claude_name", first.id);
      const snapshot = ctx.snapshotCapture.captureSnapshot(rig.id, "manual"); // authored medium, no choice

      // The seat is removed and grown back: a new node id under the same logical id, with high saved on it.
      ctx.rigRepo.deleteNode(old.id);
      const regrown = ctx.rigRepo.addNode(rig.id, mintLogicalId("seat"), opts);
      expect(regrown.id).not.toBe(old.id);
      ctx.rigRepo.setNodeEffortChoice(regrown.id, "high");

      const claudeResume = { canResume: vi.fn(() => runtime === "claude-code"), resume: vi.fn(async () => ({ ok: true, code: "resumed" })) } as unknown as ClaudeResumeAdapter;
      const codexResume = { canResume: vi.fn(() => runtime === "codex"), resume: vi.fn(async () => ({ ok: true, code: "resumed" })) } as unknown as CodexResumeAdapter;
      const mockTmux = {
        createSession: vi.fn(async () => ({ ok: true })), killSession: vi.fn(async () => ({ ok: true })),
        listSessions: vi.fn(async () => []), probeSession: probeSessionFromHasSession, hasSession: vi.fn(async () => false),
        sendText: vi.fn(async () => ({ ok: true })), sendKeys: vi.fn(async () => ({ ok: true })),
        listWindows: vi.fn(async () => []), listPanes: vi.fn(async () => []), getPaneCommand: vi.fn(async () => runtime === "codex" ? "codex" : "claude"),
      } as any;
      const nodeLauncher = new NodeLauncher({ seatWriter: new SqliteSeatWriter(ctx.db, ctx.sessionRegistry), launchGenerations: testLaunchGenerations(ctx.db, ctx.sessionRegistry), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, db: ctx.db, rigRepo: ctx.rigRepo, sessionRegistry: ctx.sessionRegistry, sessionRecords: new SqliteSessionRecords(ctx.sessionRegistry.db), eventBus: ctx.eventBus, tmuxAdapter: mockTmux });
      const restoreOrch = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(ctx.db), seatHistory: testSeatHistory(ctx.db), seatInventoryFacts: testSeatInventoryFacts(ctx.db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(ctx.db)), ...testSeatStartupPorts(ctx.db), seatWriter: new SqliteSeatWriter(ctx.db, ctx.sessionRegistry), outboxPorts: testOutboxPorts(ctx.db), host: fixedHostEnvironment(),
        db: ctx.db, composedRigRepo: ctx.composedRigRepo, sessionRecords: new SqliteSessionRecords(ctx.sessionRegistry.db), eventBus: ctx.eventBus,
        snapshotRepo: ctx.snapshotRepo, snapshotCapture: ctx.snapshotCapture, checkpointStore: ctx.checkpointStore,
        nodeLauncher, tmuxAdapter: mockTmux, claudeResume, codexResume,
      })).orchestrator;

      const result = await restoreOrch.restore(snapshot.id);
      expect(result.ok).toBe(true);
      const calls = ((runtime === "codex" ? codexResume : claudeResume).resume as any).mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      // Effort: Codex resume argument 7, Claude resume argument 8.
      expect(calls[0]![runtime === "codex" ? 7 : 8]).toBe("high");
      expect(JSON.stringify(result)).toContain("this restore launched the seat's saved choice high, not medium from the snapshot");
      ctx.db.close();
    });
  }

  it("a choice cleared after the snapshot stays cleared: restore launches the snapshot's authored effort, silently", async () => {
    const ctx = setup();
    const rig = ctx.rigRepo.createRig("prec-clear");
    const node = ctx.rigRepo.addNode(rig.id, mintLogicalId("coder"), { runtime: "codex", model: "o3-mini", effort: "medium", cwd: WORKSPACE });
    ctx.rigRepo.setNodeEffortChoice(node.id, "high"); // the snapshot holds the choice high
    const session = ctx.sessionRegistry.registerSession(node.id, mintSessionName("coder@prec-clear"));
    forceSessionStatus(ctx.sessionRegistry, session.id, "running");
    forceStartupStatus(ctx.sessionRegistry, session.id, "ready", new Date().toISOString());
    ctx.db.prepare("UPDATE sessions SET resume_type = 'codex_id', resume_token = 'sess-codex-2' WHERE id = ?").run(session.id);
    const snapshot = ctx.snapshotCapture.captureSnapshot(rig.id, "manual");
    ctx.rigRepo.setNodeEffortChoice(node.id, null); // then cleared: the latest explicit act
    const mockCodexResume = { canResume: vi.fn(() => true), resume: vi.fn(async () => ({ ok: true, code: "resumed" })) } as unknown as CodexResumeAdapter;
    const mockTmux = {
      createSession: vi.fn(async () => ({ ok: true })), killSession: vi.fn(async () => ({ ok: true })),
      listSessions: vi.fn(async () => []), probeSession: probeSessionFromHasSession, hasSession: vi.fn(async () => false),
      sendText: vi.fn(async () => ({ ok: true })), sendKeys: vi.fn(async () => ({ ok: true })),
      listWindows: vi.fn(async () => []), listPanes: vi.fn(async () => []), getPaneCommand: vi.fn(async () => "codex"),
    } as any;
    const nodeLauncher = new NodeLauncher({ seatWriter: new SqliteSeatWriter(ctx.db, ctx.sessionRegistry), launchGenerations: testLaunchGenerations(ctx.db, ctx.sessionRegistry), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, db: ctx.db, rigRepo: ctx.rigRepo, sessionRegistry: ctx.sessionRegistry, sessionRecords: new SqliteSessionRecords(ctx.sessionRegistry.db), eventBus: ctx.eventBus, tmuxAdapter: mockTmux });
    const restoreOrch = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(ctx.db), seatHistory: testSeatHistory(ctx.db), seatInventoryFacts: testSeatInventoryFacts(ctx.db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(ctx.db)), ...testSeatStartupPorts(ctx.db), seatWriter: new SqliteSeatWriter(ctx.db, ctx.sessionRegistry), outboxPorts: testOutboxPorts(ctx.db), host: fixedHostEnvironment(),
      db: ctx.db, composedRigRepo: ctx.composedRigRepo, sessionRecords: new SqliteSessionRecords(ctx.sessionRegistry.db), eventBus: ctx.eventBus,
      snapshotRepo: ctx.snapshotRepo, snapshotCapture: ctx.snapshotCapture, checkpointStore: ctx.checkpointStore,
      nodeLauncher, tmuxAdapter: mockTmux,
      claudeResume: { canResume: vi.fn(() => false), resume: vi.fn() },
      codexResume: mockCodexResume,
    })).orchestrator;
    const result = await restoreOrch.restore(snapshot.id);
    expect(result.ok).toBe(true);
    expect((mockCodexResume.resume as any).mock.calls[0]![7]).toBe("medium");
    expect(JSON.stringify(result)).not.toContain("saved choice");
    expect(ctx.rigRepo.getRig(rig.id)!.nodes.find((n) => n.id === node.id)!.effortChoice ?? null).toBeNull();
    ctx.db.close();
  });

  it("spec refresh rewrites the authored effort and keeps the saved choice", () => {
    const ctx = setup();
    const rig = ctx.rigRepo.createRig("prec-refresh");
    const node = ctx.rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code", effort: "medium", cwd: "/w" });
    ctx.rigRepo.setNodeEffortChoice(node.id, "high");
    const deps = withSeatEffortReads({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, env: process.env, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { io: NODE_PATH_JUDGE_IO }, testSharedDocsRigsRoot),
      db: ctx.db, inventory: inventoryOver(ctx.db), rigRepo: ctx.rigRepo, podRepo: ctx.podRepo, sessionRegistry: ctx.sessionRegistry, sessionRecords: new SqliteSessionRecords(ctx.sessionRegistry.db), eventBus: ctx.eventBus,
      nodeLauncher: { db: ctx.db } as any, startupOrchestrator: {} as any, fsOps: lexicalAgentFs(mockFs()), adapters: {}, tmuxAdapter: {} as any,
    });
    const savedEffort = vi.spyOn(deps.seatEffortReads, "savedEffortOf");
    const instantiator = podRigInstantiatorOverSqlite(deps);
    (instantiator as any).updateNodeResolvedConfig(node.id, {
      restorePolicy: "checkpoint_only", resolvedSpecName: "w", resolvedSpecVersion: "1", resolvedSpecHash: "sha256:x", effort: "low",
    });
    expect(savedEffort).toHaveBeenCalledWith(node.id);
    const refreshed = ctx.rigRepo.getRig(rig.id)!.nodes.find((n) => n.id === node.id)!;
    expect(refreshed).toMatchObject({ restorePolicy: "checkpoint_only", resolvedSpecName: "w", resolvedSpecVersion: "1", resolvedSpecHash: "sha256:x" });
    expect(refreshed.effort).toBe("low");
    expect(refreshed.effortChoice).toBe("high");
    ctx.db.close();
  });
});
