import { systemClock } from "../src/adapters/system-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
// workspaces-siv6.5: RED-first fake-runtime regression suite covering BOTH defects:
//   Defect A: launch, seat status/ps, and in-place restart report a seat ready when its
//             runtime exited at start (hc terminal finished with reason "exited").
//   Defect B: launch, seat status/ps, and in-place restart report a seat ready when a
//             resumed conversation posts no activity hook (leaving generation_mismatch /
//             stale pre-restart hook in AgentActivityStore).
// Uses ONLY fakes and in-memory SQLite — zero live seats, zero real Codex login, zero Sparky access.
import { describe, expect, it, vi, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { CodexRuntimeAdapter, type CodexAdapterFsOps } from "../src/adapters/codex-runtime-adapter.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { nodeGeneratedFileHygieneFiles } from "../src/adapters/node-generated-file-hygiene-files.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { createSqliteInPlaceRestartStore } from "../src/adapters/node-in-place-restart-io.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { seatId } from "../src/domain/seat/ports.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { SeatInventoryService } from "../src/domain/node-inventory.js";
import { SeatStatusService } from "../src/domain/seat-status-service.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { sqliteSeatLifecycleStore } from "../src/adapters/sqlite-seat-lifecycle-ports.js";
import { SqliteSeatStartupRecords } from "../src/adapters/sqlite-seat-startup-records.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { SqliteSnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { CodexInPlaceRestart, type InPlaceRestartIo, type InPlaceRestartTarget } from "../src/domain/seat-restart-in-place.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { instantOf, timeTextOf } from "../src/domain/time-values.js";
import type { NodeId } from "../src/domain/node-id.js";
import type { SessionName } from "../src/domain/session-name.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { RuntimeAdapter, NodeBinding, ReadinessResult, HarnessLaunchResult } from "../src/domain/runtime-adapter.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { SeededSeatIdentityStore } from "./helpers/seeded-seat-identity-store.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { fixedHostEnvironment, launchHostOf } from "./helpers/host-environment.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { must } from "./helpers/must.js";

const testAttachCommand = (_kind: string, name: string) => `hc attach ${name}`;

const openedDbs: Database.Database[] = [];

afterEach(() => {
  for (const db of openedDbs.splice(0)) {
    if (db.open) db.close();
  }
});

const EMPTY_PLAN = {
  runtime: "codex",
  cwd: "/tmp",
  entries: [],
  startup: { files: [], actions: [] },
  conflicts: [],
  noOps: [],
  diagnostics: [],
};

function makeDb(): Database.Database {
  const db = createFullTestDb();
  openedDbs.push(db);
  return db;
}

const STUB_CODEX_FS = stubOf<CodexAdapterFsOps>({});

function makeBinding(nodeId: NodeId, tmuxSession: SessionName, tmuxPane: string, launchGeneration?: string): NodeBinding {
  return {
    id: `binding-${tmuxPane}`,
    nodeId,
    tmuxSession,
    tmuxWindow: null,
    tmuxPane,
    cwd: "/tmp",
    updatedAt: timeTextOf("2026-12-15T11:00:00Z"),
    ...(launchGeneration ? { launchGeneration } : {}),
  };
}

const CODEX_TUI_BANNER = [
  "╭──────────────────────────────────────────╮",
  "│ >_ OpenAI Codex (v0.139.0)               │",
  "╰──────────────────────────────────────────╯",
  "› Ask Codex to do anything",
  "  ? for shortcuts",
].join("\n");

const REVOKED_TOKEN_ERROR = [
  "Error: account/read failed during TUI bootstrap: account/read failed: Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again. (code -32603)",
].join("\n");

function fakeEndedHcTmux(screenText: string): TmuxAdapter {
  return stubOf<TmuxAdapter>({
    hostKind: "hc",
    hasSession: vi.fn().mockResolvedValue(false),
    probeSession: vi.fn().mockResolvedValue({ state: "absent" }),
    getPaneCommand: vi.fn().mockResolvedValue(null),
    getPanePid: vi.fn().mockResolvedValue(null),
    listPanes: vi.fn().mockResolvedValue([]),
    isPaneDead: vi.fn().mockResolvedValue(true),
    capturePaneScreen: vi.fn().mockResolvedValue(screenText),
    capturePaneContent: vi.fn().mockResolvedValue(screenText),
    capturePaneHistory: vi.fn().mockResolvedValue(screenText),
    sendShellCommand: vi.fn().mockResolvedValue({ ok: true }),
    launchAnchor: vi.fn().mockReturnValue(undefined),
    launchMarker: vi.fn().mockReturnValue(undefined),
    launchScreenReset: vi.fn().mockReturnValue(undefined),
  });
}

describe("workspaces-siv6.5: dead-at-start and resumed-without-activity-hook readiness defects", () => {
  it("Defect A1a: CodexRuntimeAdapter.verifyResumeInPane fails fast on an ended hc terminal even if finished screen shows Codex TUI", async () => {
    const tmux = fakeEndedHcTmux(CODEX_TUI_BANNER);
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: STUB_CODEX_FS,
      sleep: async () => { await Promise.resolve(); },
    });
    const res = await adapter.verifyResumeInPane(
      mintSessionName("build-impl@openrig"),
      "01a25f03-0000-7000-8000-000000000001",
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.recovery).toBe("attention_required");
      expect(res.error.toLowerCase()).toMatch(/exited|terminal ended/);
    }
  });

  it("Defect A1b: CodexRuntimeAdapter.verifyResumeInPane fails fast on an ended hc terminal with generic exit output (0 retry sleeps)", async () => {
    const tmux = fakeEndedHcTmux("codex: fatal bootstrap error (exit 1)\n");
    const sleepSpy = vi.fn().mockResolvedValue(undefined);
    const adapter = new CodexRuntimeAdapter({
      tmux,
      fsOps: STUB_CODEX_FS,
      sleep: sleepSpy,
    });
    const res = await adapter.verifyResumeInPane(
      mintSessionName("build-impl@openrig"),
      "01a25f03-0000-7000-8000-000000000001",
    );
    expect(res.ok).toBe(false);
    // Must fail fast on attempt 0 — zero retry sleeps polling a finished hc terminal!
    expect(sleepSpy).toHaveBeenCalledTimes(0);
    if (!res.ok) {
      expect(res.recovery).toBe("attention_required");
      expect(res.error.toLowerCase()).toMatch(/exited|terminal ended/);
    }
  });

  it("Defect A1c: legacy CodexResumeAdapter.resume fails fast on an ended hc terminal even if finished screen shows Codex TUI", async () => {
    const tmux = fakeEndedHcTmux(CODEX_TUI_BANNER);
    const adapter = new CodexResumeAdapter(tmux, {
      sleep: async () => { await Promise.resolve(); },
      pollMs: 1,
      maxWaitMs: 5,
      detectVersion: () => Promise.resolve({ kind: "ok", version: "0.166.0" }),
      detectDaemonSupport: () => Promise.resolve({ kind: "supported" }),
    });
    const res = await adapter.resume(
      mintSessionName("build-impl@openrig"),
      "codex_id",
      "01a25f03-0000-7000-8000-000000000001",
      "/tmp",
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("resume_failed");
      expect(res.message.toLowerCase()).toMatch(/exited|terminal ended/);
    }
  });

  it("Defect A2: StartupOrchestrator fails fast (never writes ready) when fake runtime exits at start on hc", async () => {
    const db = makeDb();
    const composedRig = composeRigRepository(db);
    const rig = composedRig.repository.createRig("siv65-dead");
    const node = composedRig.repository.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "codex", cwd: "/tmp" });
    const sessionRecords = new SqliteSessionRecords(db);
    const sessionRegistry = new SessionRegistry(sessionRecords);
    const seatWriter = new SqliteSeatWriter(db, sessionRegistry);
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const sessName = mintSessionName("build-impl@siv65-dead");
    const session = sessionRegistry.registerSession(node.id, sessName);
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: sessName, terminalAddress: "t17y", attachmentType: "hc" });

    // Fake hc terminal: finished ("absent") at checkReady with generic exit output (no auth banner)!
    const tmux = fakeEndedHcTmux("codex: exited immediately (code 1)\n");
    const codexAdapter = new CodexRuntimeAdapter({ tmux, fsOps: STUB_CODEX_FS, sleep: async () => { await Promise.resolve(); } });
    const fakeExitingAdapter = stubOf<RuntimeAdapter>({
      runtime: "codex",
      project: vi.fn().mockResolvedValue({ projected: [], warnings: [], failed: [] }),
      launchHarness: vi.fn().mockResolvedValue({ ok: true } satisfies HarnessLaunchResult),
      checkReady: (b: NodeBinding) => codexAdapter.checkReady(b),
      deliverStartup: vi.fn().mockResolvedValue({ delivered: 0, failed: [], warnings: [] }),
    });

    const orchestrator = composeStartupOrchestrator(composedRig, { clock: systemClock, monotonicClock: { nowMs: () => Date.now() },
      db,
      launchObservations: new SqliteAppliedLaunchObservations(db),
      seatInventoryFacts: testSeatInventoryFacts(db),
      seatHistory: testSeatHistory(db),
      seatWriter,
      outboxPorts: testOutboxPorts(db),
      nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
      sessionRecords,
      eventBus,
      tmuxAdapter: tmux,
      host: fixedHostEnvironment(),
      readFile: () => "",
      guardedRead: nodeGuardedReadOps,
      sleep: async () => { await Promise.resolve(); },
    });

    const started = Date.now();
    const res = await orchestrator.startNode({
      rigId: rig.id,
      nodeId: node.id,
      sessionId: session.id,
      binding: makeBinding(node.id, sessName, "t17y"),
      adapter: fakeExitingAdapter,
      plan: EMPTY_PLAN,
      resolvedStartupFiles: [],
      startupActions: [],
      isRestore: false,
      sessionName: sessName,
      readinessTimeoutMs: 2_500,
    });
    const elapsedMs = Date.now() - started;

    expect(res.ok).toBe(false);
    expect(res.startupStatus).not.toBe("ready");
    // Must fail fast when hc terminal already ended, NOT burn the full 2.5s readinessTimeoutMs!
    expect(elapsedMs).toBeLessThan(800);
    if (!res.ok) {
      expect(res.errors.join(" ").toLowerCase()).toMatch(/exited|terminal ended/);
    }
    const row = db.prepare("SELECT startup_status FROM sessions WHERE id = ?").get(session.id) as { startup_status: string };
    expect(row.startup_status).not.toBe("ready");
  });

  it("Defect A2b: StartupOrchestrator never marks ready if hc terminal exits right after checkReady before markStartup", async () => {
    const db = makeDb();
    const composedRig = composeRigRepository(db);
    const rig = composedRig.repository.createRig("siv65-post");
    const node = composedRig.repository.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "codex", cwd: "/tmp" });
    const sessionRecords = new SqliteSessionRecords(db);
    const sessionRegistry = new SessionRegistry(sessionRecords);
    const seatWriter = new SqliteSeatWriter(db, sessionRegistry);
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const sessName = mintSessionName("build-impl@siv65-post");
    const session = sessionRegistry.registerSession(node.id, sessName);
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: sessName, terminalAddress: "t17z", attachmentType: "hc" });

    // Terminal is live during checkReady, then finishes ("absent") right before markStartup("ready")!
    let ended = false;
    const tmux = stubOf<TmuxAdapter>({
      hostKind: "hc",
      hasSession: vi.fn().mockImplementation(() => Promise.resolve(!ended)),
      probeSession: vi.fn().mockImplementation(() => Promise.resolve(ended ? { state: "absent" } : { state: "present" })),
      capturePaneContent: vi.fn().mockResolvedValue(REVOKED_TOKEN_ERROR),
      capturePaneScreen: vi.fn().mockResolvedValue(REVOKED_TOKEN_ERROR),
      launchAnchor: vi.fn().mockReturnValue(undefined),
      launchMarker: vi.fn().mockReturnValue(undefined),
      launchScreenReset: vi.fn().mockReturnValue(undefined),
    });

    const adapter = stubOf<RuntimeAdapter>({
      runtime: "codex",
      project: vi.fn().mockResolvedValue({ projected: [], warnings: [], failed: [] }),
      launchHarness: vi.fn().mockResolvedValue({ ok: true }),
      checkReady: vi.fn().mockImplementation((): Promise<ReadinessResult> => {
        ended = true; // exits immediately after first ready observation
        return Promise.resolve({ ready: true });
      }),
      deliverStartup: vi.fn().mockResolvedValue({ delivered: 0, failed: [], warnings: [] }),
    });

    const orchestrator = composeStartupOrchestrator(composedRig, { clock: systemClock, monotonicClock: { nowMs: () => Date.now() },
      db,
      launchObservations: new SqliteAppliedLaunchObservations(db),
      seatInventoryFacts: testSeatInventoryFacts(db),
      seatHistory: testSeatHistory(db),
      seatWriter,
      outboxPorts: testOutboxPorts(db),
      nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
      sessionRecords,
      eventBus,
      tmuxAdapter: tmux,
      host: fixedHostEnvironment(),
      readFile: () => "",
      guardedRead: nodeGuardedReadOps,
      sleep: async () => { await Promise.resolve(); },
    });

    const res = await orchestrator.startNode({
      rigId: rig.id,
      nodeId: node.id,
      sessionId: session.id,
      binding: makeBinding(node.id, sessName, "t17z"),
      adapter,
      plan: EMPTY_PLAN,
      resolvedStartupFiles: [],
      startupActions: [],
      isRestore: false,
      sessionName: sessName,
      readinessTimeoutMs: 5_000,
    });

    expect(res.ok).toBe(false);
    expect(res.startupStatus).not.toBe("ready");
    if (!res.ok) {
      expect(res.errors.join(" ").toLowerCase()).toMatch(/exited|terminal ended/);
    }
    const row = db.prepare("SELECT startup_status FROM sessions WHERE id = ?").get(session.id) as { startup_status: string };
    expect(row.startup_status).not.toBe("ready");
  });

  it("G59 regression: StartupOrchestrator retries transient runner_exited (stale hc foreground sh lag) while hc terminal is live", async () => {
    const db = makeDb();
    const composedRig = composeRigRepository(db);
    const rig = composedRig.repository.createRig("siv65-g59-live-hc");
    const node = composedRig.repository.addNode(rig.id, mintLogicalId("work.worker"), { runtime: "stub", cwd: "/tmp" });
    const sessionRecords = new SqliteSessionRecords(db);
    const sessionRegistry = new SessionRegistry(sessionRecords);
    const sessName = mintSessionName("work-worker@siv65-g59-live-hc");
    const session = sessionRegistry.registerSession(node.id, sessName);
    const eventBus = new EventBus(new SqliteRigEventLog(db));

    // Terminal is LIVE on hc (probeSession -> present), so runnerTerminalEnded is false.
    const tmux = stubOf<TmuxAdapter>({
      hostKind: "hc",
      hasSession: vi.fn().mockResolvedValue(true),
      probeSession: vi.fn().mockResolvedValue({ state: "present" }),
      capturePaneContent: vi.fn().mockResolvedValue("[stub] ready — awaiting prompt"),
      sendText: vi.fn().mockResolvedValue({ ok: true }),
      sendKeys: vi.fn().mockResolvedValue({ ok: true }),
    });

    // Poll 1 simulates hc foreground.name lag ("sh") during waitForReady; poll 2 reports ready;
    // poll 3 simulates transient foreground.name lag during post-delivery check while hc terminal is STILL live.
    let checks = 0;
    const adapter = stubOf<RuntimeAdapter>({
      runtime: "stub",
      project: vi.fn().mockResolvedValue({ projected: [], skipped: [], failed: [], warnings: [] }),
      launchHarness: vi.fn().mockResolvedValue({ ok: true }),
      checkReady: vi.fn().mockImplementation(() => {
        checks += 1;
        if (checks === 1 || checks === 3) {
          return Promise.resolve({
            ready: false,
            code: "runner_exited",
            reason: "stub readiness is stale; the pane is back at a shell",
          });
        }
        return Promise.resolve({ ready: true });
      }),
      deliverStartup: vi.fn().mockResolvedValue({ delivered: 1, failed: [], warnings: [] }),
    });

    const orchestrator = composeStartupOrchestrator(composedRig, { clock: systemClock, monotonicClock: { nowMs: () => Date.now() },
      db,
      launchObservations: new SqliteAppliedLaunchObservations(db),
      seatInventoryFacts: testSeatInventoryFacts(db),
      seatHistory: testSeatHistory(db),
      seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      outboxPorts: testOutboxPorts(db),
      nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
      sessionRecords,
      eventBus,
      tmuxAdapter: tmux,
      host: fixedHostEnvironment(),
      readFile: () => "role text",
      guardedRead: nodeGuardedReadOps,
      sleep: async () => { await Promise.resolve(); },
    });

    const res = await orchestrator.startNode({
      rigId: rig.id,
      nodeId: node.id,
      sessionId: session.id,
      binding: makeBinding(node.id, sessName, "t18a"),
      adapter,
      plan: EMPTY_PLAN,
      resolvedStartupFiles: [{
        orientation: "role",
        path: "role.md",
        absolutePath: "/tmp/role.md",
        ownerRoot: "/tmp",
        deliveryHint: "send_text",
        required: true,
        appliesOn: ["fresh_start"],
      }],
      startupActions: [],
      isRestore: false,
      sessionName: sessName,
      readinessTimeoutMs: 5_000,
    });

    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(res.startupStatus).toBe("ready");
    expect(checks).toBe(3);
  });

  it("Defect A5: NodeInventory (rig ps) and SeatStatusService (rig seat status) project detached (never lifecycleState=ready) when hc terminal is session_missing, keeping stored startupStatus per fmfe/yt0e", () => {
    const db = makeDb();
    const composedRig = composeRigRepository(db);
    const rig = composedRig.repository.createRig("siv65-status");
    const node = composedRig.repository.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "codex", cwd: "/tmp" });
    const sessionRecords = new SqliteSessionRecords(db);
    const sessionRegistry = new SessionRegistry(sessionRecords);
    const sessName = mintSessionName("build-impl@siv65-status");
    const session = sessionRegistry.registerSession(node.id, sessName);
    forceSessionStatus(sessionRegistry, session.id, "running");
    forceStartupStatus(sessionRegistry, session.id, "ready");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: sessName, terminalAddress: "t17y", attachmentType: "hc" });

    new SeededSeatIdentityStore(db).upsert({
      nodeId: node.id,
      sessionName: sessName,
      verdict: "pane_missing",
      reason: "session_missing",
      evidenceSource: "tmux_session",
      evidence: { registeredPane: "t17y", observedPid: null, observedCommand: null, matchedLayer: null },
      observedAt: instantOf(new Date(Date.now() + 1_000)),
    });

    const inventory = new SeatInventoryService({
      facts: testSeatInventoryFacts(db),
      attachCommand: testAttachCommand,
    });
    const entries = inventory.ofRig(rig.id);
    expect(entries).toHaveLength(1);
    expect(must(entries[0]).sessionStatus).toBe("detached");
    expect(must(entries[0]).lifecycleState).toBe("detached");
    expect(must(entries[0]).storedStartupStatus).toBe("ready");
    // Per workspaces-fmfe & yt0e class B: confirmed missing session projects detached while keeping stored startupStatus.
    expect(must(entries[0]).startupStatus).toBe("ready");

    const statusSvc = new SeatStatusService({
      rigRepo: composedRig.repository,
      eventLog: new SqliteRigEventLog(db),
      inventory,
      nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
      launchObservations: new SqliteAppliedLaunchObservations(db),
    });
    const status = statusSvc.getStatus(sessName);
    expect(status.ok).toBe(true);
    if (status.ok) {
      expect(status.status.session_status).toBe("detached");
      expect(status.status.session_reason).toBe("session_missing");
      expect(status.status.startup_status).toBe("ready");
    }
  });

  it("Defect B1 & B3: resumed conversation posting no activity hook (generation_mismatch) is NOT reported ready by StartupOrchestrator, rig ps, or rig seat status", async () => {
    const db = makeDb();
    const composedRig = composeRigRepository(db);
    const rig = composedRig.repository.createRig("siv65-hooks");
    const node = composedRig.repository.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "codex", cwd: "/tmp" });
    const sessionRecords = new SqliteSessionRecords(db);
    const sessionRegistry = new SessionRegistry(sessionRecords);
    const seatWriter = new SqliteSeatWriter(db, sessionRegistry);
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const sessName = mintSessionName("build-impl@siv65-hooks");

    // Tenure 1 (prior occupant) posted a hook under gen1.
    const sess1 = sessionRegistry.registerSession(node.id, sessName, "initial", "gen-prior-1");
    forceSessionStatus(sessionRegistry, sess1.id, "exited");
    const activityStore = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()),
      sessions: new SqliteAgentActivitySessions(db, sessionRecords.sessionNameLookup),
      eventBus,
      resolveOccupantGeneration: (nId) => sessionRecords.currentTenureOf(nId)?.generationUuid ?? null,
      isRegisteredOccupantGeneration: (nId, gen) => sessionRecords.generationRegisteredOn(nId, gen),
    });
    activityStore.recordHookEvent({
      sessionName: sessName,
      hookEvent: "Stop",
      generation: "gen-prior-1",
      runtime: "codex",
      occurredAt: new Date(Date.now() - 30_000).toISOString(),
    });

    // Tenure 2 (resumed conversation) launches under gen2, reaches Codex composer, posts ZERO hooks!
    const sess2 = sessionRegistry.registerSession(node.id, sessName, "handover", "gen-resumed-2", false, true);
    forceSessionStatus(sessionRegistry, sess2.id, "running");
    updateResumeToken(sessionRegistry, sess2.id, "codex_id", "01a25f03-0000-7000-8000-000000000002");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: sessName, terminalAddress: "t180", attachmentType: "hc" });

    // Confirm activityStore sees generation_mismatch right now.
    expect(activityStore.getLatestForNode({ nodeId: node.id, sessionName: sessName })?.reason).toBe("generation_mismatch");

    const liveTmux = stubOf<TmuxAdapter>({
      hostKind: "hc",
      hasSession: vi.fn().mockResolvedValue(true),
      probeSession: vi.fn().mockResolvedValue({ state: "present" }),
      getPaneCommand: vi.fn().mockResolvedValue("codex"),
      capturePaneScreen: vi.fn().mockResolvedValue(CODEX_TUI_BANNER),
      capturePaneContent: vi.fn().mockResolvedValue(CODEX_TUI_BANNER),
      launchAnchor: vi.fn().mockReturnValue(undefined),
      launchMarker: vi.fn().mockReturnValue(undefined),
      launchScreenReset: vi.fn().mockReturnValue(undefined),
    });

    const silentResumeAdapter = stubOf<RuntimeAdapter>({
      runtime: "codex",
      project: vi.fn().mockResolvedValue({ projected: [], warnings: [], failed: [] }),
      launchHarness: vi.fn().mockResolvedValue({ ok: true, resumeToken: "01a25f03-0000-7000-8000-000000000002", resumeType: "codex_id" }),
      checkReady: vi.fn().mockResolvedValue({ ready: true }),
      deliverStartup: vi.fn().mockResolvedValue({ delivered: 0, failed: [], warnings: [] }),
    });

    const orchestrator = composeStartupOrchestrator(composedRig, { clock: systemClock, monotonicClock: { nowMs: () => Date.now() },
      db,
      launchObservations: new SqliteAppliedLaunchObservations(db),
      seatInventoryFacts: testSeatInventoryFacts(db),
      seatHistory: testSeatHistory(db),
      seatWriter,
      outboxPorts: testOutboxPorts(db),
      nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
      sessionRecords,
      eventBus,
      tmuxAdapter: liveTmux,
      host: fixedHostEnvironment(),
      readFile: () => "",
      guardedRead: nodeGuardedReadOps,
      sleep: async () => { await Promise.resolve(); },
      activityStore,
    });

    const launchRes = await orchestrator.startNode({
      rigId: rig.id,
      nodeId: node.id,
      sessionId: sess2.id,
      binding: makeBinding(node.id, sessName, "t180"),
      adapter: silentResumeAdapter,
      plan: EMPTY_PLAN,
      resolvedStartupFiles: [],
      startupActions: [],
      isRestore: true,
      resumeToken: "01a25f03-0000-7000-8000-000000000002",
      resumeType: "codex_id",
      sessionName: sessName,
    });

    // Must NOT report ready while resumed occupant posted no activity hook (generation_mismatch)!
    expect(launchRes.ok).toBe(false);
    expect(launchRes.startupStatus).toBe("attention_required");

    // Even if DB still holds startup_status='ready', NodeInventory (rig ps) & SeatStatusService MUST downrank on generation_mismatch!
    forceStartupStatus(sessionRegistry, sess2.id, "ready");
    const inventory = new SeatInventoryService({
      facts: testSeatInventoryFacts(db),
      attachCommand: testAttachCommand,
      activityStore,
    });
    const mismatchEntry = must(inventory.ofRig(rig.id)[0]);
    expect(mismatchEntry.startupStatus).toBe("attention_required");
    // Both startupStatus AND lifecycleState must downrank consistently on generation_mismatch!
    expect(mismatchEntry.lifecycleState).toBe("attention_required");

    const statusSvc = new SeatStatusService({
      rigRepo: composedRig.repository,
      eventLog: new SqliteRigEventLog(db),
      inventory,
      nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
      launchObservations: new SqliteAppliedLaunchObservations(db),
    });
    const status = statusSvc.getStatus(sessName);
    expect(status.ok).toBe(true);
    if (status.ok) {
      expect(status.status.startup_status).toBe("attention_required");
    }

    // Control: once the new occupant posts a SessionStart hook for gen-resumed-2, both startupStatus and lifecycleState become ready/running!
    activityStore.recordHookEvent({
      sessionName: sessName,
      hookEvent: "SessionStart",
      generation: "gen-resumed-2",
      runtime: "codex",
      occurredAt: new Date().toISOString(),
    });
    const recoveredEntry = must(inventory.ofRig(rig.id)[0]);
    expect(recoveredEntry.startupStatus).toBe("ready");
    expect(recoveredEntry.lifecycleState).toBe("running");
  });

  // workspaces-39r49 batch 10 (siv6.5 R2 M2): activityMismatchDownranks must check projected sessionStatus === "running",
  // not stored row.sessionStatus, so a confirmed-missing (detached) seat with a latest generation_mismatch keeps its stored startupStatus.
  it("confirmed-missing seat projected detached with generation_mismatch keeps stored startupStatus instead of downranking (workspaces-39r49 b10 siv6.5 M2)", () => {
    const db = makeDb();
    const composedRig = composeRigRepository(db);
    const rig = composedRig.repository.createRig("siv65-detached-mismatch");
    const node = composedRig.repository.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "codex", cwd: "/tmp" });
    const sessionRecords = new SqliteSessionRecords(db);
    const sessionRegistry = new SessionRegistry(sessionRecords);
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const sessName = mintSessionName("build-impl@siv65-detached-mismatch");

    const sess1 = sessionRegistry.registerSession(node.id, sessName, "initial", "gen-prior-1");
    forceSessionStatus(sessionRegistry, sess1.id, "exited");
    const activityStore = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()),
      sessions: new SqliteAgentActivitySessions(db, sessionRecords.sessionNameLookup),
      eventBus,
      resolveOccupantGeneration: (nId) => sessionRecords.currentTenureOf(nId)?.generationUuid ?? null,
      isRegisteredOccupantGeneration: (nId, gen) => sessionRecords.generationRegisteredOn(nId, gen),
    });
    activityStore.recordHookEvent({
      sessionName: sessName,
      hookEvent: "Stop",
      generation: "gen-prior-1",
      runtime: "codex",
      occurredAt: "2026-12-15T11:00:00.000Z",
    });

    const sess2 = sessionRegistry.registerSession(node.id, sessName, "handover", "gen-resumed-2", false, true);
    forceSessionStatus(sessionRegistry, sess2.id, "running");
    forceStartupStatus(sessionRegistry, sess2.id, "ready");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: sessName, terminalAddress: "t181", attachmentType: "hc" });
    expect(activityStore.getLatestForNode({ nodeId: node.id, sessionName: sessName })?.reason).toBe("generation_mismatch");

    new SeededSeatIdentityStore(db).upsert({
      nodeId: node.id,
      sessionName: sessName,
      verdict: "pane_missing",
      reason: "session_missing",
      evidenceSource: "tmux_session",
      evidence: { registeredPane: "t181", observedPid: null, observedCommand: null, matchedLayer: null },
      observedAt: instantOf(new Date("2099-01-01T00:00:00.000Z")),
    });

    const inventory = new SeatInventoryService({
      facts: testSeatInventoryFacts(db),
      attachCommand: testAttachCommand,
      activityStore,
    });
    const entry = must(inventory.ofRig(rig.id)[0]);
    expect(entry.storedSessionStatus).toBe("running");
    expect(entry.sessionStatus).toBe("detached");
    expect(entry.lifecycleState).toBe("detached");
    expect(entry.storedStartupStatus).toBe("ready");
    expect(entry.startupStatus).toBe("ready");
  });

  it("Defect A4 & B2: CodexInPlaceRestart does NOT leave startup_status=ready when replacement exits at start or posts no activity hook", async () => {
    const db = makeDb();
    const composedRig = composeRigRepository(db);
    const rig = composedRig.repository.createRig("siv65-restart");
    const node = composedRig.repository.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "codex", cwd: "/tmp" });
    const sessionRecords = new SqliteSessionRecords(db);
    const sessionRegistry = new SessionRegistry(sessionRecords);
    const seatWriter = new SqliteSeatWriter(db, sessionRegistry);
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const sessName = mintSessionName("build-impl@siv65-restart");
    const token = "01a25f03-0000-7000-8000-000000000003";

    // Prior tenure posted hook under gen-old; current tenure is gen-cur with ZERO hooks (generation_mismatch).
    const s1 = sessionRegistry.registerSession(node.id, sessName, "initial", "gen-old");
    forceSessionStatus(sessionRegistry, s1.id, "exited");
    const activityStore = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()),
      sessions: new SqliteAgentActivitySessions(db, sessionRecords.sessionNameLookup),
      eventBus,
      resolveOccupantGeneration: (nId) => sessionRecords.currentTenureOf(nId)?.generationUuid ?? null,
      isRegisteredOccupantGeneration: (nId, gen) => sessionRecords.generationRegisteredOn(nId, gen),
    });
    activityStore.recordHookEvent({
      sessionName: sessName,
      hookEvent: "UserPromptSubmit",
      generation: "gen-old",
      runtime: "codex",
      occurredAt: new Date(Date.now() - 60_000).toISOString(),
    });

    const s2 = sessionRegistry.registerSession(node.id, sessName, "handover", "gen-cur", false, true);
    forceSessionStatus(sessionRegistry, s2.id, "running");
    forceStartupStatus(sessionRegistry, s2.id, "ready");
    updateResumeToken(sessionRegistry, s2.id, "codex_id", token);
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: sessName, terminalAddress: "t1", attachmentType: "hc" });

    let stoppedOld = false;
    let respawned = false;
    const oldProc: NativeProcessRow = {
      pid: 201,
      ppid: 100,
      pgid: 100,
      tpgid: 100,
      executableName: "codex",
      command: `/usr/local/bin/codex --no-daemon resume ${token}`,
      startedAt: "Mon Dec 15 11:00:00 2026",
    };
    const newProc: NativeProcessRow = {
      pid: 302,
      ppid: 1,
      pgid: 302,
      tpgid: 302,
      executableName: "codex",
      command: `/usr/local/bin/codex --no-daemon resume ${token}`,
      startedAt: "Mon Dec 15 11:37:37 2026",
    };

    const tmux = stubOf<TmuxAdapter>({
      hostKind: "hc",
      hasSession: vi.fn().mockImplementation(() => Promise.resolve(!stoppedOld || respawned)),
      probeSession: vi.fn().mockImplementation(() => Promise.resolve(!stoppedOld || respawned ? { state: "present" } : { state: "absent" })),
      getPanePid: vi.fn().mockImplementation((pane: string) => {
        if (!stoppedOld && (pane === "t1" || pane === sessName)) return Promise.resolve(100);
        if (respawned && (pane === "t2" || pane === sessName)) return Promise.resolve(302);
        return Promise.resolve(null);
      }),
      getPaneCommand: vi.fn().mockImplementation(() => Promise.resolve(!stoppedOld ? "sh" : respawned ? "codex" : null)),
      listPanes: vi.fn().mockImplementation(() => {
        if (!stoppedOld) return Promise.resolve([{ id: "t1", index: 0, cwd: "/tmp", active: true, width: 120, height: 40 }]);
        if (respawned) return Promise.resolve([{ id: "t2", index: 0, cwd: "/tmp", active: true, width: 120, height: 40 }]);
        return Promise.resolve([]);
      }),
      readPanes: vi.fn().mockImplementation(() => {
        if (!stoppedOld) return Promise.resolve({ state: "listed" as const, panes: [{ id: "t1", index: 0, cwd: "/tmp", active: true, width: 120, height: 40 }] });
        if (respawned) return Promise.resolve({ state: "listed" as const, panes: [{ id: "t2", index: 0, cwd: "/tmp", active: true, width: 120, height: 40 }] });
        return Promise.resolve({ state: "absent" as const });
      }),
      isPaneDead: vi.fn().mockImplementation(() => Promise.resolve(stoppedOld && !respawned)),
      signalPid: vi.fn().mockImplementation(() => {
        stoppedOld = true;
        return Promise.resolve({ ok: true });
      }),
      respawnPane: vi.fn().mockImplementation(() => {
        respawned = true;
        return Promise.resolve({ ok: true });
      }),
      capturePaneHistory: vi.fn().mockResolvedValue(CODEX_TUI_BANNER),
      getSessionEnv: vi.fn().mockImplementation((_s: string, key: string) => Promise.resolve(key === "CODEX_HOME" ? "/tmp/codex-home" : key === "OPENRIG_OCCUPANT_GENERATION" ? "gen-cur" : null)),
    });

    const io: InPlaceRestartIo = {
      readProcess: vi.fn().mockResolvedValue({
        cwd: "/tmp",
        exe: "/usr/local/bin/codex",
        env: { CODEX_HOME: "/tmp/codex-home", HOME: "/tmp" },
        apiKeyEnvNames: [],
      }),
      readThreadId: vi.fn().mockResolvedValue(token),
      readCredentialStore: vi.fn().mockReturnValue("file"),
      statAuthFile: vi.fn().mockReturnValue({ mtimeMs: 1_000 }),
      findRollout: vi.fn().mockReturnValue("/tmp/rollout.jsonl"),
      readRolloutTail: vi.fn().mockReturnValue(""),
      seatCwdFault: vi.fn().mockReturnValue(null),
      clearRestartCause: vi.fn().mockReturnValue({ cleared: true }),
      prepareRestartCause: vi.fn().mockReturnValue({ ok: true, id: "a1" }),
      readRestartCause: vi.fn().mockReturnValue(null),
    };

    const restartSvc = new CodexInPlaceRestart({ clock: systemClock, daemonStartedAt: new Date(Date.now() - process.uptime() * 1000),
      host: fixedHostEnvironment(),
      baseIo: io,
      tmux,
      codex: {
        buildResumeCommand: vi.fn().mockResolvedValue({
          ok: true,
          command: `/usr/local/bin/codex --no-daemon resume ${token}`,
          core: `codex resume ${token}`,
        }),
        verifyResumeInPane: vi.fn().mockResolvedValue({ ok: true, resumeToken: token, resumeType: "codex_id" }),
        sendResumeCommand: vi.fn().mockResolvedValue({ ok: true }),
      },
      store: createSqliteInPlaceRestartStore(db),
      sessionRecords,
      seatWriter,
      eventBus,
      io,
      listProcesses: vi.fn().mockImplementation(() => {
        const bg: NativeProcessRow = { pid: 900, ppid: 1, pgid: 900, tpgid: 900, executableName: "sshd", command: "sshd", startedAt: "Mon Dec 15 10:00:00 2026" };
        if (!stoppedOld) {
          return Promise.resolve([
            bg,
            { pid: 100, ppid: 1, pgid: 100, tpgid: 100, executableName: "sh", command: "/bin/sh /tmp/openrig-tmux-send-1-00000000-0000-4000-8000-000000000001.txt", startedAt: "Mon Dec 15 11:00:00 2026" },
            oldProc,
          ]);
        }
        return Promise.resolve(respawned ? [bg, newProc] : [bg]);
      }),
      timing: { pollMs: 1, timeoutMs: 5, sleep: async () => { await Promise.resolve(); } },
      activityStore,
    });

    const target: InPlaceRestartTarget = {
      seat: { rigId: rig.id, rigName: "siv65-restart", nodeId: node.id, logicalId: node.logicalId },
      sessionId: s2.id,
      sessionName: sessName,
      saved: { model: null, effort: null, codexConfigProfile: null, effortSource: "runtime_default" },
      binding: makeBinding(node.id, sessName, "t1", "gen-cur"),
    };

    const out = await restartSvc.execute(target, { reason: "siv6.5 test", operator: "cos@openrig", seenStartedSeq: 0 });
    expect("outcome" in out).toBe(true);
    if ("outcome" in out) {
      // Replacement posted NO activity hook (generation_mismatch remains) -> MUST NOT report restarted_account_unverified!
      expect(out.outcome).toBe("incomplete");
    }
    // Persisted startup_status MUST be downranked out of "ready"!
    const row = db.prepare("SELECT startup_status FROM sessions WHERE id = ?").get(s2.id) as { startup_status: string };
    expect(row.startup_status).toBe("attention_required");
  });

  it("Defect A4b: CodexInPlaceRestart marks startup_status=attention_required when replacement hc terminal exits at start", async () => {
    const db = makeDb();
    const composedRig = composeRigRepository(db);
    const rig = composedRig.repository.createRig("siv65-restart-dead");
    const node = composedRig.repository.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "codex", cwd: "/tmp" });
    const sessionRecords = new SqliteSessionRecords(db);
    const sessionRegistry = new SessionRegistry(sessionRecords);
    const seatWriter = new SqliteSeatWriter(db, sessionRegistry);
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const sessName = mintSessionName("build-impl@siv65-restart-dead");
    const token = "01a25f03-0000-7000-8000-000000000004";

    const s1 = sessionRegistry.registerSession(node.id, sessName, "initial", "gen-live");
    forceSessionStatus(sessionRegistry, s1.id, "running");
    forceStartupStatus(sessionRegistry, s1.id, "ready");
    updateResumeToken(sessionRegistry, s1.id, "codex_id", token);
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: sessName, terminalAddress: "t1", attachmentType: "hc" });

    let stoppedOld = false;
    let respawned = false;
    const bg: NativeProcessRow = { pid: 900, ppid: 1, pgid: 900, tpgid: 900, executableName: "sshd", command: "sshd", startedAt: "Mon Dec 15 10:00:00 2026" };
    const oldProc: NativeProcessRow = {
      pid: 201, ppid: 100, pgid: 100, tpgid: 100, executableName: "codex",
      command: `/usr/local/bin/codex --no-daemon resume ${token}`, startedAt: "Mon Dec 15 11:00:00 2026",
    };

    const tmux = stubOf<TmuxAdapter>({
      hostKind: "hc",
      // After respawn, the hc terminal immediately exits (absent)!
      hasSession: vi.fn().mockImplementation(() => Promise.resolve(!stoppedOld)),
      probeSession: vi.fn().mockImplementation(() => Promise.resolve(!stoppedOld ? { state: "present" } : { state: "absent" })),
      getPanePid: vi.fn().mockImplementation((pane: string) => Promise.resolve(!stoppedOld && (pane === "t1" || pane === sessName) ? 100 : null)),
      getPaneCommand: vi.fn().mockImplementation(() => Promise.resolve(!stoppedOld ? "sh" : null)),
      listPanes: vi.fn().mockImplementation(() => Promise.resolve(!stoppedOld ? [{ id: "t1", index: 0, cwd: "/tmp", active: true, width: 120, height: 40 }] : [])),
      readPanes: vi.fn().mockImplementation(() => Promise.resolve(!stoppedOld
        ? { state: "listed" as const, panes: [{ id: "t1", index: 0, cwd: "/tmp", active: true, width: 120, height: 40 }] }
        : { state: "absent" as const })),
      isPaneDead: vi.fn().mockImplementation(() => Promise.resolve(stoppedOld)),
      signalPid: vi.fn().mockImplementation(() => { stoppedOld = true; return Promise.resolve({ ok: true }); }),
      respawnPane: vi.fn().mockImplementation(() => { respawned = true; return Promise.resolve({ ok: true }); }),
      capturePaneHistory: vi.fn().mockResolvedValue(REVOKED_TOKEN_ERROR),
      getSessionEnv: vi.fn().mockImplementation((_s: string, key: string) => Promise.resolve(key === "CODEX_HOME" ? "/tmp/codex-home" : key === "OPENRIG_OCCUPANT_GENERATION" ? "gen-live" : null)),
    });

    const io: InPlaceRestartIo = {
      readProcess: vi.fn().mockResolvedValue({
        cwd: "/tmp", exe: "/usr/local/bin/codex", env: { CODEX_HOME: "/tmp/codex-home", HOME: "/tmp" }, apiKeyEnvNames: [],
      }),
      readThreadId: vi.fn().mockResolvedValue(token),
      readCredentialStore: vi.fn().mockReturnValue("file"),
      statAuthFile: vi.fn().mockReturnValue({ mtimeMs: 1_000 }),
      findRollout: vi.fn().mockReturnValue("/tmp/rollout.jsonl"),
      readRolloutTail: vi.fn().mockReturnValue(""),
      seatCwdFault: vi.fn().mockReturnValue(null),
      clearRestartCause: vi.fn().mockReturnValue({ cleared: true }),
      prepareRestartCause: vi.fn().mockReturnValue({ ok: true, id: "a1" }),
      readRestartCause: vi.fn().mockReturnValue(null),
    };

    const restartSvc = new CodexInPlaceRestart({ clock: systemClock, daemonStartedAt: new Date(Date.now() - process.uptime() * 1000),
      host: fixedHostEnvironment(),
      baseIo: io,
      tmux,
      codex: {
        buildResumeCommand: vi.fn().mockResolvedValue({ ok: true, command: `/usr/local/bin/codex --no-daemon resume ${token}`, core: `codex resume ${token}` }),
        verifyResumeInPane: vi.fn().mockResolvedValue({ ok: false, error: "Codex exited at start and its terminal ended.", recovery: "attention_required" }),
        sendResumeCommand: vi.fn().mockResolvedValue({ ok: true }),
      },
      store: createSqliteInPlaceRestartStore(db),
      sessionRecords,
      seatWriter,
      eventBus,
      io,
      listProcesses: vi.fn().mockImplementation(() => Promise.resolve(!stoppedOld
        ? [bg, { pid: 100, ppid: 1, pgid: 100, tpgid: 100, executableName: "sh", command: "/bin/sh /tmp/openrig-tmux-send-2-00000000-0000-4000-8000-000000000002.txt", startedAt: "Mon Dec 15 11:00:00 2026" }, oldProc]
        : [bg])),
      timing: { pollMs: 1, timeoutMs: 5, sleep: async () => { await Promise.resolve(); } },
    });

    const target: InPlaceRestartTarget = {
      seat: { rigId: rig.id, rigName: "siv65-restart-dead", nodeId: node.id, logicalId: node.logicalId },
      sessionId: s1.id,
      sessionName: sessName,
      saved: { model: null, effort: null, codexConfigProfile: null, effortSource: "runtime_default" },
      binding: makeBinding(node.id, sessName, "t1", "gen-live"),
    };

    const out = await restartSvc.execute(target, { reason: "siv6.5 exited replacement", operator: "cos@openrig", seenStartedSeq: 0 });
    expect("outcome" in out).toBe(true);
    expect(respawned).toBe(true);
    if ("outcome" in out) {
      expect(out.outcome).toBe("incomplete");
    }
    const row = db.prepare("SELECT startup_status FROM sessions WHERE id = ?").get(s1.id) as { startup_status: string };
    expect(row.startup_status).toBe("attention_required");
  });

  it("Defect B2b + control: CodexInPlaceRestart rejects stale pre-restart hook on same generation, and succeeds once a fresh post-restart hook arrives", async () => {
    const runScenario = async (emitFreshHookOnRespawn: boolean) => {
      const db = makeDb();
      const composedRig = composeRigRepository(db);
      const rig = composedRig.repository.createRig(emitFreshHookOnRespawn ? "siv65-ctrl" : "siv65-stale");
      const node = composedRig.repository.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "codex", cwd: "/tmp" });
      const sessionRecords = new SqliteSessionRecords(db);
      const sessionRegistry = new SessionRegistry(sessionRecords);
      const seatWriter = new SqliteSeatWriter(db, sessionRegistry);
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const sessName = mintSessionName(emitFreshHookOnRespawn ? "build-impl@siv65-ctrl" : "build-impl@siv65-stale");
      const token = "01a25f03-0000-7000-8000-000000000005";

      const s1 = sessionRegistry.registerSession(node.id, sessName, "initial", "gen-same");
      forceSessionStatus(sessionRegistry, s1.id, "running");
      forceStartupStatus(sessionRegistry, s1.id, "ready");
      updateResumeToken(sessionRegistry, s1.id, "codex_id", token);
      seedSeatBinding(sessionRegistry, node.id, { tmuxSession: sessName, terminalAddress: "t1", attachmentType: "hc" });

      const activityStore = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()),
        sessions: new SqliteAgentActivitySessions(db, sessionRecords.sessionNameLookup),
        eventBus,
        resolveOccupantGeneration: (nId) => sessionRecords.currentTenureOf(nId)?.generationUuid ?? null,
        isRegisteredOccupantGeneration: (nId, gen) => sessionRecords.generationRegisteredOn(nId, gen),
      });
      // Pre-restart hook from the old Codex process under the SAME generation.
      activityStore.recordHookEvent({
        sessionName: sessName,
        hookEvent: "Stop",
        generation: "gen-same",
        runtime: "codex",
        occurredAt: new Date(Date.now() - 120_000).toISOString(),
      });

      let stoppedOld = false;
      let respawned = false;
      const bg: NativeProcessRow = { pid: 900, ppid: 1, pgid: 900, tpgid: 900, executableName: "sshd", command: "sshd", startedAt: "Mon Dec 15 10:00:00 2026" };
      const oldProc: NativeProcessRow = {
        pid: 201, ppid: 100, pgid: 100, tpgid: 100, executableName: "codex",
        command: `/usr/local/bin/codex --no-daemon resume ${token}`, startedAt: "Mon Dec 15 11:00:00 2026",
      };
      const newProc: NativeProcessRow = {
        pid: 302, ppid: 1, pgid: 302, tpgid: 302, executableName: "codex",
        command: `/usr/local/bin/codex --no-daemon resume ${token}`, startedAt: "Mon Dec 15 11:37:37 2026",
      };

      const tmux = stubOf<TmuxAdapter>({
        hostKind: "hc",
        hasSession: vi.fn().mockImplementation(() => Promise.resolve(!stoppedOld || respawned)),
        probeSession: vi.fn().mockImplementation(() => Promise.resolve(!stoppedOld || respawned ? { state: "present" } : { state: "absent" })),
        getPanePid: vi.fn().mockImplementation((pane: string) => {
          if (!stoppedOld && (pane === "t1" || pane === sessName)) return Promise.resolve(100);
          if (respawned && (pane === "t2" || pane === sessName)) return Promise.resolve(302);
          return Promise.resolve(null);
        }),
        getPaneCommand: vi.fn().mockImplementation(() => Promise.resolve(!stoppedOld ? "sh" : respawned ? "codex" : null)),
        listPanes: vi.fn().mockImplementation(() => {
          if (!stoppedOld) return Promise.resolve([{ id: "t1", index: 0, cwd: "/tmp", active: true, width: 120, height: 40 }]);
          if (respawned) return Promise.resolve([{ id: "t2", index: 0, cwd: "/tmp", active: true, width: 120, height: 40 }]);
          return Promise.resolve([]);
        }),
        readPanes: vi.fn().mockImplementation(() => {
          if (!stoppedOld) return Promise.resolve({ state: "listed" as const, panes: [{ id: "t1", index: 0, cwd: "/tmp", active: true, width: 120, height: 40 }] });
          if (respawned) return Promise.resolve({ state: "listed" as const, panes: [{ id: "t2", index: 0, cwd: "/tmp", active: true, width: 120, height: 40 }] });
          return Promise.resolve({ state: "absent" as const });
        }),
        isPaneDead: vi.fn().mockImplementation(() => Promise.resolve(stoppedOld && !respawned)),
        signalPid: vi.fn().mockImplementation(() => { stoppedOld = true; return Promise.resolve({ ok: true }); }),
        respawnPane: vi.fn().mockImplementation(() => {
          respawned = true;
          if (emitFreshHookOnRespawn) {
            activityStore.recordHookEvent({
              sessionName: sessName,
              hookEvent: "SessionStart",
              generation: "gen-same",
              runtime: "codex",
              occurredAt: new Date().toISOString(),
            });
          }
          return Promise.resolve({ ok: true });
        }),
        capturePaneHistory: vi.fn().mockResolvedValue(CODEX_TUI_BANNER),
        getSessionEnv: vi.fn().mockImplementation((_s: string, key: string) => Promise.resolve(key === "CODEX_HOME" ? "/tmp/codex-home" : key === "OPENRIG_OCCUPANT_GENERATION" ? "gen-same" : null)),
      });

      const io: InPlaceRestartIo = {
        readProcess: vi.fn().mockResolvedValue({
          cwd: "/tmp", exe: "/usr/local/bin/codex", env: { CODEX_HOME: "/tmp/codex-home", HOME: "/tmp" }, apiKeyEnvNames: [],
        }),
        readThreadId: vi.fn().mockResolvedValue(token),
        readCredentialStore: vi.fn().mockReturnValue("file"),
        statAuthFile: vi.fn().mockReturnValue({ mtimeMs: 1_000 }),
        findRollout: vi.fn().mockReturnValue("/tmp/rollout.jsonl"),
        readRolloutTail: vi.fn().mockReturnValue(""),
        seatCwdFault: vi.fn().mockReturnValue(null),
        clearRestartCause: vi.fn().mockReturnValue({ cleared: true }),
        prepareRestartCause: vi.fn().mockReturnValue({ ok: true, id: "a1" }),
        readRestartCause: vi.fn().mockReturnValue(null),
      };

      const restartSvc = new CodexInPlaceRestart({ clock: systemClock, daemonStartedAt: new Date(Date.now() - process.uptime() * 1000),
        host: fixedHostEnvironment(),
        baseIo: io,
        tmux,
        codex: {
          buildResumeCommand: vi.fn().mockResolvedValue({ ok: true, command: `/usr/local/bin/codex --no-daemon resume ${token}`, core: `codex resume ${token}` }),
          verifyResumeInPane: vi.fn().mockResolvedValue({ ok: true, resumeToken: token, resumeType: "codex_id" }),
          sendResumeCommand: vi.fn().mockResolvedValue({ ok: true }),
        },
        store: createSqliteInPlaceRestartStore(db),
        sessionRecords,
        seatWriter,
        eventBus,
        io,
        listProcesses: vi.fn().mockImplementation(() => {
          if (!stoppedOld) {
            return Promise.resolve([bg, { pid: 100, ppid: 1, pgid: 100, tpgid: 100, executableName: "sh", command: "/bin/sh /tmp/openrig-tmux-send-3-00000000-0000-4000-8000-000000000003.txt", startedAt: "Mon Dec 15 11:00:00 2026" }, oldProc]);
          }
          return Promise.resolve(respawned ? [bg, newProc] : [bg]);
        }),
        timing: { pollMs: 1, timeoutMs: 5, sleep: async () => { await Promise.resolve(); } },
        activityStore,
      });

      const target: InPlaceRestartTarget = {
        seat: { rigId: rig.id, rigName: rig.name, nodeId: node.id, logicalId: node.logicalId },
        sessionId: s1.id,
        sessionName: sessName,
        saved: { model: null, effort: null, codexConfigProfile: null, effortSource: "runtime_default" },
        binding: makeBinding(node.id, sessName, "t1", "gen-same"),
      };

      const out = await restartSvc.execute(target, { reason: "siv6.5 same-gen hook", operator: "cos@openrig", seenStartedSeq: 0 });
      const row = db.prepare("SELECT startup_status FROM sessions WHERE id = ?").get(s1.id) as { startup_status: string };
      return { out, startupStatus: row.startup_status };
    };

    const stale = await runScenario(false);
    expect("outcome" in stale.out && stale.out.outcome).toBe("incomplete");
    expect(stale.startupStatus).toBe("attention_required");

    const fresh = await runScenario(true);
    expect("outcome" in fresh.out && fresh.out.outcome).toBe("restarted_account_unverified");
    expect(fresh.startupStatus).toBe("ready");
  });

  it("Defect B1 control: StartupOrchestrator reports ready once resumed conversation posts a current-generation SessionStart hook", async () => {
    const db = makeDb();
    const composedRig = composeRigRepository(db);
    const rig = composedRig.repository.createRig("siv65-hooks-ok");
    const node = composedRig.repository.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "codex", cwd: "/tmp" });
    const sessionRecords = new SqliteSessionRecords(db);
    const sessionRegistry = new SessionRegistry(sessionRecords);
    const seatWriter = new SqliteSeatWriter(db, sessionRegistry);
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const sessName = mintSessionName("build-impl@siv65-hooks-ok");

    const sess1 = sessionRegistry.registerSession(node.id, sessName, "initial", "gen-prior-ok");
    forceSessionStatus(sessionRegistry, sess1.id, "exited");
    const activityStore = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()),
      sessions: new SqliteAgentActivitySessions(db, sessionRecords.sessionNameLookup),
      eventBus,
      resolveOccupantGeneration: (nId) => sessionRecords.currentTenureOf(nId)?.generationUuid ?? null,
      isRegisteredOccupantGeneration: (nId, gen) => sessionRecords.generationRegisteredOn(nId, gen),
    });
    activityStore.recordHookEvent({
      sessionName: sessName,
      hookEvent: "Stop",
      generation: "gen-prior-ok",
      runtime: "codex",
      occurredAt: new Date(Date.now() - 30_000).toISOString(),
    });

    const sess2 = sessionRegistry.registerSession(node.id, sessName, "handover", "gen-resumed-ok", false, true);
    forceSessionStatus(sessionRegistry, sess2.id, "running");
    updateResumeToken(sessionRegistry, sess2.id, "codex_id", "01a25f03-0000-7000-8000-000000000006");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: sessName, terminalAddress: "t181", attachmentType: "hc" });

    const liveTmux = stubOf<TmuxAdapter>({
      hostKind: "hc",
      hasSession: vi.fn().mockResolvedValue(true),
      probeSession: vi.fn().mockResolvedValue({ state: "present" }),
      getPaneCommand: vi.fn().mockResolvedValue("codex"),
      capturePaneScreen: vi.fn().mockResolvedValue(CODEX_TUI_BANNER),
      capturePaneContent: vi.fn().mockResolvedValue(CODEX_TUI_BANNER),
      launchAnchor: vi.fn().mockReturnValue(undefined),
      launchMarker: vi.fn().mockReturnValue(undefined),
      launchScreenReset: vi.fn().mockReturnValue(undefined),
    });

    const healthyResumeAdapter = stubOf<RuntimeAdapter>({
      runtime: "codex",
      project: vi.fn().mockResolvedValue({ projected: [], warnings: [], failed: [] }),
      launchHarness: vi.fn().mockImplementation(() => {
        activityStore.recordHookEvent({
          sessionName: sessName,
          hookEvent: "SessionStart",
          generation: "gen-resumed-ok",
          runtime: "codex",
          occurredAt: new Date().toISOString(),
        });
        return Promise.resolve({ ok: true, resumeToken: "01a25f03-0000-7000-8000-000000000006", resumeType: "codex_id" });
      }),
      checkReady: vi.fn().mockResolvedValue({ ready: true }),
      deliverStartup: vi.fn().mockResolvedValue({ delivered: 0, failed: [], warnings: [] }),
    });

    const orchestrator = composeStartupOrchestrator(composedRig, { clock: systemClock, monotonicClock: { nowMs: () => Date.now() },
      db,
      launchObservations: new SqliteAppliedLaunchObservations(db),
      seatInventoryFacts: testSeatInventoryFacts(db),
      seatHistory: testSeatHistory(db),
      seatWriter,
      outboxPorts: testOutboxPorts(db),
      nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
      sessionRecords,
      eventBus,
      tmuxAdapter: liveTmux,
      host: fixedHostEnvironment(),
      readFile: () => "",
      guardedRead: nodeGuardedReadOps,
      sleep: async () => { await Promise.resolve(); },
      activityStore,
    });

    const launchRes = await orchestrator.startNode({
      rigId: rig.id,
      nodeId: node.id,
      sessionId: sess2.id,
      binding: makeBinding(node.id, sessName, "t181"),
      adapter: healthyResumeAdapter,
      plan: EMPTY_PLAN,
      resolvedStartupFiles: [],
      startupActions: [],
      isRestore: true,
      resumeToken: "01a25f03-0000-7000-8000-000000000006",
      resumeType: "codex_id",
      sessionName: sessName,
    });

    expect(launchRes.ok).toBe(true);
    expect(launchRes.startupStatus).toBe("ready");
  });

  it("Defect A3: RestoreOrchestrator.launchNodeSubset marks persisted startup_status=attention_required for Codex when joined resume observes pane_missing", async () => {
    const db = makeDb();
    const composedRig = composeRigRepository(db);
    const rig = composedRig.repository.createRig("siv65-restore");
    const node = composedRig.repository.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "codex", cwd: "/tmp" });
    const sessionRecords = new SqliteSessionRecords(db);
    const sessionRegistry = new SessionRegistry(sessionRecords);
    const seatWriter = new SqliteSeatWriter(db, sessionRegistry);
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const sessName = mintSessionName("build-impl@siv65-restore");
    const token = "01a25f03-0000-7000-8000-000000000007";

    const s1 = sessionRegistry.registerSession(node.id, sessName, "initial", "gen-rest-1");
    forceSessionStatus(sessionRegistry, s1.id, "running");
    forceStartupStatus(sessionRegistry, s1.id, "ready");
    updateResumeToken(sessionRegistry, s1.id, "codex_id", token);
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: sessName, terminalAddress: "t1", attachmentType: "hc" });

    const snapshotRepo = new SqliteSnapshotRepository(db);
    const checkpointStore = new SqliteCheckpointStore(db);
    const continuityStates = new SqliteContinuityStates(db);
    const podRepo = new SqlitePodRepository(db);
    const snapshotCapture = new SqliteSnapshotCapture({ db, composedRigRepo: composedRig, sessionRegistry, sessionRecords, snapshotRepo, eventBus, checkpointStore, continuityStates, podRepo });
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    expect(snap).not.toBeNull();
    // Old occupant stopped & unbound so launchNodeSubset restores cleanly from the snapshot.
    seatWriter.recordManagedStop(seatId(rig.id, node.logicalId), s1.id, true, {
      type: "session.stopped",
      rigId: rig.id,
      nodeId: node.id,
      sessionName: sessName,
      reason: "test stop before restore",
      operator: null,
    });

    let created = false;
    const tmux = stubOf<TmuxAdapter>({
      hostKind: "hc",
      hasSession: vi.fn().mockImplementation(() => Promise.resolve(created)),
      probeSession: vi.fn().mockImplementation(() => Promise.resolve(created ? { state: "present" } : { state: "absent" })),
      createSession: vi.fn().mockImplementation(() => {
        created = true;
        return Promise.resolve({ ok: true, sessionName: sessName, paneId: "t2" });
      }),
      killSession: vi.fn().mockResolvedValue({ ok: true }),
      listPanes: vi.fn().mockResolvedValue([]),
      getPaneCommand: vi.fn().mockResolvedValue(null),
      capturePaneContent: vi.fn().mockResolvedValue(REVOKED_TOKEN_ERROR),
      capturePaneScreen: vi.fn().mockResolvedValue(REVOKED_TOKEN_ERROR),
      sendShellCommand: vi.fn().mockResolvedValue({ ok: true }),
      launchAnchor: vi.fn().mockReturnValue(undefined),
      launchMarker: vi.fn().mockReturnValue(undefined),
      launchScreenReset: vi.fn().mockReturnValue(undefined),
    });

    const nodeLauncher = composeNodeLauncher(composedRig, {
      db,
      sessionRegistry,
      sessionRecords,
      seatWriter,
      eventBus,
      tmuxAdapter: tmux,
      host: launchHostOf(tmux),
      launchGenerations: testLaunchGenerations(db),
      credentialFiles: TMP_CREDENTIAL_FILES,
    });

    const restore = new RestoreOrchestrator({
      clock: systemClock,
      rigRepo: composedRig.repository,
      sessionRecords,
      seatWriter,
      eventBus,
      snapshotRepo,
      snapshotCapture,
      checkpointStore,
      nodeLauncher,
      tmuxAdapter: tmux,
      host: launchHostOf(tmux),
      launchObservations: new SqliteAppliedLaunchObservations(db),
      nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
      continuityStates,
      startupStore: testSeatStartupPorts(db).startupStore,
      seatEffortReads: new SqliteSeatReader(db),
      claudeResume: { canResume: () => false, resume: vi.fn().mockResolvedValue({ ok: false, code: "unsupported", message: "unused" }) },
      codexResume: { canResume: () => true, resume: vi.fn().mockResolvedValue({ ok: true }) },
      startupLaunch: {
        start: vi.fn().mockImplementation((input: { sessionId: string }) => {
          forceStartupStatus(sessionRegistry, input.sessionId, "ready");
          return Promise.resolve({ ok: true, startupStatus: "ready", continuityOutcome: "resumed" });
        }),
      },
      startupContext: { record: vi.fn() },
      paneIdentity: {
        // Joined verify runs right after startupLaunch and discovers the hc terminal exited (pane_missing)!
        rebindAndVerify: vi.fn().mockResolvedValue({ ok: false, verdict: "pane_missing", reason: "session_missing", detail: "hc terminal exited" }),
      },
      seatMcpSelection: { selection: () => ({ ok: true, servers: [] }) },
      restoreSeatFacts: testSeatInventoryFacts(db),
      restoreStartupContext: new SqliteSeatStartupRecords(db),
      restoreFiles: {
        exists: () => false,
        readFile: () => "",
        writeFile: () => { return; },
        mkdirp: () => { return; },
        guardedRead: nodeGuardedReadOps,
        hygieneFiles: nodeGeneratedFileHygieneFiles,
      },
      monotonicClock: nodeMonotonicClock,
    });

    const fakeCodexAdapter = stubOf<RuntimeAdapter>({
      runtime: "codex",
      project: vi.fn().mockResolvedValue({ projected: [], warnings: [], failed: [] }),
      launchHarness: vi.fn().mockResolvedValue({ ok: true, resumeToken: token, resumeType: "codex_id" }),
      checkReady: vi.fn().mockResolvedValue({ ready: true }),
      deliverStartup: vi.fn().mockResolvedValue({ delivered: 0, failed: [], warnings: [] }),
    });

    const res = await restore.launchNodeSubset(rig.id, [node.logicalId], {
      adapters: { codex: fakeCodexAdapter },
      snapshotId: snap.id,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.launched?.[0]?.error).toContain("joined restore proof is incomplete");
      expect(res.launched?.[0]?.status).toBe("attention_required");
    }
    const latest = db.prepare("SELECT startup_status FROM sessions WHERE node_id = ? ORDER BY rowid DESC LIMIT 1").get(node.id) as { startup_status: string };
    expect(latest.startup_status).toBe("attention_required");
  });

  it("Defect B2c: SeatLifecycleService.restartInPlace stamps current occupant launchGeneration onto the restart binding", async () => {
    const db = makeDb();
    const composedRig = composeRigRepository(db);
    const rig = composedRig.repository.createRig("siv65-gen-stamp");
    const node = composedRig.repository.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "codex", cwd: "/tmp" });
    const sessionRecords = new SqliteSessionRecords(db);
    const sessionRegistry = new SessionRegistry(sessionRecords);
    const seatWriter = new SqliteSeatWriter(db, sessionRegistry);
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const sessName = mintSessionName("build-impl@siv65-gen-stamp");
    const token = "01a25f03-0000-7000-8000-000000000008";

    const s1 = sessionRegistry.registerSession(node.id, sessName, "initial", "gen-tenure-live-88");
    forceSessionStatus(sessionRegistry, s1.id, "running");
    forceStartupStatus(sessionRegistry, s1.id, "ready");
    updateResumeToken(sessionRegistry, s1.id, "codex_id", token);
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: sessName, terminalAddress: "t1", attachmentType: "hc" });

    const seenBindings: NodeBinding[] = [];
    const bg: NativeProcessRow = { pid: 900, ppid: 1, pgid: 900, tpgid: 900, executableName: "sshd", command: "sshd", startedAt: "Mon Dec 15 10:00:00 2026" };
    const oldProc: NativeProcessRow = {
      pid: 201, ppid: 100, pgid: 100, tpgid: 100, executableName: "codex",
      command: `/usr/local/bin/codex --no-daemon resume ${token}`, startedAt: "Mon Dec 15 11:00:00 2026",
    };

    const tmux = stubOf<TmuxAdapter>({
      hostKind: "hc",
      hasSession: vi.fn().mockResolvedValue(true),
      probeSession: vi.fn().mockResolvedValue({ state: "present" }),
      getPanePid: vi.fn().mockResolvedValue(100),
      getPaneCommand: vi.fn().mockResolvedValue("sh"),
      listPanes: vi.fn().mockResolvedValue([{ id: "t1", index: 0, cwd: "/tmp", active: true, width: 120, height: 40 }]),
      readPanes: vi.fn().mockResolvedValue({ state: "listed" as const, panes: [{ id: "t1", index: 0, cwd: "/tmp", active: true, width: 120, height: 40 }] }),
      getSessionEnv: vi.fn().mockImplementation((_s: string, key: string) => Promise.resolve(key === "CODEX_HOME" ? "/tmp/codex-home" : null)),
    });

    const codexAdapter = stubOf<RuntimeAdapter & {
      buildResumeCommand: (b: NodeBinding) => Promise<{ ok: true; command: string; core: string }>;
      verifyResumeInPane: () => Promise<HarnessLaunchResult>;
      sendResumeCommand: () => Promise<HarnessLaunchResult>;
    }>({
      runtime: "codex",
      buildResumeCommand: vi.fn().mockImplementation((b: NodeBinding) => {
        seenBindings.push(b);
        return Promise.resolve({ ok: true as const, command: `/usr/local/bin/codex --no-daemon resume ${token}`, core: `codex resume ${token}` });
      }),
      verifyResumeInPane: vi.fn().mockResolvedValue({ ok: true, resumeToken: token, resumeType: "codex_id" }),
      sendResumeCommand: vi.fn().mockResolvedValue({ ok: true }),
    });

    const svc = new SeatLifecycleService({ clock: systemClock, inPlaceRestartDaemonStartedAt: new Date(Date.now() - process.uptime() * 1000),
      startupStore: testSeatStartupPorts(db).startupStore,
      inventory: new SeatInventoryService({ facts: testSeatInventoryFacts(db), attachCommand: testAttachCommand }),
      host: fixedHostEnvironment(),
      store: sqliteSeatLifecycleStore(db, { composedRigRepo: composedRig, sessionRecords, eventBus, seatWriter }),
      tmuxAdapter: tmux,
      runtimeAdapters: { codex: codexAdapter },
      listProcesses: vi.fn().mockResolvedValue([
        bg,
        { pid: 100, ppid: 1, pgid: 100, tpgid: 100, executableName: "sh", command: "/bin/sh /tmp/openrig-tmux-send-4-00000000-0000-4000-8000-000000000004.txt", startedAt: "Mon Dec 15 11:00:00 2026" },
        oldProc,
      ]),
      inPlaceRestartIo: {
        readProcess: vi.fn().mockResolvedValue({ cwd: "/tmp", exe: "/usr/local/bin/codex", env: { CODEX_HOME: "/tmp/codex-home", HOME: "/tmp" }, apiKeyEnvNames: [] }),
        readThreadId: vi.fn().mockResolvedValue(token),
        readCredentialStore: vi.fn().mockReturnValue("file"),
        statAuthFile: vi.fn().mockReturnValue({ mtimeMs: 1_000 }),
        findRollout: vi.fn().mockReturnValue("/tmp/rollout.jsonl"),
        readRolloutTail: vi.fn().mockReturnValue(""),
        seatCwdFault: vi.fn().mockReturnValue(null),
      },
    });

    const plan = await svc.restartInPlace({ seatRef: sessName, plan: true });
    expect(plan.ok).toBe(true);
    expect(seenBindings).toHaveLength(1);
    expect(must(seenBindings[0]).launchGeneration).toBe("gen-tenure-live-88");
  });

  it("workspaces-ky8mv (siv6.5 R2 M2): confirmed-missing (detached) seat with generation_mismatch keeps stored startupStatus=ready instead of downranking", () => {
    const db = makeDb();
    const composedRig = composeRigRepository(db);
    const rig = composedRig.repository.createRig("siv65-detached-mismatch");
    const node = composedRig.repository.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "codex", cwd: "/tmp" });
    const sessionRecords = new SqliteSessionRecords(db);
    const sessionRegistry = new SessionRegistry(sessionRecords);
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const sessName = mintSessionName("build-impl@siv65-detached-mismatch");

    // Tenure 1 posted a hook under gen-prior-m2; tenure 2 is stored running/ready under gen-cur-m2
    // with zero hooks -> AgentActivityStore reports reason "generation_mismatch".
    const prior = sessionRegistry.registerSession(node.id, sessName, "initial", "gen-prior-m2");
    forceSessionStatus(sessionRegistry, prior.id, "exited");
    const activityStore = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()),
      sessions: new SqliteAgentActivitySessions(db, sessionRecords.sessionNameLookup),
      eventBus,
      resolveOccupantGeneration: (nId) => sessionRecords.currentTenureOf(nId)?.generationUuid ?? null,
      isRegisteredOccupantGeneration: (nId, gen) => sessionRecords.generationRegisteredOn(nId, gen),
    });
    activityStore.recordHookEvent({
      sessionName: sessName,
      hookEvent: "Stop",
      generation: "gen-prior-m2",
      runtime: "codex",
      occurredAt: "2026-12-15T11:00:00.000Z",
    });

    const current = sessionRegistry.registerSession(node.id, sessName, "handover", "gen-cur-m2", false, true);
    forceSessionStatus(sessionRegistry, current.id, "running");
    forceStartupStatus(sessionRegistry, current.id, "ready");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: sessName, terminalAddress: "t17m", attachmentType: "hc" });

    expect(activityStore.getLatestForNode({ nodeId: node.id, sessionName: sessName })?.reason).toBe("generation_mismatch");

    // Confirm the seat's terminal is missing -> projected sessionStatus is "detached" while storedSessionStatus remains "running".
    const identityStore = new SeededSeatIdentityStore(db);
    identityStore.upsert({
      nodeId: node.id,
      sessionName: sessName,
      verdict: "pane_missing",
      reason: "session_missing",
      evidenceSource: "tmux_session",
      evidence: { registeredPane: "t17m", observedPid: null, observedCommand: null, matchedLayer: null },
      observedAt: instantOf(new Date("2099-01-01T00:00:00.000Z")),
    });

    const inventory = new SeatInventoryService({
      facts: testSeatInventoryFacts(db),
      attachCommand: testAttachCommand,
      activityStore,
    });
    const detachedEntry = must(inventory.ofRig(rig.id)[0]);
    expect(detachedEntry.storedSessionStatus).toBe("running");
    expect(detachedEntry.sessionStatus).toBe("detached");
    expect(detachedEntry.lifecycleState).toBe("detached");
    expect(detachedEntry.storedStartupStatus).toBe("ready");
    // activityMismatchDownranks must key off projected sessionStatus === "running", NOT row.sessionStatus:
    // a detached seat retains its stored startupStatus intact (fmfe/yt0e class B).
    expect(detachedEntry.startupStatus).toBe("ready");

    const statusSvc = new SeatStatusService({
      rigRepo: composedRig.repository,
      eventLog: new SqliteRigEventLog(db),
      inventory,
      nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
      launchObservations: new SqliteAppliedLaunchObservations(db),
    });
    const detachedStatus = statusSvc.getStatus(sessName);
    expect(detachedStatus.ok).toBe(true);
    if (detachedStatus.ok) {
      expect(detachedStatus.status.session_status).toBe("detached");
      expect(detachedStatus.status.startup_status).toBe("ready");
    }

    // Control: once identity is verified (projected sessionStatus === "running") with generation_mismatch still present,
    // both startupStatus and lifecycleState downrank to "attention_required".
    identityStore.upsert({
      nodeId: node.id,
      sessionName: sessName,
      verdict: "verified",
      reason: null,
      evidenceSource: null,
      evidence: { registeredPane: "t17m", observedPid: 4242, observedCommand: "codex", matchedLayer: 1 },
      observedAt: instantOf(new Date("2099-01-01T00:01:00.000Z")),
    });
    const runningEntry = must(inventory.ofRig(rig.id)[0]);
    expect(runningEntry.sessionStatus).toBe("running");
    expect(runningEntry.startupStatus).toBe("attention_required");
    expect(runningEntry.lifecycleState).toBe("attention_required");
  });
});
