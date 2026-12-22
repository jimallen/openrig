import { systemClock } from "../../src/adapters/system-clock.js";
import { nodeProjectRigFiles } from "../../src/adapters/node-project-rig-files.js";
import { composeNodeLauncher, composeStartupOrchestrator } from "../../src/adapters/sqlite-lifecycle-a-composition.js";
import { nodeCwdFs } from "../../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../../src/adapters/node-codex-seat-home-fs.js";
import { SqliteStartupContextWriter } from "../../src/adapters/sqlite-startup-context.js";
import { composeRigRepository } from "../../src/adapters/compose-rig-repository.js";
import { composeRestoreOrchestrator } from "../../src/adapters/sqlite-restore-composition.js";
import { withSeatEffortReads } from "./seat-effort-reads.js";
import { SqliteAppliedLaunchObservations } from "../../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./seat-history.js";
import { testSeatInventoryFacts } from "./seat-inventory-facts.js";
import { SqliteContinuityStates } from "../../src/adapters/sqlite-continuity-states.js";
import { SqliteNativePermissionRecords } from "../../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../../src/domain/native-permission-store.js";
import { testSeatStartupPorts } from "./seat-startup-ports.js";
// Shared fixture for tests that run the REAL restore orchestrator and the restore-check over the same seat states
// (restore-check-predicts-refusals.test.ts). Same world as restore-fresh-reread.test.ts: a spec library link, three
// releases, a Claude adapter that records what it delivers, an in-memory tmux.
import { senderAlias, submitAlias } from "./sender-alias.js";
import { SqliteSessionRecords } from "../../src/adapters/sqlite-session-records.js";
import { TMP_CREDENTIAL_FILES } from "./credential-files.js";
import { vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./test-app.js";
import { RigRepository } from "../../src/domain/rig-repository.js";
import { SqlitePodRepository } from "../../src/adapters/sqlite-pod-repository.js";
import { SessionRegistry } from "../../src/domain/session-registry.js";
import { EventBus } from "../../src/domain/event-bus.js";
import { PodRigInstantiator, podRigInstantiatorOverSqlite } from "./pod-instantiator.js";
import { FIXTURE_SPEC_SOURCE_TRUST } from "./spec-source-trust.js";
import type { SpecSourceTrust } from "../../src/domain/recorded-spec-source-judge.js";
import type { SnapshotRepository } from "../../src/domain/snapshot-repository.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../../src/adapters/sqlite-snapshot-capture.js";
import { RigTeardownOrchestrator } from "../../src/domain/rig-teardown.js";
import { SqliteRigTeardownStorage, nodeRigTeardownFiles } from "../../src/adapters/sqlite-rig-teardown.js";
import { RestoreOrchestrator } from "../../src/domain/restore-orchestrator.js";
import type { RuntimeAdapter, ResolvedStartupFile } from "../../src/domain/runtime-adapter.js";
import type { TmuxAdapter, TmuxResult } from "../../src/adapters/tmux.js";
import type { ClaudeResumeAdapter } from "../../src/adapters/claude-resume.js";
import type { CodexResumeAdapter } from "../../src/adapters/codex-resume.js";
import { stubOf } from "./tmux-stub.js";
import { guardedAgentRefFsOps, nodeGuardedReadOps } from "../../src/adapters/node-guarded-file-reader.js";
import { mergeManagedBlock } from "../../src/domain/managed-blocks.js";
import { rigId as mintRigId } from "../../src/domain/rig-id.js";
import { NODE_CATALOG_GIT_READS } from "../../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../../src/adapters/skill-catalog-tree-reads.js";
import { SqliteCheckpointStore } from "../../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../../src/adapters/sqlite-snapshot-repository.js";
import { fixedHostEnvironment, launchHostOf } from "./host-environment.js";
import { SqliteRigEventLog } from "../../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../../src/adapters/sqlite-rig-records.js";
import { testOutboxPorts } from "./outbox-ports.js";
import { NODE_PATH_JUDGE_IO } from "./node-path-judge-io.js";
import { inventoryOver } from "./seat-inventory.js";
import { SqliteSeatWriter } from "../../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./launch-generations.js";
import { must } from "./must.js";

const blockFs = {
  exists: (p: string) => fs.existsSync(p),
  readFile: (p: string) => fs.readFileSync(p, "utf-8"),
  writeFile: (p: string, c: string) => { fs.writeFileSync(p, c); },
  mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }),
};

export const RIG = (name = "team") => `version: "0.2"
name: ${name}
culture_file: CULTURE.md
pods:
  - id: dev
    label: Dev
    members:
      - id: impl
        agent_ref: "local:agents/impl"
        profile: default
        runtime: claude-code
        cwd: .
    edges: []
edges: []
`;
export const AGENT = (version: string) => `name: impl
version: "${version}"
profiles:
  default: {}
startup:
  files:
    - path: guidance/role.md
      delivery_hint: guidance_merge
      required: true
  actions: []
`;

export function writeRelease(dir: string, version: string): void {
  fs.mkdirSync(path.join(dir, "agents", "impl", "guidance"), { recursive: true });
  fs.writeFileSync(path.join(dir, "rig.yaml"), RIG());
  fs.writeFileSync(path.join(dir, "CULTURE.md"), `# culture ${version}\n`);
  fs.writeFileSync(path.join(dir, "agents", "impl", "agent.yaml"), AGENT(version));
  fs.writeFileSync(path.join(dir, "agents", "impl", "guidance", "role.md"), `# role ${version}\n`);
}


export interface RestoreHarness {
  root: string; current: string; linkSpec: string; workdir: string;
  db: Database.Database; rigRepo: RigRepository; composedRigRepo: ReturnType<typeof composeRigRepository>; snapshotRepo: SnapshotRepository; sessionRegistry: SessionRegistry;
  snapshotCapture: SnapshotCapture; tmux: TmuxAdapter; adapter: RuntimeAdapter; inst: PodRigInstantiator;
  restore: RestoreOrchestrator; delivered: ResolvedStartupFile[][];
  /** The trust the instantiator judges a recorded spec source by; a row that needs an untrusted source empties `roots`. */
  specSourceTrust: SpecSourceTrust;
  launchRig(opts?: { record?: boolean | undefined }): Promise<{ rigId: string; nodeId: string; sessionName: string }>;
  down(rigId: string): Promise<string>;
  retarget(sha: string): void;
  cleanup(): void;
}

export function createRestoreHarness(): RestoreHarness {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "of32-restorecheck-")));
  for (const [sha, version] of [["aaaaaaa", "1.0.0"], ["bbbbbbb", "2.0.0"], ["ccccccc", "3.0.0"]] as const) {
    writeRelease(path.join(root, "releases", sha, "rigs", "team"), version);
  }
  const current = path.join(root, "releases", "current");
  fs.symlinkSync(path.join(root, "releases", "aaaaaaa"), current);
  fs.mkdirSync(path.join(root, "library"));
  fs.symlinkSync(path.join(current, "rigs", "team"), path.join(root, "library", "team"));
  const linkSpec = path.join(root, "library", "team", "rig.yaml");
  const workdir = path.join(root, "work");
  fs.mkdirSync(workdir);

  const db = createFullTestDb();
  const composedRigRepo = composeRigRepository(db); const rigRepo = composedRigRepo.repository;
  const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
  const eventBus = new EventBus(new SqliteRigEventLog(db));
  const snapshotRepo = new SqliteSnapshotRepository(db);
  const checkpointStore = new SqliteCheckpointStore(db);
  const snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
  const alive: Set<string> = new Set();
  const panes: Map<string, string> = new Map();
  // a2: session options live with the session, as in tmux: a new (or recreated) session starts with none.
  const options: Map<string, Map<string, string>> = new Map();
  const tmux = stubOf<TmuxAdapter>({
    createSession: vi.fn((name: string) => {
      if (alive.has(name)) return Promise.resolve({ ok: false as const, code: "duplicate_session", message: "duplicate" });
      alive.add(name);
      panes.set(name, "%fresh");
      options.set(name, new Map());
      return Promise.resolve({ ok: true as const });
    }),
    killSession: vi.fn((name: string): Promise<TmuxResult> => { alive.delete(name); panes.delete(name); options.delete(name); return Promise.resolve({ ok: true }); }),
    probeSession: vi.fn((name: string) => Promise.resolve(alive.has(name) ? { state: "present" as const } : { state: "absent" as const })),
    hasSession: vi.fn((name: string) => Promise.resolve(alive.has(name))),
    startServer: vi.fn((): Promise<TmuxResult> => Promise.resolve({ ok: true })),
    listSessions: vi.fn(() => Promise.resolve([...alive].map((name) => ({ name, windows: 1, created: "", attached: false })))),
    listWindows: vi.fn(() => Promise.resolve([])),
    listPanes: vi.fn((name: string) => {
      const pane = alive.has(name) ? panes.get(name) : undefined;
      return Promise.resolve(pane ? [{ id: pane, index: 0, cwd: workdir, width: 80, height: 24, active: true }] : []);
    }),
    getPanePid: vi.fn(() => Promise.resolve(4242)),
    getPaneCommand: vi.fn(() => Promise.resolve("claude")),
    capturePaneContent: vi.fn(() => Promise.resolve("")),
    get sendMessage() { return senderAlias(this, "sendText"); },
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    get submitInput() { return submitAlias(this); },
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    setSessionOption: vi.fn((name: string, key: string, value: string) => {
      if (!alive.has(name)) return Promise.resolve({ ok: false as const, code: "session_not_found", message: "no session" });
      must(options.get(name)).set(key, value);
      return Promise.resolve({ ok: true as const });
    }),
    clearSeatIdentity: vi.fn((name: string) => {
      // The seat marks are the adapter's own option names; the harness only records that the session's marks were cleared.
      options.get(name)?.clear();
      return Promise.resolve();
    }),
    readSessionOption: vi.fn((name: string, key: string) => {
      const raw = options.get(name)?.get(key);
      return Promise.resolve(alive.has(name) ? { ok: true as const, value: raw !== undefined && raw.length > 0 ? raw : null } : { ok: false as const, error: `can't find session: ${name}` });
    }),
  });
  const delivered: ResolvedStartupFile[][] = [];
  const adapter: RuntimeAdapter = {
    runtime: "claude-code",
    listInstalled: () => Promise.resolve([]),
    project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
    deliverStartup: (files, binding) => {
      delivered.push(files);
      for (const file of files) {
        if (file.deliveryHint !== "guidance_merge") continue;
        mergeManagedBlock(blockFs, path.join(binding.cwd, "CLAUDE.md"), file.path, fs.readFileSync(file.absolutePath, "utf-8"));
      }
      return Promise.resolve({ delivered: files.length, failed: [] });
    },
    launchHarness: () => Promise.resolve({ ok: true, resumeToken: "native-uuid", resumeType: "claude_session_id" }),
    checkReady: () => Promise.resolve({ ready: true }),
  };
  const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
  const startupOrchestrator = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, sleep: () => Promise.resolve(undefined) });
  const specSourceTrust: SpecSourceTrust = { ...FIXTURE_SPEC_SOURCE_TRUST };
  const inst = podRigInstantiatorOverSqlite(withSeatEffortReads({ env: process.env, host: fixedHostEnvironment(),
    catalogPathJudgeIo: NODE_PATH_JUDGE_IO, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS,
    specSourceTrust,
    db, inventory: inventoryOver(db), composedRigRepo, podRepo: new SqlitePodRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher, startupOrchestrator,
    fsOps: stubOf<ConstructorParameters<typeof PodRigInstantiator>[0]["fsOps"]>({ ...guardedAgentRefFsOps, readFile: (p: string) => fs.readFileSync(p, "utf-8"), exists: (p: string) => fs.existsSync(p) }),
    adapters: { "claude-code": adapter },
    tmuxAdapter: tmux,
    onboardingEnabledResolver: () => false,
  }));
  const restore = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), startupSleep: () => Promise.resolve(), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
    db, composedRigRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture, checkpointStore, nodeLauncher, tmuxAdapter: tmux,
    claudeResume: stubOf<ClaudeResumeAdapter>({ canResume: () => false, resume: vi.fn() }),
    codexResume: stubOf<CodexResumeAdapter>({ canResume: () => false, resume: vi.fn() }),
    listProcesses: () => Promise.resolve([]),
    seatStartupSource: inst,
  })).orchestrator;
  const harness: RestoreHarness = {
    root, current, linkSpec, workdir, db, rigRepo, composedRigRepo, snapshotRepo, sessionRegistry, snapshotCapture, tmux, adapter, inst, restore, delivered, specSourceTrust,
    async launchRig(opts) {
      const realSpec = fs.realpathSync(linkSpec);
      const outcome = await inst.instantiate(fs.readFileSync(realSpec, "utf-8"), path.dirname(realSpec), {
        cwdOverride: workdir,
        ...(opts?.record === false ? {} : { specSourcePath: linkSpec }),
      });
      if (!outcome.ok) throw new Error(`launch failed: ${JSON.stringify(outcome)}`);
      const node = must(must(rigRepo.getRig(outcome.result.rigId)).nodes[0]);
      delivered.length = 0;
      return { rigId: outcome.result.rigId, nodeId: node.id, sessionName: "dev-impl@team" };
    },
    async down(rigId) {
      const result = await new RigTeardownOrchestrator({ platform: process.platform, sessionRecords: new SqliteSessionRecords(db), storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles, rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo), tmuxAdapter: tmux, snapshotCapture, eventBus }).teardown(mintRigId(rigId));
      if (!result.snapshotId) throw new Error(`teardown wrote no snapshot: ${JSON.stringify(result)}`);
      delivered.length = 0;
      return result.snapshotId;
    },
    retarget(sha) { fs.unlinkSync(current); fs.symlinkSync(path.join(root, "releases", sha), current); },
    cleanup() { db.close(); fs.rmSync(root, { recursive: true, force: true }); },
  };
  return harness;
}
