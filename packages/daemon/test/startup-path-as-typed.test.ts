import { systemClock } from "../src/adapters/system-clock.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { composeNodeLauncher, composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { SqliteStartupContextWriter } from "../src/adapters/sqlite-startup-context.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeRestoreOrchestrator } from "../src/adapters/sqlite-restore-composition.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { testLifecycleDeps } from "./helpers/seat-persistence.js";
import { seatPersistence } from "./helpers/seat-persistence.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
// OF-99: a seat whose agent_ref is a path through a symlink keeps its startup files recorded under the path AS TYPED,
// so a fresh launch, a restore and a compaction restore replay whatever the link points to NOW, not the release that was
// current when the pod was added. (The kernel rig `path:~/.agents-release/current/agents/rsi-engineer` pinned d4f6a482.)
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import type { StartupFrom } from "../src/domain/seat-startup-source.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { PodRigInstantiator, podRigInstantiatorOverSqlite } from "./helpers/pod-instantiator.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { SqliteRigTeardownStorage, nodeRigTeardownFiles } from "../src/adapters/sqlite-rig-teardown.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import type { RuntimeAdapter, ResolvedStartupFile } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import type { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import type { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { guardedAgentRefFsOps, nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { type PathJudgeIo } from "../src/domain/provider/codex/codex-mcp-servers.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { mergeManagedBlock } from "../src/domain/managed-blocks.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { must } from "./helpers/must.js";

const blockFs = {
  exists: (p: string) => fs.existsSync(p),
  readFile: (p: string) => fs.readFileSync(p, "utf-8"),
  writeFile: (p: string, c: string) => { fs.writeFileSync(p, c); },
  mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }),
};

const RIG = (agentRef: string, name = "team") => `version: "0.2"
name: ${name}
culture_file: CULTURE.md
pods:
  - id: dev
    label: Dev
    members:
      - id: impl
        agent_ref: "${agentRef}"
        profile: default
        runtime: claude-code
        cwd: .
    edges: []
edges: []
`;
const AGENT = (version: string) => `name: impl
version: "${version}"
resources:
  skills:
    - id: persona-skill
      path: skills/persona-skill
  guidance:
    - id: persona-guidance
      path: guidance/persona-guidance.md
      target: claude_md
      merge: managed_block
profiles:
  default:
    uses:
      skills: [persona-skill]
      guidance: [persona-guidance]
startup:
  files:
    - path: guidance/role.md
      delivery_hint: guidance_merge
      required: true
  actions: []
`;

function writeRelease(dir: string, version: string) {
  fs.mkdirSync(path.join(dir, "agents", "impl", "guidance"), { recursive: true });
  fs.writeFileSync(path.join(dir, "agents", "impl", "agent.yaml"), AGENT(version));
  fs.writeFileSync(path.join(dir, "agents", "impl", "guidance", "role.md"), `# role ${version}\n`);
  fs.writeFileSync(path.join(dir, "agents", "impl", "guidance", "persona-guidance.md"), `# persona guidance ${version}\n`);
  fs.mkdirSync(path.join(dir, "agents", "impl", "skills", "persona-skill"), { recursive: true });
  fs.writeFileSync(path.join(dir, "agents", "impl", "skills", "persona-skill", "SKILL.md"), `# persona skill ${version}\n`);
}

describe("OF-99: startup files are recorded under the agent_ref path as typed", () => {
  let root: string;
  /** Remove group/other write from the release tree, so an agents-release: row holds under umask 0002 (o9o.53). */
  const sealTree = (dir: string): void => {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink()) return;
    fs.chmodSync(dir, st.mode & 0o755);
    if (st.isDirectory()) for (const e of fs.readdirSync(dir)) sealTree(path.join(dir, e));
  };
  /** The production path judge, with the fixture as the top of the ownership walk and no temp root (o9o.53). */
  const fixtureJudge = (): PathJudgeIo => {
    const above = (p: string) => { const rel = path.relative(root, path.resolve(p)); return rel.startsWith("..") || path.isAbsolute(rel); };
    return { ...NODE_PATH_JUDGE_IO, tempRoots: () => [], lstat: (p) => (above(p) ? fs.statSync(root) : fs.lstatSync(p)), stat: (p) => (above(p) ? fs.statSync(root) : fs.statSync(p)) };
  };
  let current: string;
  let linkSpec: string;
  let workdir: string;
  let db: Database.Database;
  let composedRigRepo: ReturnType<typeof composeRigRepository>;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let snapshotCapture: SnapshotCapture;
  let alive: Set<string>;
  let tmux: TmuxAdapter;
  let adapter: RuntimeAdapter;
  let delivered: ResolvedStartupFile[][];
  let roleTexts: string[];
  let inst: PodRigInstantiator;
  let service: SeatLifecycleService;
  let restore: RestoreOrchestrator;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "of99-typed-")));
    for (const [sha, version] of [["aaaaaaa", "1.0.0"], ["bbbbbbb", "2.0.0"], ["ccccccc", "3.0.0"]] as const) {
      writeRelease(path.join(root, "releases", sha), version);
    }
    current = path.join(root, "releases", "current");
    fs.symlinkSync(path.join(root, "releases", "aaaaaaa"), current);
    sealTree(path.join(root, "releases"));
    // The rig spec itself is a plain file; only the persona folder is reached through the `current` link.
    fs.mkdirSync(path.join(root, "rig"));
    linkSpec = path.join(root, "rig", "rig.yaml");
    fs.writeFileSync(linkSpec, RIG(`path:${path.join(current, "agents", "impl")}`));
    fs.writeFileSync(path.join(root, "rig", "CULTURE.md"), "# culture\n");
    workdir = path.join(root, "work");
    fs.mkdirSync(workdir);

    db = createFullTestDb();
    composedRigRepo = composeRigRepository(db); rigRepo = composedRigRepo.repository;
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    eventBus = new EventBus(new SqliteRigEventLog(db));
    const snapshotRepo = new SqliteSnapshotRepository(db);
    const checkpointStore = new SqliteCheckpointStore(db);
    snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
    alive = new Set();
    const panes: Map<string, string> = new Map();
    tmux = stubOf<TmuxAdapter>({
      createSession: vi.fn((name: string) => {
        if (alive.has(name)) return Promise.resolve({ ok: false as const, code: "duplicate_session", message: "duplicate" });
        alive.add(name);
        panes.set(name, "%fresh");
        return Promise.resolve({ ok: true as const });
      }),
      killSession: vi.fn((name: string): Promise<TmuxResult> => { alive.delete(name); panes.delete(name); return Promise.resolve({ ok: true }); }),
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
      setSessionOption: vi.fn(() => Promise.resolve({ ok: true as const })),
    });
    delivered = [];
    roleTexts = [];
    adapter = {
      runtime: "claude-code",
      listInstalled: () => Promise.resolve([]),
      project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
      deliverStartup: (files, binding) => {
        delivered.push(files);
        // What the adapter actually READ for each file at delivery: the evidence of which release a seat was given.
        for (const file of files) if (file.path === "guidance/role.md") roleTexts.push(fs.readFileSync(file.absolutePath, "utf-8").trim());
        // As the Claude adapter does: each guidance file it is given becomes a managed block in the seat's CLAUDE.md.
        for (const file of files) {
          if (file.deliveryHint !== "guidance_merge") continue;
          mergeManagedBlock(blockFs, path.join(binding.cwd, "CLAUDE.md"), file.path, fs.readFileSync(file.absolutePath, "utf-8"));
        }
        return Promise.resolve({ delivered: files.length, failed: [] });
      },
      launchHarness: () => Promise.resolve({ ok: true, resumeToken: "native-uuid", resumeType: "claude_session_id" }),
      checkReady: () => Promise.resolve({ ready: true }),
    };
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    const startupOrchestrator = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, sleep: () => Promise.resolve(undefined) });
    inst = podRigInstantiatorOverSqlite(stubOf<Parameters<typeof podRigInstantiatorOverSqlite>[0]>(withSeatEffortReads({ env: process.env, host: fixedHostEnvironment(),
    catalogPathJudgeIo: NODE_PATH_JUDGE_IO, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS,
      db, inventory: inventoryOver(db), composedRigRepo, podRepo: new SqlitePodRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher, startupOrchestrator,
      fsOps: stubOf<ConstructorParameters<typeof PodRigInstantiator>[0]["fsOps"]>({ ...guardedAgentRefFsOps, readFile: (p: string) => fs.readFileSync(p, "utf-8"), exists: (p: string) => fs.existsSync(p),
        // The install's specs folder for shipped: refs is the `current` link, as an install reached through a link is.
        shippedSpecsRoot: current,
        // workspaces-o9o.53: the deployed agents release is the same `current` link; its trust rule is judged inside the
        // fixture (ancestors above it read as the fixture's own folder; no temp root, since the fixture is in one).
        agentsReleaseRoot: current, pathJudgeIo: fixtureJudge() }),
      adapters: { "claude-code": adapter },
      tmuxAdapter: tmux,
      onboardingEnabledResolver: () => false,
    })));
    service = new SeatLifecycleService(testLifecycleDeps(stubOf<Parameters<typeof testLifecycleDeps>[0]>({ ...seatPersistence(db), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), host: fixedHostEnvironment(),
      inventory: inventoryOver(db), rigRepo, sessionRecords: new SqliteSessionRecords(db), eventBus, tmuxAdapter: tmux, nodeLauncher, startupOrchestrator,
      runtimeAdapters: { "claude-code": adapter },
      listProcesses: () => Promise.resolve([]),
      seatStartupSource: inst,
    })));
    restore = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
      db, composedRigRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture, checkpointStore, nodeLauncher, tmuxAdapter: tmux,
      claudeResume: stubOf<ClaudeResumeAdapter>({ canResume: () => false, resume: vi.fn() }),
      codexResume: stubOf<CodexResumeAdapter>({ canResume: () => false, resume: vi.fn() }),
      listProcesses: () => Promise.resolve([]),
      seatStartupSource: inst,
    })).orchestrator;
  });

  afterEach(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function launchRig() {
    const outcome = await inst.instantiate(fs.readFileSync(linkSpec, "utf-8"), path.dirname(linkSpec), {
      cwdOverride: workdir,
    });
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    if (!outcome.ok) throw new Error("launch failed");
    const node = must(must(rigRepo.getRig(outcome.result.rigId)).nodes[0]);
    delivered = [];
    roleTexts = [];
    return { rigId: outcome.result.rigId, nodeId: node.id, sessionName: "dev-impl@team" };
  }

  const storedFiles = (nodeId: string) => JSON.parse((db.prepare("SELECT resolved_files_json FROM node_startup_context WHERE node_id = ?").get(nodeId) as { resolved_files_json: string }).resolved_files_json) as ResolvedStartupFile[];
  const nodeVersion = (nodeId: string) => (db.prepare("SELECT resolved_spec_version AS v FROM nodes WHERE id = ?").get(nodeId) as { v: string }).v;
  const nodeHash = (nodeId: string) => (db.prepare("SELECT resolved_spec_hash AS h FROM nodes WHERE id = ?").get(nodeId) as { h: string }).h;
  const retarget = (sha: string) => { fs.unlinkSync(current); fs.symlinkSync(path.join(root, "releases", sha), current); };
  const down = async (rigId: string) => {
    const result = await new RigTeardownOrchestrator({ platform: process.platform, sessionRecords: new SqliteSessionRecords(db), storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles, rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo), tmuxAdapter: tmux, snapshotCapture, eventBus }).teardown(mintRigId(rigId));
    expect(result.snapshotId, JSON.stringify(result)).toBeTruthy();
    delivered = [];
    roleTexts = [];
    return must(result.snapshotId);
  };
  const restoreFrom = (snapshotId: string, opts: { fresh?: boolean; startupFrom?: StartupFrom } = {}) => restore.restore(snapshotId, {
    adapters: { "claude-code": adapter },
    fsOps: stubOf<NonNullable<NonNullable<Parameters<RestoreOrchestrator["restore"]>[1]>["fsOps"]>>({ exists: (p: string) => fs.existsSync(p) }),
    ...(opts.fresh === false ? {} : { freshLogicalIds: [mintLogicalId("dev.impl")] }),
    ...(opts.startupFrom ? { startupFrom: opts.startupFrom } : {}),
  });
  const seatResult = (outcome: Awaited<ReturnType<RestoreOrchestrator["restore"]>>) => {
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    if (!outcome.ok) throw new Error("restore refused");
    return must(outcome.result.nodes.find((n) => n.logicalId === "dev.impl"));
  };

  const expectRoleFrom = (version: string) => { expect(roleTexts).toEqual([`# role ${version}`]); };

  it("the stored startup context names the persona's role.md under the path as typed (through the link), not a release dir", async () => {
    const seat = await launchRig();
    const role = must(storedFiles(seat.nodeId).find((f) => f.path === "guidance/role.md"));
    expect(role.absolutePath).toBe(path.join(current, "agents", "impl", "guidance", "role.md"));
    expect(role.ownerRoot).toBe(path.join(current, "agents", "impl"));
    const entries = JSON.parse((db.prepare("SELECT projection_entries_json AS j FROM node_startup_context WHERE node_id = ?").get(seat.nodeId) as { j: string }).j) as { category: string; sourcePath: string; absolutePath: string }[];
    // The fixture persona uses one skill and one guidance resource; without them this loop would run over nothing.
    expect(entries.map((e) => e.category).sort()).toEqual(["guidance", "skill"]);
    for (const e of entries) {
      expect(e.absolutePath.startsWith(path.join(current, "agents", "impl") + path.sep), e.absolutePath).toBe(true);
      expect(e.sourcePath, e.sourcePath).toBe(path.join(current, "agents", "impl"));
      expect(e.absolutePath.includes(`${path.sep}releases${path.sep}aaaaaaa${path.sep}`), e.absolutePath).toBe(false);
    }
  });

  it("`rig seat launch --fresh` replays the release the link points at NOW (no spec source is recorded)", async () => {
    const seat = await launchRig();
    retarget("bbbbbbb");

    const fresh = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "release b" });

    expect(fresh.ok, JSON.stringify(fresh)).toBe(true);
    expectRoleFrom("2.0.0");
  });

  // OF-122 (Jim, 2026-10-27): a launch from stored context refreshes the recorded version and hash to the release the
  // typed path reaches now, so `rig whoami` names what the seat was actually given. (Characterized as stale until then.)
  const sha256Of = (file: string) => createHash("sha256").update(fs.readFileSync(file, "utf-8")).digest("hex");

  it("after a retarget, a fresh launch replays the new release and the recorded version and hash become the new release's", async () => {
    const seat = await launchRig();
    expect(nodeVersion(seat.nodeId)).toBe("1.0.0");
    const hashBefore = nodeHash(seat.nodeId);
    expect(hashBefore).toBe(sha256Of(path.join(root, "releases", "aaaaaaa", "agents", "impl", "agent.yaml")));
    retarget("bbbbbbb");

    const fresh = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "release b" });

    expect(fresh.ok, JSON.stringify(fresh)).toBe(true);
    expectRoleFrom("2.0.0");
    expect(nodeVersion(seat.nodeId)).toBe("2.0.0");
    expect(nodeHash(seat.nodeId)).toBe(sha256Of(path.join(root, "releases", "bbbbbbb", "agents", "impl", "agent.yaml")));
    expect(nodeHash(seat.nodeId)).not.toBe(hashBefore);
  });

  // Review v7 finding 2: a context saved before OF-99 holds the release's real path, so a replay of it delivers that release;
  // refreshing from the typed path (which reaches another release now) would name a release the seat is not given.
  it("a saved context recorded under the release's real path (before OF-99) keeps its recorded version and hash", async () => {
    const seat = await launchRig();
    const hashBefore = nodeHash(seat.nodeId);
    const typedDir = path.join(current, "agents", "impl");
    const realDir = path.join(root, "releases", "aaaaaaa", "agents", "impl");
    for (const col of ["resolved_files_json", "projection_entries_json"]) {
      const text = (db.prepare(`SELECT ${col} AS v FROM node_startup_context WHERE node_id = ?`).get(seat.nodeId) as { v: string }).v;
      db.prepare(`UPDATE node_startup_context SET ${col} = ? WHERE node_id = ?`).run(text.split(typedDir).join(realDir), seat.nodeId);
    }
    retarget("bbbbbbb");

    const fresh = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "legacy row" });

    expect(fresh.ok, JSON.stringify(fresh)).toBe(true);
    expectRoleFrom("1.0.0");
    expect(nodeVersion(seat.nodeId)).toBe("1.0.0");
    expect(nodeHash(seat.nodeId)).toBe(hashBefore);
  });

  // workspaces-o9o.1: a shipped: ref needs no rig root either (it names the running install's specs folder), so a launch
  // from stored context refreshes its provenance as a path: ref's is; the kernel's path: members move to shipped:.
  it("a seat whose agent_ref is shipped: gets the version and hash of the release it is given after a retarget", async () => {
    fs.writeFileSync(linkSpec, RIG("shipped:agents/impl"));
    const seat = await launchRig();
    expect(must(storedFiles(seat.nodeId).find((f) => f.path === "guidance/role.md")).ownerRoot).toBe(path.join(current, "agents", "impl"));
    expect(nodeVersion(seat.nodeId)).toBe("1.0.0");
    retarget("bbbbbbb");

    const fresh = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "shipped ref" });

    expect(fresh.ok, JSON.stringify(fresh)).toBe(true);
    expectRoleFrom("2.0.0");
    expect(nodeVersion(seat.nodeId)).toBe("2.0.0");
    expect(nodeHash(seat.nodeId)).toBe(sha256Of(path.join(root, "releases", "bbbbbbb", "agents", "impl", "agent.yaml")));
  });

  it("workspaces-o9o.53: a seat whose agent_ref is agents-release: gets the version and hash of the release current names after a retarget", async () => {
    fs.writeFileSync(linkSpec, RIG("agents-release:agents/impl"));
    const seat = await launchRig();
    expect(must(storedFiles(seat.nodeId).find((f) => f.path === "guidance/role.md")).ownerRoot).toBe(path.join(current, "agents", "impl"));
    expect(nodeVersion(seat.nodeId)).toBe("1.0.0");
    retarget("bbbbbbb");

    const fresh = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "agents-release ref" });

    expect(fresh.ok, JSON.stringify(fresh)).toBe(true);
    expectRoleFrom("2.0.0");
    expect(nodeVersion(seat.nodeId)).toBe("2.0.0");
    expect(nodeHash(seat.nodeId)).toBe(sha256Of(path.join(root, "releases", "bbbbbbb", "agents", "impl", "agent.yaml")));
  });

  it("a seat whose agent_ref is not a typed path keeps its recorded version and hash (a local: ref has no rig root to re-read from)", async () => {
    const seat = await launchRig();
    const hashBefore = nodeHash(seat.nodeId);
    db.prepare("UPDATE nodes SET agent_ref = ? WHERE id = ?").run("local:agents/impl", seat.nodeId);
    retarget("bbbbbbb");

    const fresh = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "local ref" });

    expect(fresh.ok, JSON.stringify(fresh)).toBe(true);
    expectRoleFrom("2.0.0");
    expect(nodeVersion(seat.nodeId)).toBe("1.0.0");
    expect(nodeHash(seat.nodeId)).toBe(hashBefore);
  });

  it("a launch that fails leaves the recorded version and hash as they were", async () => {
    const seat = await launchRig();
    const hashBefore = nodeHash(seat.nodeId);
    retarget("bbbbbbb");
    tmux.createSession = vi.fn(() => Promise.resolve({ ok: false as const, code: "unknown", message: "tmux refused" }));

    const fresh = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "release b" });

    expect(fresh.ok).toBe(false);
    expect(nodeVersion(seat.nodeId)).toBe("1.0.0");
    expect(nodeHash(seat.nodeId)).toBe(hashBefore);
  });

  it("a restore that starts the seat fresh replays the release the link points at NOW", async () => {
    const seat = await launchRig();
    const snapshotId = await down(seat.rigId);
    retarget("bbbbbbb");

    const node = seatResult(await restoreFrom(snapshotId));

    expect(node.status, JSON.stringify(node)).toBe("fresh-primed");
    expectRoleFrom("2.0.0");
    expect(nodeVersion(seat.nodeId)).toBe("2.0.0");
  });

  it("a restore of a seat not listed with --fresh (a compaction-style restore of its saved setup) also follows the link", async () => {
    const seat = await launchRig();
    db.prepare("UPDATE sessions SET restore_policy = 'checkpoint_only' WHERE node_id = ?").run(seat.nodeId);
    const snapshotId = await down(seat.rigId);
    retarget("ccccccc");

    const node = seatResult(await restoreFrom(snapshotId, { fresh: false }));

    expect(node.status, JSON.stringify(node)).toBe("fresh-primed");
    expectRoleFrom("3.0.0");
  });

  it("CONTROL: a path with no symlink in it is stored and replayed exactly as typed", async () => {
    fs.writeFileSync(linkSpec, RIG(`path:${path.join(root, "releases", "bbbbbbb", "agents", "impl")}`));
    const seat = await launchRig();
    const role = must(storedFiles(seat.nodeId).find((f) => f.path === "guidance/role.md"));
    expect(role.absolutePath).toBe(path.join(root, "releases", "bbbbbbb", "agents", "impl", "guidance", "role.md"));
    retarget("ccccccc");
    const fresh = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "control" });
    expect(fresh.ok, JSON.stringify(fresh)).toBe(true);
    expectRoleFrom("2.0.0");
  });
});
