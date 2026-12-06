import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { SqliteStartupContextWriter } from "../src/adapters/sqlite-startup-context.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { testLifecycleDeps } from "./helpers/seat-persistence.js";
import { seatPersistence } from "./helpers/seat-persistence.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
// OF-71 / OF-69: a kernel-shaped rig (a builtin:terminal seat) re-reads its spec on `rig up --existing --fresh` and
// `rig seat launch --fresh`. The live failure (Sparky, 2026-10-21): the re-read resolved every member's agent_ref, and
// builtin:terminal has no agent to resolve, so the fresh start was refused with "Cannot resolve agent_ref" although the
// same seat had started at first boot. It worked only through `--startup-from stored`.
import { senderAlias } from "./helpers/sender-alias.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { SqliteNodeLauncherStorage } from "../src/adapters/sqlite-node-launcher-storage.js";
import { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import { PodRigInstantiator, podRigInstantiatorOverSqlite } from "./helpers/pod-instantiator.js";
import { FIXTURE_SPEC_SOURCE_TRUST } from "./helpers/spec-source-trust.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { TerminalAdapter } from "../src/adapters/terminal-adapter.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { guardedAgentRefFsOps, nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

const KERNEL = (command: string) => `version: "0.2"
name: kernel
culture_file: CULTURE.md
pods:
  - id: operator
    label: Operator
    members:
      - id: human
        agent_ref: "builtin:terminal"
        profile: none
        runtime: terminal
        cwd: .
        startup:
          files: []
          actions:
            - type: send_text
              value: "${command}"
              phase: after_ready
              idempotent: true
              applies_on: [fresh_start]
    edges: []
edges: []
`;

describe("OF-71 a builtin:terminal seat starts fresh from its re-read spec", () => {
  let root: string;
  let specPath: string;
  let workdir: string;
  let db: Database.Database;
  let rigRepo: RigRepository;
  let alive: Set<string>;
  let tmux: TmuxAdapter;
  let sent: string[];
  let inst: PodRigInstantiator;
  let service: SeatLifecycleService;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "u12-terminal-")));
    fs.writeFileSync(path.join(root, "CULTURE.md"), "# culture\n");
    specPath = path.join(root, "rig.yaml");
    fs.writeFileSync(specPath, KERNEL("echo first"));
    workdir = path.join(root, "work");
    fs.mkdirSync(workdir);

    db = createFullTestDb();
    const composedRigRepo = composeRigRepository(db);
    rigRepo = composedRigRepo.repository;
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    alive = new Set();
    sent = [];
    tmux = stubOf<TmuxAdapter>({
      createSession: vi.fn((name: string) => {
        if (alive.has(name)) return Promise.resolve({ ok: false as const, code: "duplicate_session", message: "duplicate" });
        alive.add(name);
        return Promise.resolve({ ok: true as const });
      }),
      killSession: vi.fn((name: string): Promise<TmuxResult> => { alive.delete(name); return Promise.resolve({ ok: true }); }),
      probeSession: vi.fn((name: string) => Promise.resolve(alive.has(name) ? { state: "present" as const } : { state: "absent" as const })),
      hasSession: vi.fn((name: string) => Promise.resolve(alive.has(name))),
      startServer: vi.fn((): Promise<TmuxResult> => Promise.resolve({ ok: true })),
      listSessions: vi.fn(() => Promise.resolve([...alive].map((name) => ({ name, windows: 1, created: "", attached: false })))),
      listWindows: vi.fn(() => Promise.resolve([])),
      listPanes: vi.fn((name: string) => Promise.resolve(alive.has(name) ? [{ id: "%t", index: 0, cwd: workdir, width: 80, height: 24, active: true }] : [])),
      getPanePid: vi.fn(() => Promise.resolve(4242)),
      getPaneCommand: vi.fn(() => Promise.resolve("zsh")),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: vi.fn((_name: string, text: string) => { sent.push(text); return Promise.resolve({ ok: true as const }); }),
      get sendKeystrokes() { return senderAlias(this, "sendKeys"); },
      sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
      setSessionOption: vi.fn(() => Promise.resolve({ ok: true as const })),
    });
    const terminal = new TerminalAdapter();
    const nodeLauncher = new NodeLauncher({ cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles,  seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db, sessionRegistry), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, storage: new SqliteNodeLauncherStorage(db), rigRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux });
    const startupOrchestrator = new StartupOrchestrator({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, sleep: () => Promise.resolve(undefined) });
    inst = podRigInstantiatorOverSqlite(withSeatEffortReads(stubOf<Parameters<typeof podRigInstantiatorOverSqlite>[0]>({ env: process.env, host: fixedHostEnvironment(),
    catalogPathJudgeIo: NODE_PATH_JUDGE_IO, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS,
      specSourceTrust: { ...FIXTURE_SPEC_SOURCE_TRUST, roots: () => [root] },
      db, inventory: inventoryOver(db), composedRigRepo, podRepo: new SqlitePodRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher, startupOrchestrator,
      fsOps: stubOf<NonNullable<ConstructorParameters<typeof PodRigInstantiator>[0]["fsOps"]>>({ ...guardedAgentRefFsOps, readFile: (p: string) => fs.readFileSync(p, "utf-8"), exists: (p: string) => fs.existsSync(p) }),
      adapters: { terminal },
      tmuxAdapter: tmux,
      onboardingEnabledResolver: () => false,
      skillsRootResolver: () => path.join(root, "no-catalog"),
    })));
    service = new SeatLifecycleService(testLifecycleDeps({ ...seatPersistence(db), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), host: fixedHostEnvironment(),
      inventory: inventoryOver(db), rigRepo, sessionRegistry, sessionRecords: new SqliteSessionRecords(db), eventBus, tmuxAdapter: tmux, nodeLauncher, startupOrchestrator,
      runtimeAdapters: { terminal },
      listProcesses: () => Promise.resolve([]),
      seatStartupSource: inst,
    }));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function launchKernel() {
    const outcome = await inst.instantiate(fs.readFileSync(specPath, "utf-8"), root, { cwdOverride: workdir, specSourcePath: specPath });
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    if (!outcome.ok) throw new Error("first launch failed");
    sent = [];
    return { rigId: outcome.result.rigId, nodeId: rigRepo.getRig(outcome.result.rigId)!.nodes[0]!.id, sessionName: "operator-human@kernel" };
  }
  const storedActions = (nodeId: string) => (db.prepare("SELECT startup_actions_json AS a FROM node_startup_context WHERE node_id = ?").get(nodeId) as { a: string }).a;

  it("a fresh launch of the terminal seat succeeds and delivers the CURRENT spec's start command, not the saved one", async () => {
    const seat = await launchKernel();
    expect(storedActions(seat.nodeId)).toContain("echo first");
    fs.writeFileSync(specPath, KERNEL("echo second"));

    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "kernel restore" });

    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(result).toMatchObject({ startupSource: { kind: "spec", specPath } });
    expect(sent.join("\n")).toContain("echo second");
    expect(sent.join("\n")).not.toContain("echo first");
    expect(storedActions(seat.nodeId)).toContain("echo second");
  });

  it("the plan says the same: launchable from the spec", async () => {
    const seat = await launchKernel();
    const plan = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true });
    expect(plan).toMatchObject({ ok: true, startup: { source: { kind: "spec", specPath } } });
  });

  const mockCalls = (method: "createSession" | "killSession") => (Reflect.get(tmux, method) as ReturnType<typeof vi.fn>).mock.calls.length;

  it("a terminal seat's missing folder still refuses the fresh launch before stopping anything", async () => {
    const seat = await launchKernel();
    fs.rmSync(workdir, { recursive: true });
    const stopped = mockCalls("killSession");

    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "kernel restore" });

    expect(result).toMatchObject({ ok: false, code: "startup_source_unavailable" });
    expect(!result.ok && result.message).toContain("does not exist");
    expect(mockCalls("killSession")).toBe(stopped);
    expect(alive.has(seat.sessionName)).toBe(true);
  });

  // OF-69: the stored route, the one the operator was sent to for OF-71, no longer skips the folder check.
  it("OF-69: the plan for --startup-from stored on a deleted seat folder is not launchable (review F1: it said launchable:true, wouldStop:true)", async () => {
    const seat = await launchKernel();
    fs.rmSync(workdir, { recursive: true });
    const plan = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true, startupFrom: "stored" });
    expect(plan).toMatchObject({ ok: true, launchable: false, wouldStop: false });
    expect(plan.ok && plan.blockers.map((b) => b.code)).toContain("seat_cwd_unusable");
  });

  // The launcher is the backstop when the folder goes between the early check and the launch: its code must survive.
  it("OF-69: the launcher's seat_cwd_unusable refusal keeps its code through the fresh launch (not launch_failed)", async () => {
    const seat = await launchKernel();
    vi.spyOn(NodeLauncher.prototype, "launchNode").mockResolvedValueOnce({ ok: false, code: "seat_cwd_unusable", message: "fixture: folder went away" });

    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "kernel restore", startupFrom: "stored" });

    expect(result).toMatchObject({ ok: false, code: "seat_cwd_unusable", message: "fixture: folder went away" });
  });

  it("OF-69: --startup-from stored with a deleted seat folder is refused BEFORE the live occupant is stopped, and the plan says so", async () => {
    const seat = await launchKernel();
    fs.rmSync(workdir, { recursive: true });
    const created = mockCalls("createSession");
    const killed = mockCalls("killSession");
    const sessionRows = () => db.prepare("SELECT id, status FROM sessions ORDER BY id").all();
    const rowsBefore = sessionRows();


    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "kernel restore", startupFrom: "stored" });

    // The seat is the way it was: still alive, nothing killed, no session row touched, nothing started.
    expect(result).toMatchObject({ ok: false, code: "seat_cwd_unusable" });
    expect(!result.ok && result.message).toContain(`its cwd '${workdir}' does not exist`);
    expect(!result.ok && "guidance" in result && result.guidance).toContain(`Create the folder ${workdir}`);
    expect(alive.has(seat.sessionName)).toBe(true);
    expect(mockCalls("killSession")).toBe(killed);
    expect(mockCalls("createSession")).toBe(created);
    expect(sessionRows()).toEqual(rowsBefore);
  });

  it("a seat whose own Claude home is gone is refused BEFORE the live occupant is stopped, and the plan says so", async () => {
    const seat = await launchKernel();
    rigRepo.setNodeClaudeConfigDir(seat.nodeId, `${workdir}-gone-claude-home`);
    const killed = mockCalls("killSession");
    const created = mockCalls("createSession");
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "kernel restore" });
    expect(result).toMatchObject({ ok: false, code: "claude_config_dir_missing" });
    expect(!result.ok && result.message).toContain("does not exist");
    expect(alive.has(seat.sessionName)).toBe(true);
    expect(mockCalls("killSession")).toBe(killed);
    expect(mockCalls("createSession")).toBe(created);
    const plan = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true });
    expect(plan).toMatchObject({ ok: true, launchable: false });
    expect(plan.ok && plan.blockers.map((b) => b.code)).toContain("claude_config_dir_missing");
  });
});

