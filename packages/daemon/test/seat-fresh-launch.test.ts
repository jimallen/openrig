import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { instantOf, type Clock } from "../src/domain/time-values.js";
import { composeNodeLauncher, composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { SqliteStartupContextWriter } from "../src/adapters/sqlite-startup-context.js";
import { SqlitePsProjectionFacts } from "../src/adapters/sqlite-ps-projection-facts.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { testLifecycleDeps } from "./helpers/seat-persistence.js";
import { seatPersistence } from "./helpers/seat-persistence.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { NO_CREDENTIAL_FILES, TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { getOpenRigHome } from "../src/openrig-compat.js";
import { codexSeatHomePath } from "../src/domain/provider/codex/codex-seat-home.js";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";

import { PsProjectionService } from "../src/domain/ps-projection.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { ProjectionPlan } from "../src/domain/projection-planner.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { normalizeStartupBlock } from "../src/domain/startup-validation.js";
import { deriveOriented } from "../src/domain/startup-proof.js";
import { deriveRehydrateSessionIdByNode } from "../src/domain/active-occupant.js";
import { readFreshOccupantRelations } from "../src/domain/fresh-occupant-relation.js";
import { buildRestorePlanPreview, previewSessionRows } from "../src/domain/restore-plan-preview.js";
import type { NativeProcessLister, NativeProcessRow } from "../src/domain/native-process-lineage.js";

import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { CLAUDE_BYPASS_CONSENT } from "./fixtures/claude-bypass-consent.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment, launchHostOf } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
// OF-69: launch refuses a seat folder that does not exist, so the fixture seats get a real one.
const SEAT_DIR = existingRigRoot("project");

function startupEntry(category: "skill" | "guidance", id: string) {
  return {
    category,
    effectiveId: id,
    sourceSpec: "agent.yaml",
    sourcePath: `resources/${id}`,
    resourcePath: id,
    absolutePath: `/spec/${id}`,
  };
}

describe("SeatLifecycleService.launchFresh", () => {
  let wallClock: Clock;
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let alive: Set<string>;
  let livePanes: Map<string, string>;
  let killed: string[];
  function buildTmuxMocks() {
    return {
      createSession: vi.fn((name: string): Promise<TmuxResult> => {
        if (alive.has(name)) return Promise.resolve({ ok: false as const, code: "duplicate_session", message: "duplicate" });
        alive.add(name);
        livePanes.set(name, "%fresh");
        return Promise.resolve({ ok: true as const });
      }),
      killSession: vi.fn((name: string): Promise<TmuxResult> => {
        killed.push(name);
        alive.delete(name);
        livePanes.delete(name);
        return Promise.resolve({ ok: true });
      }),
      probeSession: vi.fn((name: string): Promise<Awaited<ReturnType<TmuxAdapter["probeSession"]>>> =>
        Promise.resolve(alive.has(name) ? { state: "present" as const } : { state: "absent" as const }),
      ),
      hasSession: vi.fn((name: string) => Promise.resolve(alive.has(name))),
      startServer: vi.fn((): Promise<TmuxResult> => Promise.resolve({ ok: true })),
      listSessions: vi.fn(() => Promise.resolve([...alive].map((name) => ({ name, windows: 1, created: "", attached: false })))),
      listWindows: vi.fn(() => Promise.resolve([])),
      listPanes: vi.fn((name: string) => {
        const pane = alive.has(name) ? livePanes.get(name) : undefined;
        return Promise.resolve(pane
          ? [{ id: pane, index: 0, cwd: "/project", width: 80, height: 24, active: true }]
          : []);
      }),
      getPanePid: vi.fn(() => Promise.resolve(4242)),
      getPaneCommand: vi.fn(() => Promise.resolve(paneCommand)),
      sendText: vi.fn<TmuxAdapter["sendText"]>(() => Promise.resolve({ ok: true as const })),
      sendKeys: vi.fn<TmuxAdapter["sendKeys"]>(() => Promise.resolve({ ok: true as const })),
      setSessionOption: vi.fn(() => Promise.resolve({ ok: true as const })),
    };
  }
  let tmuxMocks: ReturnType<typeof buildTmuxMocks>;
  let tmux: TmuxAdapter;
  let projectedPlan: ProjectionPlan | null;
  let launchBinding: Record<string, unknown> | null;
  let launchOpts: Record<string, unknown> | null;
  let harnessResult: Awaited<ReturnType<RuntimeAdapter["launchHarness"]>>;
  let paneCommand: string;
  let adapter: RuntimeAdapter;
  let invalidations: Record<string, unknown>[];
  let activitySwaps: { nodeId: string; generation: string }[];
  let service: SeatLifecycleService;
  let lifecycleRigRepo: RigRepository;
  let listProcesses: NativeProcessLister;

  beforeEach(() => {
    wallClock = systemClock;
    db = createFullTestDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    eventBus = new EventBus(new SqliteRigEventLog(db));
    alive = new Set();
    livePanes = new Map();
    killed = [];
    projectedPlan = null;
    launchBinding = null;
    launchOpts = null;
    harnessResult = { ok: true, resumeToken: "fresh-native-uuid", resumeType: "claude_session_id" };
    paneCommand = "claude";
    tmuxMocks = buildTmuxMocks();
    tmux = stubOf<TmuxAdapter>({
      ...tmuxMocks,
      get sendMessage() { return senderAlias(this, "sendText"); },
      get submitInput() { return submitAlias(this); },
    });
    adapter = {
      runtime: "claude-code",
      listInstalled: () => Promise.resolve([]),
      project: (plan) => {
        projectedPlan = plan;
        return Promise.resolve({ projected: [], skipped: [], failed: [] });
      },
      deliverStartup: () => Promise.resolve({ delivered: 0, failed: [] }),
      launchHarness: (binding, opts) => {
        launchBinding = { ...binding };
        launchOpts = { ...opts };
        return Promise.resolve(harnessResult);
      },
      checkReady: () => Promise.resolve({ ready: true }),
    };
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    const startupOrchestrator = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps,
      startupContext: new SqliteStartupContextWriter(db),
      sessionRecords: sessionRegistry.sessionRecords,
      eventBus,
      tmuxAdapter: tmux,
      sleep: () => Promise.resolve(undefined),
    });
    invalidations = [];
    activitySwaps = [];
    listProcesses = () => Promise.resolve([{ pid: 4242, ppid: 1, pgid: 4242, tpgid: 4242,
      executableName: "codex", command: "/opt/native/codex -m model", startedAt: "Sat Jan  1 12:00:00 2000" }]);
    const deps = testLifecycleDeps({ ...seatPersistence(db), ...testSeatStartupPorts(db), clock: { now: () => wallClock.now() }, seatWriter: new SqliteSeatWriter(db, sessionRegistry), sessionRecords: new SqliteSessionRecords(db), host: fixedHostEnvironment(),
      inventory: inventoryOver(db),
      rigRepo,
      eventBus,
      tmuxAdapter: tmux,
      listProcesses: () => listProcesses(),
      nodeLauncher,
      startupOrchestrator,
      runtimeAdapters: { "claude-code": adapter, codex: { ...adapter, runtime: "codex" } },
      occupantInvalidator: { invalidateRetiringOccupant: (input) => invalidations.push(input) },
      activityOracle: { declareOccupantSwap: (nodeId, generation) => activitySwaps.push({ nodeId, generation }) },
    });
    lifecycleRigRepo = deps.store.rigRepo;
    service = new SeatLifecycleService(deps);
  });

  afterEach(() => { vi.restoreAllMocks(); db.close(); });

  it("reads the injected wall clock for a fresh launch", async () => {
    const launchBeganAt = "2001-02-03T04:05:06.000Z";
    const now = vi.fn(() => instantOf(new Date(launchBeganAt)));
    wallClock = { now };
    const seat = seedSeat();
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "clock proof" });
    expect(now).toHaveBeenCalled();
    expect(result.handOver).toMatchObject({ since: launchBeganAt, sinceSource: "launch_began" });
  });

  it.each([true, false])("#729: retains warnings independently of fresh identity (verified=%s)", async verified => {
    const seat = seedSeat();
    if (!verified) paneCommand = "codex"; // Positive wrong-runtime observation, not absent telemetry.
    adapter.project = () => Promise.resolve({ projected: [], skipped: [], failed: [], warnings: ["Existing projection warning"] });
    db.prepare("UPDATE node_startup_context SET startup_actions_json = ? WHERE node_id = ?").run(JSON.stringify([
      { type: "send_text", value: "Startup context", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true },
    ]), seat.node.id);
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "explicit fresh" });
    expect(result.ok).toBe(verified);
    // OF-32: this fixture's rig records no spec source, so the replay of stored files is announced first.
    expect(result.warnings).toEqual([expect.stringContaining("records no spec source"), "Existing projection warning", expect.stringContaining("Startup submission unverified")]);
    if (verified) expect(new SqliteSeatReader(db).identityForNode(seat.node.id)?.verdict).toBe("verified");
    else expect(result).toMatchObject({ code: "runtime_identity_unverified", status: "attention_required" });
  });

  it.each(["valid", "missing path", "wrong token", "no token"])("numeric Claude pane fresh launch: %s", async mode => {
    const seat = seedSeat();
    paneCommand = "2.1.289";
    if (mode === "no token") harnessResult = { ok: true };
    const startedAt = "Sun Oct  4 12:00:00 2026";
    const rows: NativeProcessRow[] = [
      { pid: 4242, ppid: 1, pgid: 4242, tpgid: 4243, executableName: "zsh", command: "-zsh", startedAt },
      { pid: 4243, ppid: 4242, pgid: 4243, tpgid: 4243, executableName: "2.1.289",
        command: `claude --session-id ${mode === "wrong token" ? "other" : "fresh-native-uuid"}`, startedAt,
        executablePath: mode === "missing path" ? undefined : "/fixture/.local/share/claude/versions/2.1.289" },
    ];
    const observe = vi.fn(() => Promise.resolve(rows));
    listProcesses = observe;
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "fresh occupant" });
    expect(result.ok).toBe(mode === "valid");
    const current = must(sessionRegistry.getSessionsForRig(seat.rig.id).find(s => s.status === "running"));
    expect(current.id).not.toBe(must(seat.session).id);
    expect(current.startupStatus).toBe(mode === "valid" ? "ready" : "attention_required");
    expect(new SqliteSeatReader(db).identityForNode(seat.node.id)?.verdict).toBe(mode === "valid" ? "verified" : "mismatch");
    expect(alive.has(seat.sessionName)).toBe(true);
    if (mode === "valid") expect(observe).toHaveBeenCalledTimes(2);
  });

  it("default-path consent retains context and continues the same occupant once after late acceptance", async () => {
    const seat = seedSeat();
    const actions = normalizeStartupBlock({ actions: [{ type: "send_text", value: "Configured startup instructions", idempotent: true }] }).actions;
    db.prepare("UPDATE node_startup_context SET startup_actions_json=? WHERE node_id=?").run(JSON.stringify(actions), seat.node.id);
    let screen = CLAUDE_BYPASS_CONSENT;
    tmux.capturePaneContent = vi.fn(() => Promise.resolve(screen));
    const native = new ClaudeCodeAdapter({ tmux, fsOps: {
      readFile: () => "", writeFile: () => { return; }, exists: () => false, mkdirp: () => { return; }, copyFile: () => { return; },
    } });
    adapter.checkReady = binding => native.checkReady(binding);
    const first = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "fixture" });
    expect(first).toMatchObject({ ok: false, status: "attention_required" });
    const message = "message" in first ? first.message : "";
    expect(message).toContain("rig seat continue");
    expect(message).toContain(seat.sessionName);
    expect(tmuxMocks.sendText).not.toHaveBeenCalled();
    expect(tmuxMocks.sendKeys).not.toHaveBeenCalled();
    const sessions = sessionRegistry.getSessionsForRig(seat.rig.id);
    const binding = sessionRegistry.getBindingForNode(seat.node.id);
    const nativeIds = db.prepare("SELECT id, resume_type, resume_token FROM sessions WHERE node_id=? ORDER BY id").all(seat.node.id);
    const launch = vi.spyOn(adapter, "launchHarness");
    expect(await service.continueFreshStartup(seat.sessionName)).toMatchObject({ ok: false, code: "attention_required" });
    expect(tmuxMocks.sendText).not.toHaveBeenCalled();
    // The person has accepted in the same pane; no new process or session.
    screen = "Claude Code v2.1.282\n❯ ";
    const send = tmuxMocks.sendText;
    send.mockImplementation(() => {
      const last = db.prepare("SELECT type FROM events WHERE node_id=? AND type IN ('node.startup_pending','node.startup_ready','node.startup_failed') ORDER BY seq DESC LIMIT 1").get(seat.node.id);
      expect(last).toEqual({ type: "node.startup_pending" });
      return Promise.resolve({ ok: true });
    });
    expect(await service.continueFreshStartup(seat.sessionName)).toMatchObject({ ok: true });
    expect(launch).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(db.prepare("SELECT id, resume_type, resume_token FROM sessions WHERE node_id=? ORDER BY id").all(seat.node.id)).toEqual(nativeIds);
    expect(send.mock.calls[0]?.[1]).toContain("Configured startup instructions");
    expect(sessionRegistry.getSessionsForRig(seat.rig.id).map(s => s.id)).toEqual(sessions.map(s => s.id));
    expect(sessionRegistry.getBindingForNode(seat.node.id)?.tmuxPane).toBe(binding?.tmuxPane);
    expect(await service.continueFreshStartup(seat.sessionName)).toMatchObject({ ok: false, code: "continuation_unavailable" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each(["launch", "readiness"])("continues a fresh occupant gated at %s exactly once without another launch", async (gate) => {
    const seat = seedSeat();
    if (gate === "launch") harnessResult = { ok: false, recovery: "attention_required", error: "native gate" };
    else adapter.checkReady = () => Promise.resolve({ ready: false, code: "hook_trust_gate", reason: "native gate" });
    const first = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "explicit fresh" });
    expect(first.ok).toBe(false);
    if (first.ok) throw new Error("expected pending startup context");
    expect(first.message).toContain(`After resolving it in ${seat.sessionName}, run: rig seat continue`);
    adapter.checkReady = () => Promise.resolve({ ready: true });
    const rows = sessionRegistry.getSessionsForRig(seat.rig.id).map((s) => s.id);
    const launch = vi.spyOn(adapter, "launchHarness");
    const delivery = vi.spyOn(adapter, "deliverStartup");
    const continued = await service.continueFreshStartup(seat.sessionName);
    expect(continued.ok).toBe(true);
    expect(launch).not.toHaveBeenCalled();
    expect(delivery).toHaveBeenCalled();
    expect(sessionRegistry.getSessionsForRig(seat.rig.id).map((s) => s.id)).toEqual(rows);
    delivery.mockClear();
    expect((await service.continueFreshStartup(seat.sessionName)).ok).toBe(false);
    expect(delivery).not.toHaveBeenCalled();
  });

  it("supersedes detached history so a later reboot identifies the deliberate successor", async () => {
    const seat = seedSeat();
    alive.delete(seat.sessionName);
    livePanes.delete(seat.sessionName);
    sessionRegistry.markDetached(must(seat.session).id);
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "explicit fresh after process loss" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.supersededSessionIds).toContain(must(seat.session).id);
    sessionRegistry.markDetached(result.sessionId);
    const history = sessionRegistry.getSessionsForRig(seat.rig.id);
    expect(history.find((row) => row.id === must(seat.session).id)?.status).toBe("superseded");
    expect(deriveRehydrateSessionIdByNode(history, [seat.node.id])[seat.node.id]).toBe(result.sessionId);
  });

  it("recovers an older fresh effect from its current generation without rewriting history", async () => {
    const seat = seedSeat();
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "explicit successor" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Reproduce the old build's unsuperseded detached predecessor after reboot. The predecessor is superseded now, and the guard keeps it so,
    // so the old build's row is put back by the fixture setter; the successor's move to detached is a legal one.
    forceSessionStatus(sessionRegistry, must(seat.session).id, "detached");
    sessionRegistry.markDetached(result.sessionId);
    const history = sessionRegistry.getSessionsForRig(seat.rig.id);
    const recorded = readFreshOccupantRelations(new SqliteSessionRecords(db), new SqliteRigEventLog(db), seat.rig.id);
    expect(deriveRehydrateSessionIdByNode(history, [seat.node.id], recorded)[seat.node.id]).toBe(result.sessionId);
    expect(sessionRegistry.getSessionsForRig(seat.rig.id)).toEqual(history);
    // A later occupant generation invalidates the old effect; no newest-row fallback.
    sessionRegistry.mintOccupantTenure(seat.node.id, "handover");
    expect(readFreshOccupantRelations(new SqliteSessionRecords(db), new SqliteRigEventLog(db), seat.rig.id)).toEqual({});
    expect(deriveRehydrateSessionIdByNode(history, [seat.node.id], readFreshOccupantRelations(new SqliteSessionRecords(db), new SqliteRigEventLog(db), seat.rig.id))[seat.node.id]).toBeNull();
  });

  function seedSeat(opts?: { clean?: boolean; adopted?: boolean; model?: string; withContext?: boolean; runtime?: "claude-code" | "codex"; remoteControl?: boolean; askInModal?: boolean }) {
    const runtime = opts?.runtime ?? "claude-code";
    const rig = rigRepo.createRig("fresh-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), {
      runtime,
      cwd: SEAT_DIR,
      model: opts?.model ?? "claude-current",
      ...(opts?.remoteControl ? { remoteControl: true } : {}),
      ...(opts?.askInModal ? { askInModal: true } : {}),
    });
    const sessionName = "dev-impl@fresh-rig";
    let session: ReturnType<SessionRegistry["registerSession"]> | null = null;
    if (!opts?.clean) {
      session = opts?.adopted
        ? sessionRegistry.registerClaimedSession(node.id, sessionName)
        : sessionRegistry.registerSession(node.id, mintSessionName(sessionName));
      forceSessionStatus(sessionRegistry, session.id, "running");
      seedSeatBinding(sessionRegistry, node.id, { tmuxSession: sessionName, tmuxPane: "%old" });
      alive.add(sessionName);
      livePanes.set(sessionName, "%old");
    }
    if (opts?.withContext !== false) {
      db.prepare(
        "INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)",
      ).run(
        node.id,
        JSON.stringify([startupEntry("skill", "stale-skill"), startupEntry("guidance", "live-guidance")]),
        "[]",
        "[]",
        runtime,
      );
    }
    return { rig, node, session, sessionName };
  }

  it.each([false, true])("previews fresh launch without changing target, siblings or startup state (live=%s)", async live => {
    const seat = seedSeat({ clean: !live });
    const sibling = rigRepo.addNode(seat.rig.id, mintLogicalId("dev.qa"), { runtime: "claude-code", cwd: SEAT_DIR });
    const siblingSession = sessionRegistry.registerSession(sibling.id, mintSessionName("dev-qa@fresh-rig"));
    seedSeatBinding(sessionRegistry, sibling.id, { tmuxSession: siblingSession.sessionName, tmuxPane: "%qa" });
    alive.add(siblingSession.sessionName);
    const adapterSpies = (["project", "deliverStartup", "launchHarness", "checkReady"] as const).map((name) => vi.spyOn(adapter, name));
    const before = db.serialize();
    const result = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true });
    expect(result).toMatchObject({ ok: true, planOnly: true, complete: true, launchable: true,
      currentOccupant: live ? "present" : "absent", wouldStop: live, stopRequired: live,
      siblings: [{ logicalId: "dev.qa", sessionName: siblingSession.sessionName, effect: "unchanged" }] });
    expect(result).not.toHaveProperty("command");
    expect(result).not.toHaveProperty("permission");
    expect(db.serialize()).toEqual(before);
    for (const name of ["createSession", "killSession", "startServer", "sendText", "sendKeys", "setSessionOption"] as const) expect(tmuxMocks[name]).not.toHaveBeenCalled();
    for (const spy of adapterSpies) expect(spy).not.toHaveBeenCalled();
    expect(alive.has(siblingSession.sessionName)).toBe(true);
    expect(invalidations).toEqual([]);
    expect(activitySwaps).toEqual([]);
  });

  it("returns an incomplete redacted plan when tmux cannot be read, without repairing it", async () => {
    const seat = seedSeat();
    await service.stopSeat({ seatRef: seat.sessionName, reason: "fixture stop" });
    vi.clearAllMocks();
    tmuxMocks.probeSession.mockRejectedValue(new Error("secret-provider-token"));
    const before = db.serialize();
    const result = await service.planFresh({ seatRef: seat.sessionName, fresh: true });
    expect(result).toMatchObject({ ok: true, planOnly: true, complete: false, launchable: null,
      currentOccupant: "unknown", stopRequired: null, wouldStop: null });
    expect(JSON.stringify(result)).not.toContain("secret-provider-token");
    expect(db.serialize()).toEqual(before);
    expect(tmuxMocks.startServer).not.toHaveBeenCalled();
    expect(tmuxMocks.createSession).not.toHaveBeenCalled();
    expect(tmuxMocks.killSession).not.toHaveBeenCalled();
  });

  it.each(["live", "adopted", "collision", "pane", "history"])("previews a known %s blocker without mutation", async mode => {
    const seat = seedSeat({ adopted: mode === "adopted", clean: mode === "collision" });
    if (mode === "collision") alive.add(seat.sessionName);
    if (mode === "pane") livePanes.set(seat.sessionName, "%other");
    if (mode === "history") {
      const old = sessionRegistry.registerSession(seat.node.id, mintSessionName("old@fresh-rig"));
      forceSessionStatus(sessionRegistry, old.id, "running");
      alive.add(old.sessionName);
    }
    const before = db.serialize();
    const result = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: mode !== "live" });
    expect(result).toMatchObject({ ok: true, planOnly: true, launchable: false, wouldStop: false });
    if (!result.ok) throw new Error("Expected resolved plan");
    expect(result.blockers.map(b => b.code)).toContain(mode === "adopted" ? "claimed_session" : ["collision", "pane"].includes(mode) ? "unmanaged_session_collision" : "session_live");
    if (mode === "history") expect(result.blockers).toEqual(expect.arrayContaining([
      expect.objectContaining({
        message: 'Historical session "old@fresh-rig" is still live; fresh launch refuses to change this seat.',
        guidance: "End it with: rig seat stop (it ends this seat's current occupant and its older live sessions, this one included), then retry the fresh launch.",
      }),
    ]));
    expect(db.serialize()).toEqual(before);
    expect(tmuxMocks.killSession).not.toHaveBeenCalled();
    expect(tmuxMocks.startServer).not.toHaveBeenCalled();
  });

  it("preserves the adopted seat name and manual cleanup guidance in plans and execution", async () => {
    const seat = seedSeat({ adopted: true });
    const expected = {
      code: "claimed_session",
      message: `Seat "${seat.sessionName}" has an adopted/operator-owned occupant; fresh launch refuses even with --stop.`,
      guidance: "Stop the adopted process yourself, then run rig seat clean before launching fresh.",
    };
    const before = db.serialize();
    expect(await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true }))
      .toMatchObject({ launchable: false, wouldStop: false, blockers: expect.arrayContaining([expected]) as unknown[] });
    expect(db.serialize()).toEqual(before);
    expect(await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "fixture" }))
      .toMatchObject({ ok: false, ...expected });
    expect(tmuxMocks.killSession).not.toHaveBeenCalled();
    expect(tmuxMocks.createSession).not.toHaveBeenCalled();
  });

  it("keeps stop effects unknown when pane identity cannot be observed", async () => {
    const seat = seedSeat();
    tmuxMocks.listPanes.mockRejectedValue(new Error("secret-pane-error"));
    const result = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true });
    expect(result).toMatchObject({ complete: false, launchable: null, currentOccupant: "present", stopRequired: null, wouldStop: null });
    expect(JSON.stringify(result)).not.toContain("secret-pane-error");
    expect(tmuxMocks.killSession).not.toHaveBeenCalled();
  });

  it("does not expose startup content or malformed JSON in a plan", async () => {
    const seat = seedSeat({ clean: true });
    const secret = "SECRET_STARTUP_CONTENT";
    db.prepare("UPDATE node_startup_context SET startup_actions_json = ? WHERE node_id = ?").run(JSON.stringify([
      { type: "send_text", value: secret, phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true },
    ]), seat.node.id);
    const valid = await service.planFresh({ seatRef: seat.sessionName, fresh: true });
    expect(valid).toMatchObject({ startup: { actionCount: 1 } });
    expect(JSON.stringify(valid)).not.toContain(secret);
    db.prepare("UPDATE node_startup_context SET startup_actions_json = ? WHERE node_id = ?").run(secret, seat.node.id);
    const invalid = await service.planFresh({ seatRef: seat.sessionName, fresh: true });
    expect(invalid).toMatchObject({ ok: false, planOnly: true, code: "startup_context_malformed" });
    expect(JSON.stringify(invalid)).not.toContain(secret);
  });

  it("execution resolves again when state changes after preview", async () => {
    const seat = seedSeat({ clean: true });
    expect(await service.planFresh({ seatRef: seat.sessionName, fresh: true })).toMatchObject({ launchable: true });
    alive.add(seat.sessionName);
    expect(await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "execute after preview" }))
      .toMatchObject({ ok: false, code: "unmanaged_session_collision" });
    expect(tmuxMocks.killSession).not.toHaveBeenCalled();
    expect(tmuxMocks.createSession).not.toHaveBeenCalled();
  });

  it.each(["missing", "runtime", "adapter", "ambiguous"])("refuses invalid %s preview inputs before native observation", async mode => {
    const seat = seedSeat({ clean: true, withContext: mode !== "missing" });
    if (mode === "runtime") db.prepare("UPDATE node_startup_context SET runtime = 'codex' WHERE node_id = ?").run(seat.node.id);
    if (mode === "adapter") {
      db.prepare("UPDATE nodes SET runtime = 'terminal' WHERE id = ?").run(seat.node.id);
      db.prepare("UPDATE node_startup_context SET runtime = 'terminal' WHERE node_id = ?").run(seat.node.id);
    }
    if (mode === "ambiguous") rigRepo.addNode(rigRepo.createRig("other-rig").id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
    const result = await service.planFresh({ seatRef: "dev.impl", fresh: true });
    const code = { missing: "startup_context_missing", runtime: "startup_context_runtime_mismatch", adapter: "runtime_adapter_missing", ambiguous: "seat_ambiguous" }[mode];
    expect(result).toMatchObject({ ok: false, planOnly: true, launchable: false, code });
    if (mode === "adapter") expect(await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "fixture" })).toMatchObject({ ok: false, code: "runtime_adapter_missing", message: "No runtime adapter is available for 'terminal'." });
    expect(tmuxMocks.probeSession).not.toHaveBeenCalled();
    expect(tmuxMocks.startServer).not.toHaveBeenCalled();
    expect(tmuxMocks.createSession).not.toHaveBeenCalled();
  });

  it("reports an unavailable runtime when an injected rig record changes during fresh-launch resolution", async () => {
    const seat = seedSeat({ clean: true });
    const read = lifecycleRigRepo.getRig.bind(lifecycleRigRepo);
    vi.spyOn(lifecycleRigRepo, "getRig").mockImplementation(id => {
      const rig = read(id);
      const node = rig?.nodes.find(candidate => candidate.id === seat.node.id);
      if (node) {
        let reads = 0;
        Object.defineProperty(node, "runtime", { get: () => ++reads === 1 ? "claude-code" : null });
      }
      return rig;
    });
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "fixture" });
    expect(result).toMatchObject({ ok: false, code: "runtime_adapter_missing", message: "No runtime adapter is available because this seat has no runtime declared." });
    expect(tmuxMocks.probeSession).not.toHaveBeenCalled();
    expect(tmuxMocks.createSession).not.toHaveBeenCalled();
  });

  it("reports typing protection without acquiring or modifying a lifecycle lock", async () => {
    const seat = seedSeat({ clean: true });
    const lifecycle = vi.fn();
    Object.defineProperty(tmux, "deliveryGuard", { value: { preference: () => ({ desired: true, effective: true }), lifecycle } });
    const result = await service.planFresh({ seatRef: seat.sessionName, fresh: true });
    expect(result).toMatchObject({ launchable: false, wouldStop: false, blockers: [{ code: "typing_guard_enabled" }] });
    expect(lifecycle).not.toHaveBeenCalled();
    expect(tmuxMocks.createSession).not.toHaveBeenCalled();
  });

  it("uses a captured sibling snapshot if the rig disappears during asynchronous observation", async () => {
    const seat = seedSeat({ clean: true });
    tmuxMocks.probeSession.mockImplementation(() => {
      vi.spyOn(rigRepo, "getRig").mockReturnValue(null);
      return Promise.resolve({ state: "absent" });
    });
    expect(await service.planFresh({ seatRef: seat.sessionName, fresh: true })).toMatchObject({ ok: true, planOnly: true, siblings: [] });
  });

  it("does not promise a stop when a historical tmux probe is unknown", async () => {
    const seat = seedSeat();
    const historical = sessionRegistry.registerSession(seat.node.id, mintSessionName("old@fresh-rig"));
    forceSessionStatus(sessionRegistry, historical.id, "running");
    tmuxMocks.probeSession.mockImplementation(name => Promise.resolve(name === historical.sessionName
      ? { state: "transport_unavailable", cause: "fixture" } : { state: "present" }));
    // Keep the canonical binding/row ownership proof independent of the history probe.
    const current = sessionRegistry.registerSession(seat.node.id, mintSessionName(seat.sessionName));
    forceSessionStatus(sessionRegistry, current.id, "running");
    const result = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true });
    expect(result).toMatchObject({ complete: false, launchable: null, wouldStop: null });
    expect(tmuxMocks.killSession).not.toHaveBeenCalled();
  });


  it("requires explicit fresh and a valid persisted startup context before mutation", async () => {
    const seat = seedSeat({ clean: true, withContext: false });
    const notExplicit = await service.launchFresh({ seatRef: "dev.impl", fresh: false, reason: "x" });
    expect(notExplicit).toMatchObject({ ok: false, code: "fresh_required" });
    const missing = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "x" });
    expect(missing).toMatchObject({ ok: false, code: "startup_context_missing" });
    expect(alive).not.toContain(seat.sessionName);

    db.prepare(
      "INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)",
    ).run(seat.node.id, "{", "[]", "[]", "claude-code");
    const malformed = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "x" });
    expect(malformed).toMatchObject({ ok: false, code: "startup_context_malformed" });
    expect(db.prepare("SELECT COUNT(*) AS c FROM sessions WHERE node_id = ?").get(seat.node.id)).toEqual({ c: 0 });
  });

  it.each(["authenticated", "none", "unknown"])("fresh launch consumes persisted proof selection %s", async (value) => {
    const seat = seedSeat({ clean: true });
    const actions = normalizeStartupBlock({ actions: [{ type: "startup_proof", value, idempotent: true }] }).actions;
    db.prepare("UPDATE node_startup_context SET startup_actions_json=? WHERE node_id=?").run(JSON.stringify(actions), seat.node.id);
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "fixture" });
    if (value === "unknown") {
      expect(result).toMatchObject({ ok: false, code: "startup_context_malformed" });
      expect(tmuxMocks.createSession).not.toHaveBeenCalled();
    } else {
      expect(result.ok).toBe(true);
      expect(projectedPlan?.startup.actions).toEqual(actions);
      expect(deriveOriented(new SqliteRigEventLog(db), seat.node.id)).toBe(value === "authenticated" ? "missing" : "n-a");
    }
  });

  it("refuses a live managed seat without stop and refuses an adopted seat even with stop", async () => {
    const live = seedSeat();
    expect(await service.launchFresh({ seatRef: live.sessionName, fresh: true, reason: "x" }))
      .toMatchObject({ ok: false, code: "session_live" });
    expect(killed).toEqual([]);

    const adoptedRig = rigRepo.createRig("adopted-rig");
    const adoptedNode = rigRepo.addNode(adoptedRig.id, mintLogicalId("dev.adopted"), { runtime: "claude-code", cwd: SEAT_DIR });
    const adoptedName = "dev-adopted@adopted-rig";
    const adopted = sessionRegistry.registerClaimedSession(adoptedNode.id, adoptedName);
    forceSessionStatus(sessionRegistry, adopted.id, "running");
    seedSeatBinding(sessionRegistry, adoptedNode.id, { tmuxSession: adoptedName, tmuxPane: "%adopted" });
    alive.add(adoptedName);
    db.prepare(
      "INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'claude-code')",
    ).run(adoptedNode.id);
    expect(await service.launchFresh({ seatRef: adoptedName, fresh: true, stop: true, reason: "x" }))
      .toMatchObject({ ok: false, code: "claimed_session" });
    expect(alive.has(adoptedName)).toBe(true);
  });

  it("OF-54 F3: a historical live session another node owns is not advised as stoppable", async () => {
    const seat = seedSeat({ clean: true });
    const historical = sessionRegistry.registerSession(seat.node.id, mintSessionName("old-impl@fresh-rig"));
    forceSessionStatus(sessionRegistry, historical.id, "running");
    const current = sessionRegistry.registerSession(seat.node.id, mintSessionName(seat.sessionName));
    forceSessionStatus(sessionRegistry, current.id, "running");
    seedSeatBinding(sessionRegistry, seat.node.id, { tmuxSession: seat.sessionName, tmuxPane: "%old" });
    alive.add(seat.sessionName);
    livePanes.set(seat.sessionName, "%old");
    alive.add(historical.sessionName);
    const otherNode = rigRepo.addNode(rigRepo.createRig("other-rig").id, mintLogicalId("dev.other"), { runtime: "claude-code", cwd: SEAT_DIR });
    forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(otherNode.id, historical.sessionName).id, "running");

    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "history gate" });

    expect(result).toMatchObject({ ok: false, code: "session_live" });
    if (result.ok) throw new Error("expected refusal");
    expect(result.guidance).toBe(`Check that session (\`rig capture -- '${historical.sessionName}'\`) and end it yourself if it is no longer needed, then retry; rig seat stop ends only the seat's own live sessions, not this one.`);
    expect(killed).toEqual([]);
  });

  it("checks historical occupants before stopping the current managed seat", async () => {
    const seat = seedSeat({ clean: true });
    const historical = sessionRegistry.registerSession(seat.node.id, mintSessionName("old-impl@fresh-rig"));
    forceSessionStatus(sessionRegistry, historical.id, "running");
    const current = sessionRegistry.registerSession(seat.node.id, mintSessionName(seat.sessionName));
    forceSessionStatus(sessionRegistry, current.id, "running");
    seedSeatBinding(sessionRegistry, seat.node.id, { tmuxSession: seat.sessionName, tmuxPane: "%old" });
    alive.add(seat.sessionName);
    livePanes.set(seat.sessionName, "%old");
    alive.add(historical.sessionName);
    const before = db.serialize();
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "history gate" });
    expect(result).toMatchObject({
      ok: false, code: "session_live",
      message: `Historical session "${historical.sessionName}" is still live; fresh launch refuses to change this seat.`,
      guidance: "End it with: rig seat stop (it ends this seat's current occupant and its older live sessions, this one included), then retry the fresh launch.",
    });
    expect(killed).toEqual([]);
    expect(db.serialize()).toEqual(before);
    expect(tmuxMocks.startServer).not.toHaveBeenCalled();
  });

  it("refuses an unmanaged canonical collision even when the database seat is clean", async () => {
    const seat = seedSeat({ clean: true });
    alive.add(seat.sessionName);
    const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, stop: true, reason: "x" });
    expect(result).toMatchObject({ ok: false, code: "unmanaged_session_collision" });
    expect(killed).toEqual([]);
    expect(alive.has(seat.sessionName)).toBe(true);
  });

  it("does not mistake a historical canonical row for ownership of a current unmanaged collision", async () => {
    const seat = seedSeat();
    alive.delete(seat.sessionName);
    const newer = sessionRegistry.registerSession(seat.node.id, mintSessionName("r00-current-other"));
    forceSessionStatus(sessionRegistry, newer.id, "running");
    seedSeatBinding(sessionRegistry, seat.node.id, { tmuxSession: "r00-current-other", tmuxPane: "%other" });
    alive.add(seat.sessionName);

    const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, stop: true, reason: "collision discriminator" });

    expect(result).toMatchObject({ ok: false, code: "unmanaged_session_collision" });
    expect(killed).toEqual([]);
    expect(alive.has(seat.sessionName)).toBe(true);
  });

  it("refuses to stop a canonical session whose live pane does not match the managed binding", async () => {
    const seat = seedSeat();
    livePanes.set(seat.sessionName, "%unmanaged");

    const result = await service.launchFresh({
      seatRef: "dev.impl",
      fresh: true,
      stop: true,
      reason: "live occupant ownership discriminator",
    });

    expect(result).toMatchObject({ ok: false, code: "unmanaged_session_collision" });
    expect(killed).toEqual([]);
    expect(alive.has(seat.sessionName)).toBe(true);
  });

  it("refuses when canonical-session existence is indeterminate because tmux transport is unavailable", async () => {
    const seat = seedSeat({ clean: true });
    tmuxMocks.probeSession.mockResolvedValue({ state: "transport_unavailable", cause: "tmux socket unavailable" });

    const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "transport discriminator" });

    expect(result).toMatchObject({ ok: false, code: "terminal_probe_failed" });
    expect(alive.has(seat.sessionName)).toBe(false);
    expect(tmuxMocks.createSession).not.toHaveBeenCalled();
    expect(tmuxMocks.startServer).not.toHaveBeenCalled();
  });

  it.each(["probe failure", "collision"])("keeps a refused replacement degraded after stopping its occupant: %s", async (mode) => {
    const seat = seedSeat();
    forceStartupStatus(sessionRegistry, must(seat.session).id, "ready");
    const sibling = rigRepo.addNode(seat.rig.id, mintLogicalId("dev.qa"), { runtime: "claude-code", cwd: SEAT_DIR });
    const siblingSession = sessionRegistry.registerSession(sibling.id, mintSessionName("dev-qa@fresh-rig"));
    forceSessionStatus(sessionRegistry, siblingSession.id, "running");
    forceStartupStatus(sessionRegistry, siblingSession.id, "ready");
    seedSeatBinding(sessionRegistry, sibling.id, { attachmentType: "tmux", tmuxSession: siblingSession.sessionName, tmuxPane: "%qa" });
    alive.add(siblingSession.sessionName);
    livePanes.set(siblingSession.sessionName, "%qa");
    // This hook runs after the managed occupant was killed, before the final probe.
    tmuxMocks.startServer.mockImplementationOnce(() => {
      if (mode === "collision") {
        alive.add(seat.sessionName);
        livePanes.set(seat.sessionName, "%unmanaged");
      } else {
        tmuxMocks.probeSession.mockResolvedValueOnce({ state: "transport_unavailable", cause: "final probe failed" });
      }
      return Promise.resolve({ ok: true });
    });

    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "replace occupant" });
    expect(result).toMatchObject({ ok: false, code: mode === "collision" ? "unmanaged_session_collision" : "terminal_probe_failed" });
    expect(killed).toEqual([seat.sessionName]);
    expect(alive.has(siblingSession.sessionName)).toBe(true);
    expect(tmuxMocks.createSession).not.toHaveBeenCalled();
    expect(sessionRegistry.getBindingForNode(seat.node.id)).toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS count FROM sessions WHERE node_id = ?").get(seat.node.id)).toEqual({ count: 1 });
    expect(inventoryOver(db).ofRig(seat.rig.id).find((entry) => entry.nodeId === seat.node.id)).toMatchObject({
      sessionStatus: "exited", intentionallyStopped: false,
    });
    expect(new PsProjectionService({ now: () => Date.now(), facts: new SqlitePsProjectionFacts(db), inventory: inventoryOver(db) }).getEntries().find((entry) => entry.rigId === seat.rig.id)).toMatchObject({
      lifecycleState: "degraded", status: "partial", nodeCount: 2, runningCount: 1,
    });
  });

  // Real tmux ends its server when the last session goes (exit-empty), and a
  // probe then fails "no server running": transport_unavailable, never absence.
  // new-session and startServer() each bring a server back.
  function modelServerLifetime() {
    const server = { up: true, starts: 0 };
    const createSession = must(tmuxMocks.createSession.getMockImplementation());
    tmuxMocks.createSession.mockImplementation(async (...args) => {
      server.up = true;
      return createSession(...args);
    });
    tmuxMocks.killSession.mockImplementation((name: string) => {
      killed.push(name);
      alive.delete(name);
      livePanes.delete(name);
      if (alive.size === 0) server.up = false;
      return Promise.resolve({ ok: true });
    });
    tmuxMocks.probeSession.mockImplementation((name: string) => {
      if (!server.up) return Promise.resolve({ state: "transport_unavailable", cause: "no server running on /tmp/tmux-1000/default" });
      return Promise.resolve(alive.has(name) ? { state: "present" } : { state: "absent" });
    });
    tmuxMocks.hasSession.mockImplementation((name: string) => Promise.resolve(server.up && alive.has(name)));
    tmuxMocks.startServer.mockImplementation(() => {
      if (!server.up) {
        server.up = true;
        server.starts += 1;
      }
      return Promise.resolve({ ok: true });
    });
    return server;
  }

  describe("when stopping the managed occupant ends the tmux server", () => {
    it.each(["sole", "pair"] as const)("continues the requested fresh launch for a %s seat", async (shape) => {
      const seat = seedSeat();
      const retiringGeneration = must(sessionRegistry.currentOccupantTenure(seat.node.id)).generationUuid;
      if (shape === "pair") alive.add("dev-qa@fresh-rig");
      const server = modelServerLifetime();

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "sole-seat fresh" });

      expect(result).toMatchObject({ ok: true, status: "ready", sessionName: seat.sessionName });
      if (!result.ok) return;
      expect(killed).toEqual([seat.sessionName]);
      expect(server.starts).toBe(shape === "sole" ? 1 : 0);
      expect(tmuxMocks.createSession).toHaveBeenCalledTimes(1);
      expect(alive.has(seat.sessionName)).toBe(true);
      expect(result.generation).not.toBe(retiringGeneration);
      expect(result.supersededSessionIds).toContain(must(seat.session).id);
      expect(sessionRegistry.getBindingForNode(seat.node.id)?.tmuxPane).toBe("%fresh");
    });

    it("reopens an empty tmux server after an explicit stop before a fresh launch", async () => {
      const seat = seedSeat();
      const server = modelServerLifetime();

      const stopped = await service.stopSeat({ seatRef: seat.sessionName, reason: "operator requested stop" });
      expect(stopped).toMatchObject({ ok: true });
      expect(server).toEqual({ up: false, starts: 0 });

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "start a new occupant" });

      expect(result).toMatchObject({ ok: true, status: "ready", sessionName: seat.sessionName });
      expect(server).toEqual({ up: true, starts: 1 });
      expect(tmuxMocks.createSession).toHaveBeenCalledTimes(1);
      expect(alive.has(seat.sessionName)).toBe(true);
    });

    it("proves older non-terminal rows absent on the restored server before superseding them", async () => {
      const seat = seedSeat({ clean: true });
      const older = sessionRegistry.registerSession(seat.node.id, mintSessionName("r00-dev-impl@fresh-rig"));
      forceSessionStatus(sessionRegistry, older.id, "running");
      const current = sessionRegistry.registerSession(seat.node.id, mintSessionName(seat.sessionName));
      forceSessionStatus(sessionRegistry, current.id, "running");
      seedSeatBinding(sessionRegistry, seat.node.id, { tmuxSession: seat.sessionName, tmuxPane: "%old" });
      alive.add(seat.sessionName);
      livePanes.set(seat.sessionName, "%old");
      const server = modelServerLifetime();

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "old-row history" });

      expect(result).toMatchObject({ ok: true, status: "ready" });
      if (!result.ok) return;
      expect(server.starts).toBe(1);
      expect(tmuxMocks.probeSession.mock.calls.map(([name]) => name)).toContain("r00-dev-impl@fresh-rig");
      expect(result.supersededSessionIds).toEqual(expect.arrayContaining([older.id, current.id]));
      expect(killed).toEqual([seat.sessionName]);
    });

    it("still refuses a same-name session that appears on the restored server", async () => {
      const seat = seedSeat();
      const server = modelServerLifetime();
      tmuxMocks.startServer.mockImplementation(() => {
        server.up = true;
        server.starts += 1;
        alive.add(seat.sessionName);
        livePanes.set(seat.sessionName, "%recreated");
        return Promise.resolve({ ok: true });
      });

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "recreated occupant" });

      expect(result).toMatchObject({ ok: false, code: "unmanaged_session_collision" });
      expect(killed).toEqual([seat.sessionName]);
      expect(tmuxMocks.createSession).not.toHaveBeenCalled();
      expect(livePanes.get(seat.sessionName)).toBe("%recreated");
    });

    it.each([
      ["the server cannot be restored", () => undefined],
      ["the probe fails with a permission error", () => { throw new Error("permission denied"); }],
    ])("keeps the transport refusal when %s", async (_label, afterStop) => {
      const seat = seedSeat();
      const server = modelServerLifetime();
      const probe = must(tmuxMocks.probeSession.getMockImplementation());
      tmuxMocks.probeSession.mockImplementation(async (name: string) => {
        if (!server.up) afterStop();
        return probe(name);
      });
      tmuxMocks.startServer.mockResolvedValue({ ok: false, code: "tmux_unavailable", message: "The terminal server did not become available." });

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "transport stays down" });

      expect(result).toMatchObject({ ok: false, code: "terminal_probe_failed" });
      expect(killed).toEqual([seat.sessionName]);
      expect(tmuxMocks.createSession).not.toHaveBeenCalled();
    });

    it("neither stops nor starts a server when stop was not requested", async () => {
      const seat = seedSeat();
      const server = modelServerLifetime();

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "no stop" });

      expect(result).toMatchObject({ ok: false, code: "session_live" });
      expect(killed).toEqual([]);
      expect(tmuxMocks.startServer).not.toHaveBeenCalled();
      expect(server).toEqual({ up: true, starts: 0 });
    });

    it("does not start a server it did not stop: a seat with no server stays a transport refusal", async () => {
      seedSeat({ clean: true });
      const server = modelServerLifetime();
      server.up = false;

      const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "server already down" });

      expect(result).toMatchObject({ ok: false, code: "terminal_probe_failed" });
      expect(tmuxMocks.startServer).not.toHaveBeenCalled();
      expect(tmuxMocks.createSession).not.toHaveBeenCalled();
    });
  });

  it("stops exactly the managed pod-aware occupant, launches fresh, and preserves sibling/work state", async () => {
    const seat = seedSeat();
    const retiringGeneration = must(sessionRegistry.currentOccupantTenure(seat.node.id)).generationUuid;
    const sibling = rigRepo.addNode(seat.rig.id, mintLogicalId("dev.qa"), { runtime: "claude-code", cwd: SEAT_DIR });
    const siblingName = "dev-qa@fresh-rig";
    const siblingSession = sessionRegistry.registerSession(sibling.id, mintSessionName(siblingName));
    forceSessionStatus(sessionRegistry, siblingSession.id, "running");
    seedSeatBinding(sessionRegistry, sibling.id, { tmuxSession: siblingName, tmuxPane: "%sibling" });
    alive.add(siblingName);
    db.prepare(
      "INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body) VALUES ('q-fresh', '2026-09-03T00:00:00Z', '2026-09-03T00:00:00Z', 'op@rig', ?, 'pending', 'work')",
    ).run(seat.sessionName);

    const result = await service.launchFresh({
      seatRef: seat.sessionName,
      fresh: true,
      stop: true,
      reason: "deliberate blank restart",
      operator: "op@rig",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.sessionName).toBe(seat.sessionName);
    expect(result.model).toBe("claude-current");
    expect(result.generation).not.toBe(retiringGeneration);
    expect(killed).toEqual([seat.sessionName]);
    expect(alive.has(seat.sessionName)).toBe(true);
    expect(alive.has(siblingName)).toBe(true);
    expect((db.prepare("SELECT status FROM sessions WHERE id = ?").get(siblingSession.id) as { status: string }).status).toBe("running");
    expect((db.prepare("SELECT state FROM queue_items WHERE qitem_id = 'q-fresh'").get() as { state: string }).state).toBe("pending");
    expect(sessionRegistry.getBindingForNode(seat.node.id)?.tmuxPane).toBe("%fresh");
    expect(launchBinding).toMatchObject({ model: "claude-current", tmuxSession: seat.sessionName, tmuxPane: "%fresh" });
    expect(launchOpts).toEqual({ name: seat.sessionName, resumeToken: undefined });
    expect(projectedPlan?.entries.map((entry) => entry.effectiveId)).toEqual(["live-guidance"]);
    expect(invalidations).toEqual([{ retiringSessionName: seat.sessionName, successorSessionName: seat.sessionName, retiringGeneration }]);
    expect(activitySwaps).toEqual([{ nodeId: seat.node.id, generation: result.generation }]);
    expect(db.prepare("SELECT kind FROM occupant_tenures WHERE generation_uuid = ?").get(result.generation)).toEqual({ kind: "fresh" });
    const event = db.prepare("SELECT payload FROM events WHERE type = 'seat.fresh_launched' ORDER BY seq DESC LIMIT 1").get() as { payload: string };
    expect(JSON.parse(event.payload)).toMatchObject({
      sessionName: seat.sessionName,
      retiringGeneration,
      newGeneration: result.generation,
      nativeSessionId: "fresh-native-uuid",
      model: "claude-current",
      status: "ready",
    });
    expect(new SqliteSeatReader(db).identityForNode(seat.node.id)).toMatchObject({
      verdict: "verified",
      evidence: { registeredPane: "%fresh" },
    });
    expect(inventoryOver(db).ofRig(seat.rig.id)[0]).toMatchObject({
      lifecycleState: "running",
      occupantLifecycle: "active",
      startupStatus: "ready",
    });
  });

  it("OPR.0.7.0.7: a fresh launch sends the seat's saved effort choice over its authored effort, and records it", async () => {
    const seat = seedSeat({ clean: true, runtime: "codex", model: "gpt-5.6-codex" });
    new SqliteRigRepositoryRecords(db).setNodeEffort(seat.node.id, "medium");
    new SqliteRigRepositoryRecords(db).setNodeEffortChoice(seat.node.id, "high");
    harnessResult = { ok: true, resumeToken: "codex-fresh-uuid", resumeType: "codex_thread_id" };
    paneCommand = "codex";

    const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "apply effort" });

    expect(result).toMatchObject({ ok: true, effort: "high" });
    expect(launchBinding).toMatchObject({ effort: "high" });
    const event = db.prepare("SELECT payload FROM events WHERE type = 'seat.fresh_launched' ORDER BY seq DESC LIMIT 1").get() as { payload: string };
    expect(JSON.parse(event.payload)).toMatchObject({ effort: "high" });
  });

  it("records the fresh launch's actual moment", async () => {
    const seat = seedSeat({ clean: true, runtime: "codex", model: "gpt-5.6-codex" });
    harnessResult = { ok: true, resumeToken: "codex-fresh-uuid", resumeType: "codex_thread_id" };
    paneCommand = "codex";
    vi.setSystemTime(new Date("2003-04-05T06:07:08.009Z"));
    try {
      const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "record launch time" });
      expect(result.ok).toBe(true);
      expect(db.prepare("SELECT handover_at FROM nodes WHERE id = ?").get(seat.node.id)).toEqual({ handover_at: "2003-04-05T06:07:08.009Z" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("launches a Codex seat through the same fresh-only path without a resume carrier", async () => {
    const seat = seedSeat({ clean: true, runtime: "codex", model: "gpt-5.6-codex" });
    harnessResult = { ok: true, resumeToken: "codex-fresh-uuid", resumeType: "codex_thread_id" };
    paneCommand = "codex";

    const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "codex blank restart" });

    expect(result).toMatchObject({ ok: true, model: "gpt-5.6-codex", status: "ready" });
    expect(launchOpts).toEqual({ name: seat.sessionName, resumeToken: undefined });
    const event = db.prepare("SELECT payload FROM events WHERE type = 'seat.fresh_launched' ORDER BY seq DESC LIMIT 1").get() as { payload: string };
    expect(JSON.parse(event.payload)).toMatchObject({ nativeSessionId: "codex-fresh-uuid" });
  });

  // workspaces-xitf: a running Codex seat whose own CODEX_HOME cannot be made is refused BEFORE its occupant is stopped. The run's
  // OpenRig home is pointed at a fresh folder (inside the hermetic one, which the harness removes) where codex-seats is a file.
  describe("a running Codex seat's own CODEX_HOME is judged before the stop (workspaces-xitf)", () => {
    // "folder": codex-seats is a file, so no seat's home can be made. "seat": only this seat's home is a file, so a check
    // made on any other seat's path passes (workspaces-o5hv N3). "seat-symlink-file" / "seat-dangling-symlink": non-directory
    // symlink obstacles at this seat's home (workspaces-jbbpg). false: the home can be made.
    function codexHomeUnder(blocked: boolean | "seat" | "seat-symlink-file" | "seat-dangling-symlink", sessionName?: string): string {
      const home = mkdtempSync(path.join(getOpenRigHome(), "xitf-"));
      if (blocked === true) writeFileSync(path.join(home, "codex-seats"), "a file where the seat homes' folder must go");
      if (blocked === "seat") {
        mkdirSync(path.join(home, "codex-seats"));
        writeFileSync(codexSeatHomePath(home, sessionName ?? ""), "a file where this seat's own home must go");
      }
      if (blocked === "seat-symlink-file") {
        mkdirSync(path.join(home, "codex-seats"));
        const target = path.join(home, "blocking-target-file");
        writeFileSync(target, "a file targeted by the seat home symlink");
        symlinkSync(target, codexSeatHomePath(home, sessionName ?? ""));
      }
      if (blocked === "seat-dangling-symlink") {
        mkdirSync(path.join(home, "codex-seats"));
        symlinkSync(path.join(home, "does-not-exist"), codexSeatHomePath(home, sessionName ?? ""));
      }
      vi.stubEnv("OPENRIG_HOME", home);
      return home;
    }
    afterEach(() => { vi.unstubAllEnvs(); });

    it("a home that cannot be made refuses while the seat still runs: nothing is stopped, superseded or launched", async () => {
      const seat = seedSeat({ runtime: "codex", model: "gpt-5.6-codex" });
      paneCommand = "codex";
      codexHomeUnder(true);

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "fresh over a broken seat home" });

      // The reported symptom first: the running occupant was stopped and the seat left down.
      expect(killed).toEqual([]);
      expect([...alive]).toEqual([seat.sessionName]);
      expect(livePanes.get(seat.sessionName)).toBe("%old"); // no session was made in its place
      expect(result).toMatchObject({ ok: false, code: "launch_failed", guidance: "Fix the cause named above and launch it again; nothing was stopped or changed." });
      expect(JSON.stringify(result)).toContain("this Codex seat's own CODEX_HOME could not be made");
      expect(sessionRegistry.getBindingForNode(seat.node.id)?.tmuxPane).toBe("%old");
      expect(invalidations).toHaveLength(0);
      expect(db.prepare("SELECT status FROM sessions WHERE node_id = ?").all(seat.node.id)).toEqual([{ status: "running" }]);
    });

    it("a home blocked for this seat only refuses while the seat still runs (workspaces-o5hv N3)", async () => {
      const seat = seedSeat({ runtime: "codex", model: "gpt-5.6-codex" });
      paneCommand = "codex";
      codexHomeUnder("seat", seat.sessionName);

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "fresh over this seat's broken home" });

      expect(killed).toEqual([]);
      expect([...alive]).toEqual([seat.sessionName]);
      expect(livePanes.get(seat.sessionName)).toBe("%old");
      expect(result).toMatchObject({ ok: false, code: "launch_failed", guidance: "Fix the cause named above and launch it again; nothing was stopped or changed." });
      expect(JSON.stringify(result)).toContain("this Codex seat's own CODEX_HOME could not be made");
      expect(invalidations).toHaveLength(0);
    });

    it.each([
      ["dangling symlink", "seat-dangling-symlink" as const],
      ["symlink to a regular file", "seat-symlink-file" as const],
    ])("workspaces-jbbpg: a %s at this seat's home refuses while the seat still runs", async (_label, obstacle) => {
      const seat = seedSeat({ runtime: "codex", model: "gpt-5.6-codex" });
      paneCommand = "codex";
      codexHomeUnder(obstacle, seat.sessionName);

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "fresh over non-directory seat home" });

      expect(killed).toEqual([]);
      expect([...alive]).toEqual([seat.sessionName]);
      expect(livePanes.get(seat.sessionName)).toBe("%old");
      expect(result).toMatchObject({ ok: false, code: "launch_failed", guidance: "Fix the cause named above and launch it again; nothing was stopped or changed." });
      expect(JSON.stringify(result)).toContain("this Codex seat's own CODEX_HOME could not be made");
      expect(invalidations).toHaveLength(0);
    });

    it("workspaces-vax30: an untrusted user PreToolUse hook in the shared Codex config refuses before stopping the live occupant", async () => {
      const seat = seedSeat({ runtime: "codex", model: "gpt-5.6-codex" });
      paneCommand = "codex";
      const home = codexHomeUnder(false, seat.sessionName);
      const sharedCodex = path.join(home, ".codex");
      mkdirSync(sharedCodex, { recursive: true });
      const sharedConfig = path.join(sharedCodex, "config.toml");
      const untrustedHook = '[[hooks.PreToolUse]]\nmatcher = "Bash"\n\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "/opt/bash-guard"\ntimeout = 5\n';
      writeFileSync(sharedConfig, untrustedHook);
      const hookLauncher = composeNodeLauncher(composeRigRepository(db), {
        cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry),
        launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment({ homeDir: home, openrigHome: home }),
        credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs,
        sessionRegistry, sessionRecords: sessionRegistry.sessionRecords,
        eventBus, tmuxAdapter: tmux, sessionEnv: { OPENRIG_HOME: home, CODEX_HOME: sharedCodex }, db,
      });
      const hookService = new SeatLifecycleService(testLifecycleDeps({
        ...seatPersistence(db), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry),
        sessionRecords: new SqliteSessionRecords(db), host: fixedHostEnvironment(), inventory: inventoryOver(db),
        rigRepo, eventBus, tmuxAdapter: tmux, listProcesses: () => listProcesses(), nodeLauncher: hookLauncher,
        startupOrchestrator: composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() },
          db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db),
          seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
          seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
          guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db),
          sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, sleep: () => Promise.resolve(undefined),
        }),
        runtimeAdapters: { "claude-code": adapter, codex: { ...adapter, runtime: "codex" } },
        occupantInvalidator: { invalidateRetiringOccupant: (input) => invalidations.push(input) },
        activityOracle: { declareOccupantSwap: (nodeId, generation) => activitySwaps.push({ nodeId, generation }) },
      }));

      const result = await hookService.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "fresh over untrusted user hook" });

      expect(killed).toEqual([]);
      expect([...alive]).toEqual([seat.sessionName]);
      expect(livePanes.get(seat.sessionName)).toBe("%old");
      expect(result).toMatchObject({ ok: false, code: "launch_failed", guidance: "Fix the cause named above and launch it again; nothing was stopped or changed." });
      expect(JSON.stringify(result)).toContain("PreToolUse[0][0]");
      expect(JSON.stringify(result)).toContain("/opt/bash-guard");
      expect(JSON.stringify(result)).toContain("missing_canonical_trust");
      expect(invalidations).toHaveLength(0);
    });

    it("workspaces-jbbpg: a regular file at this seat's home refuses before stopping the seat even without credential-file ENOTDIR accidental failure", async () => {
      const seat = seedSeat({ runtime: "codex", model: "gpt-5.6-codex" });
      paneCommand = "codex";
      codexHomeUnder("seat", seat.sessionName);
      const noCredLauncher = composeNodeLauncher(composeRigRepository(db), {
        cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry),
        launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: NO_CREDENTIAL_FILES,
        codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords,
        eventBus, tmuxAdapter: tmux, db,
      });
      const noCredService = new SeatLifecycleService(testLifecycleDeps({
        ...seatPersistence(db), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry),
        sessionRecords: new SqliteSessionRecords(db), host: fixedHostEnvironment(), inventory: inventoryOver(db),
        rigRepo, eventBus, tmuxAdapter: tmux, listProcesses: () => listProcesses(), nodeLauncher: noCredLauncher,
        startupOrchestrator: composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() },
          db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db),
          seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
          seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
          guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db),
          sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, sleep: () => Promise.resolve(undefined),
        }),
        runtimeAdapters: { "claude-code": adapter, codex: { ...adapter, runtime: "codex" } },
        occupantInvalidator: { invalidateRetiringOccupant: (input) => invalidations.push(input) },
        activityOracle: { declareOccupantSwap: (nodeId, generation) => activitySwaps.push({ nodeId, generation }) },
      }));

      const result = await noCredService.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "fresh over regular-file seat home" });

      expect(killed).toEqual([]);
      expect([...alive]).toEqual([seat.sessionName]);
      expect(livePanes.get(seat.sessionName)).toBe("%old");
      expect(result).toMatchObject({ ok: false, code: "launch_failed", guidance: "Fix the cause named above and launch it again; nothing was stopped or changed." });
      expect(JSON.stringify(result)).toContain("this Codex seat's own CODEX_HOME could not be made");
      expect(invalidations).toHaveLength(0);
    });

    // workspaces-o5hv N4: the refusals that do not depend on the home come first, so a launch refused for them names its own
    // reason and writes no seat home.
    it("without --stop over a broken home, the refusal is the live seat's, and the home is left as it was", async () => {
      const seat = seedSeat({ runtime: "codex", model: "gpt-5.6-codex" });
      paneCommand = "codex";
      const home = codexHomeUnder(true);

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "fresh without --stop over a broken home" });

      expect(result).toMatchObject({ ok: false, code: "session_live" });
      expect(killed).toEqual([]);
      expect(readdirSync(home)).toEqual(["codex-seats"]);
      expect(statSync(path.join(home, "codex-seats")).isFile()).toBe(true);
    });

    it("without --stop over a sound home, the refusal is the live seat's and no seat home is written", async () => {
      const seat = seedSeat({ runtime: "codex", model: "gpt-5.6-codex" });
      paneCommand = "codex";
      const home = codexHomeUnder(false);

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "fresh without --stop over a sound home" });

      expect(result).toMatchObject({ ok: false, code: "session_live" });
      expect(killed).toEqual([]);
      expect(existsSync(path.join(home, "codex-seats"))).toBe(false);
    });

    it("CONTROL: a home that can be made stops the occupant and launches on the seat's own home", async () => {
      const seat = seedSeat({ runtime: "codex", model: "gpt-5.6-codex" });
      harnessResult = { ok: true, resumeToken: "codex-fresh-uuid", resumeType: "codex_thread_id" };
      paneCommand = "codex";
      codexHomeUnder(false);

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "fresh over a sound seat home" });

      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, status: "ready" });
      expect(killed).toEqual([seat.sessionName]);
      expect(livePanes.get(seat.sessionName)).toBe("%fresh");
      expect(statSync(path.join(getOpenRigHome(), "codex-seats")).isDirectory()).toBe(true);
    });
  });

  it.each([[true], [false]])("a fresh launch binds the seat's persisted remote_control declaration (%s) onto the launch binding", async (remoteControl) => {
    seedSeat({ clean: true, remoteControl });
    const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "blank restart of a remote seat" });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (remoteControl) expect(launchBinding).toMatchObject({ remoteControl: true });
    else expect(launchBinding).not.toHaveProperty("remoteControl");
  });

  it.each([[true], [false]])("a fresh launch binds the seat's persisted ask_in_modal declaration (%s) onto the launch binding", async (askInModal) => {
    seedSeat({ clean: true, askInModal });
    const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "blank restart of a coordinator seat" });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (askInModal) expect(launchBinding).toMatchObject({ askInModal: true });
    else expect(launchBinding).not.toHaveProperty("askInModal");
  });





  it("supersedes historically ambiguous dead rows without selecting a continuity source", async () => {
    const seat = seedSeat();
    alive.delete(seat.sessionName);
    const second = sessionRegistry.registerSession(seat.node.id, mintSessionName("r00-stale-other"));
    forceSessionStatus(sessionRegistry, second.id, "running");
    seedSeatBinding(sessionRegistry, seat.node.id, { tmuxSession: "r00-stale-other", tmuxPane: "%stale" });
    const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "discard all history" });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.supersededSessionIds.sort()).toEqual([must(seat.session).id, second.id].sort());
    expect(launchOpts).toEqual({ name: seat.sessionName, resumeToken: undefined });
  });

  it("keeps an auth-attention occupant and projects attention instead of false healthy", async () => {
    const seat = seedSeat({ clean: true });
    harnessResult = { ok: false, error: "login required", recovery: "attention_required", evidence: "login" };
    const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "auth discriminator" });
    expect(result).toMatchObject({ ok: false, code: "attention_required", status: "attention_required", sessionName: seat.sessionName });
    expect(alive.has(seat.sessionName)).toBe(true);
    expect(sessionRegistry.getBindingForNode(seat.node.id)?.tmuxPane).toBe("%fresh");
    expect(inventoryOver(db).ofRig(seat.rig.id)[0]).toMatchObject({
      lifecycleState: "attention_required",
      sessionStatus: "running",
      startupStatus: "attention_required",
    });
  });

  it("keeps a fresh occupant alive when its startup prompt remains staged", async () => {
    const seat = seedSeat({ clean: true });
    db.prepare("UPDATE node_startup_context SET startup_actions_json = ? WHERE node_id = ?").run(
      JSON.stringify([{ type: "send_text", builtin: "session_identity", value: "OpenRig session identity: dev-impl@fresh-rig", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true }]),
      seat.node.id,
    );
    let composer = "";
    tmuxMocks.sendText.mockImplementation((_target, text) => {
      composer += text;
      return Promise.resolve({ ok: true });
    });
    tmux.capturePaneContent = vi.fn(() => Promise.resolve(`❯ ${composer}\n────────────────────\n⏵⏵ accept edits on (shift+tab to cycle)\n`));
    const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "staged prompt preservation" });
    expect(result).toMatchObject({ ok: true, status: "ready" });
    expect(tmuxMocks.killSession).not.toHaveBeenCalled();
    expect(tmuxMocks.sendText).toHaveBeenCalledTimes(1);
    expect(composer).toContain("OpenRig session identity:");
    expect(alive.has(seat.sessionName)).toBe(true);
    expect(sessionRegistry.getBindingForNode(seat.node.id)?.tmuxPane).toBe("%fresh");
    expect(sessionRegistry.getSessionsForRig(seat.rig.id).at(-1)).toMatchObject({ status: "running", startupStatus: "ready" });
    const event = db.prepare("SELECT payload FROM events WHERE type = 'node.startup_ready' ORDER BY seq DESC LIMIT 1").get() as { payload: string };
    expect(JSON.parse(event.payload)).toMatchObject({ submission: { status: "staged", warning: expect.stringContaining("press Enter in that pane") as string } });
    expect(db.prepare("SELECT COUNT(*) AS c FROM events WHERE type = 'seat.fresh_launch_failed'").get()).toEqual({ c: 0 });
  });

  it("compensates a hard startup failure to zero live session and binding while retaining audit tenure", async () => {
    const seat = seedSeat({ clean: true });
    harnessResult = { ok: false, error: "binary missing" };
    adapter.project = () => Promise.resolve({ projected: [], skipped: [], failed: [], warnings: ["Earlier projection warning"] });
    const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "hard failure proof" });
    expect(result).toMatchObject({ ok: false, code: "startup_failed", status: "failed", warnings: [expect.stringContaining("records no spec source"), "Earlier projection warning"] });
    expect(alive.has(seat.sessionName)).toBe(false);
    expect(sessionRegistry.getBindingForNode(seat.node.id)).toBeNull();
    const sessions = sessionRegistry.getSessionsForRig(seat.rig.id).filter((row) => row.nodeId === seat.node.id);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ status: "exited", startupStatus: "failed" });
    expect(sessionRegistry.currentOccupantTenure(seat.node.id)?.kind).toBe("fresh");
    expect(db.prepare("SELECT COUNT(*) AS c FROM events WHERE type = 'seat.fresh_launch_failed'").get()).toEqual({ c: 1 });
  });

  // workspaces-o9o.35: the launch's pane tail (o9o.3) rides the seat launch response, transiently: no store gains it.
  const PANE_TAIL = "$ claude --settings x | zsh: command not found: claude-o9o35";
  function storedRowsContaining(text: string): string[] {
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    return tables.filter((table) => (db.prepare(`SELECT * FROM "${table}"`).all()).some((row) => JSON.stringify(row).includes(text)));
  }

  it("o9o.35: a hard startup failure's response carries the pane tail, and no stored row gains it", async () => {
    seedSeat({ clean: true });
    harnessResult = { ok: false, error: "binary missing", paneTail: PANE_TAIL };
    const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "pane tail on a hard failure" });
    expect(result).toMatchObject({ ok: false, code: "startup_failed", paneTail: PANE_TAIL });
    expect(storedRowsContaining("claude-o9o35")).toEqual([]);
  });

  it("o9o.35: an attention-required startup's response carries the pane tail, and no stored row gains it", async () => {
    seedSeat({ clean: true });
    harnessResult = { ok: false, error: "login required", recovery: "attention_required", evidence: "login", paneTail: PANE_TAIL };
    const result = await service.launchFresh({ seatRef: "dev.impl", fresh: true, reason: "pane tail on attention" });
    expect(result).toMatchObject({ ok: false, code: "attention_required", paneTail: PANE_TAIL });
    expect(storedRowsContaining("claude-o9o35")).toEqual([]);
  });

  it("OF-30: a failed fresh launch is marked, so a later failed launch cannot read past it into the conversation it superseded", async () => {
    const seat = seedSeat();
    forceStartupStatus(sessionRegistry, must(seat.session).id, "ready", "2020-01-02T03:04:05.000Z");
    updateResumeToken(sessionRegistry, must(seat.session).id, "claude_id", "conversation-before-the-fresh-choice", "hook");
    harnessResult = { ok: false, error: "binary missing" };
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "fresh that fails" });
    expect(result).toMatchObject({ ok: false, code: "startup_failed" });
    const failedFresh = must(sessionRegistry.getSessionsForRig(seat.rig.id).find((row) => row.id !== must(seat.session).id));
    expect(failedFresh).toMatchObject({ status: "exited", startupStatus: "failed", freshStart: true });
    expect(sessionRegistry.getSessionsForRig(seat.rig.id).find((row) => row.id === must(seat.session).id)).toMatchObject({ status: "superseded" });

    // ... then an ordinary launch that fails before ready and leaves no token.
    const later = sessionRegistry.registerSession(seat.node.id, mintSessionName(seat.sessionName));
    forceStartupStatus(sessionRegistry, later.id, "failed");
    forceSessionStatus(sessionRegistry, later.id, "running");
    const rig = must(rigRepo.getRig(seat.rig.id));
    const forecast = must(buildRestorePlanPreview(rig, null, previewSessionRows(new SqliteSessionRecords(db), rig, null), undefined, Date.now(), readFreshOccupantRelations(new SqliteSessionRecords(db), new SqliteRigEventLog(db), rig.rig.id)).nodes[0]);
    expect(forecast.intendedAction).toBe("awaiting-decision");
  });

  // #261: a fresh launch delivers stored built-in startup files from the RUNNING install;
  // a custom rig file with the same basename is delivered exactly as stored.
  it("#261 delivers stored built-ins from the running install and leaves custom files untouched", async () => {
    const seat = seedSeat({ clean: true });
    const oldAssets = "/mise/installs/npm-openrig-cli/0.6.2/node_modules/@openrig/cli/daemon/assets";
    const running = path.resolve(import.meta.dirname, "../assets");
    const meta = { deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start", "restore"] };
    const stored = [
      { path: "CULTURE-default.md", absolutePath: `${oldAssets}/guidance/CULTURE-default.md`, ownerRoot: oldAssets, ...meta },
      { path: "openrig-onboarding-01.md", absolutePath: `${oldAssets}/onboarding/01-world-and-purpose.md`, ownerRoot: oldAssets, ...meta },
      { path: "CULTURE-default.md", absolutePath: "/project/CULTURE-default.md", ownerRoot: "/project", ...meta },
    ];
    db.prepare("UPDATE node_startup_context SET resolved_files_json=? WHERE node_id=?").run(JSON.stringify(stored), seat.node.id);
    const delivered: { path: string; absolutePath: string; ownerRoot: string; required: boolean }[] = [];
    adapter.deliverStartup = (files) => { delivered.push(...(files as typeof delivered)); return Promise.resolve({ delivered: files.length, failed: [] }); };
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "issue 261" });
    expect(result.ok).toBe(true);
    expect(delivered.map((f) => f.absolutePath).sort()).toEqual([
      "/project/CULTURE-default.md",
      `${running}/guidance/CULTURE-default.md`,
      `${running}/onboarding/01-world-and-purpose.md`,
    ].sort());
    expect(delivered.every((f) => f.required)).toBe(true);
    const persisted = JSON.parse((db.prepare("SELECT resolved_files_json AS j FROM node_startup_context WHERE node_id=?").get(seat.node.id) as { j: string }).j) as { absolutePath: string }[];
    expect(persisted.some((f) => f.absolutePath.startsWith(oldAssets))).toBe(false);
  });

  // #261 extension: shipped-spec projection resources follow the running install; a plugin stored
  // outside daemon/specs and user resources are projected exactly as stored.
  it("#261 projects shipped-spec resources from the running install and leaves plugin/user entries untouched", async () => {
    const seat = seedSeat({ clean: true });
    const oldSpecs = "/mise/installs/npm-openrig-cli/0.6.2/node_modules/@openrig/cli/daemon/specs";
    const runningSpecs = path.resolve(import.meta.dirname, "../specs");
    const entry = (over: Record<string, string>) => ({ category: "runtime_resource", effectiveId: "x", sourceSpec: "shared", resourcePath: "r", ...over });
    const stored = [
      entry({ effectiveId: "shared:claude-default-settings", sourcePath: `${oldSpecs}/agents/shared`, absolutePath: `${oldSpecs}/agents/shared/runtime/claude-settings.fragment.json`, resourceType: "claude_settings_fragment" }),
      entry({ category: "plugin", effectiveId: "shared:openrig-core", sourcePath: `${oldSpecs}/agents/shared`, absolutePath: "/home/u/.openrig/plugins/openrig-core" }),
      entry({ category: "guidance", effectiveId: "role", sourceSpec: "dev.impl", sourcePath: "/project/agents/impl", absolutePath: "/project/agents/impl/guidance/role.md" }),
    ];
    db.prepare("UPDATE node_startup_context SET projection_entries_json=? WHERE node_id=?").run(JSON.stringify(stored), seat.node.id);
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "issue 261 projection" });
    expect(result.ok).toBe(true);
    const byId = Object.fromEntries((projectedPlan?.entries ?? []).map((e) => [e.effectiveId, e]));
    expect(byId["shared:claude-default-settings"]).toMatchObject({
      sourcePath: `${runningSpecs}/agents/shared`, absolutePath: `${runningSpecs}/agents/shared/runtime/claude-settings.fragment.json`,
      resourceType: "claude_settings_fragment", category: "runtime_resource",
    });
    expect(byId["shared:openrig-core"]).toMatchObject({ sourcePath: `${oldSpecs}/agents/shared`, absolutePath: "/home/u/.openrig/plugins/openrig-core" });
    expect(byId["role"]).toMatchObject({ absolutePath: "/project/agents/impl/guidance/role.md" });
  });

  // #261 startup extension: shipped-spec startup files (kernel culture, agent role/startup context) follow the running install.
  it("#261 delivers shipped-spec startup files (pre- and post-launch) from the running install", async () => {
    const seat = seedSeat({ clean: true });
    const oldSpecs = "/mise/installs/npm-openrig-cli/0.6.2/node_modules/@openrig/cli/daemon/specs";
    const runningSpecs = path.resolve(import.meta.dirname, "../specs");
    const kernel = "rigs/launch/kernel";
    const agent = `${kernel}/agents/advisor/lead`;
    const stored = [
      { path: "culture/CULTURE.md", absolutePath: `${oldSpecs}/${kernel}/culture/CULTURE.md`, ownerRoot: `${oldSpecs}/${kernel}`, deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start", "restore"] },
      { path: "guidance/role.md", absolutePath: `${oldSpecs}/${agent}/guidance/role.md`, ownerRoot: `${oldSpecs}/${agent}`, deliveryHint: "send_text", required: true, appliesOn: ["fresh_start", "restore"] },
      { path: "culture/CULTURE.md", absolutePath: "/project/culture/CULTURE.md", ownerRoot: "/project", deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start", "restore"] },
    ];
    db.prepare("UPDATE node_startup_context SET resolved_files_json=? WHERE node_id=?").run(JSON.stringify(stored), seat.node.id);
    const delivered: string[] = [];
    adapter.deliverStartup = (files) => { delivered.push(...files.map((f) => f.absolutePath)); return Promise.resolve({ delivered: files.length, failed: [] }); };
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, reason: "issue 261 shipped specs" });
    expect(result.ok).toBe(true);
    // Pre-launch culture and the post-launch send_text role both arrive at the running install; custom is as stored.
    expect(delivered.sort()).toEqual([
      `${runningSpecs}/${agent}/guidance/role.md`,
      `${runningSpecs}/${kernel}/culture/CULTURE.md`,
      "/project/culture/CULTURE.md",
    ].sort());
    const persisted = JSON.parse((db.prepare("SELECT resolved_files_json AS j FROM node_startup_context WHERE node_id=?").get(seat.node.id) as { j: string }).j) as { path: string; absolutePath: string; deliveryHint: string }[];
    expect(persisted.find((f) => f.path === "guidance/role.md")).toMatchObject({ absolutePath: `${runningSpecs}/${agent}/guidance/role.md`, deliveryHint: "send_text" });
    expect(persisted.some((f) => f.absolutePath.startsWith(oldSpecs))).toBe(false);
  });
});
