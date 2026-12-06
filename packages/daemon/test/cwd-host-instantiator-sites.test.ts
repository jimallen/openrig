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
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { mcpTrustFixture } from "./helpers/mcp-trust-fixture.js";
import type { PathJudgeIo } from "../src/domain/provider/codex/codex-mcp-servers.js";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { nodeGuardedReadOps, nodeSpecSourceFiles } from "../src/adapters/node-guarded-file-reader.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { EventBus } from "../src/domain/event-bus.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { SqliteNodeLauncherStorage } from "../src/adapters/sqlite-node-launcher-storage.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { podRigInstantiatorOverSqlite } from "./helpers/pod-instantiator.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import { RigSpecSchema } from "../src/domain/rigspec-schema.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { specSourceTrustOf } from "../src/domain/recorded-spec-source-judge.js";
import { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";
import { fixedHostEnvironment, testSharedDocsRigsRoot } from "./helpers/host-environment.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { lexicalAgentFs } from "./helpers/lexical-agent-fs.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

/**
 * workspaces-ilu0 N1 (review of slice 1): every site in the instantiator that expands an authored cwd hands the host the instantiator
 * was given to the resolver. Each row launches a seat whose cwd carries a $VAR that the HOST names and the PROCESS does not
 * (the process names a different folder), so a site that built its own host, or read the process, shows.
 */
const VAR = "ILU0_N1_HOME";

describe("the instantiator's cwd sites expand a $VAR from its host", () => {
  let root = "";
  let hostTarget = "";
  beforeAll(() => {
    root = realpathSync(mkdtempSync(nodePath.join(tmpdir(), "ilu0-n1-")));
    hostTarget = nodePath.join(root, "from-host");
    mkdirSync(nodePath.join(hostTarget, "app"), { recursive: true });
  });
  afterAll(() => { rmSync(root, { recursive: true, force: true }); });

  const deliverStartup = vi.fn(() => Promise.resolve({ delivered: 0, failed: [] }));
  const checkReady = vi.fn(() => Promise.resolve({ ready: true }));
  const readyAdapter: RuntimeAdapter = {
    runtime: "terminal",
    listInstalled: vi.fn(() => Promise.resolve([])),
    project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
    deliverStartup,
    checkReady,
    launchHarness: vi.fn(() => Promise.resolve({ ok: true as const })),
  };

  function build(io: PathJudgeIo = NODE_PATH_JUDGE_IO, specRoots: string[] = []) {
    vi.stubEnv(VAR, nodePath.join(root, "from-process"));
    const db = createFullTestDb();
    const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const commands: string[] = [];
    const tmux = new TmuxAdapter((cmd: string) => { commands.push(cmd); return Promise.resolve(""); });
    const host = fixedHostEnvironment({ homeDir: "/h", environment: { [VAR]: hostTarget } });
    const inst = podRigInstantiatorOverSqlite(withSeatEffortReads({
      catalogPathJudgeIo: io, env: {}, host, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS,
      specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { io, specRoots: () => specRoots }, testSharedDocsRigsRoot),
      db, inventory: inventoryOver(db), composedRigRepo, podRepo: new SqlitePodRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus,
      nodeLauncher: new NodeLauncher({ cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles,  seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db, sessionRegistry), host, credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, storage: new SqliteNodeLauncherStorage(db), rigRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux }),
      startupOrchestrator: new StartupOrchestrator({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host, guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux }),
      fsOps: lexicalAgentFs({ readFile: (p: string) => readFileSync(p, "utf-8"), exists: (p: string) => existsSync(p) }),
      adapters: { terminal: readyAdapter },
    }));
    return { db, rigRepo, inst, commands };
  }

  const terminalSpec = (cwd: string) => RigSpecCodec.serialize(RigSpecSchema.normalize({
    version: "0.2", name: "ilu0-n1", pods: [{ id: "dev", label: "Dev", edges: [], members: [{ id: "sh", agent_ref: "builtin:terminal", profile: "none", runtime: "terminal", cwd }] }], edges: [],
  }));

  it("rig up: a terminal seat's recorded folder (processTerminalMember) and its launch folder (launchExistingTerminalMember) are the host's", async () => {
    const { db, inst, commands } = build();
    try {
      const outcome = await inst.instantiate(terminalSpec(`$${VAR}/app`), existingRigRoot("ilu0-n1"));
      expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
      const row = db.prepare("SELECT cwd FROM nodes WHERE logical_id = 'dev.sh'").get() as { cwd: string | null } | undefined;
      expect(row?.cwd).toBe(nodePath.join(hostTarget, "app"));
      expect(commands.some((c) => c.includes(nodePath.join(hostTarget, "app"))), commands.join("\n")).toBe(true);
      // The binding and the plan the terminal adapter is handed carry the folder the seat launches in (launchExistingTerminalMember).
      const seen = JSON.stringify([deliverStartup.mock.calls, checkReady.mock.calls]);
      expect(seen).toContain(JSON.stringify(nodePath.join(hostTarget, "app")).slice(1, -1));
    } finally { db.close(); }
  });

  it("materialization records the folder the host names", async () => {
    const { db, rigRepo, inst } = build();
    try {
      const spec = RigSpecSchema.normalize({ version: "0.2", name: "ilu0-n1-node", pods: [{ id: "dev", label: "Dev", edges: [], members: [{ id: "sh", agent_ref: "builtin:terminal", profile: "none", runtime: "terminal", cwd: `$${VAR}/app` }] }], edges: [] });
      const result = await inst.materializeValidatedSpec(spec, root, []);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(JSON.stringify(result));
      expect(rigRepo.getRig(result.result.rigId)!.nodes.find((n) => n.logicalId === "dev.sh")?.cwd).toBe(nodePath.join(hostTarget, "app"));
    } finally { db.close(); }
  });

  it("a fresh launch from the recorded spec reads a terminal seat's folder from the host (readSeatStartupFromSpec)", async () => {
    const trust = mcpTrustFixture("ilu0-n1");
    const { db, rigRepo, inst } = build(trust.io, [nodePath.join(trust.dir, "spec")]);
    try {
      mkdirSync(nodePath.join(trust.dir, "spec"));
      chmodSync(nodePath.join(trust.dir, "spec"), 0o755);
      const specPath = nodePath.join(trust.dir, "spec", "rig.yaml");
      writeFileSync(specPath, terminalSpec(`$${VAR}/app`), { mode: 0o644 });
      const rig = rigRepo.createRig("ilu0-n1");
      rigRepo.setRigSpecSource(rig.id, specPath);
      new SqlitePodRepository(db).createPod(rig.id, "dev", "Dev");
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.sh"), { runtime: "terminal", agentRef: "builtin:terminal", profile: "none" });
      const read = await inst.readSeatStartupFromSpec({ rigId: rig.id, nodeId: node.id, adapter: readyAdapter, sessionName: "dev-sh@ilu0-n1" });
      expect(read, JSON.stringify(read)).toMatchObject({ kind: "spec", plan: { cwd: nodePath.join(hostTarget, "app") } });
      expect(JSON.stringify(read)).toContain(JSON.stringify(nodePath.join(hostTarget, "app")).slice(1, -1));
    } finally { db.close(); rmSync(trust.dir, { recursive: true, force: true }); }
  });
});
