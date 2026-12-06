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
// Tier 1 proof for the Agent Starter v1 vertical M2 Revision 2 — real
// `CodexRuntimeAdapter` proof. Mirror of the Claude adapter R2 test:
// instantiates the real adapter and mocks at the tmux boundary; verifies
// `deliverStartup`'s `guidance_merge` branch writes the starter content
// into the per-seat AGENTS.md managed block.

import { senderAlias } from "./helpers/sender-alias.js";
import { specSourceTrustOf } from "../src/domain/recorded-spec-source-judge.js";
import { nodeGuardedReadOps, nodeSpecSourceFiles } from "../src/adapters/node-guarded-file-reader.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
import { CodexRuntimeAdapter, type CodexAdapterFsOps } from "../src/adapters/codex-runtime-adapter.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";
import type { RigSpec } from "../src/domain/types.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";
import { lexicalAgentFs } from "./helpers/lexical-agent-fs.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { fixedHostEnvironment, testSharedDocsRigsRoot, launchHostOf } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

function mockTmux(): TmuxAdapter {
  return stubOf<TmuxAdapter>({
    createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    get sendMessage() { return senderAlias(this, "sendText"); },
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    sendShellCommand: vi.fn(() => Promise.resolve({ ok: true as const })),
    hasSession: vi.fn(() => Promise.resolve(true)),
    listSessions: vi.fn(() => Promise.resolve([])),
    listWindows: vi.fn(() => Promise.resolve([])),
    listPanes: vi.fn(() => Promise.resolve([])),
    get sendKeystrokes() { return senderAlias(this, "sendKeys"); },
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    getPaneCommand: vi.fn(() => Promise.resolve("codex")),
    capturePaneContent: vi.fn(() => Promise.resolve("OpenAI Codex (v0.0.0)\n› Ask Codex to do anything")),
  });
}

function mockCodexFs(seed: Record<string, string>): CodexAdapterFsOps & { _store: Record<string, string> } {
  const store: Record<string, string> = { ...seed };
  return {
    readFile: (p: string) => { if (p in store) return store[p]!; throw new Error(`Not found: ${p}`); },
    writeFile: (p: string, c: string) => { store[p] = c; },
    exists: (p: string) => p in store,
    mkdirp: () => {},
    listFiles: (dir: string) => Object.keys(store).filter((k) => k.startsWith(dir + "/")).map((k) => k.slice(dir.length + 1)),
    _store: store,
  };
}

const RIG_ROOT = existingRigRoot("test-rig");
const DEFAULT_CULTURE_PATH = path.resolve(import.meta.dirname, "../assets/guidance/CULTURE-default.md");
const DEFAULT_CULTURE = fs.readFileSync(DEFAULT_CULTURE_PATH, "utf8");
const DEFAULT_ONBOARDING = Object.fromEntries(
  ["01-world-and-purpose.md", "02-self-and-competent-action.md"].map((file) => {
    const assetPath = path.resolve(import.meta.dirname, "../assets/onboarding", file);
    return [assetPath, fs.readFileSync(assetPath, "utf8")];
  }),
);

const CODEX_STARTER = `draft: false
starter_id: codex-fixture-starter
runtime: codex
manifest_id: openrig-builder-base
manifest_version: "0.2"
session_source:
  mode: fork
  ref:
    kind: native_id
    value: "codex-fixture-native-id"
captured_at: 2026-05-01T00:00:00Z
captured_by: fixture
ready_check_evidence: ../evidence/fixture.md
status: captured
state: 2-named
`;

describe("Agent Starter v1 vertical — real Codex adapter delivery (M2 R2)", () => {
  it("real CodexRuntimeAdapter.deliverStartup writes STARTER content to AGENTS.md via guidance_merge", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "starter-adapter-codex-r2-"));
    const registryRoot = path.join(tmpDir, "registry");
    fs.mkdirSync(registryRoot, { recursive: true });
    const registryEntryPath = path.join(registryRoot, "codex-fixture-starter.yaml");
    fs.writeFileSync(registryEntryPath, CODEX_STARTER);
    process.env.OPENRIG_AGENT_STARTER_ROOT = registryRoot;

    try {
      const db = createFullTestDb();
      const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
      const podRepo = new SqlitePodRepository(db);
      const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const tmux = mockTmux();
      const nodeLauncher = new NodeLauncher({ cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles,  seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db, sessionRegistry), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, storage: new SqliteNodeLauncherStorage(db), rigRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux });
      const startupOrch = new StartupOrchestrator({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux });

      const codexFs = mockCodexFs({
        [registryEntryPath]: CODEX_STARTER,
        [DEFAULT_CULTURE_PATH]: DEFAULT_CULTURE,
        ...DEFAULT_ONBOARDING,
      });
      const codexAdapter = new CodexRuntimeAdapter({
        tmux,
        fsOps: codexFs,
        // Stub out process-tree probes so the adapter doesn't shell out.
        listProcesses: () => [],
        readThreadIdByPid: () => undefined,
        resolveHomeDirByPid: () => undefined,
      });

      const passThroughAdapter: RuntimeAdapter = {
        runtime: "claude-code",
        listInstalled: () => Promise.resolve([]),
        project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
        deliverStartup: () => Promise.resolve({ delivered: 0, failed: [] }),
        checkReady: () => Promise.resolve({ ready: true }),
        launchHarness: () => Promise.resolve({ ok: true }),
      };

      const fsOps = lexicalAgentFs({
        readFile: (p: string) => {
          if (p === `${RIG_ROOT}/agents/impl/agent.yaml`) {
            return `name: impl\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []`;
          }
          throw new Error(`Not found: ${p}`);
        },
        exists: (p: string) => p === `${RIG_ROOT}/agents/impl/agent.yaml`,
      });

      const inst = podRigInstantiatorOverSqlite(withSeatEffortReads({ catalogPathJudgeIo: NODE_PATH_JUDGE_IO, env: process.env, host: fixedHostEnvironment(), catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { io: NODE_PATH_JUDGE_IO }, testSharedDocsRigsRoot),
        db, inventory: inventoryOver(db), composedRigRepo, podRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher,
        startupOrchestrator: startupOrch, fsOps,
        adapters: {
          "claude-code": passThroughAdapter,
          "codex": codexAdapter,
          "terminal": passThroughAdapter,
        },
        tmuxAdapter: tmux,
      }));

      const spec: RigSpec = {
        version: "0.2",
        name: "codex-starter-rig",
        pods: [{
          id: "dev",
          label: "Dev",
          members: [{
            id: "impl",
            agentRef: "local:agents/impl",
            profile: "default",
            runtime: "codex",
            cwd: ".",
            starterRef: { name: "codex-fixture-starter" },
          }],
          edges: [],
        }],
        edges: [],
      };
      const yaml = RigSpecCodec.serialize(spec);
      const result = await inst.instantiate(yaml, RIG_ROOT);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(Reflect.get(tmux, "sendShellCommand")).toHaveBeenCalledTimes(1);

      const expectedAgentsMdPath = path.join(RIG_ROOT, "AGENTS.md");
      const agentsMd = codexFs._store[expectedAgentsMdPath];
      expect(agentsMd, "expected real CodexRuntimeAdapter to have written AGENTS.md via guidance_merge").toBeDefined();
      expect(agentsMd).toContain("BEGIN OpenRig MANAGED BLOCK: codex-fixture-starter.yaml");
      expect(agentsMd).toContain("END OpenRig MANAGED BLOCK: codex-fixture-starter.yaml");
      expect(agentsMd).toContain("starter_id: codex-fixture-starter");
      expect(agentsMd).toContain("BEGIN OpenRig MANAGED BLOCK: CULTURE-default.md");
      expect(agentsMd).toContain("Ship good, working product");
      expect(agentsMd).toContain("How big is the dog?");
      expect(agentsMd).toContain("When a turn ends, you sleep.");

      db.close();
    } finally {
      delete process.env.OPENRIG_AGENT_STARTER_ROOT;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
