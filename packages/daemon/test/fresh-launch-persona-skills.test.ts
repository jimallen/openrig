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
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { PodRigInstantiator, podRigInstantiatorOverSqlite } from "./helpers/pod-instantiator.js";
import { FIXTURE_SPEC_SOURCE_TRUST } from "./helpers/spec-source-trust.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { SqliteRigTeardownStorage, nodeRigTeardownFiles } from "../src/adapters/sqlite-rig-teardown.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { reconcileSkillLoadout } from "../src/domain/skill/skill-catalog.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import type { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import type { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { guardedAgentRefFsOps, nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { UNJUDGED_CATALOG_ROOT } from "./helpers/catalog-root-trust.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { NODE_CATALOG_TREE_READS, NODE_PROJECTION_FILE_OPS } from "../src/adapters/skill-catalog-tree-reads.js";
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
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { writeFileAtomicWithMode } from "../src/adapters/write-file-atomic.js";
// workspaces-knarr: a fresh launch from the spec (`rig seat launch <seat> --fresh`, default --startup-from spec) installs
// every skill the persona's profile selects into the seat's runtime skills folder, the same set first launch (rig add,
// rig up) installs. Measured on stu's eztrack (release 6b20420c69): after the agents release added shared:rig-graph to
// uses.skills, seats relaunched fresh from the spec never got it; only a removed and re-added seat did. A persona skill
// that the managed catalog does not own is projected by the runtime adapter from the plan's skill entries, and the
// re-read dropped those entries.

const RIG = (runtime: string) => `version: "0.2"
name: team
pods:
  - id: dev
    label: Dev
    members:
      - id: impl
        agent_ref: "local:agents/impl"
        profile: default
        runtime: ${runtime}
        cwd: .
    edges: []
edges: []
`;
const AGENT = (version: string, uses: string[]) => `name: impl
version: "${version}"
imports:
  - ref: shipped:agents/shared
resources:
  skills:
    - id: alpha
      path: skills/alpha
    - id: beta
      path: skills/beta
profiles:
  default:
    uses:
      skills: [${uses.join(", ")}]
startup:
  files:
    - path: guidance/role.md
      delivery_hint: guidance_merge
      required: true
  actions: []
`;
const SKILL = (id: string, body: string) => `---\nname: ${id}\ndescription: Skill fixture\n---\n${body}\n`;

/** One release: rig.yaml and the persona with its role file, its own two skills, and the skills its profile selects. */
function writeRelease(dir: string, version: string, runtime: string, uses: string[]) {
  const agent = path.join(dir, "agents", "impl");
  fs.mkdirSync(path.join(agent, "guidance"), { recursive: true });
  fs.writeFileSync(path.join(dir, "rig.yaml"), RIG(runtime));
  fs.writeFileSync(path.join(agent, "agent.yaml"), AGENT(version, uses));
  fs.writeFileSync(path.join(agent, "guidance", "role.md"), `# role ${version}\n`);
  for (const id of ["alpha", "beta"]) {
    fs.mkdirSync(path.join(agent, "skills", id), { recursive: true });
    fs.writeFileSync(path.join(agent, "skills", id, "SKILL.md"), SKILL(id, `${id} ${version}`));
  }
}

function walkRelativeFiles(dir: string): string[] {
  const out: string[] = [];
  const visit = (current: string, prefix: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const rel = prefix ? path.join(prefix, entry.name) : entry.name;
      if (entry.isDirectory()) visit(path.join(current, entry.name), rel);
      else out.push(rel);
    }
  };
  visit(dir, "");
  return out;
}

function lstatKind(p: string): "symlink" | "file" | "directory" | "other" | null {
  try {
    const st = fs.lstatSync(p);
    return st.isSymbolicLink() ? "symlink" : st.isFile() ? "file" : st.isDirectory() ? "directory" : "other";
  } catch {
    return null;
  }
}

/** The runtime's real adapter over the real filesystem; only its projection is used. */
function realAdapter(runtime: "claude-code" | "codex", tmpRoot: string): RuntimeAdapter {
  const realFs = {
    readFile: (p: string) => fs.readFileSync(p, "utf-8"),
    writeFile: (p: string, c: string) => { fs.writeFileSync(p, c, "utf-8"); },
    exists: (p: string) => fs.existsSync(p),
    mkdirp: (p: string) => { fs.mkdirSync(p, { recursive: true, mode: 0o700 }); },
    writeFileAtomic: (p: string, content: string, mode = 0o600) => { writeFileAtomicWithMode(p, content, mode); },
    copyFile: (src: string, dest: string) => { fs.copyFileSync(src, dest); },
    listFiles: walkRelativeFiles,
    readdir: (dir: string) => fs.readdirSync(dir),
    statMode: (p: string) => fs.statSync(p).mode,
    chmod: (p: string, mode: number) => { fs.chmodSync(p, mode); },
    lstat: lstatKind,
    homedir: path.join(tmpRoot, "fake-home"),
  };
  const tmux = stubOf<TmuxAdapter>(new Proxy<Partial<TmuxAdapter>>({}, { get: () => { throw new Error("no tmux in projection"); } }));
  const stateDir = path.join(tmpRoot, "openrig-home");
  return runtime === "claude-code"
    ? new ClaudeCodeAdapter({ tmux, fsOps: realFs, stateDir, listProcesses: () => [] })
    : new CodexRuntimeAdapter({ tmux, fsOps: realFs, stateDir, listProcesses: () => [] });
}

for (const runtime of ["claude-code", "codex"] as const) describe(`workspaces-knarr (${runtime}): a fresh launch from the spec installs the persona's skills`, () => {
  let root: string;
  let current: string;
  let linkSpec: string;
  let workdir: string;
  let catalog: string;
  let db: Database.Database;
  let composedRigRepo: ReturnType<typeof composeRigRepository>;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let snapshotCapture: SnapshotCapture;
  let alive: Set<string>;
  let tmux: TmuxAdapter;
  let adapter: RuntimeAdapter;
  let reconciler: ReturnType<typeof vi.fn<NonNullable<ConstructorParameters<typeof PodRigInstantiator>[0]["skillReconciler"]>>>;
  let inst: PodRigInstantiator;
  let service: SeatLifecycleService;
  let restore: RestoreOrchestrator;


  /** The pane's process tree as the identity check reads it: the shell, and the runtime's process under it. */
  const paneProcesses = () => [
    { pid: 4242, ppid: 1, pgid: 4242, tpgid: 4243, startedAt: "2026-12-20T09:00:00Z", command: "-zsh", executableName: "zsh" },
    { pid: 4243, ppid: 4242, pgid: 4243, tpgid: 4243, startedAt: "2026-12-20T09:00:01Z", command: runtime === "codex" ? "codex resume native-uuid" : "claude", executableName: runtime === "codex" ? "codex" : "claude" },
  ];

  /** The skill ids of each plan handed to the adapter, in launch order. */
  let projectedSkills: string[][];

  beforeEach(() => {
    projectedSkills = [];
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "knarr-")));
    // A: the persona selects alpha. B: the persona gains beta (its own) and shared:rig-graph (imported from the shipped
    // shared spec, as Jim's agents release does).
    writeRelease(path.join(root, "releases", "aaaaaaa", "rigs", "team"), "1.0.0", runtime, ["alpha"]);
    writeRelease(path.join(root, "releases", "bbbbbbb", "rigs", "team"), "2.0.0", runtime, ["alpha", "beta", "shared:rig-graph"]);
    // C: the persona also selects work-skill, which the managed catalog below owns.
    writeRelease(path.join(root, "releases", "ccccccc", "rigs", "team"), "3.0.0", runtime, ["alpha", "work-skill"]);
    current = path.join(root, "releases", "current");
    fs.symlinkSync(path.join(root, "releases", "aaaaaaa"), current);
    fs.mkdirSync(path.join(root, "library"));
    fs.symlinkSync(path.join(current, "rigs", "team"), path.join(root, "library", "team"));
    linkSpec = path.join(root, "library", "team", "rig.yaml");
    workdir = path.join(root, "work");
    fs.mkdirSync(workdir);
    // A managed catalog that selects nothing at system level; the work-install row selects from it at project level.
    catalog = path.join(root, "catalog");
    fs.mkdirSync(path.join(catalog, "work-skill"), { recursive: true });
    fs.writeFileSync(path.join(catalog, "catalog.yaml"), "schema: openrig.skill-catalog/v1\nsystem: []\n");
    fs.writeFileSync(path.join(catalog, "work-skill", "SKILL.md"), SKILL("work-skill", "work"));
    const gitEnv = hermeticGitEnv();
    execFileSync("git", ["init", "-q", catalog], { env: gitEnv });
    execFileSync("git", ["-C", catalog, "add", "."], { env: gitEnv });
    execFileSync("git", ["-C", catalog, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "catalog"], { env: gitEnv });

    // A real OpenRig home under the test root: a Codex seat's own CODEX_HOME is made there (launchHostOf does the same).
    const host = fixedHostEnvironment({ openrigHome: path.join(root, "openrig-home") });
    db = createFullTestDb();
    composedRigRepo = composeRigRepository(db); rigRepo = composedRigRepo.repository;
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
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
      getPaneCommand: vi.fn(() => Promise.resolve(runtime === "codex" ? "codex" : "claude")),
      capturePaneContent: vi.fn(() => Promise.resolve("")),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
      get submitInput() { return submitAlias(this); },
      sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
      setSessionOption: vi.fn(() => Promise.resolve({ ok: true as const })),
    });
    const real = realAdapter(runtime, root);
    adapter = {
      runtime,
      listInstalled: () => Promise.resolve([]),
      // The real runtime adapter writes the plan's skill entries: what the seat's next harness actually reads.
      project: (plan, binding) => { projectedSkills.push(plan.entries.filter((entry) => entry.category === "skill").map((entry) => entry.effectiveId)); return real.project(plan, binding); },
      deliverStartup: (files) => Promise.resolve({ delivered: files.length, failed: [] }),
      launchHarness: () => Promise.resolve({ ok: true, resumeToken: "native-uuid", resumeType: runtime === "codex" ? "codex_id" : "claude_session_id" }),
      checkReady: () => Promise.resolve({ ready: true }),
    };
    reconciler = vi.fn((input) => reconcileSkillLoadout({ ...input, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, fileOps: NODE_PROJECTION_FILE_OPS, clock: systemClock }));
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: host, credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    const startupOrchestrator = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: host, guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, sleep: () => Promise.resolve(undefined) });
    inst = podRigInstantiatorOverSqlite(withSeatEffortReads({ env: process.env, host: host,
      specSourceTrust: FIXTURE_SPEC_SOURCE_TRUST,
      db, inventory: inventoryOver(db), composedRigRepo, podRepo: new SqlitePodRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher, startupOrchestrator,
      fsOps: stubOf<ConstructorParameters<typeof PodRigInstantiator>[0]["fsOps"]>({ ...guardedAgentRefFsOps, readFile: (p: string) => fs.readFileSync(p, "utf-8"), exists: (p: string) => fs.existsSync(p) }),
      adapters: { [runtime]: adapter },
      tmuxAdapter: tmux,
      onboardingEnabledResolver: () => false,
      catalogPathJudgeIo: UNJUDGED_CATALOG_ROOT, skillsRootResolver: () => catalog,
      skillReconciler: reconciler,
      catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS,
    }));
    service = new SeatLifecycleService(testLifecycleDeps(stubOf<Parameters<typeof testLifecycleDeps>[0]>({ ...seatPersistence(db), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), host: host,
      inventory: inventoryOver(db), rigRepo, sessionRecords: new SqliteSessionRecords(db), eventBus, tmuxAdapter: tmux, nodeLauncher, startupOrchestrator,
      runtimeAdapters: { [runtime]: adapter },
      listProcesses: () => Promise.resolve(paneProcesses()),
      seatStartupSource: inst,
    })));
    restore = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: host,
      db, composedRigRepo, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture, checkpointStore, nodeLauncher, tmuxAdapter: tmux,
      claudeResume: stubOf<ClaudeResumeAdapter>({ canResume: () => false, resume: vi.fn() }),
      codexResume: stubOf<CodexResumeAdapter>({ canResume: () => false, resume: vi.fn() }),
      listProcesses: () => Promise.resolve(paneProcesses()),
      seatStartupSource: inst,
    })).orchestrator;
  });

  afterEach(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const SESSION = "dev-impl@team";
  const skillsDir = () => path.join(workdir, runtime === "codex" ? ".agents" : ".claude", "skills");
  /** The skill folders in the seat's runtime skills folder that hold a SKILL.md: what the next harness reads. */
  const onDisk = () => (fs.existsSync(skillsDir()) ? fs.readdirSync(skillsDir()) : [])
    .filter((id) => fs.existsSync(path.join(skillsDir(), id, "SKILL.md")))
    .sort();
  const retarget = (sha: string) => { fs.unlinkSync(current); fs.symlinkSync(path.join(root, "releases", sha), current); };
  async function launchRig() {
    const realSpec = fs.realpathSync(linkSpec);
    const outcome = await inst.instantiate(fs.readFileSync(realSpec, "utf-8"), path.dirname(realSpec), { cwdOverride: workdir, specSourcePath: linkSpec });
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    if (!outcome.ok) throw new Error("launch failed");
    return outcome.result.rigId;
  }
  const down = async (rigId: string) => {
    const result = await new RigTeardownOrchestrator({ platform: process.platform, sessionRecords: new SqliteSessionRecords(db), storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles, rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo), tmuxAdapter: tmux, snapshotCapture, eventBus: new EventBus(new SqliteRigEventLog(db)) }).teardown(mintRigId(rigId));
    expect(result.snapshotId, JSON.stringify(result)).toBeTruthy();
    return must(result.snapshotId);
  };
  const restoreFrom = (snapshotId: string, fresh: boolean) => restore.restore(snapshotId, {
    adapters: { [runtime]: adapter },
    fsOps: stubOf<NonNullable<NonNullable<Parameters<RestoreOrchestrator["restore"]>[1]>["fsOps"]>>({ exists: (p: string) => fs.existsSync(p) }),
    ...(fresh ? { freshLogicalIds: [mintLogicalId("dev.impl")] } : {}),
  });
  const freshLaunch = () => service.launchFresh({ seatRef: SESSION, fresh: true, stop: true, reason: "persona gained skills" });

  // Control: first launch of release B installs all three; the fresh launch below must reach the same set.
  it("first launch installs every skill the persona selects", async () => {
    retarget("bbbbbbb");
    await launchRig();
    expect(onDisk()).toEqual(["alpha", "beta", "shared:rig-graph"]);
  });

  it("rig seat launch --fresh from the spec installs a skill the persona gained since the seat was created", async () => {
    await launchRig();
    expect(onDisk()).toEqual(["alpha"]);
    retarget("bbbbbbb");

    const result = await freshLaunch();

    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(onDisk()).toEqual(["alpha", "beta", "shared:rig-graph"]);
    expect(fs.readFileSync(path.join(skillsDir(), "beta", "SKILL.md"), "utf-8")).toContain("beta 2.0.0");
  });

  it("rig up --existing --fresh <seat>: a restore that re-reads the spec installs a skill the persona gained", async () => {
    const rigId = await launchRig();
    expect(onDisk()).toEqual(["alpha"]);
    const snapshotId = await down(rigId);
    retarget("bbbbbbb");

    const outcome = await restoreFrom(snapshotId, true);

    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    const node = outcome.ok ? outcome.result.nodes.find((n) => n.logicalId === "dev.impl") : undefined;
    expect(node?.status, JSON.stringify(node)).toBe("fresh-primed");
    expect(onDisk()).toEqual(["alpha", "beta", "shared:rig-graph"]);
  });

  // The other half of the rule: a skill the managed catalog owns stays out of the adapter's projection on the re-read and
  // reaches the seat through S04's reconciler, as before; only the skills the catalog does not own go through the plan.
  it("a catalog-owned skill stays with the reconciler on the re-read; the persona's own goes through the plan", async () => {
    await launchRig();
    retarget("ccccccc");

    const result = await freshLaunch();

    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(projectedSkills.at(-1)).toEqual(["alpha"]);
    expect(onDisk()).toEqual(["alpha", "work-skill"]);
  });

  it("a fresh launch from the spec repairs a persona skill folder the cwd lost", async () => {
    retarget("bbbbbbb");
    await launchRig();
    // Moved out of the cwd, not deleted: the test root removes it with the rest.
    fs.renameSync(path.join(skillsDir(), "shared:rig-graph"), path.join(root, "lost-rig-graph"));
    expect(onDisk()).toEqual(["alpha", "beta"]);

    const result = await freshLaunch();

    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(onDisk()).toEqual(["alpha", "beta", "shared:rig-graph"]);
  });
});
