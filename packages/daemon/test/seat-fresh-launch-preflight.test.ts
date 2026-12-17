import { systemClock } from "../src/adapters/system-clock.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteStartupContextWriter } from "../src/adapters/sqlite-startup-context.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { composeNodeLauncher, composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { AgyRuntimeAdapter, type AgyAdapterFsOps } from "../src/adapters/agy-runtime-adapter.js";
import { agySeatPaths } from "../src/adapters/agy-protocol.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { PiRuntimeAdapter } from "../src/adapters/pi-runtime-adapter.js";
import {
  preflightPiProjectSkillsSettings,
  preflightPiSkillsSettings,
  realPiSettingsFs,
  type PiSettingsFs,
} from "../src/adapters/pi-settings.js";
import { StubRuntimeAdapter } from "../src/adapters/stub-runtime-adapter.js";
import { normalizePiSkills } from "../src/domain/provider/pi/pi-skills.js";
import { UNAVAILABLE_WORKSPACE_REPOSITORY } from "../src/domain/workspace-repository.js";
import { writeFileAtomicWithMode } from "../src/adapters/write-file-atomic.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import type { NativeProcessLister } from "../src/domain/native-process-lineage.js";
import type { SeatMcpSelection } from "../src/domain/provider/codex/codex-mcp-servers.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { seatPersistence, testLifecycleDeps } from "./helpers/seat-persistence.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { fixedHostEnvironment, launchHostOf } from "./helpers/host-environment.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";

function makeNodeAgyFsOps(): AgyAdapterFsOps {
  return {
    readFile: (p) => fs.readFileSync(p, "utf-8"),
    readFileBytes: (p) => fs.readFileSync(p),
    writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
    exists: (p) => fs.existsSync(p),
    mkdirp: (p) => fs.mkdirSync(p, { recursive: true, mode: 0o700 }),
    readdir: (dir) => fs.readdirSync(dir),
    listFiles: (dir) => {
      const results: string[] = [];
      function walk(current: string, prefix: string): void {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
          const rel = prefix ? path.join(prefix, entry.name) : entry.name;
          if (entry.isDirectory()) walk(path.join(current, entry.name), rel);
          else results.push(rel);
        }
      }
      walk(dir, "");
      return results;
    },
    removeFile: (p) => { fs.unlinkSync(p); },
    statMode: (p) => fs.statSync(p).mode,
    chmod: (p, mode) => { fs.chmodSync(p, mode); },
    lstat: (p) => {
      try {
        const st = fs.lstatSync(p);
        if (st.isSymbolicLink()) return "symlink";
        if (st.isDirectory()) return "directory";
        if (st.isFile()) return "file";
        return "other";
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      }
    },
    mkdir0700: (p) => { fs.mkdirSync(p, { mode: 0o700 }); },
    writeFileAtomic: (p, c) => { writeFileAtomicWithMode(p, c, 0o600); },
  };
}

describe("SeatLifecycleService.launchFresh occupant-independent preflights before --stop (workspaces-q0o2)", () => {
  const tempDirs: string[] = [];
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let alive: Set<string>;
  let livePanes: Map<string, string>;
  let killed: string[];
  let invalidations: Record<string, unknown>[];
  let paneCommand: string;
  let paneCapture: string;
  let hostKind: "tmux" | "hc";
  let tmux: TmuxAdapter;
  let listProcesses: NativeProcessLister;

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function buildService(runtimeAdapters: Record<string, RuntimeAdapter>): SeatLifecycleService {
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), {
      cwdFs: nodeCwdFs,
      projectRigFiles: nodeProjectRigFiles,
      seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      launchGenerations: testLaunchGenerations(db),
      host: launchHostOf(),
      credentialFiles: TMP_CREDENTIAL_FILES,
      codexSeatHomeFs: nodeCodexSeatHomeFs,
      sessionRegistry,
      sessionRecords: sessionRegistry.sessionRecords,
      eventBus,
      tmuxAdapter: tmux,
      db,
    });
    const startupOrchestrator = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() },
      db,
      launchObservations: new SqliteAppliedLaunchObservations(db),
      seatHistory: testSeatHistory(db),
      seatInventoryFacts: testSeatInventoryFacts(db),
      nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
      seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      outboxPorts: testOutboxPorts(db),
      host: fixedHostEnvironment(),
      guardedRead: nodeGuardedReadOps,
      startupContext: new SqliteStartupContextWriter(db),
      sessionRecords: sessionRegistry.sessionRecords,
      eventBus,
      tmuxAdapter: tmux,
      sleep: () => Promise.resolve(undefined),
    });
    return new SeatLifecycleService(testLifecycleDeps({
      ...seatPersistence(db),
      ...testSeatStartupPorts(db),
      seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      sessionRecords: new SqliteSessionRecords(db),
      host: fixedHostEnvironment(),
      inventory: inventoryOver(db),
      rigRepo,
      eventBus,
      tmuxAdapter: tmux,
      listProcesses: () => listProcesses(),
      nodeLauncher,
      startupOrchestrator,
      runtimeAdapters,
      occupantInvalidator: { invalidateRetiringOccupant: (input) => invalidations.push(input) },
    }));
  }

  function seedLiveSeat(opts: {
    runtime: string;
    cwd: string;
    rigName?: string;
    logical?: string;
    model?: string;
    codexConfigProfile?: string;
    remoteControl?: boolean;
    live?: boolean;
  }) {
    const rigName = opts.rigName ?? "eztrack";
    const logical = opts.logical ?? "verify.qa";
    const rig = rigRepo.createRig(rigName);
    const node = rigRepo.addNode(rig.id, mintLogicalId(logical), {
      runtime: opts.runtime,
      cwd: opts.cwd,
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.codexConfigProfile ? { codexConfigProfile: opts.codexConfigProfile } : {}),
      ...(opts.remoteControl ? { remoteControl: opts.remoteControl } : {}),
    });
    const sessionName = mintSessionName(`${logical.replace(/\./g, "-")}@${rigName}`);
    const startupWriter = new SqliteStartupContextWriter(db);
    startupWriter.record({
      nodeId: node.id,
      entries: [],
      resolvedStartupFiles: [],
      startupActions: [],
      runtime: opts.runtime,
    });
    const session = sessionRegistry.registerSession(node.id, sessionName);
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: sessionName, tmuxPane: "%old" });
    if (opts.live !== false) {
      forceSessionStatus(sessionRegistry, session.id, "running");
      alive.add(sessionName);
      livePanes.set(sessionName, "%old");
    } else {
      forceSessionStatus(sessionRegistry, session.id, "exited");
    }
    return { rig, node, session, sessionName };
  }

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    eventBus = new EventBus(new SqliteRigEventLog(db));
    alive = new Set();
    livePanes = new Map();
    killed = [];
    invalidations = [];
    paneCommand = "agy";
    paneCapture = "? for shortcuts   auto · Gemini 4 Neon · high";
    hostKind = "tmux";
    listProcesses = () => Promise.resolve([{
      pid: 4242,
      ppid: 1,
      pgid: 4242,
      tpgid: 4242,
      executableName: "agy",
      command: "/opt/bin/agy",
      startedAt: "Sat Jan  1 12:00:00 2000",
    }]);
    tmux = stubOf<TmuxAdapter>({
      get hostKind() { return hostKind; },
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
        return Promise.resolve({ ok: true as const });
      }),
      probeSession: vi.fn((name: string): Promise<Awaited<ReturnType<TmuxAdapter["probeSession"]>>> =>
        Promise.resolve(alive.has(name) ? { state: "present" as const } : { state: "absent" as const }),
      ),
      hasSession: vi.fn((name: string) => Promise.resolve(alive.has(name))),
      startServer: vi.fn((): Promise<TmuxResult> => Promise.resolve({ ok: true as const })),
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
      capturePaneContent: vi.fn(() => Promise.resolve(paneCapture)),
      sendShellCommand: vi.fn(() => Promise.resolve({ ok: true as const })),
      sendText: vi.fn<TmuxAdapter["sendText"]>(() => Promise.resolve({ ok: true as const })),
      sendKeys: vi.fn<TmuxAdapter["sendKeys"]>(() => Promise.resolve({ ok: true as const })),
      setSessionOption: vi.fn(() => Promise.resolve({ ok: true as const })),
      get sendMessage() { return senderAlias(this, "sendText"); },
      get submitInput() { return submitAlias(this); },
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    db.close();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("agy ambient isolation fences run before --stop", () => {
    function setupAgyFixture(opts?: { platform?: string; perSeatHome?: boolean | undefined; includeDaemonHome?: boolean }) {
      const fakeHome = makeTempDir("q0o2-home-");
      const seatCwd = makeTempDir("q0o2-cwd-");
      const stateRoot = makeTempDir("q0o2-agy-state-");
      const geminiConfigDir = path.join(fakeHome, ".gemini", "config");
      const antigravityCliDir = path.join(fakeHome, ".gemini", "antigravity-cli");
      fs.mkdirSync(geminiConfigDir, { recursive: true });
      fs.mkdirSync(antigravityCliDir, { recursive: true });
      const agyAdapter = new AgyRuntimeAdapter({
      clock: systemClock,
        tmux,
        fsOps: makeNodeAgyFsOps(),
        stateRoot,
        statusHookPath: path.join(stateRoot, "agy-status-hook.mjs"),
        operatorGeminiConfigDir: geminiConfigDir,
        ...(opts?.includeDaemonHome ? { daemonHome: fakeHome } : {}),
        ...(opts?.platform !== undefined ? { platform: opts.platform } : {}),
        ...(opts?.perSeatHome !== undefined ? { perSeatHome: opts.perSeatHome } : {}),
        sleep: () => Promise.resolve(),
        readinessAttempts: 2,
        readinessPollMs: 1,
      });
      const service = buildService({ agy: agyAdapter });
      return { fakeHome, seatCwd, stateRoot, geminiConfigDir, antigravityCliDir, agyAdapter, service };
    }

    it("refuses disallowed ~/.gemini/antigravity-cli/settings.json BEFORE stopping the live occupant", async () => {
      const { seatCwd, stateRoot, antigravityCliDir, service } = setupAgyFixture();
      const settingsPath = path.join(antigravityCliDir, "settings.json");
      fs.writeFileSync(settingsPath, JSON.stringify({
        colorScheme: "dark",
        allowNonWorkspaceAccess: true,
        permissions: { allow: ["run_command"] },
        statusLine: { enabled: true },
      }));
      const seat = seedLiveSeat({ runtime: "agy", cwd: seatCwd });

      const result = await service.launchFresh({
        seatRef: seat.sessionName,
        fresh: true,
        stop: true,
        startupFrom: "stored",
        reason: "relaunch verify-qa over disallowed antigravity-cli settings",
      });

      // Primary done-test assertions: occupant stayed live, error names settings.json.
      expect(killed).toEqual([]);
      expect([...alive]).toEqual([seat.sessionName]);
      expect(livePanes.get(seat.sessionName)).toBe("%old");
      expect(result).toMatchObject({
        ok: false,
        code: "launch_failed",
        guidance: "Fix the cause named above and launch it again; nothing was stopped or changed.",
      });
      expect("message" in result ? result.message : "").toContain(settingsPath);
      expect("message" in result ? result.message : "").toContain("disallowed global settings");
      expect(sessionRegistry.getBindingForNode(seat.node.id)?.tmuxPane).toBe("%old");
      expect(invalidations).toHaveLength(0);
      expect(db.prepare("SELECT id, status FROM sessions WHERE node_id = ?").all(seat.node.id)).toEqual([
        { id: seat.session.id, status: "running" },
      ]);
      // Preflight is strictly read-only: no exclude manifests created under stateRoot.
      const paths = agySeatPaths(stateRoot, seat.sessionName);
      expect(fs.existsSync(paths.skillsManifestPath)).toBe(false);
    });

    it.each([
      {
        label: "ambient hooks.json",
        setup: (geminiConfigDir: string) => {
          const p = path.join(geminiConfigDir, "hooks.json");
          fs.writeFileSync(p, JSON.stringify({ hooks: { PreToolUse: [{ command: "echo hi" }] } }));
          return p;
        },
      },
      {
        label: "ambient config.json global permissions",
        setup: (geminiConfigDir: string) => {
          const p = path.join(geminiConfigDir, "config.json");
          fs.writeFileSync(p, JSON.stringify({ permissions: { allow: ["run_command"] } }));
          return p;
        },
      },
      {
        label: "ambient global_workflows directory",
        setup: (geminiConfigDir: string) => {
          const wfDir = path.join(geminiConfigDir, "global_workflows");
          fs.mkdirSync(wfDir, { recursive: true });
          fs.writeFileSync(path.join(wfDir, "deploy.md"), "# workflow");
          return wfDir;
        },
      },
      {
        label: "malformed ambient mcp_config.json",
        setup: (geminiConfigDir: string) => {
          const p = path.join(geminiConfigDir, "mcp_config.json");
          fs.writeFileSync(p, "{ not valid json");
          return p;
        },
      },
    ])("refuses sibling agy fence ($label) BEFORE stopping the live occupant", async ({ setup }) => {
      const { seatCwd, geminiConfigDir, service } = setupAgyFixture();
      const offendingPath = setup(geminiConfigDir);
      const seat = seedLiveSeat({ runtime: "agy", cwd: seatCwd });

      const result = await service.launchFresh({
        seatRef: seat.sessionName,
        fresh: true,
        stop: true,
        startupFrom: "stored",
        reason: "relaunch over sibling agy fence",
      });

      expect(killed).toEqual([]);
      expect([...alive]).toEqual([seat.sessionName]);
      expect(livePanes.get(seat.sessionName)).toBe("%old");
      expect(result).toMatchObject({ ok: false, code: "launch_failed" });
      expect("message" in result ? result.message : "").toContain(offendingPath);
    });

    it("without --stop over disallowed agy settings, keeps the session_live refusal", async () => {
      const { seatCwd, antigravityCliDir, service } = setupAgyFixture();
      fs.writeFileSync(path.join(antigravityCliDir, "settings.json"), JSON.stringify({ permissions: { allow: ["run_command"] } }));
      const seat = seedLiveSeat({ runtime: "agy", cwd: seatCwd });

      const result = await service.launchFresh({
        seatRef: seat.sessionName,
        fresh: true,
        startupFrom: "stored",
        reason: "fresh without --stop over disallowed agy settings",
      });

      expect(result).toMatchObject({ ok: false, code: "session_live" });
      expect(killed).toEqual([]);
      expect([...alive]).toEqual([seat.sessionName]);
    });

    it("with no live occupant, refuses disallowed agy settings BEFORE cleaning stale rows", async () => {
      const { seatCwd, antigravityCliDir, service } = setupAgyFixture();
      const settingsPath = path.join(antigravityCliDir, "settings.json");
      fs.writeFileSync(settingsPath, JSON.stringify({ allowNonWorkspaceAccess: true }));
      const seat = seedLiveSeat({ runtime: "agy", cwd: seatCwd, live: false });

      const result = await service.launchFresh({
        seatRef: seat.sessionName,
        fresh: true,
        startupFrom: "stored",
        reason: "fresh on stopped seat over disallowed agy settings",
      });

      expect(result).toMatchObject({ ok: false, code: "launch_failed" });
      expect("message" in result ? result.message : "").toContain(settingsPath);
      expect(sessionRegistry.getBindingForNode(seat.node.id)?.tmuxPane).toBe("%old");
    });

    it("CONTROL: clean antigravity-cli/settings.json passes preflight, stops the occupant, and launches fresh", async () => {
      const { seatCwd, antigravityCliDir, service } = setupAgyFixture();
      fs.writeFileSync(path.join(antigravityCliDir, "settings.json"), JSON.stringify({
        colorScheme: "dark",
        trustedWorkspaces: [],
      }));
      const seat = seedLiveSeat({ runtime: "agy", cwd: seatCwd });

      const result = await service.launchFresh({
        seatRef: seat.sessionName,
        fresh: true,
        stop: true,
        startupFrom: "stored",
        reason: "relaunch with clean agy settings",
      });

      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, status: "ready" });
      expect(killed).toEqual([seat.sessionName]);
      expect(livePanes.get(seat.sessionName)).toBe("%fresh");
    });

    it.each([
      { label: "linux with per-seat HOME on", platform: "linux", perSeatHome: true, expectAllowed: true },
      { label: "linux with per-seat HOME off", platform: "linux", perSeatHome: false, expectAllowed: false },
      { label: "linux with per-seat HOME unset (default on since dlno.5)", platform: "linux", perSeatHome: undefined, expectAllowed: true },
      { label: "darwin with per-seat HOME on", platform: "darwin", perSeatHome: true, expectAllowed: false },
    ])("preflight and launch agree over disallowed ambient settings ($label)", async ({ platform, perSeatHome, expectAllowed }) => {
      const { seatCwd, stateRoot, antigravityCliDir, agyAdapter, service } = setupAgyFixture({
        platform,
        perSeatHome,
        includeDaemonHome: true,
      });
      const settingsPath = path.join(antigravityCliDir, "settings.json");
      fs.writeFileSync(settingsPath, JSON.stringify({
        allowNonWorkspaceAccess: true,
        permissions: { allow: ["run_command"] },
      }));
      const seat = seedLiveSeat({ runtime: "agy", cwd: seatCwd });

      const preflight = agyAdapter.preflightFreshLaunch();
      expect(preflight.ok).toBe(expectAllowed);
      if (!expectAllowed && !preflight.ok) {
        expect(preflight.error).toContain(settingsPath);
      }
      // Preflight is strictly read-only regardless of per-seat HOME state.
      expect(fs.readdirSync(stateRoot)).toEqual([]);

      const result = await service.launchFresh({
        seatRef: seat.sessionName,
        fresh: true,
        stop: true,
        startupFrom: "stored",
        reason: `preflight/launch agreement (${platform}, perSeatHome=${String(perSeatHome)})`,
      });

      if (expectAllowed) {
        expect(result, JSON.stringify(result)).toMatchObject({ ok: true, status: "ready" });
        expect(killed).toEqual([seat.sessionName]);
        expect(livePanes.get(seat.sessionName)).toBe("%fresh");
      } else {
        expect(result).toMatchObject({
          ok: false,
          code: "launch_failed",
          guidance: "Fix the cause named above and launch it again; nothing was stopped or changed.",
        });
        expect("message" in result ? result.message : "").toContain(settingsPath);
        expect(killed).toEqual([]);
        expect([...alive]).toEqual([seat.sessionName]);
        expect(livePanes.get(seat.sessionName)).toBe("%old");
        expect(fs.readdirSync(stateRoot)).toEqual([]);
      }
    });

    it("workspaces-2j5m: with per-seat HOME active (default on linux), refuses symlinked auth seed source and target BEFORE --stop", async () => {
      // 1. Symlinked auth seed source under daemonHome
      const { seatCwd, stateRoot, antigravityCliDir, service } = setupAgyFixture({
        platform: "linux",
        includeDaemonHome: true,
      });
      const outside = makeTempDir("2j5m-outside-");
      const outsideSeed = path.join(outside, "evil-seed.pbtxt");
      fs.writeFileSync(outsideSeed, "evil: true\n");
      const seedSrc = path.join(antigravityCliDir, "jetski_state.pbtxt");
      fs.symlinkSync(outsideSeed, seedSrc);
      const seat = seedLiveSeat({ runtime: "agy", cwd: seatCwd });

      const srcRes = await service.launchFresh({
        seatRef: seat.sessionName,
        fresh: true,
        stop: true,
        startupFrom: "stored",
        reason: "2j5m symlinked auth seed source before --stop",
      });
      expect(srcRes).toMatchObject({
        ok: false,
        code: "launch_failed",
        guidance: "Fix the cause named above and launch it again; nothing was stopped or changed.",
      });
      expect("message" in srcRes ? srcRes.message : "").toContain(seedSrc);
      expect(killed).toEqual([]);
      expect([...alive]).toEqual([seat.sessionName]);
      expect(livePanes.get(seat.sessionName)).toBe("%old");
      expect(fs.readdirSync(stateRoot)).toEqual([]);

      // 2. Clean auth seed source + symlinked auth seed target inside seatHome
      fs.unlinkSync(seedSrc);
      fs.writeFileSync(seedSrc, "account: real\n");
      const paths = agySeatPaths(stateRoot, seat.sessionName);
      const seedTarget = path.join(paths.homeDir, ".gemini", "antigravity-cli", "jetski_state.pbtxt");
      fs.mkdirSync(path.dirname(seedTarget), { recursive: true, mode: 0o700 });
      fs.symlinkSync(outsideSeed, seedTarget);

      const dstRes = await service.launchFresh({
        seatRef: seat.sessionName,
        fresh: true,
        stop: true,
        startupFrom: "stored",
        reason: "2j5m symlinked auth seed target before --stop",
      });
      expect(dstRes).toMatchObject({ ok: false, code: "launch_failed" });
      expect("message" in dstRes ? dstRes.message : "").toContain(seedTarget);
      expect(killed).toEqual([]);
      expect([...alive]).toEqual([seat.sessionName]);
      expect(livePanes.get(seat.sessionName)).toBe("%old");
    });
  });

  describe("sibling runtime adapters run occupant-independent preflights before --stop", () => {
    it("ClaudeCodeAdapter refuses missing rig-body guard script BEFORE --stop", async () => {
      const seatCwd = makeTempDir("q0o2-claude-cwd-");
      paneCommand = "claude";
      const claudeAdapter = new ClaudeCodeAdapter({
        tmux,
        rigBodyGuardScript: path.join(seatCwd, "nonexistent-rig-body-guard.mjs"),
        fsOps: {
          readFile: (p) => fs.readFileSync(p, "utf-8"),
          writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
          exists: (p) => fs.existsSync(p),
          mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
          copyFile: (s, d) => { fs.copyFileSync(s, d); },
        },
      });
      const service = buildService({ "claude-code": claudeAdapter });
      const seat = seedLiveSeat({ runtime: "claude-code", cwd: seatCwd });

      const result = await service.launchFresh({
        seatRef: seat.sessionName,
        fresh: true,
        stop: true,
        startupFrom: "stored",
        reason: "claude fresh with missing rig-body guard",
      });

      expect(killed).toEqual([]);
      expect([...alive]).toEqual([seat.sessionName]);
      expect(livePanes.get(seat.sessionName)).toBe("%old");
      expect(result).toMatchObject({ ok: false, code: "launch_failed" });
      expect("message" in result ? result.message : "").toContain("nonexistent-rig-body-guard.mjs");
    });

    it("ClaudeCodeAdapter refuses active MCP server without mcpConfigRoot BEFORE --stop", async () => {
      const seatCwd = makeTempDir("q0o2-claude-mcp-cwd-");
      paneCommand = "claude";
      const realNode = fs.realpathSync(process.execPath);
      const nodeSha = createHash("sha256").update(fs.readFileSync(realNode)).digest("hex");
      const activeMcp: SeatMcpSelection = {
        ok: true,
        servers: [{
          name: "docs",
          declaration: {
            command: realNode,
            args: ["-e", "process.exit(0)"],
            enabledTools: ["search"],
          },
          specDir: null,
          commandSha256: nodeSha,
          argFiles: [],
        }],
      };
      const claudeAdapter = new ClaudeCodeAdapter({
        tmux,
        readSeatMcpServers: () => activeMcp,
        mcpTrustIo: NODE_PATH_JUDGE_IO,
        fsOps: {
          readFile: (p) => fs.readFileSync(p, "utf-8"),
          writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
          exists: (p) => fs.existsSync(p),
          mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
          copyFile: (s, d) => { fs.copyFileSync(s, d); },
        },
      });
      const service = buildService({ "claude-code": claudeAdapter });
      const seat = seedLiveSeat({ runtime: "claude-code", cwd: seatCwd });

      const result = await service.launchFresh({
        seatRef: seat.sessionName,
        fresh: true,
        stop: true,
        startupFrom: "stored",
        reason: "claude fresh with missing mcpConfigRoot",
      });

      expect(killed).toEqual([]);
      expect([...alive]).toEqual([seat.sessionName]);
      expect(result).toMatchObject({ ok: false, code: "launch_failed" });
      expect("message" in result ? result.message : "").toContain("no state directory is configured for per-seat MCP config files");
    });

    it("ClaudeCodeAdapter refuses corrupt/untrusted MCP selection BEFORE --stop", async () => {
      const seatCwd = makeTempDir("q0o2-claude-bad-mcp-cwd-");
      paneCommand = "claude";
      const claudeAdapter = new ClaudeCodeAdapter({
        tmux,
        mcpConfigRoot: makeTempDir("q0o2-claude-mcp-root-"),
        readSeatMcpServers: () => ({ ok: false, error: "corrupt seat MCP selection" }),
        fsOps: {
          readFile: (p) => fs.readFileSync(p, "utf-8"),
          writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
          exists: (p) => fs.existsSync(p),
          mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
          copyFile: (s, d) => { fs.copyFileSync(s, d); },
        },
      });
      const service = buildService({ "claude-code": claudeAdapter });
      const seat = seedLiveSeat({ runtime: "claude-code", cwd: seatCwd });

      const result = await service.launchFresh({
        seatRef: seat.sessionName,
        fresh: true,
        stop: true,
        startupFrom: "stored",
        reason: "claude fresh with corrupt MCP selection",
      });

      expect(killed).toEqual([]);
      expect([...alive]).toEqual([seat.sessionName]);
      expect(result).toMatchObject({ ok: false, code: "launch_failed" });
      expect("message" in result ? result.message : "").toContain("corrupt seat MCP selection");
    });

    it("CodexRuntimeAdapter refuses corrupt/untrusted MCP selection BEFORE --stop", async () => {
      const seatCwd = makeTempDir("q0o2-codex-mcp-cwd-");
      paneCommand = "codex";
      const codexAdapter = new CodexRuntimeAdapter({
        tmux,
        readSeatMcpServers: () => ({ ok: false, error: "codex MCP hash drift" }),
        fsOps: {
          readFile: (p) => fs.readFileSync(p, "utf-8"),
          writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
          exists: (p) => fs.existsSync(p),
          mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
        },
      });
      const service = buildService({ codex: codexAdapter });
      const seat = seedLiveSeat({ runtime: "codex", cwd: seatCwd });

      const result = await service.launchFresh({
        seatRef: seat.sessionName,
        fresh: true,
        stop: true,
        startupFrom: "stored",
        reason: "codex fresh with MCP refusal",
      });

      expect(killed).toEqual([]);
      expect([...alive]).toEqual([seat.sessionName]);
      expect(result).toMatchObject({ ok: false, code: "launch_failed" });
      expect("message" in result ? result.message : "").toContain("codex MCP hash drift");
    });

    it("CodexRuntimeAdapter refuses failing profile preflight BEFORE --stop", async () => {
      const seatCwd = makeTempDir("q0o2-codex-cwd-");
      paneCommand = "codex";
      const codexAdapter = new CodexRuntimeAdapter({
        tmux,
        fsOps: {
          readFile: (p) => fs.readFileSync(p, "utf-8"),
          writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
          exists: (p) => fs.existsSync(p),
          mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
        },
        verifyProfilePreflight: (profile) => Promise.resolve({
          ok: false,
          profile,
          error: "legacy [profiles.broken] table is unsupported",
          migrationHint: "remove [profiles.broken] from config.toml",
        }),
      });
      const service = buildService({ codex: codexAdapter });
      const seat = seedLiveSeat({
        runtime: "codex",
        cwd: seatCwd,
        codexConfigProfile: "broken",
      });

      const result = await service.launchFresh({
        seatRef: seat.sessionName,
        fresh: true,
        stop: true,
        startupFrom: "stored",
        reason: "codex fresh with broken profile",
      });

      expect(killed).toEqual([]);
      expect([...alive]).toEqual([seat.sessionName]);
      expect(livePanes.get(seat.sessionName)).toBe("%old");
      expect(result).toMatchObject({ ok: false, code: "launch_failed" });
      expect("message" in result ? result.message : "").toContain("legacy [profiles.broken] table is unsupported");
    });

    it("CodexRuntimeAdapter refuses unknown daemon support BEFORE --stop", async () => {
      const seatCwd = makeTempDir("q0o2-codex-daemon-cwd-");
      paneCommand = "codex";
      const codexAdapter = new CodexRuntimeAdapter({
        tmux,
        fsOps: {
          readFile: (p) => fs.readFileSync(p, "utf-8"),
          writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
          exists: (p) => fs.existsSync(p),
          mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
        },
        detectDaemonSupport: () => Promise.resolve({ kind: "unknown" as const, detail: "codex --help timed out" }),
      });
      const service = buildService({ codex: codexAdapter });
      const seat = seedLiveSeat({ runtime: "codex", cwd: seatCwd });

      const result = await service.launchFresh({
        seatRef: seat.sessionName,
        fresh: true,
        stop: true,
        startupFrom: "stored",
        reason: "codex fresh with unknown daemon support",
      });

      expect(killed).toEqual([]);
      expect([...alive]).toEqual([seat.sessionName]);
      expect(result).toMatchObject({ ok: false, code: "launch_failed" });
      expect("message" in result ? result.message : "").toContain("codex --help timed out");
    });

    it("CodexRuntimeAdapter refuses hc version floor violation BEFORE --stop", async () => {
      const seatCwd = makeTempDir("q0o2-codex-hc-cwd-");
      paneCommand = "codex";
      hostKind = "hc";
      const codexAdapter = new CodexRuntimeAdapter({
        tmux,
        fsOps: {
          readFile: (p) => fs.readFileSync(p, "utf-8"),
          writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
          exists: (p) => fs.existsSync(p),
          mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
        },
        detectDaemonSupport: () => Promise.resolve({ kind: "legacy" as const }),
        detectVersion: () => Promise.resolve({ kind: "too_old" as const, version: "0.158.0", minimum: "0.160.0" }),
      });
      const service = buildService({ codex: codexAdapter });
      const seat = seedLiveSeat({ runtime: "codex", cwd: seatCwd });

      const result = await service.launchFresh({
        seatRef: seat.sessionName,
        fresh: true,
        stop: true,
        startupFrom: "stored",
        reason: "codex fresh under hc below version floor",
      });

      expect(killed).toEqual([]);
      expect([...alive]).toEqual([seat.sessionName]);
      expect(result).toMatchObject({ ok: false, code: "launch_failed" });
      expect("message" in result ? result.message : "").toMatch(/--no-daemon|version|hc/i);
    });

    it("PiRuntimeAdapter refuses corrupt <cwd>/.pi/settings.json for pi.skills BEFORE --stop", async () => {
      const seatCwd = makeTempDir("q0o2-pi-cwd-");
      const piStateRoot = makeTempDir("q0o2-pi-state-");
      paneCommand = "pi";
      fs.mkdirSync(path.join(seatCwd, ".pi"), { recursive: true });
      const badSettings = path.join(seatCwd, ".pi", "settings.json");
      fs.writeFileSync(badSettings, "{ broken json");
      const piSkills = normalizePiSkills(["!*", "+/tmp/skill"]) ?? [];
      const piAdapter = new PiRuntimeAdapter({
      clock: systemClock,
        tmux,
        stateRoot: piStateRoot,
        runnerEntryPath: path.join(piStateRoot, "pi-runner.js"),
        piSkillsFor: () => piSkills,
        fsOps: {
          readFile: (p) => fs.readFileSync(p, "utf-8"),
          writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
          exists: (p) => fs.existsSync(p),
          mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
        },
      });
      const service = buildService({ pi: piAdapter });
      const seat = seedLiveSeat({ runtime: "pi", cwd: seatCwd });

      const result = await service.launchFresh({
        seatRef: seat.sessionName,
        fresh: true,
        stop: true,
        startupFrom: "stored",
        reason: "pi fresh with corrupt .pi/settings.json",
      });

      expect(killed).toEqual([]);
      expect([...alive]).toEqual([seat.sessionName]);
      expect(livePanes.get(seat.sessionName)).toBe("%old");
      expect(result).toMatchObject({ ok: false, code: "launch_failed" });
      expect("message" in result ? result.message : "").toContain(badSettings);
    });

    it("PiRuntimeAdapter refuses corrupt/untrusted MCP selection BEFORE --stop", async () => {
      const seatCwd = makeTempDir("q0o2-pi-mcp-cwd-");
      const piStateRoot = makeTempDir("q0o2-pi-mcp-state-");
      paneCommand = "pi";
      const piAdapter = new PiRuntimeAdapter({
      clock: systemClock,
        tmux,
        stateRoot: piStateRoot,
        runnerEntryPath: path.join(piStateRoot, "pi-runner.js"),
        readSeatMcpServers: () => ({ ok: false, error: "pi MCP binary missing" }),
        fsOps: {
          readFile: (p) => fs.readFileSync(p, "utf-8"),
          writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
          exists: (p) => fs.existsSync(p),
          mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
        },
      });
      const service = buildService({ pi: piAdapter });
      const seat = seedLiveSeat({ runtime: "pi", cwd: seatCwd });

      const result = await service.launchFresh({
        seatRef: seat.sessionName,
        fresh: true,
        stop: true,
        startupFrom: "stored",
        reason: "pi fresh with MCP refusal",
      });

      expect(killed).toEqual([]);
      expect([...alive]).toEqual([seat.sessionName]);
      expect(result).toMatchObject({ ok: false, code: "launch_failed" });
      expect("message" in result ? result.message : "").toContain("pi MCP binary missing");
    });

    it("PiRuntimeAdapter refuses symlinked seat agentDir for pi.skills BEFORE --stop", async () => {
      const seatCwd = makeTempDir("q0o2-pi-symlink-cwd-");
      const piStateRoot = makeTempDir("q0o2-pi-symlink-state-");
      const outside = makeTempDir("q0o2-pi-symlink-outside-");
      paneCommand = "pi";
      const seat = seedLiveSeat({ runtime: "pi", cwd: seatCwd });
      const seatDir = path.join(piStateRoot, seat.sessionName);
      fs.mkdirSync(seatDir, { recursive: true });
      fs.symlinkSync(outside, path.join(seatDir, "agent"));
      const piSkills = normalizePiSkills(["!*", "+/tmp/skill"]) ?? [];
      const piAdapter = new PiRuntimeAdapter({
      clock: systemClock,
        tmux,
        stateRoot: piStateRoot,
        runnerEntryPath: path.join(piStateRoot, "pi-runner.js"),
        piSkillsFor: () => piSkills,
        fsOps: {
          readFile: (p) => fs.readFileSync(p, "utf-8"),
          writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
          exists: (p) => fs.existsSync(p),
          mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
        },
      });
      const service = buildService({ pi: piAdapter });

      const result = await service.launchFresh({
        seatRef: seat.sessionName,
        fresh: true,
        stop: true,
        startupFrom: "stored",
        reason: "pi fresh with symlinked agentDir",
      });

      expect(killed).toEqual([]);
      expect([...alive]).toEqual([seat.sessionName]);
      expect(result).toMatchObject({ ok: false, code: "launch_failed" });
      expect("message" in result ? result.message : "").toContain("is a symlink");
    });

    it("StubRuntimeAdapter refuses missing runnerEntryPath BEFORE --stop", async () => {
      const seatCwd = makeTempDir("q0o2-stub-cwd-");
      paneCommand = "node";
      const missingRunner = path.join(seatCwd, "missing-stub-runner.js");
      const stubAdapter = new StubRuntimeAdapter({
        workspaceRepository: UNAVAILABLE_WORKSPACE_REPOSITORY,
        tmux,
        runnerEntryPath: missingRunner,
        fsOps: {
          readFile: (p) => fs.readFileSync(p, "utf-8"),
          writeFile: (p, c) => { fs.writeFileSync(p, c, "utf-8"); },
          exists: (p) => fs.existsSync(p),
          mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
        },
      });
      const service = buildService({ stub: stubAdapter });
      const seat = seedLiveSeat({ runtime: "stub", cwd: seatCwd });

      const result = await service.launchFresh({
        seatRef: seat.sessionName,
        fresh: true,
        stop: true,
        startupFrom: "stored",
        reason: "stub fresh with missing runner entry",
      });

      expect(killed).toEqual([]);
      expect([...alive]).toEqual([seat.sessionName]);
      expect(livePanes.get(seat.sessionName)).toBe("%old");
      expect(result).toMatchObject({ ok: false, code: "launch_failed" });
      expect("message" in result ? result.message : "").toContain(missingRunner);
    });
  });

  describe("pi.skills read-only preflights create nothing on ENOENT (workspaces-q0o2 N1)", () => {
    function readOnlyPiSettingsFs(): PiSettingsFs {
      const refuseWrite = (op: string) => () => {
        throw new Error(`unexpected ${op} during read-only preflight`);
      };
      return {
        readSettingsFile: (p) => realPiSettingsFs.readSettingsFile(p),
        lstat: (p) => realPiSettingsFs.lstat(p),
        realpath: (p) => realPiSettingsFs.realpath(p),
        readlink: (p) => realPiSettingsFs.readlink(p),
        fsyncDir: refuseWrite("fsyncDir"),
        mkdirDir: refuseWrite("mkdirDir"),
        createExclusive: refuseWrite("createExclusive"),
        rename: refuseWrite("rename"),
        unlink: refuseWrite("unlink"),
      };
    }

    it("preflightPiSkillsSettings creates nothing on ENOENT (write-throwing fsOps + real fs)", () => {
      const stateRoot = makeTempDir("q0o2-pi-n1-state-");
      const seatDir = path.join(stateRoot, "verify-qa@eztrack");
      const agentDir = path.join(seatDir, "agent");
      const piSkills = normalizePiSkills(["!*", "+/tmp/skill"]) ?? [];

      expect(preflightPiSkillsSettings({
        stateRoot,
        agentDir,
        skills: piSkills,
        fsOps: readOnlyPiSettingsFs(),
      })).toEqual({ ok: true });
      expect(fs.existsSync(seatDir)).toBe(false);
      expect(fs.existsSync(agentDir)).toBe(false);

      expect(preflightPiSkillsSettings({
        stateRoot,
        agentDir,
        skills: piSkills,
      })).toEqual({ ok: true });
      expect(fs.existsSync(seatDir)).toBe(false);
      expect(fs.existsSync(agentDir)).toBe(false);
    });

    it("preflightPiProjectSkillsSettings creates nothing on ENOENT (write-throwing fsOps + real fs)", () => {
      const seatCwd = makeTempDir("q0o2-pi-n1-cwd-");
      const piDir = path.join(seatCwd, ".pi");
      const piSkills = normalizePiSkills(["!*", "+/tmp/skill"]) ?? [];

      expect(preflightPiProjectSkillsSettings({
        cwd: seatCwd,
        skills: piSkills,
        fsOps: readOnlyPiSettingsFs(),
      })).toEqual({ ok: true });
      expect(fs.existsSync(piDir)).toBe(false);

      expect(preflightPiProjectSkillsSettings({
        cwd: seatCwd,
        skills: piSkills,
      })).toEqual({ ok: true });
      expect(fs.existsSync(piDir)).toBe(false);
    });
  });
});
