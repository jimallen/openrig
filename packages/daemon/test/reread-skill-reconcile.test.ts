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
// OF-32 N6: a fresh seat that re-reads its spec (`rig seat launch --fresh`, `rig up --existing --fresh <seat>`) gets
// the re-read release's managed skills, as its first launch got the first release's. Before this, the re-read paths
// delivered the new release's role and startup files but never ran the S04 skill reconciler, so a release that added or
// changed a skill was delivered only in part, with no warning, and a seat whose cwd lost a skill folder was not repaired.
// A seat that replays its stored context (`--startup-from stored`, a seat not listed with --fresh, an exact resume)
// keeps the stored behaviour: no reconcile.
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
import { reconcileSkillLoadout, resolveSkillLoadout } from "../src/domain/skill/skill-catalog.js";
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

const RIG = `version: "0.2"
name: team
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
// The persona shape Jim's releases use: no topology skills of its own, its skills arrive through a selected plugin.
const AGENT = (version: string) => `name: impl
version: "${version}"
resources:
  plugins:
    - id: core
      source:
        kind: local
        path: plugins/core
profiles:
  default:
    uses:
      plugins: [core]
startup:
  files:
    - path: guidance/role.md
      delivery_hint: guidance_merge
      required: true
  actions: []
`;
const SKILL = (id: string, body: string) => `---\nname: ${id}\ndescription: Skill fixture\n---\n${body}\n`;

/** One release: rig.yaml, the agent with its role file, and its plugin's skills (id -> body). */
function writeRelease(dir: string, version: string, skills: Record<string, string>) {
  const agent = path.join(dir, "agents", "impl");
  fs.mkdirSync(path.join(agent, "guidance"), { recursive: true });
  fs.writeFileSync(path.join(dir, "rig.yaml"), RIG);
  fs.writeFileSync(path.join(agent, "agent.yaml"), AGENT(version));
  fs.writeFileSync(path.join(agent, "guidance", "role.md"), `# role ${version}\n`);
  const plugin = path.join(agent, "plugins", "core");
  fs.mkdirSync(path.join(plugin, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(path.join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "core", version }));
  for (const [id, body] of Object.entries(skills)) {
    fs.mkdirSync(path.join(plugin, "skills", id), { recursive: true });
    fs.writeFileSync(path.join(plugin, "skills", id, "SKILL.md"), SKILL(id, body));
  }
}

describe("OF-32 N6: a seat that re-reads its spec reconciles the re-read release's skills", () => {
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
  let killSession: ReturnType<typeof vi.fn<(name: string) => Promise<TmuxResult>>>;
  let adapter: RuntimeAdapter;
  let reconciler: ReturnType<typeof vi.fn<NonNullable<ConstructorParameters<typeof PodRigInstantiator>[0]["skillReconciler"]>>>;
  let inst: PodRigInstantiator;
  let service: SeatLifecycleService;
  let restore: RestoreOrchestrator;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "of32-n6-")));
    // A: alpha and gamma. B: alpha changed, beta added, gamma dropped.
    writeRelease(path.join(root, "releases", "aaaaaaa", "rigs", "team"), "1.0.0", { alpha: "alpha A", gamma: "gamma A" });
    writeRelease(path.join(root, "releases", "bbbbbbb", "rigs", "team"), "2.0.0", { alpha: "alpha B", beta: "beta B" });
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
      killSession: killSession = vi.fn((name: string): Promise<TmuxResult> => { alive.delete(name); panes.delete(name); return Promise.resolve({ ok: true }); }),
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
    adapter = {
      runtime: "claude-code",
      listInstalled: () => Promise.resolve([]),
      project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
      deliverStartup: (files) => Promise.resolve({ delivered: files.length, failed: [] }),
      launchHarness: () => Promise.resolve({ ok: true, resumeToken: "native-uuid", resumeType: "claude_session_id" }),
      checkReady: () => Promise.resolve({ ready: true }),
    };
    reconciler = vi.fn((input) => reconcileSkillLoadout({ ...input, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, fileOps: NODE_PROJECTION_FILE_OPS, clock: systemClock }));
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    const startupOrchestrator = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, sleep: () => Promise.resolve(undefined) });
    inst = podRigInstantiatorOverSqlite(withSeatEffortReads({ env: process.env, host: fixedHostEnvironment(),
      specSourceTrust: FIXTURE_SPEC_SOURCE_TRUST,
      db, inventory: inventoryOver(db), composedRigRepo, podRepo: new SqlitePodRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher, startupOrchestrator,
      fsOps: stubOf<ConstructorParameters<typeof PodRigInstantiator>[0]["fsOps"]>({ ...guardedAgentRefFsOps, readFile: (p: string) => fs.readFileSync(p, "utf-8"), exists: (p: string) => fs.existsSync(p) }),
      adapters: { "claude-code": adapter },
      tmuxAdapter: tmux,
      onboardingEnabledResolver: () => false,
      catalogPathJudgeIo: UNJUDGED_CATALOG_ROOT, skillsRootResolver: () => catalog,
      skillReconciler: reconciler,
      catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS,
    }));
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

  const SESSION = "dev-impl@team";
  const skillsDir = () => path.join(workdir, ".claude", "skills");
  /** The seat's projected skills as `id:body`, read from its cwd: what the next harness actually sees. */
  const onDisk = () => (fs.existsSync(skillsDir()) ? fs.readdirSync(skillsDir()) : [])
    .filter((id) => fs.existsSync(path.join(skillsDir(), id, "SKILL.md")))
    .map((id) => `${id}:${fs.readFileSync(path.join(skillsDir(), id, "SKILL.md"), "utf-8").trim().split("\n").slice(-1).join("")}`)
    .sort();
  const manifest = () => {
    const last = reconciler.mock.results.at(-1);
    if (last?.type !== "return") throw new Error("reconciler did not return");
    const value = last.value as { manifestPath: string };
    return JSON.parse(fs.readFileSync(value.manifestPath, "utf-8")) as {
      topologySelections: Record<string, string[]>; projectSelection: string[]; skills: { id: string }[];
    };
  };
  const retarget = (sha: string) => { fs.unlinkSync(current); fs.symlinkSync(path.join(root, "releases", sha), current); };

  async function launchRig() {
    const realSpec = fs.realpathSync(linkSpec);
    const outcome = await inst.instantiate(fs.readFileSync(realSpec, "utf-8"), path.dirname(realSpec), { cwdOverride: workdir, specSourcePath: linkSpec });
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    if (!outcome.ok) throw new Error("launch failed");
    const node = must(must(rigRepo.getRig(outcome.result.rigId)).nodes[0]);
    // First launch projected release A's plugin skills; every row starts from here.
    expect(onDisk()).toEqual(["alpha:alpha A", "gamma:gamma A"]);
    expect(reconciler).toHaveBeenCalledTimes(1);
    return { rigId: outcome.result.rigId, nodeId: node.id };
  }
  const down = async (rigId: string) => {
    const result = await new RigTeardownOrchestrator({ platform: process.platform, sessionRecords: new SqliteSessionRecords(db), storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles, rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo), tmuxAdapter: tmux, snapshotCapture, eventBus: new EventBus(new SqliteRigEventLog(db)) }).teardown(mintRigId(rigId));
    expect(result.snapshotId, JSON.stringify(result)).toBeTruthy();
    return must(result.snapshotId);
  };
  const restoreFrom = (snapshotId: string, fresh: boolean) => restore.restore(snapshotId, {
    adapters: { "claude-code": adapter },
    fsOps: stubOf<NonNullable<NonNullable<Parameters<RestoreOrchestrator["restore"]>[1]>["fsOps"]>>({ exists: (p: string) => fs.existsSync(p) }),
    ...(fresh ? { freshLogicalIds: [mintLogicalId("dev.impl")] } : {}),
  });
  const freshLaunch = (startupFrom?: "stored") => service.launchFresh({ seatRef: SESSION, fresh: true, stop: true, reason: "release b", ...(startupFrom ? { startupFrom } : {}) });

  // Rows 1 and 2: a release that adds a skill (beta) and changes one (alpha). gamma, which release B no longer selects,
  // is removed: the reconciler removes an unmodified owned skill nothing selects any more, as it does on first launch.
  it("rig seat launch --fresh: a release that adds and changes a skill delivers both", async () => {
    await launchRig();
    retarget("bbbbbbb");

    const result = await freshLaunch();

    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(onDisk()).toEqual(["alpha:alpha B", "beta:beta B"]);
    // One owner, the seat's canonical session, as at first launch: no second owner left holding release A's selection.
    expect(Object.keys(manifest().topologySelections)).toEqual([SESSION]);
    expect(manifest().topologySelections[SESSION]).toEqual(["alpha", "beta"]);
  });

  it("rig up --existing --fresh <seat>: a release that adds and changes a skill delivers both", async () => {
    const seat = await launchRig();
    const snapshotId = await down(seat.rigId);
    retarget("bbbbbbb");

    const outcome = await restoreFrom(snapshotId, true);

    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    const node = outcome.ok ? outcome.result.nodes.find((n) => n.logicalId === "dev.impl") : undefined;
    expect(node?.status, JSON.stringify(node)).toBe("fresh-primed");
    expect(onDisk()).toEqual(["alpha:alpha B", "beta:beta B"]);
  });

  // Row 3: the cwd lost a skill folder; the same release re-read puts it back.
  it("a re-read repairs a skill folder its cwd lost", async () => {
    await launchRig();
    fs.rmSync(path.join(skillsDir(), "alpha"), { recursive: true });
    expect(onDisk()).toEqual(["gamma:gamma A"]);

    const result = await freshLaunch();

    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(onDisk()).toEqual(["alpha:alpha A", "gamma:gamma A"]);
  });

  // Row 4: a seat that replays its stored context keeps the stored behaviour: no reconcile, a lost folder stays lost and
  // the new release's skills do not arrive. Covers `--startup-from stored` and a restore seat not listed with --fresh.
  it("--startup-from stored does not reconcile", async () => {
    await launchRig();
    fs.rmSync(path.join(skillsDir(), "alpha"), { recursive: true });
    retarget("bbbbbbb");

    const result = await freshLaunch("stored");

    expect(result.ok, JSON.stringify(result)).toBe(true);
    // workspaces-o9o.30: the only call after first launch is the skill-drift check's dry run (apply: false), which
    // writes nothing; nothing is applied.
    expect(reconciler.mock.calls.slice(1).map(([input]) => input.apply)).toEqual([false]);
    expect(onDisk()).toEqual(["gamma:gamma A"]);
  });

  it.each([["relaunch_fresh"], ["checkpoint_only"]])("a restore seat not listed with --fresh (policy %s) is unchanged", async (policy) => {
    const seat = await launchRig();
    db.prepare("UPDATE sessions SET restore_policy = ? WHERE node_id = ?").run(policy, seat.nodeId);
    const snapshotId = await down(seat.rigId);
    fs.rmSync(path.join(skillsDir(), "alpha"), { recursive: true });
    retarget("bbbbbbb");

    const outcome = await restoreFrom(snapshotId, false);

    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    const node = outcome.ok ? outcome.result.nodes.find((n) => n.logicalId === "dev.impl") : undefined;
    expect(node?.status, JSON.stringify(node)).toBe("fresh-primed");
    expect(node?.startupSource).toEqual({ kind: "stored", reason: "not_fresh_listed" });
    expect(reconciler).toHaveBeenCalledTimes(1);
    expect(onDisk()).toEqual(["gamma:gamma A"]);
  });

  // Row 5: a skill a work-install added stays. The seat's loadout declares no project selection (its cwd has no
  // project.yaml), so the reconciler keeps the installed one, exactly as on first launch.
  it("a re-read keeps a skill a work-install added", async () => {
    await launchRig();
    const workLoadout = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: catalog, systemSkills: [], projectRoot: workdir, projectSkills: ["work-skill"] });
    expect(workLoadout.ok).toBe(true);
    if (!workLoadout.ok) return;
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: workLoadout.loadout, runtime: "claude-code", cwd: workdir, apply: true, clock: systemClock }).ok).toBe(true);
    expect(onDisk()).toEqual(["alpha:alpha A", "gamma:gamma A", "work-skill:work"]);
    retarget("bbbbbbb");

    const result = await freshLaunch();

    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(onDisk()).toEqual(["alpha:alpha B", "beta:beta B", "work-skill:work"]);
    expect(manifest().projectSelection).toEqual(["work-skill"]);
  });

  // Row 6: a skill the reconciler refuses to touch (an operator edit to a managed copy it owns) refuses the re-read
  // before the live occupant is stopped, as every other re-read failure does; `--startup-from stored` is the named
  // escape. (A plugin skill's edited copy is kept with a warning instead, so the edit here is to the work-installed one.)
  it("an operator-edited skill refuses the re-read before the live occupant is stopped", async () => {
    await launchRig();
    const workLoadout = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: catalog, systemSkills: [], projectRoot: workdir, projectSkills: ["work-skill"] });
    if (!workLoadout.ok) throw new Error("work loadout");
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: workLoadout.loadout, runtime: "claude-code", cwd: workdir, apply: true, clock: systemClock }).ok).toBe(true);
    fs.writeFileSync(path.join(skillsDir(), "work-skill", "SKILL.md"), SKILL("work-skill", "operator edit"));
    retarget("bbbbbbb");
    const killed = killSession.mock.calls.length;

    const result = await freshLaunch();

    expect(result.ok).toBe(false);
    expect(!result.ok && result.code).toBe("startup_source_unavailable");
    expect(!result.ok && result.message).toContain("work-skill");
    expect(!result.ok && "guidance" in result && result.guidance).toContain("--startup-from stored");
    expect(killSession.mock.calls.length).toBe(killed);
    expect(alive.has(SESSION)).toBe(true);
    // Nothing moved: release A's skills and the operator's edit are as they were.
    expect(onDisk()).toEqual(["alpha:alpha A", "gamma:gamma A", "work-skill:operator edit"]);
  });

  // OF-38: the same skill conflict, reached from the TUI's explicit-fresh action (which cannot pass --startup-from).
  it("OF-38: an operator-edited skill, from a surface that cannot pass --startup-from, names the CLI command", async () => {
    await launchRig();
    const workLoadout = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: catalog, systemSkills: [], projectRoot: workdir, projectSkills: ["work-skill"] });
    if (!workLoadout.ok) throw new Error("work loadout");
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: workLoadout.loadout, runtime: "claude-code", cwd: workdir, apply: true, clock: systemClock }).ok).toBe(true);
    fs.writeFileSync(path.join(skillsDir(), "work-skill", "SKILL.md"), SKILL("work-skill", "operator edit"));
    retarget("bbbbbbb");

    const result = await service.launchFresh({ seatRef: SESSION, fresh: true, stop: false, reason: "tui", storedEscape: "command" });

    expect(!result.ok && result.code).toBe("startup_source_unavailable");
    expect(!result.ok && result.message).toContain("work-skill");
    const guidance = !result.ok && "guidance" in result ? result.guidance : undefined;
    expect(guidance).toContain(`rig seat launch 'dev.impl@team' --fresh --startup-from stored --reason "<why>"`);
    expect(guidance).not.toContain("run again with");
  });

  // Review R2: skills are applied only once the launch has cleared every refusal. A live occupant without --stop is
  // refused, and that refusal leaves the seat's skills exactly as they were.
  it("a seat launch refused for its live occupant leaves the skills unchanged", async () => {
    await launchRig();
    retarget("bbbbbbb");

    const result = await service.launchFresh({ seatRef: SESSION, fresh: true, stop: false, reason: "release b" });

    expect(result.ok).toBe(false);
    expect(!result.ok && result.code).toBe("session_live");
    expect(alive.has(SESSION)).toBe(true);
    expect(onDisk()).toEqual(["alpha:alpha A", "gamma:gamma A"]);
  });

  // Review R1: a re-read seat that restore refuses for its startup files gets no skills either. Release B declares a
  // required restore-only file that is missing: the re-read passes (it checks what a fresh start delivers), and restore's
  // own startup-file check refuses the seat.
  it("a re-read seat restore refuses for a missing startup file leaves the skills unchanged", async () => {
    const seat = await launchRig();
    const snapshotId = await down(seat.rigId);
    const agentB = path.join(root, "releases", "bbbbbbb", "rigs", "team", "agents", "impl", "agent.yaml");
    fs.writeFileSync(agentB, fs.readFileSync(agentB, "utf-8").replace("  actions: []", "    - path: guidance/restore-only.md\n      delivery_hint: guidance_merge\n      required: true\n      applies_on: [restore]\n  actions: []"));
    retarget("bbbbbbb");

    const outcome = await restoreFrom(snapshotId, true);

    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    const node = outcome.ok ? outcome.result.nodes.find((n) => n.logicalId === "dev.impl") : undefined;
    expect(node?.status, JSON.stringify(node)).toBe("failed");
    expect(node?.error).toContain("guidance/restore-only.md");
    expect(onDisk()).toEqual(["alpha:alpha A", "gamma:gamma A"]);
  });

  // Review nit N-a: the folder changes between the pre-stop check and the apply (an operator edits a managed skill).
  // The launch has already stopped the old occupant, so the refusal says so and names the stored escape.
  it.each([["a unique name", false], ["a name another rig shares (OF-150: by id)", true]] as const)("an apply that fails after the stop says the seat is down and names the stored escape: %s", async (_label, shared) => {
    const { rigId } = await launchRig();
    if (shared) rigRepo.createRig("team");
    const workLoadout = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: catalog, systemSkills: [], projectRoot: workdir, projectSkills: ["work-skill"] });
    if (!workLoadout.ok) throw new Error("work loadout");
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: workLoadout.loadout, runtime: "claude-code", cwd: workdir, apply: true, clock: systemClock }).ok).toBe(true);
    retarget("bbbbbbb");
    let edited = false;
    reconciler.mockImplementation((input) => {
      const result = reconcileSkillLoadout({ ...input, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, fileOps: NODE_PROJECTION_FILE_OPS, clock: systemClock });
      if (!input.apply && !edited) {
        edited = true;
        fs.writeFileSync(path.join(skillsDir(), "work-skill", "SKILL.md"), SKILL("work-skill", "operator edit"));
      }
      return result;
    });

    const result = await freshLaunch();

    expect(result.ok).toBe(false);
    expect(!result.ok && result.code).toBe("launch_failed");
    expect(alive.has(SESSION)).toBe(false);
    expect(!result.ok && result.message).toContain("work-skill");
    expect(!result.ok && result.message).toContain("No session was started.");
    expect(!result.ok && result.message).toContain("This launch had already stopped the seat's previous session, so the seat is not running now.");
    expect(!result.ok && "guidance" in result && result.guidance).toContain(`rig seat launch 'dev.impl@${shared ? rigId : "team"}' --fresh --startup-from stored --reason "<why>"`);
    expect(onDisk()).toEqual(["alpha:alpha A", "gamma:gamma A", "work-skill:operator edit"]);
  });

  // --plan is a snapshot: it checks the skills but writes nothing.
  it("rig seat launch --fresh --plan checks the skills without writing them", async () => {
    await launchRig();
    fs.rmSync(path.join(skillsDir(), "alpha"), { recursive: true });
    retarget("bbbbbbb");

    const plan = await service.planFresh({ seatRef: SESSION, fresh: true, stop: true });

    expect(plan.ok, JSON.stringify(plan)).toBe(true);
    expect(onDisk()).toEqual(["gamma:gamma A"]);
    expect(reconciler.mock.calls.slice(1).map(([input]) => input.apply)).toEqual([false]);
  });
});
