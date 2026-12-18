import { c5WallClock } from "./helpers/c5-real-clocks.js";
import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { composeContextMonitor } from "../src/adapters/sqlite-context-monitor-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeRestoreOrchestrator } from "../src/adapters/sqlite-restore-composition.js";
import { testContextUsageStore } from "./helpers/context-usage-store.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { SqliteSeatStartupFacts } from "../src/adapters/sqlite-seat-startup-facts.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import type Database from "better-sqlite3";
import { ClaudeCodeAdapter, type ClaudeAdapterFsOps } from "../src/adapters/claude-code-adapter.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { PiRuntimeAdapter } from "../src/adapters/pi-runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";
import type { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import type { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import type { CheckpointStore } from "../src/domain/checkpoint-store.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import type { ProjectionEntry, ProjectionPlan } from "../src/domain/projection-planner.js";
import type { NodeBinding, RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment, launchHostOf } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { must } from "./helpers/must.js";

interface SettingsJson {
  hooks?: Record<string, { matcher?: string; hooks?: { type?: string; command?: string }[] }[]>;
  env?: Record<string, string>;
}

function mockOf<T extends object, K extends keyof T>(obj: T, key: K): T[K] {
  return obj[key];
}

// Real snapshot/restore/startup/projection and settings files; only terminal and
// native launch/readiness are simulated. No Claude, provider or daemon is started.
describe("contained Claude restore activity resources", () => {
  let db: Database.Database;
  let root: string;
  let cwd: string;
  let settingsPath: string;
  let writes: { file: string; text: string }[];
  let fsOps: ClaudeAdapterFsOps;
  let adapter: ClaudeCodeAdapter;
  let tmux: TmuxAdapter;
  let composedRigRepo: ReturnType<typeof composeRigRepository>;
  let rigs: RigRepository;
  let registry: SessionRegistry;
  let events: EventBus;
  let snapshots: SnapshotRepository;
  let checkpoints: CheckpointStore;
  let capture: SnapshotCapture;
  const token = "74398f0a-6dbd-41b6-897e-e3ed4d36787f";
  const userHook = { matcher: "user-only", hooks: [{ type: "command", command: "echo user-hook" }] };
  const originalSettings = { env: { USER_SETTING: "keep" }, hooks: { Stop: [userHook] } };
  const shipped = path.resolve(import.meta.dirname, "../assets/plugins/openrig-core/hooks");

  beforeEach(() => {
    db = createFullTestDb();
    root = fs.mkdtempSync(path.join(tmpdir(), "restore-activity-"));
    cwd = path.join(root, "project");
    settingsPath = path.join(cwd, ".claude/settings.local.json");
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify(originalSettings));
    writes = [];
    fsOps = {
      exists: fs.existsSync, readFile: p => fs.readFileSync(p, "utf8"),
      writeFile: (p, text) => { writes.push({ file: p, text }); fs.writeFileSync(p, text); },
      mkdirp: p => { fs.mkdirSync(p, { recursive: true }); },
      copyFile: fs.copyFileSync, statMode: p => fs.statSync(p).mode, chmod: fs.chmodSync,
      homedir: path.join(root, "home"),
    };
    tmux = stubOf<TmuxAdapter>({
      createSession: vi.fn(() => Promise.resolve({ ok: true as const })), killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
      sendText: vi.fn(() => Promise.resolve({ ok: true as const })), sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
      getPaneCommand: vi.fn(() => Promise.resolve("claude")), capturePaneContent: vi.fn(() => Promise.resolve("")),
      listSessions: () => Promise.resolve([]), listWindows: () => Promise.resolve([]), listPanes: () => Promise.resolve([]),
      hasSession: () => Promise.resolve(false),
    });
    const collector = path.join(root, "collector.cjs");
    fs.writeFileSync(collector, "// inert collector fixture\n");
    adapter = new ClaudeCodeAdapter({ tmux, fsOps, stateDir: path.join(root, "state"), collectorAssetPath: collector,
      activityRelayPath: path.join(shipped, "scripts/activity-relay.cjs"), claudeHooksManifestPath: path.join(shipped, "claude.json") });
    vi.spyOn(adapter, "checkReady").mockResolvedValue({ ready: true });
    vi.spyOn(adapter, "launchHarness").mockImplementation((_binding, opts) => Promise.resolve({ ok: true,
      ...(opts.resumeToken ? { resumeToken: opts.resumeToken, resumeType: "claude_id" } : {}) }));
    composedRigRepo = composeRigRepository(db); rigs = composedRigRepo.repository; registry = new SessionRegistry(new SqliteSessionRecords(db)); events = new EventBus(new SqliteRigEventLog(db));
    snapshots = new SqliteSnapshotRepository(db); checkpoints = new SqliteCheckpointStore(db);
    capture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry: registry, sessionRecords: registry.sessionRecords, eventBus: events,
      snapshotRepo: snapshots, checkpointStore: checkpoints, continuityStates: new SqliteContinuityStates(db) });
  });

  afterEach(() => { vi.restoreAllMocks(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });

  function activity(): ProjectionEntry {
    return { category: "runtime_resource", resourceType: "claude_activity_hooks", effectiveId: "activity",
      sourceSpec: "saved", sourcePath: "/old-install/specs", resourcePath: "activity", absolutePath: "/old-install/specs/activity",
      classification: "safe_projection" };
  }
  function plan(entries: ProjectionEntry[]): ProjectionPlan {
    return { runtime: "claude-code", cwd, entries, startup: { files: [], actions: [] }, conflicts: [], diagnostics: [], noOps: [] };
  }
  function binding(): NodeBinding {
    return { id: "b", nodeId: mintNodeId("n"), tmuxSession: mintSessionName("seat@restore"), tmuxWindow: null, tmuxPane: null,
      updatedAt: timeTextOf(""), cwd };
  }
  function settings(): SettingsJson { return JSON.parse(fs.readFileSync(settingsPath, "utf8")) as SettingsJson; }
  function owned(s: SettingsJson = settings()): string[] {
    return Object.values(s.hooks ?? {}).flatMap((groups) => groups.flatMap((g) => g.hooks ?? []))
      .map((h) => h.command ?? "").filter(c => c.includes("state/claude-activity-hooks/activity-relay.cjs"));
  }
  function seed(pod: boolean, selected = true, runtime = "claude-code") {
    const rig = rigs.createRig("restore");
    if (pod) db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod", rig.id, "P");
    const node = rigs.addNode(rig.id, mintLogicalId(pod ? "p.seat" : "seat"), { runtime, cwd, ...(pod ? { podId: "pod" } : {}) });
    const session = registry.registerSession(node.id, mintSessionName("seat@restore"));
    forceSessionStatus(registry, session.id, "running");
    updateResumeToken(registry, session.id, runtime === "codex" ? "codex_id" : runtime === "pi" ? "pi_session_file" : "claude_id", token);
    const entries = [
      ...(selected ? [activity()] : []),
      { category: "guidance", effectiveId: "do-not-replay", absolutePath: path.join(root, "missing-guidance.md"), mergeStrategy: "managed_block" },
    ];
    const files = [{ path: "missing.md", absolutePath: path.join(root, "missing.md"), required: true, appliesOn: ["restore"] }];
    const actions = [{ type: "send_text", value: "DO NOT REPLAY", phase: "after_ready", appliesOn: ["restore"], idempotent: true }];
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
      .run(node.id, JSON.stringify(entries), JSON.stringify(files), JSON.stringify(actions), runtime);
    const saved = db.prepare("SELECT * FROM node_startup_context WHERE node_id=?").get(node.id);
    const snap = capture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(registry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id=?").run(node.id);
    return { rig, node, snap, saved };
  }
  function restore(f: ReturnType<typeof seed>, runtimeAdapter: RuntimeAdapter = adapter, beforeResume = () => { return; }, failJoined = false) {
    const claude = stubOf<ClaudeResumeAdapter>({ canResume: () => true, resume: vi.fn(() => { beforeResume(); return Promise.resolve({ ok: true as const }); }) });
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, registry), launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry: registry, sessionRecords: registry.sessionRecords, eventBus: events, tmuxAdapter: tmux, db });
    const orch = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, registry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), db, composedRigRepo, sessionRecords: registry.sessionRecords, eventBus: events,
      snapshotRepo: snapshots, snapshotCapture: capture, checkpointStore: checkpoints, nodeLauncher, tmuxAdapter: tmux,
      claudeResume: claude, codexResume: stubOf<CodexResumeAdapter>({ canResume: () => true, resume: () => Promise.resolve({ ok: true }) }) })).orchestrator;
    if (failJoined) {
      const identity: unknown = Reflect.get(orch, "paneIdentity");
      if (typeof identity !== "object" || identity === null || !("rebindAndVerify" in identity) || typeof identity.rebindAndVerify !== "function") throw new Error("Missing identity port");
      Object.defineProperty(identity, "rebindAndVerify", { value: () => Promise.reject(new Error("joined identity unavailable")), configurable: true });
    }
    return orch.restore(f.snap.id, { adapters: { [runtimeAdapter.runtime]: runtimeAdapter }, fsOps: { exists: fs.existsSync } });
  }

  it.each([false, true])("preserves selected hooks, including at native launch (pod=%s)", async pod => {
    await adapter.project(plan([activity()]), binding());
    const enabled = owned(); expect(enabled.length).toBeGreaterThan(0);
    const f = seed(pod);
    const atLaunch = () => { expect(owned()).toEqual(enabled); };
    vi.mocked(mockOf(adapter, "launchHarness")).mockImplementation((_b, opts) => { atLaunch(); return Promise.resolve({ ok: true, resumeToken: opts.resumeToken, resumeType: "claude_id" }); });
    const result = await restore(f, adapter, atLaunch);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.result.nodes[0]).toMatchObject({
      // Native launch is simulated; no process identity is supplied to the final
      // joined proof. Keep that honest attention outcome separate from projection.
      status: "attention_required", error: expect.stringContaining("joined restore proof is incomplete") as string,
    });
    expect(owned()).toEqual(enabled);
    expect(settings().hooks?.["Stop"]).toContainEqual(userHook);
    expect(settings().env).toEqual(originalSettings.env);
    expect(db.prepare("SELECT * FROM node_startup_context WHERE node_id=?").get(f.node.id)).toEqual(f.saved);
    expect(mockOf(tmux, "sendText")).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(cwd, "CLAUDE.md"))).toBe(false);
    if (pod) expect(mockOf(adapter, "launchHarness")).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ resumeToken: token }));
    const beforePoll = owned(); const writeCount = writes.filter(w => w.file === settingsPath).length;
    const monitor = composeContextMonitor(db, testContextUsageStore(db, { host: fixedHostEnvironment(), stateDir: path.join(root, "state"), codexHome: path.join(root, "codex") }), new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), new SqliteRigEventLog(db), new SqliteSeatStartupFacts(db), c5WallClock, adapter);
    await monitor.pollOnce(); monitor.stop();
    expect(writes.filter(w => w.file === settingsPath).length).toBeGreaterThan(writeCount);
    expect(owned()).toEqual(beforePoll);
    expect(writes.filter(w => w.file === settingsPath).every(w => owned(JSON.parse(w.text) as SettingsJson).length > 0)).toBe(true);
  });

  it("#729: keeps startup warnings when the final joined restore proof needs attention", async () => {
    const f = seed(true);
    const { StartupOrchestrator } = await import("../src/domain/startup-orchestrator.js");
    const warning = "Startup submission unverified: capture unavailable";
    vi.spyOn(StartupOrchestrator.prototype, "startNode").mockResolvedValue({
      ok: true, startupStatus: "ready", continuityOutcome: "resumed", warnings: [warning],
    });
    const result = await restore(f);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes[0]).toMatchObject({ status: "attention_required" });
    expect(result.result.warnings).toContain(warning);
  });

  it("preserves the outer restore failure when joined identity rejects after startup", async () => {
    const f = seed(true);
    const { StartupOrchestrator } = await import("../src/domain/startup-orchestrator.js");
    vi.spyOn(StartupOrchestrator.prototype, "startNode").mockResolvedValue({
      ok: true, startupStatus: "ready", continuityOutcome: "resumed", warnings: [],
    });
    const result = await restore(f, adapter, () => { return; }, true);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("Expected a per-seat restore result");
    expect(result.result.nodes[0]).toMatchObject({
      status: "failed", error: "joined identity unavailable; the launched session was left in place (not rolled back)",
    });
  });

  it.each([false, true])("heals already stripped settings before native resume (pod=%s)", async pod => {
    const f = seed(pod);
    const atLaunch = () => { expect(owned().length).toBeGreaterThan(0); };
    vi.mocked(mockOf(adapter, "launchHarness")).mockImplementation((_b, opts) => { atLaunch(); return Promise.resolve({ ok: true, resumeToken: opts.resumeToken, resumeType: "claude_id" }); });
    const result = await restore(f, adapter, atLaunch);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.result.nodes[0]).toMatchObject({
      // Native launch is simulated; no process identity is supplied to the final
      // joined proof. Keep that honest attention outcome separate from projection.
      status: "attention_required", error: expect.stringContaining("joined restore proof is incomplete") as string,
    });
    expect(owned().length).toBeGreaterThan(0);
    expect(settings().hooks?.["Stop"]).toContainEqual(userHook);
    expect(settings().env).toEqual(originalSettings.env);
    const healed = settings(); await adapter.project(plan([activity()]), binding());
    expect(settings()).toEqual(healed);
    expect(mockOf(tmux, "sendText")).not.toHaveBeenCalled();
  });

  it.each([false, true])("does not reconcile absent saved selection (existing owned hooks=%s)", async existing => {
    if (existing) await adapter.project(plan([activity()]), binding());
    const before = settings().hooks;
    const result = await restore(seed(true, false));
    expect(result.ok).toBe(true);
    expect(settings().hooks).toEqual(before);
  });

  it.each(["relay", "manifest", "settings"] as const)("warns when restore activity hooks are skipped: %s", async unavailable => {
    const f = seed(true);
    if (unavailable === "settings") fs.writeFileSync(settingsPath, "{invalid settings");
    else {
      const missing = path.join(shipped, unavailable === "relay" ? "scripts/activity-relay.cjs" : "claude.json");
      fsOps.exists = p => p !== missing && fs.existsSync(p);
    }
    const before = fs.readFileSync(settingsPath, "utf8");
    const project = vi.spyOn(adapter, "project");
    const result = await restore(f);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes[0]).toMatchObject({
      status: "attention_required", error: expect.stringContaining("joined restore proof is incomplete") as string,
    });
    expect(await must(project.mock.results[0]).value).toMatchObject({ projected: [], skipped: ["activity"], failed: [] });
    expect(result.result.warnings).toContain("Restore activity hooks: skipped activity; saved hooks could not be reapplied.");
    // Startup may still provision its existing context collector in valid settings.
    if (unavailable === "settings") expect(fs.readFileSync(settingsPath, "utf8")).toBe(before);
    else {
      const beforeJson = JSON.parse(before) as SettingsJson;
      expect(settings().hooks).toEqual(beforeJson.hooks);
      expect(settings().env).toEqual(beforeJson.env);
    }
    expect(mockOf(tmux, "sendText")).not.toHaveBeenCalled();
  });

  it("retains real fresh projection and deliberate resource removal", async () => {
    await adapter.project(plan([activity()]), binding()); expect(owned().length).toBeGreaterThan(0);
    await adapter.project(plan([]), binding()); expect(owned()).toEqual([]);
    expect(settings()).toEqual(originalSettings);
  });

  it.each(["codex", "pi"])("keeps %s contained projection empty and launch token unchanged", async runtime => {
    const f = seed(true, false, runtime);
    const protoProject = mockOf(runtime === "codex" ? CodexRuntimeAdapter.prototype : PiRuntimeAdapter.prototype, "project");
    const project = vi.fn(protoProject);
    const launch = vi.fn((_b: NodeBinding, opts: { resumeToken?: string }) => Promise.resolve({ ok: true as const, resumeToken: opts.resumeToken, resumeType: runtime === "codex" ? "codex_id" : "pi_session_file" }));
    const deliverStartup = vi.fn(() => Promise.resolve({ delivered: 0, failed: [] }));
    const other = { runtime, project, listInstalled: () => Promise.resolve([]), deliverStartup,
      checkReady: () => Promise.resolve({ ready: true }), launchHarness: launch } as RuntimeAdapter;
    const result = await restore(f, other);
    expect(result.ok).toBe(true);
    expect(project).toHaveBeenCalledTimes(1);
    expect(must(project.mock.calls[0])[0].entries).toEqual([]);
    expect(launch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ resumeToken: token }));
    expect(deliverStartup).toHaveBeenCalledWith([], expect.anything());
    expect(writes).toEqual([]);
  });
});
