import { systemClock } from "../src/adapters/system-clock.js";
import { fixtureOptionalText } from "./helpers/fixture-optional-text.js";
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
// OF-32 N6 (integ N2): a seat listed with --fresh re-reads its spec and reconciles the re-read release's managed
// skills; restore refuses it when the reconciler finds an operator-edited skill it must not overwrite. Production
// consequence: `rig restore-check` or `rig up --existing --fresh <seat> --plan` says nothing is wrong, the operator runs
// the restore, and the seat is refused ("Fresh start refused: ... skill ..."), with nothing started. The check and the
// plan must say that refusal first, in restore's words, and must write nothing to the seat's skills to find it.
//
// Deployed entrypoint: startup.ts constructs RestoreOrchestrator (seatStartupSource: podInstantiator, whose reader
// does the skill reconcile in a read-only pass first) and server.ts mounts routes/restore-check.ts and routes/up.ts.
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { stubOf } from "./helpers/tmux-stub.js";
import type { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import type { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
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
import { createRestoreCheckService } from "../src/routes/restore-check.js";
import { buildRestorePlanPreview, previewSessionRows, predictedPlanRefusals } from "../src/domain/restore-plan-preview.js";
import { readFreshOccupantRelations } from "../src/domain/fresh-occupant-relation.js";
import { guardedAgentRefFsOps, nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { UNJUDGED_CATALOG_ROOT } from "./helpers/catalog-root-trust.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { NODE_CATALOG_TREE_READS, NODE_PROJECTION_FILE_OPS } from "../src/adapters/skill-catalog-tree-reads.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { must } from "./helpers/must.js";
import { usableSnapshot } from "./helpers/usable-snapshot.js";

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

describe("OF-32 N6: restore-check and the plan predict the skill-conflict refusal restore gives", () => {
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
  type SkillReconcilerFn = NonNullable<ConstructorParameters<typeof PodRigInstantiator>[0]["skillReconciler"]>;
  let reconciler: ReturnType<typeof vi.fn<SkillReconcilerFn>>;
  let inst: PodRigInstantiator;
  let restore: RestoreOrchestrator;
  // OF-103: the roots a recorded spec source must lie under; the fixture folder by default.
  let trustedRoots: string[] = [];

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "of32-n6-")));
    trustedRoots = [root];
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
    adapter = {
      runtime: "claude-code",
      listInstalled: () => Promise.resolve([]),
      project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
      deliverStartup: (files) => Promise.resolve({ delivered: files.length, failed: [] }),
      launchHarness: () => Promise.resolve({ ok: true, resumeToken: "native-uuid", resumeType: "claude_session_id" }),
      checkReady: () => Promise.resolve({ ready: true }),
    };
    reconciler = vi.fn<SkillReconcilerFn>((input) => reconcileSkillLoadout({ ...input, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, fileOps: NODE_PROJECTION_FILE_OPS, clock: systemClock }));
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    const startupOrchestrator = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, sleep: () => Promise.resolve(undefined) });
    inst = podRigInstantiatorOverSqlite(withSeatEffortReads(stubOf<Parameters<typeof podRigInstantiatorOverSqlite>[0]>({ env: process.env, host: fixedHostEnvironment(),
      specSourceTrust: { ...FIXTURE_SPEC_SOURCE_TRUST, roots: () => trustedRoots },
      db, inventory: inventoryOver(db), composedRigRepo, podRepo: new SqlitePodRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher, startupOrchestrator,
      fsOps: stubOf<NonNullable<ConstructorParameters<typeof PodRigInstantiator>[0]["fsOps"]>>({ ...guardedAgentRefFsOps, readFile: (p: string) => fs.readFileSync(p, "utf-8"), exists: (p: string) => fs.existsSync(p) }),
      adapters: { "claude-code": adapter },
      tmuxAdapter: tmux,
      onboardingEnabledResolver: () => false,
      catalogPathJudgeIo: UNJUDGED_CATALOG_ROOT, skillsRootResolver: () => catalog,
      skillReconciler: reconciler,
      catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS,
    })));
    new SeatLifecycleService(testLifecycleDeps({ ...seatPersistence(db), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), host: fixedHostEnvironment(),
      inventory: inventoryOver(db), rigRepo, sessionRegistry, sessionRecords: new SqliteSessionRecords(db), eventBus, tmuxAdapter: tmux, nodeLauncher, startupOrchestrator,
      runtimeAdapters: { "claude-code": adapter },
      listProcesses: () => Promise.resolve([]),
      seatStartupSource: inst,
    }));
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

  const skillsDir = () => path.join(workdir, ".claude", "skills");
  /** The seat's projected skills as `id:body`, read from its cwd: what the next harness actually sees. */
  const onDisk = () => (fs.existsSync(skillsDir()) ? fs.readdirSync(skillsDir()) : [])
    .filter((id) => fs.existsSync(path.join(skillsDir(), id, "SKILL.md")))
    .map((id) => `${id}:${fs.readFileSync(path.join(skillsDir(), id, "SKILL.md"), "utf-8").trim().split("\n").slice(-1).join("")}`)
    .sort();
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
    fsOps: { exists: (p: string) => fs.existsSync(p) },
    ...(fresh ? { freshLogicalIds: [mintLogicalId("dev.impl")] } : {}),
  });

  // Rows 1 and 2: a release that adds a skill (beta) and changes one (alpha). gamma, which release B no longer selects,
  // is removed: the reconciler removes an unmodified owned skill nothing selects any more, as it does on first launch.
  async function conflicted(edit = true) {
    const seat = await launchRig();
    const workLoadout = resolveSkillLoadout({ catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, pathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogRoot: catalog, systemSkills: [], projectRoot: workdir, projectSkills: ["work-skill"] });
    if (!workLoadout.ok) throw new Error("work loadout");
    expect(reconcileSkillLoadout({ fileOps: NODE_PROJECTION_FILE_OPS, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, loadout: workLoadout.loadout, runtime: "claude-code", cwd: workdir, apply: true, clock: systemClock }).ok).toBe(true);
    if (edit) fs.writeFileSync(path.join(skillsDir(), "work-skill", "SKILL.md"), SKILL("work-skill", "operator edit"));
    const snapshotId = await down(seat.rigId);
    retarget("bbbbbbb");
    return { seat, snapshotId };
  }
  const checkOf = (listed: string[]) => createRestoreCheckService(rigRepo, new SqliteSessionRecords(db), inventoryOver(db), new SqliteSnapshotRepository(db), new SqliteRigEventLog(db), tmux, { ...testSeatStartupPorts(db), runtimeAdapters: { "claude-code": adapter }, specReader: inst })
    .checkWithLiveness({ rig: "team", noQueue: true, noHooks: true, ...(listed.length ? { freshLogicalIds: listed.map((id) => mintLogicalId(id)) } : {}) });

  /** The refusal restore reports for the seat: the text between "Fresh start refused: " and "No session was started." */
  const refusalOf = (error: string | undefined) => /^Fresh start refused: (.*) No session was started\.$/s.exec(error ?? "")?.[1];
  const planDeps = () => ({ ...testSeatStartupPorts(db), rigRepo, specReader: inst, runtimeAdapters: { "claude-code": adapter }, exists: (p: string) => fs.existsSync(p) });

  it("restore-check names the skill-conflict refusal restore gives a listed seat, and writes nothing", async () => {
    const { snapshotId } = await conflicted();
    const before = onDisk();
    const callsBefore = reconciler.mock.calls.length;

    const result = await checkOf(["dev.impl"]);
    const pre = must(result.checks.find((c) => c.check.endsWith("restore-preconditions")));

    // Read-only: whatever the check asked the reconciler, it asked to apply nothing, and the seat's skills are as they were.
    expect(reconciler.mock.calls.slice(callsBefore).map(([input]) => input.apply)).not.toContain(true);
    expect(onDisk()).toEqual(before);
    const outcome = await restoreFrom(snapshotId, true);
    const node = outcome.ok ? outcome.result.nodes.find((n) => n.logicalId === "dev.impl") : undefined;
    expect(node?.status, "the table's own expectation of restore").toBe("failed");
    const refusal = refusalOf(node?.error);
    expect(refusal, `restore's error: ${fixtureOptionalText(node?.error)}`).toContain("work-skill");
    expect(pre.status, pre.evidence).toBe("red");
    expect(pre.evidence).toContain(must(refusal));
    expect(onDisk()).toEqual(before);
  });

  it("the plan names the same skill-conflict refusal on the listed seat", async () => {
    const { seat, snapshotId } = await conflicted();
    const rig = must(rigRepo.getRig(seat.rigId));
    const snapshot = usableSnapshot(new SqliteSnapshotRepository(db).getSnapshot(snapshotId));
    const before = onDisk();

    const refusals = await predictedPlanRefusals(planDeps(), rig, snapshot, [mintLogicalId("dev.impl")], "spec");
    const plan = buildRestorePlanPreview(rig, snapshot, previewSessionRows(new SqliteSessionRecords(db), rig, snapshot), [mintLogicalId("dev.impl")], Date.now(), readFreshOccupantRelations(new SqliteSessionRecords(db), new SqliteRigEventLog(db), rig.rig.id), refusals);
    expect(onDisk()).toEqual(before);

    const outcome = await restoreFrom(snapshotId, true);
    const node = outcome.ok ? outcome.result.nodes.find((n) => n.logicalId === "dev.impl") : undefined;
    expect(node?.status).toBe("failed");
    expect(must(plan.nodes.find((n) => n.logicalId === "dev.impl")).wouldRefuse).toBe(refusalOf(node?.error));
  });

  it("without --fresh the same rig is not red and the plan names no refusal: restore would not re-read", async () => {
    const { seat, snapshotId } = await conflicted();
    const rig = must(rigRepo.getRig(seat.rigId));
    const snapshot = usableSnapshot(new SqliteSnapshotRepository(db).getSnapshot(snapshotId));

    const pre = must((await checkOf([])).checks.find((c) => c.check.endsWith("restore-preconditions")));
    const refusals = await predictedPlanRefusals(planDeps(), rig, snapshot, [], "spec");
    const outcome = await restoreFrom(snapshotId, false);
    const node = outcome.ok ? outcome.result.nodes.find((n) => n.logicalId === "dev.impl") : undefined;

    expect(node?.status).not.toBe("failed");
    expect(pre.status, pre.evidence).not.toBe("red");
    expect(refusals.size).toBe(0);
  });

  // OF-103: the re-read judges the recorded source again, so a source that fails the judgement is refused by restore for a
  // listed seat, and restore-check and the plan say so through the same decision (production: startup.ts wires the one
  // PodRigInstantiator into restore, restore-check and the plan as their specReader).
  it("OF-103: a recorded source outside every trusted root is refused by restore for a listed seat, and the check and the plan name the same refusal", async () => {
    const seat = await launchRig();
    const snapshotId = await down(seat.rigId);
    trustedRoots = [];
    const rig = must(rigRepo.getRig(seat.rigId));
    const snapshot = usableSnapshot(new SqliteSnapshotRepository(db).getSnapshot(snapshotId));

    const pre = must((await checkOf(["dev.impl"])).checks.find((c) => c.check.endsWith("restore-preconditions")));
    const refusals = await predictedPlanRefusals(planDeps(), rig, snapshot, [mintLogicalId("dev.impl")], "spec");
    const plan = buildRestorePlanPreview(rig, snapshot, previewSessionRows(new SqliteSessionRecords(db), rig, snapshot), [mintLogicalId("dev.impl")], Date.now(), readFreshOccupantRelations(new SqliteSessionRecords(db), new SqliteRigEventLog(db), rig.rig.id), refusals);
    const outcome = await restoreFrom(snapshotId, true);
    const node = outcome.ok ? outcome.result.nodes.find((n) => n.logicalId === "dev.impl") : undefined;

    expect(node?.status, JSON.stringify(node)).toBe("failed");
    const refusal = refusalOf(node?.error);
    expect(refusal, `restore's error: ${fixtureOptionalText(node?.error)}`).toContain("not trusted for a fresh launch");
    expect(pre.status, pre.evidence).toBe("red");
    expect(pre.evidence).toContain(must(refusal));
    expect(must(plan.nodes.find((n) => n.logicalId === "dev.impl")).wouldRefuse).toBe(refusal);
  });

  it("control: no operator edit, so --fresh is neither refused by restore nor red in the check", async () => {
    const { snapshotId } = await conflicted(false);

    const pre = must((await checkOf(["dev.impl"])).checks.find((c) => c.check.endsWith("restore-preconditions")));
    const outcome = await restoreFrom(snapshotId, true);
    const node = outcome.ok ? outcome.result.nodes.find((n) => n.logicalId === "dev.impl") : undefined;

    expect(node?.status).not.toBe("failed");
    expect(pre.status, pre.evidence).not.toBe("red");
  });
});
