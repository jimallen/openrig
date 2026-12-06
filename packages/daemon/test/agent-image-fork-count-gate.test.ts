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
// PL-016 hardening v0+1 — fork_count gating integration test
// for failed-launch accounting.
//
// Pins: when an agent_image-backed launch FAILS at the
// startupOrchestrator stage, the AgentImageLibraryService receives
// recordConsumption(id, { incrementForkCount: false }) ONLY — the
// post-launch fork-count bump is gated on startupResult.ok===true.
// Asserts via a spy on the library's recordConsumption method.

import { specSourceTrustOf } from "../src/domain/recorded-spec-source-judge.js";
import { nodeGuardedReadOps, nodeSpecSourceFiles } from "../src/adapters/node-guarded-file-reader.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { SqliteNodeLauncherStorage } from "../src/adapters/sqlite-node-launcher-storage.js";
import { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import { podRigInstantiatorOverSqlite } from "./helpers/pod-instantiator.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import type { GuardedRigSpecFsOps } from "../src/domain/agent-resolver.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { RigSpec } from "../src/domain/types.js";
import { AgentImageLibraryService } from "../src/domain/agent-images/agent-image-library-service.js";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { existingRigRoot } from "./helpers/existing-rig-root.js";
import { lexicalAgentFs } from "./helpers/lexical-agent-fs.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { fixedHostEnvironment, testSharedDocsRigsRoot } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { nodeImageShelf } from "./helpers/agent-image-shelves.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { stubOf } from "./helpers/tmux-stub.js";

function mockTmux(): TmuxAdapter {
  return stubOf<TmuxAdapter>({
    createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    hasSession: vi.fn(() => Promise.resolve(true)),
    listSessions: vi.fn(() => Promise.resolve([])),
    listWindows: vi.fn(() => Promise.resolve([])),
    listPanes: vi.fn(() => Promise.resolve([])),
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
  });
}

/** Minimal RuntimeAdapter whose launchHarness returns failure —
 *  forces the instantiator's startupResult.ok to be false. */
function mockFailingAdapter(runtime = "claude-code"): RuntimeAdapter {
  return {
    runtime,
    listInstalled: vi.fn(() => Promise.resolve([])),
    project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
    deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
    checkReady: vi.fn(() => Promise.resolve({ ready: true })),
    launchHarness: vi.fn(() => Promise.resolve({
      ok: false,
      error: "simulated launch failure for fork-count-gate test",
    })),
  };
}

function mockSucceedingAdapter(runtime = "claude-code"): RuntimeAdapter {
  return {
    runtime,
    listInstalled: vi.fn(() => Promise.resolve([])),
    project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
    deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
    checkReady: vi.fn(() => Promise.resolve({ ready: true })),
    launchHarness: vi.fn(() => Promise.resolve({ ok: true as const })),
  };
}

function mockFs(files: Record<string, string>): GuardedRigSpecFsOps {
  return lexicalAgentFs({
    readFile: (p: string) => { if (p in files) return files[p]!; throw new Error(`Not found: ${p}`); },
    exists: (p: string) => p in files,
  });
}

const RIG_ROOT = existingRigRoot("my-rig");

function agentYaml(name: string): string {
  return `name: ${name}\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []`;
}

function makeRigSpec(): RigSpec {
  return {
    version: "0.2",
    name: "fork-count-gate-rig",
    pods: [{
      id: "dev",
      label: "Dev",
      members: [{
        id: "impl",
        agentRef: "local:agents/impl",
        profile: "default",
        runtime: "claude-code",
        cwd: ".",
        sessionSource: {
          mode: "agent_image",
          ref: { kind: "image_name", value: "test-image" },
        },
      }],
      edges: [],
    }],
    edges: [],
  };
}

const IMAGE_MANIFEST = `name: test-image
version: "1"
runtime: claude-code
source_seat: alice@rig
source_session_id: src-session-id
source_resume_token: RESUME-TOKEN-XYZ
created_at: "2026-05-04T00:00:00Z"
files: []
`;

/** A real library over temporary roots, each holding a test-image v1 whose resume token names its root (workspaces-p646: launch
 *  resolution reads the roots as they are, so the image must be on disk). */
function makeLibrary(rootNames: readonly string[] = ["user"]): { library: AgentImageLibraryService; roots: string[]; cleanup: () => void } {
  const tmp = mkdtempSync(join(tmpdir(), "fork-count-gate-"));
  const roots = rootNames.map((name) => join(tmp, name));
  for (const root of roots) {
    mkdirSync(join(root, "test-image"), { recursive: true });
    writeFileSync(join(root, "test-image", "manifest.yaml"), IMAGE_MANIFEST.replace("RESUME-TOKEN-XYZ", root === roots[0] ? "RESUME-TOKEN-XYZ" : `RESUME-TOKEN-${basename(root)}`));
  }
  const library = new AgentImageLibraryService({ shelf: nodeImageShelf, roots: roots.map((path) => ({ path, sourceType: "user_file" as const })) });
  library.scan();
  return { library, roots, cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}

describe("agent_image fork_count gating on launch outcome", () => {
  it("FAILED launch: recordConsumption called once with { incrementForkCount: false } only", async () => {
    const db = createFullTestDb();
    const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
    const podRepo = new SqlitePodRepository(db);
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const tmux = mockTmux();
    const nodeLauncher = new NodeLauncher({ cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles,  seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db, sessionRegistry), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, storage: new SqliteNodeLauncherStorage(db), rigRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux });
    const startupOrch = new StartupOrchestrator({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux });
    const failingAdapter = mockFailingAdapter();
    const fsOps = mockFs({ [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl") });

    const { library, roots, cleanup } = makeLibrary();
    // Spy on recordConsumption: these rows pin the call shape only.
    const recordConsumption = vi.spyOn(library, "recordConsumption").mockImplementation(() => {});

    const inst = podRigInstantiatorOverSqlite(withSeatEffortReads({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, env: process.env, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { io: NODE_PATH_JUDGE_IO }, testSharedDocsRigsRoot),
      db, inventory: inventoryOver(db), composedRigRepo, podRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher,
      startupOrchestrator: startupOrch,
      fsOps,
      adapters: { "claude-code": failingAdapter, "codex": mockSucceedingAdapter("codex"), "terminal": mockSucceedingAdapter("terminal") },
      tmuxAdapter: tmux,
      agentImageLibrary: library,
    }));

    const yaml = RigSpecCodec.serialize(makeRigSpec());
    await inst.instantiate(yaml, RIG_ROOT);

    // Pre-launch optimistic call must have happened with incrementForkCount: false
    const calls = recordConsumption.mock.calls;
    expect(calls.length).toBe(1);
    expect(calls[0]![0]).toBe("agent-image:test-image:1");
    expect(calls[0]![1]).toEqual({ incrementForkCount: false, root: roots[0] });

    db.close();
    cleanup();
  });

  it("SUCCESSFUL launch: recordConsumption called twice — pre-launch (false) + post-launch success (true)", async () => {
    const db = createFullTestDb();
    const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
    const podRepo = new SqlitePodRepository(db);
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const tmux = mockTmux();
    const nodeLauncher = new NodeLauncher({ cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles,  seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db, sessionRegistry), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, storage: new SqliteNodeLauncherStorage(db), rigRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux });
    const startupOrch = new StartupOrchestrator({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux });
    const succeedingAdapter = mockSucceedingAdapter();
    const fsOps = mockFs({ [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl") });

    const { library, roots, cleanup } = makeLibrary();
    const recordConsumption = vi.spyOn(library, "recordConsumption").mockImplementation(() => {});

    const inst = podRigInstantiatorOverSqlite(withSeatEffortReads({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, env: process.env, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { io: NODE_PATH_JUDGE_IO }, testSharedDocsRigsRoot),
      db, inventory: inventoryOver(db), composedRigRepo, podRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher,
      startupOrchestrator: startupOrch,
      fsOps,
      adapters: { "claude-code": succeedingAdapter, "codex": mockSucceedingAdapter("codex"), "terminal": mockSucceedingAdapter("terminal") },
      tmuxAdapter: tmux,
      agentImageLibrary: library,
    }));

    const yaml = RigSpecCodec.serialize(makeRigSpec());
    await inst.instantiate(yaml, RIG_ROOT);

    // Two calls: pre-launch false, post-launch success true.
    const calls = recordConsumption.mock.calls;
    expect(calls.length).toBe(2);
    expect(calls[0]![1]).toEqual({ incrementForkCount: false, root: roots[0] });
    expect(calls[1]![1]).toEqual({ incrementForkCount: true, root: roots[0] });

    db.close();
    cleanup();
  });
});

// workspaces-p646 review F1/F2: launch resolution takes the image an id names only when exactly one root holds it, read from the roots as
// they are at launch. A shared id is refused: the runtime is never launched with either root's resume token, and no stats are written.
describe("agent_image launch with an id two library roots hold (workspaces-p646)", () => {
  async function launch(library: AgentImageLibraryService) {
    const db = createFullTestDb();
    const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
    const podRepo = new SqlitePodRepository(db);
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const tmux = mockTmux();
    const nodeLauncher = new NodeLauncher({ cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles,  seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db, sessionRegistry), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, storage: new SqliteNodeLauncherStorage(db), rigRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux });
    const startupOrch = new StartupOrchestrator({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux });
    const launchHarness = vi.fn((): ReturnType<RuntimeAdapter["launchHarness"]> => Promise.resolve({ ok: true }));
    const adapter: RuntimeAdapter = { ...mockSucceedingAdapter(), launchHarness };
    const inst = podRigInstantiatorOverSqlite(withSeatEffortReads({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, env: process.env, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { io: NODE_PATH_JUDGE_IO }, testSharedDocsRigsRoot),
      db, inventory: inventoryOver(db), composedRigRepo, podRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher,
      startupOrchestrator: startupOrch,
      fsOps: mockFs({ [`${RIG_ROOT}/agents/impl/agent.yaml`]: agentYaml("impl") }),
      adapters: { "claude-code": adapter, "codex": mockSucceedingAdapter("codex"), "terminal": mockSucceedingAdapter("terminal") },
      tmuxAdapter: tmux,
      agentImageLibrary: library,
    }));
    const outcome = await inst.instantiate(RigSpecCodec.serialize(makeRigSpec()), RIG_ROOT);
    db.close();
    return { outcome, launchHarness };
  }

  it("refuses the launch with image_ambiguous, launches neither image and writes no stats", async () => {
    const { library, roots, cleanup } = makeLibrary(["user", "workspace"]);
    library.pinInstalled(join(roots[0]!, "test-image"));
    expect(existsSync(join(roots[0]!, "test-image", ".pinned"))).toBe(true);
    expect(existsSync(join(roots[1]!, "test-image", ".pinned"))).toBe(false);
    const { outcome, launchHarness } = await launch(library);
    expect(JSON.stringify(outcome)).toContain("image_ambiguous");
    expect(launchHarness).not.toHaveBeenCalled();
    for (const root of roots) expect(existsSync(join(root, "test-image", "stats.json"))).toBe(false);
    cleanup();
  });

  it("refuses a copy that appeared in a second root after the last scan", async () => {
    const { library, roots, cleanup } = makeLibrary(["user", "workspace"]);
    const second = join(roots[1]!, "test-image", "manifest.yaml");
    renameSync(second, `${second}.off`);
    library.scan(); // the library has seen only the first root's image
    renameSync(`${second}.off`, second);
    const { outcome, launchHarness } = await launch(library);
    expect(JSON.stringify(outcome)).toContain("image_ambiguous");
    expect(launchHarness).not.toHaveBeenCalled();
    for (const root of roots) expect(existsSync(join(root, "test-image", "stats.json"))).toBe(false);
    cleanup();
  });
});
