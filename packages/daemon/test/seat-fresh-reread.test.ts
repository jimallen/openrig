import { systemClock } from "../src/adapters/system-clock.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { composeNodeLauncher, composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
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
import { admitAnyTask } from "./helpers/admit-any-task.js";
import { testLifecycleDeps } from "./helpers/seat-persistence.js";
import { seatPersistence } from "./helpers/seat-persistence.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { SqliteSeatStartupRecords } from "../src/adapters/sqlite-seat-startup-records.js";
// OF-32 stage 2: `rig seat launch --fresh` re-reads the rig's spec as it is now. The live failure: a rig launched
// from a spec library link (library -> current -> release <sha>) kept delivering the first release's role and
// culture to every fresh seat, because fresh launch replayed the absolute paths stored at first launch.
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { specSourceTrustOf } from "../src/domain/recorded-spec-source-judge.js";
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
import { PodRigInstantiator, podRigInstantiatorOverSqlite } from "./helpers/pod-instantiator.js";
import { FIXTURE_SPEC_SOURCE_TRUST, PERMISSIVE_JUDGE_IO } from "./helpers/spec-source-trust.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import type { RuntimeAdapter, ResolvedStartupFile, HarnessLaunchResult } from "../src/domain/runtime-adapter.js";
import type { ProjectionPlan } from "../src/domain/projection-planner.js";
import { stubOf } from "./helpers/tmux-stub.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { reanchorShippedSpecPath } from "../src/domain/builtin-startup-files.js";
import { guardedAgentRefFsOps, nodeGuardedReadOps, nodeSpecSourceFiles } from "../src/adapters/node-guarded-file-reader.js";
import { reconcileSkillLoadout } from "../src/domain/skill/skill-catalog.js";
import { SPEC_FILE_MAX_BYTES } from "../src/domain/culture-file-guard.js";
import type { PathJudgeIo } from "../src/domain/provider/codex/codex-mcp-servers.js";
import { fifoWithWriter, judgeSeesRegularFile } from "./helpers/spec-fifo-swap.js";
import type { ChildProcess } from "node:child_process";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { NODE_CATALOG_TREE_READS, NODE_PROJECTION_FILE_OPS } from "../src/adapters/skill-catalog-tree-reads.js";
import { fixedHostEnvironment, testSharedDocsRigsRoot } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { contextRuntimeMismatch, readStoredStartupContext, type StoredStartupRead } from "../src/domain/seat-startup-source.js";
import type { NodeId } from "../src/domain/node-id.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { must } from "./helpers/must.js";

const RIG = (name = "team", agentRef = "local:agents/impl", extra = "") => `version: "0.2"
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
        cwd: .${extra}
    edges: []
edges: []
`;
const AGENT = (version: string) => `name: impl
version: "${version}"
resources:
  skills:
    - id: team-skill
      path: skills/team-skill
profiles:
  default:
    uses:
      skills: [team-skill]
startup:
  files:
    - path: guidance/role.md
      delivery_hint: guidance_merge
      required: true
  actions: []
`;

/** One release folder: rig.yaml, CULTURE.md and the agent with its role file. */
function writeRelease(dir: string, version: string, rigYaml = RIG()) {
  fs.mkdirSync(path.join(dir, "agents", "impl", "guidance"), { recursive: true });
  fs.writeFileSync(path.join(dir, "rig.yaml"), rigYaml);
  fs.writeFileSync(path.join(dir, "CULTURE.md"), `# culture ${version}\n`);
  fs.writeFileSync(path.join(dir, "agents", "impl", "agent.yaml"), AGENT(version));
  fs.writeFileSync(path.join(dir, "agents", "impl", "guidance", "role.md"), `# role ${version}\n`);
  fs.mkdirSync(path.join(dir, "agents", "impl", "skills", "team-skill"), { recursive: true });
  fs.writeFileSync(path.join(dir, "agents", "impl", "skills", "team-skill", "SKILL.md"), `---\nname: team-skill\ndescription: fixture ${version}\n---\n`);
}

describe("OF-32 fresh launch re-reads the rig's spec source", () => {
  let root: string;
  let releaseA: string;
  let releaseB: string;
  let current: string;
  let linkSpec: string;
  let workdir: string;
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let alive: Set<string>;
  let tmux: TmuxAdapter;
  let killSessionSpy: ReturnType<typeof vi.fn<(name: string) => Promise<TmuxResult>>>;
  let adapter: RuntimeAdapter;
  let delivered: ResolvedStartupFile[][];
  let projected: ProjectionPlan[];
  let inst: PodRigInstantiator;
  // The instantiator's agent-ref file system, kept so a row can wrap one of its reads (verify-qa F002).
  let agentFs: { realpath: (p: string) => string; agentsReleaseRoot?: string };
  let service: SeatLifecycleService;
  /** The port rig add's cutover note reads the saved startup context through (verify-qa N2); a row may replace it. */
  let storedRead: (nodeId: NodeId, cwd: string) => StoredStartupRead;
  let reconciler: ReturnType<typeof vi.fn<NonNullable<ConstructorParameters<typeof PodRigInstantiator>[0]["skillReconciler"]>>>;
  // OF-103: the roots a recorded spec source must lie under; the fixture folder by default, narrowed by the rows that pin the re-judge.
  let trustedRoots: string[];
  // workspaces-ah4: the io the instantiator's judge uses; a row replaces it to stand in a file swapped after the judge's check.
  let judgeIo: PathJudgeIo;
  let fifoWriter: ChildProcess | null;

  beforeEach(() => {
    judgeIo = PERMISSIVE_JUDGE_IO;
    fifoWriter = null;
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "of32-fresh-")));
    trustedRoots = [root];
    releaseA = path.join(root, "releases", "aaaaaaa", "rigs", "team");
    releaseB = path.join(root, "releases", "bbbbbbb", "rigs", "team");
    writeRelease(releaseA, "1.0.0");
    writeRelease(releaseB, "2.0.0");
    // ~/.agents-release/current -> <sha>; the library links through current, as on Jim's machine.
    current = path.join(root, "releases", "current");
    fs.symlinkSync(path.join(root, "releases", "aaaaaaa"), current);
    fs.mkdirSync(path.join(root, "library"));
    fs.symlinkSync(path.join(current, "rigs", "team"), path.join(root, "library", "team"));
    linkSpec = path.join(root, "library", "team", "rig.yaml");
    workdir = path.join(root, "work");
    fs.mkdirSync(workdir);

    db = createFullTestDb();
    const composedRigRepo = composeRigRepository(db);
    rigRepo = composedRigRepo.repository;
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    alive = new Set();
    const panes: Map<string, string> = new Map();
    killSessionSpy = vi.fn((name: string): Promise<TmuxResult> => { alive.delete(name); panes.delete(name); return Promise.resolve({ ok: true }); });
    tmux = stubOf<TmuxAdapter>({
      createSession: vi.fn((name: string) => Promise.resolve().then(() => {
        if (alive.has(name)) return { ok: false as const, code: "duplicate_session", message: "duplicate" };
        alive.add(name);
        panes.set(name, "%fresh");
        return { ok: true as const };
      })),
      killSession: killSessionSpy,
      probeSession: vi.fn((name: string) => Promise.resolve().then(() => alive.has(name) ? { state: "present" as const } : { state: "absent" as const })),
      hasSession: vi.fn((name: string) => Promise.resolve().then(() => alive.has(name))),
      startServer: vi.fn((): Promise<TmuxResult> => Promise.resolve({ ok: true })),
      listSessions: vi.fn(() => Promise.resolve().then(() => [...alive].map((name) => ({ name, windows: 1, created: "", attached: false })))),
      listWindows: vi.fn(() => Promise.resolve([])),
      listPanes: vi.fn((name: string) => {
        const pane = alive.has(name) ? panes.get(name) : undefined;
        return Promise.resolve(pane ? [{ id: pane, index: 0, cwd: workdir, width: 80, height: 24, active: true }] : []);
      }),
      getPanePid: vi.fn(() => Promise.resolve(4242)),
      getPaneCommand: vi.fn(() => Promise.resolve("claude")),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
      get submitInput() { return submitAlias(this); },
      sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
      setSessionOption: vi.fn(() => Promise.resolve({ ok: true as const })),
    });
    delivered = [];
    projected = [];
    reconciler = vi.fn((input) => reconcileSkillLoadout({ ...input, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS, fileOps: NODE_PROJECTION_FILE_OPS, clock: systemClock }));
    adapter = {
      runtime: "claude-code",
      listInstalled: () => Promise.resolve([]),
      project: (plan) => { projected.push(plan); return Promise.resolve({ projected: [], skipped: [], failed: [] }); },
      deliverStartup: (files) => { delivered.push(files); return Promise.resolve({ delivered: files.length, failed: [] }); },
      launchHarness: () => Promise.resolve({ ok: true, resumeToken: "native-uuid", resumeType: "claude_session_id" }),
      checkReady: () => Promise.resolve({ ready: true }),
    };
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    const startupOrchestrator = composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, sleep: () => Promise.resolve(undefined) });
    const agentFsOps = { ...guardedAgentRefFsOps, readFile: (p: string) => fs.readFileSync(p, "utf-8"), exists: (p: string) => fs.existsSync(p) };
    agentFs = agentFsOps;
    storedRead = (nodeId, cwd) => readStoredStartupContext(new SqliteSeatStartupRecords(db), nodeId, cwd);
    inst = podRigInstantiatorOverSqlite(withSeatEffortReads(stubOf<Parameters<typeof podRigInstantiatorOverSqlite>[0]>({ env: process.env, host: fixedHostEnvironment(),
      specSourceTrust: { ...FIXTURE_SPEC_SOURCE_TRUST, roots: () => trustedRoots, exactDepthRoot: () => path.join(root, "shared-docs", "rigs"), get io() { return judgeIo; } },
      db, inventory: inventoryOver(db), composedRigRepo, podRepo: new SqlitePodRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher, startupOrchestrator,
      // The production agent-ref guard (OF-16): realpath confinement and the guarded agent.yaml read.
      fsOps: stubOf<NonNullable<ConstructorParameters<typeof PodRigInstantiator>[0]["fsOps"]>>(agentFsOps),
      storedStartupContext: (nodeId: NodeId, cwd: string) => storedRead(nodeId, cwd),
      adapters: { "claude-code": adapter },
      tmuxAdapter: tmux,
      onboardingEnabledResolver: () => false,
      // The production S04 reconciler, against an explicitly empty catalog.
      skillsRootResolver: () => path.join(root, "no-catalog"),
      skillReconciler: reconciler,
      catalogPathJudgeIo: NODE_PATH_JUDGE_IO, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS,
    })));
    service = new SeatLifecycleService(testLifecycleDeps(stubOf<Parameters<typeof testLifecycleDeps>[0]>({ ...seatPersistence(db), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), host: fixedHostEnvironment(),
      inventory: inventoryOver(db), rigRepo, sessionRecords: new SqliteSessionRecords(db), eventBus, tmuxAdapter: tmux, nodeLauncher, startupOrchestrator,
      runtimeAdapters: { "claude-code": adapter },
      listProcesses: () => Promise.resolve([]),
      seatStartupSource: inst,
      // `rig seat apply-spec` reads the recorded source through the same trust rule, with the same fixture roots.
      mcpTrust: { exactDepthRoot: testSharedDocsRigsRoot, io: PERMISSIVE_JUDGE_IO, specRoots: () => trustedRoots },
    })));
  });

  afterEach(() => {
    if (fifoWriter?.exitCode === null && fifoWriter.signalCode === null) fifoWriter.kill("SIGKILL");
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Launch the rig as `rig up team` does: from the real file, recording the library link. */
  async function launchRig(opts?: { record?: boolean; cwdOverride?: string }) {
    const realSpec = fs.realpathSync(linkSpec);
    const outcome = await inst.instantiate(fs.readFileSync(realSpec, "utf-8"), path.dirname(realSpec), {
      cwdOverride: opts?.cwdOverride ?? workdir,
      ...(opts?.record === false ? {} : { specSourcePath: linkSpec }),
    });
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    if (!outcome.ok) throw new Error("launch failed");
    const node = must(must(rigRepo.getRig(outcome.result.rigId)).nodes[0]);
    const firstLaunchPlan = projected.at(-1);
    delivered = [];
    projected = [];
    return { rigId: outcome.result.rigId, node, sessionName: "dev-impl@team", firstLaunchPlan };
  }

  const releaseOf = (files: ResolvedStartupFile[]) => files
    .filter((f) => f.path === "guidance/role.md" || f.path === "CULTURE.md")
    .map((f) => `${f.path}:${f.absolutePath.includes(`${path.sep}bbbbbbb${path.sep}`) ? "B" : f.absolutePath.includes(`${path.sep}aaaaaaa${path.sep}`) ? "A" : f.absolutePath}`)
    .sort();
  const storedFiles = (nodeId: string) => JSON.parse((db.prepare("SELECT resolved_files_json FROM node_startup_context WHERE node_id = ?").get(nodeId) as { resolved_files_json: string }).resolved_files_json) as ResolvedStartupFile[];
  const nodeSpec = (nodeId: string) => db.prepare("SELECT resolved_spec_version AS version, resolved_spec_hash AS hash FROM nodes WHERE id = ?").get(nodeId) as { version: string; hash: string };
  const retarget = (sha: string) => { fs.unlinkSync(current); fs.symlinkSync(path.join(root, "releases", sha), current); };

  it("a fresh seat delivers the release the library link points at now, and records it", async () => {
    const seat = await launchRig();
    expect(releaseOf(storedFiles(seat.node.id))).toEqual(["CULTURE.md:A", "guidance/role.md:A"]);
    expect(nodeSpec(seat.node.id).version).toBe("1.0.0");
    retarget("bbbbbbb");

    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "new persona release" });

    expect(result.ok, JSON.stringify(result)).toBe(true);
    // What the new occupant was given: release B's role and culture, not the first launch's.
    expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:B", "guidance/role.md:B"]);
    // What the next fresh or restore replay starts from, and the agent provenance, moved together.
    expect(releaseOf(storedFiles(seat.node.id))).toEqual(["CULTURE.md:B", "guidance/role.md:B"]);
    expect(nodeSpec(seat.node.id).version).toBe("2.0.0");
    expect(result).toMatchObject({ startupSource: { kind: "spec", specSource: linkSpec, specPath: path.join(releaseB, "rig.yaml") } });
    const event = db.prepare("SELECT payload FROM events WHERE type = 'seat.fresh_launched' ORDER BY seq DESC LIMIT 1").get() as { payload: string };
    expect(JSON.parse(event.payload)).toMatchObject({ startupSource: "spec", specSource: linkSpec });
    // The seat keeps its own working folder; the spec's `cwd: .` does not move it.
    expect(projected.at(-1)?.cwd).toBe(workdir);
    // OF-32 N6 changed this pin once: the re-read runs S04's reconciler, as first launch does: checked before the stop
    // (apply false), applied before the launch (apply true), same cwd and same owner as first launch. workspaces-knarr
    // changed it again: only the skills that reconciler owns (its managed loadout) stay out of the adapter's projection.
    // This catalog is empty, so the reconciler owns none, and the persona's own team-skill reaches the adapter on the
    // re-read as it did at first launch (before, it was dropped and never installed). Delivery is pinned in
    // reread-skill-reconcile.test.ts and fresh-launch-persona-skills.test.ts.
    expect(seat.firstLaunchPlan?.entries.filter((e) => e.category === "skill").map((e) => e.effectiveId)).toEqual(["team-skill"]);
    expect(projected.at(-1)?.entries.filter((e) => e.category === "skill").map((e) => e.effectiveId)).toEqual(["team-skill"]);
    expect(reconciler.mock.calls.map(([call]) => `${String(call.apply)}:${call.cwd}:${call.topologyOwner ?? "undefined"}`)).toEqual([
      `true:${workdir}:dev-impl@team`, `false:${workdir}:dev-impl@team`, `true:${workdir}:dev-impl@team`,
    ]);
  });

  it("the new context row and the agent provenance are written together or not at all", async () => {
    const seat = await launchRig();
    retarget("bbbbbbb");
    db.exec("CREATE TRIGGER of32_refuse_provenance BEFORE UPDATE OF resolved_spec_hash ON nodes BEGIN SELECT RAISE(ABORT, 'fixture: provenance write refused'); END;");
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "release b" });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.message).toContain("Startup context persistence failed");
    // Neither half landed: the saved context still names release A, and the provenance is A's.
    expect(releaseOf(storedFiles(seat.node.id))).toEqual(["CULTURE.md:A", "guidance/role.md:A"]);
    expect(nodeSpec(seat.node.id).version).toBe("1.0.0");
  });

  it("the policy hash a fresh launch reports is the hash of the context it saved", async () => {
    const seat = await launchRig();
    retarget("bbbbbbb");
    const fresh = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "release b" });
    const replay = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true, startupFrom: "stored" });
    expect(fresh.ok && replay.ok).toBe(true);
    if (!fresh.ok || !replay.ok) return;
    // planFresh does not echo the hash; launch again from stored and compare the reported hashes.
    const again = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "replay", startupFrom: "stored" });
    expect(again.ok && again.startupPolicyHash).toBe(fresh.startupPolicyHash);
  });

  it("--startup-from stored replays the first launch's files and leaves provenance alone", async () => {
    const seat = await launchRig();
    retarget("bbbbbbb");
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "keep persona", startupFrom: "stored" });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:A", "guidance/role.md:A"]);
    expect(nodeSpec(seat.node.id).version).toBe("1.0.0");
    expect(result).toMatchObject({ startupSource: { kind: "stored", reason: "requested" } });
  });

  it.each([
    ["deleted", () => { fs.unlinkSync(path.join(root, "library", "team")); }, "startup_source_unavailable", ["no longer exists"]],
    ["preflight", () => { fs.writeFileSync(path.join(releaseB, "CULTURE.md"), "x".repeat(300 * 1024)); }, "startup_source_unavailable", ["preflight"]],
    ["runtime", () => { fs.writeFileSync(path.join(releaseB, "rig.yaml"), RIG().replace("runtime: claude-code", "runtime: codex")); }, "startup_source_changed", ["runtime", "codex", "claude-code"]],
    ["agent", () => { fs.writeFileSync(path.join(releaseB, "rig.yaml"), RIG("team", "local:agents/other")); }, "startup_source_changed", ["agent_ref", "local:agents/other", "local:agents/impl"]],
    ["profile", () => { fs.writeFileSync(path.join(releaseB, "rig.yaml"), RIG().replace("profile: default", "profile: other")); }, "startup_source_changed", ["profile", "other", "default"]],
  ] as const)("launch preview names the source and cause for %s", async (_label, damage, code, details) => {
    const seat = await launchRig();
    retarget("bbbbbbb");
    damage();
    const plan = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true });
    expect(plan).toMatchObject({ ok: false, code, launchable: false });
    if (plan.ok) throw new Error("expected a refused preview");
    expect(plan.message).toContain(linkSpec);
    for (const detail of details) expect(plan.message).toContain(detail);
  });

  it("launch preview does not expose malformed spec text", async () => {
    const seat = await launchRig();
    retarget("bbbbbbb");
    fs.writeFileSync(path.join(releaseB, "rig.yaml"), "private-fixture-token: [unclosed");
    const plan = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true });
    expect(plan).toMatchObject({ ok: false, code: "startup_source_unavailable" });
    if (plan.ok) throw new Error("expected a refused preview");
    expect(plan.message).toContain(linkSpec);
    expect(plan.message).not.toContain("private-fixture-token");
  });

  it.each([
    ["the release folder was deleted", () => { fs.rmSync(path.join(root, "releases", "bbbbbbb"), { recursive: true }); }, "startup_source_unavailable", "no longer exists"],
    ["the library link was removed", () => { fs.unlinkSync(path.join(root, "library", "team")); }, "startup_source_unavailable", "no longer exists"],
    ["the spec no longer parses", () => { fs.writeFileSync(path.join(releaseB, "rig.yaml"), "pods: [unclosed"); }, "startup_source_unavailable", "parse"],
    ["the seat's agent is gone", () => { fs.rmSync(path.join(releaseB, "agents"), { recursive: true }); }, "startup_source_unavailable", "local:agents/impl"],
    ["the seat's agent ref changed", () => { fs.writeFileSync(path.join(releaseB, "rig.yaml"), RIG("team", "local:agents/other")); }, "startup_source_changed", "agent_ref local:agents/other"],
    // The refusal names the way out: apply-spec adopts the spec's identity (OF review of 68c93fb, finding 1).
    ["the seat's agent ref changed (names apply-spec)", () => { fs.writeFileSync(path.join(releaseB, "rig.yaml"), RIG("team", "local:agents/other")); }, "startup_source_changed", "rig seat apply-spec"],
    ["the seat's runtime changed", () => { fs.writeFileSync(path.join(releaseB, "rig.yaml"), RIG().replace("runtime: claude-code", "runtime: codex")); }, "startup_source_changed", "runtime codex"],
    ["the seat's profile changed", () => { fs.writeFileSync(path.join(releaseB, "rig.yaml"), RIG().replace("profile: default", "profile: other")); }, "startup_source_changed", "profile other"],
    // OF-16 parity on the re-read: the agent folder may not leave the spec tree, as at first launch.
    ["the seat's agent folder links outside the spec tree", () => {
      const outside = path.join(root, "outside", "impl");
      fs.mkdirSync(path.join(outside, "guidance"), { recursive: true });
      fs.writeFileSync(path.join(outside, "agent.yaml"), AGENT("9.9.9"));
      fs.writeFileSync(path.join(outside, "guidance", "role.md"), "# outside\n");
      fs.rmSync(path.join(releaseB, "agents", "impl"), { recursive: true });
      fs.symlinkSync(outside, path.join(releaseB, "agents", "impl"));
    }, "startup_source_unavailable", "outside"],
    // The first-launch preflight, for this seat, before anything is stopped.
    ["the culture file is over the size limit", () => { fs.writeFileSync(path.join(releaseB, "CULTURE.md"), "x".repeat(300 * 1024)); }, "startup_source_unavailable", "preflight"],
    ["the culture file is hard-linked", () => {
      const other = path.join(root, "other-culture.md");
      fs.writeFileSync(other, "# other\n");
      fs.rmSync(path.join(releaseB, "CULTURE.md"));
      fs.linkSync(other, path.join(releaseB, "CULTURE.md"));
    }, "startup_source_unavailable", "preflight"],
    ["a required startup file is missing", () => { fs.rmSync(path.join(releaseB, "agents", "impl", "guidance", "role.md")); }, "startup_source_unavailable", "required startup file guidance/role.md"],
    // workspaces-ah4: the spec itself is read through the guarded reader (SPEC_FILE_KIND), as `rig spec-source set` reads it.
    ["the spec is over the spec-file size limit", () => { fs.writeFileSync(path.join(releaseB, "rig.yaml"), RIG() + "# " + "x".repeat(SPEC_FILE_MAX_BYTES) + "\n"); }, "startup_source_unavailable", `over the ${String(SPEC_FILE_MAX_BYTES)}-byte limit`],
    ["the spec became a FIFO after the judge's check", () => {
      const spec = path.join(releaseB, "rig.yaml");
      const stand = path.join(root, "stand-rig.yaml");
      fs.copyFileSync(spec, stand);
      fs.rmSync(spec);
      fifoWriter = fifoWithWriter(spec, RIG());
      judgeIo = judgeSeesRegularFile(spec, stand);
    }, "startup_source_unavailable", "is not a regular file"],
  ] as const)("refuses with the reason, before stopping anything, when %s", async (_label, damage, code, reason) => {
    const seat = await launchRig();
    retarget("bbbbbbb");
    damage();
    const stopped = killSessionSpy.mock.calls.length;

    const plan = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true });
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "release b" });

    expect(result).toMatchObject({ ok: false, code });
    expect(!result.ok && result.guidance).toContain("--startup-from stored");
    expect(!result.ok && result.message).toContain(linkSpec);
    expect(!result.ok && result.message).toContain(reason);
    expect(plan).toMatchObject({ ok: false, code, launchable: false });
    // The live occupant was not touched and nothing was delivered.
    expect(killSessionSpy.mock.calls.length).toBe(stopped);
    expect(alive.has(seat.sessionName)).toBe(true);
    expect(delivered).toEqual([]);
    expect(releaseOf(storedFiles(seat.node.id))).toEqual(["CULTURE.md:A", "guidance/role.md:A"]);
  });

  // OF-63: the seat's recorded working folder is part of the first-launch preflight too (tmux would start the seat in $HOME).
  // The usual advice (restore the spec, or use --startup-from stored) is wrong here: restoring the spec cannot create the
  // folder, and the stored route skips this check, so following it would start the seat in $HOME. The refusal says what fixes it.
  it("OF-63: a deleted seat working folder refuses before stopping anything, and the guidance names the folder instead of offering --startup-from stored", async () => {
    const seat = await launchRig();
    retarget("bbbbbbb");
    fs.rmSync(workdir, { recursive: true });
    const stopped = killSessionSpy.mock.calls.length;

    const plan = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true });
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "release b" });

    expect(result).toMatchObject({ ok: false, code: "startup_source_unavailable" });
    expect(!result.ok && result.message).toContain("work' does not exist; a seat launched there would silently start in $HOME");
    // OF-79 N2-2: no command changes the seat's recorded folder, so the refusal message must not offer it either.
    expect(!result.ok && result.message).toContain("Create the directory (preflight does not create it)");
    expect(!result.ok && result.message).not.toContain("change the seat");
    const guidance = !result.ok ? (result.guidance ?? "") : "";
    expect(guidance).toContain(`Create the folder ${workdir}, then run the fresh launch again`);
    expect(guidance).not.toContain("change the seat");
    expect(guidance).not.toContain("run again with --startup-from stored");
    expect(guidance).not.toContain("Restore or fix the spec");
    expect(plan).toMatchObject({ ok: false, code: "startup_source_unavailable", launchable: false });
    expect(killSessionSpy.mock.calls.length).toBe(stopped);
    expect(alive.has(seat.sessionName)).toBe(true);
    expect(delivered).toEqual([]);
  });

  // The fix depends on what is wrong with the folder: create it only when it is absent.
  it("OF-63: when the seat folder is a file, the guidance names what is wrong and does not say to create it", async () => {
    const seat = await launchRig();
    retarget("bbbbbbb");
    fs.rmSync(workdir, { recursive: true });
    fs.writeFileSync(workdir, "x");

    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "release b" });

    expect(result).toMatchObject({ ok: false, code: "startup_source_unavailable" });
    const guidance = !result.ok ? (result.guidance ?? "") : "";
    expect(guidance).toContain(`Fix ${workdir}: it is not a directory, then run the fresh launch again`);
    expect(guidance).not.toContain("Create the folder");
    expect(guidance).not.toContain("change the seat");
  });

  // OF-38: the TUI's explicit-fresh action cannot pass `startupFrom`, so a refusal there must not tell the operator to
  // "run again with --startup-from stored". It names the CLI command that starts the seat on the stored files instead.
  // The CLI and the HTTP seat route can pass the option, and keep the flag wording.
  it.each([
    ["the release folder was deleted", () => { fs.rmSync(path.join(root, "releases", "bbbbbbb"), { recursive: true }); }, "no longer exists"],
    ["a required startup file is missing", () => { fs.rmSync(path.join(releaseB, "agents", "impl", "guidance", "role.md")); }, "required startup file guidance/role.md"],
    ["the spec no longer parses", () => { fs.writeFileSync(path.join(releaseB, "rig.yaml"), "pods: [unclosed"); }, "parse"],
  ] as const)("OF-38: when %s, a surface that cannot pass --startup-from is told the CLI command, not the flag", async (_label, damage, reason) => {
    const seat = await launchRig();
    retarget("bbbbbbb");
    damage();
    const command = `rig seat launch 'dev.impl@team' --fresh --startup-from stored --reason "<why>"`;

    const tui = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: false, reason: "tui", storedEscape: "command" });
    const cli = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "cli" });

    expect(!tui.ok && tui.message).toContain(reason);
    expect(!tui.ok && "guidance" in tui && tui.guidance).toBe(`Restore or fix the spec at that path, or start only this seat with the startup files saved at its last successful launch: ${command}.`);
    expect(!cli.ok && "guidance" in cli && cli.guidance).toBe("Restore or fix the spec at that path, or run again with --startup-from stored to replay the startup files saved at the seat's last successful launch.");
  });

  // OF-150: the command names the rig by its id when another unarchived rig shares its name (`dev.impl@team` would be
  // ambiguous), as every rig advice does (OF-135).
  it("OF-150: the TUI's refusal names the rig by id when another rig shares its name", async () => {
    const seat = await launchRig();
    rigRepo.createRig("team");
    retarget("bbbbbbb");
    fs.writeFileSync(path.join(releaseB, "rig.yaml"), "pods: [unclosed");

    const tui = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: false, reason: "tui", storedEscape: "command" });

    expect(!tui.ok && "guidance" in tui && tui.guidance).toBe(`Restore or fix the spec at that path, or start only this seat with the startup files saved at its last successful launch: rig seat launch 'dev.impl@${seat.rigId}' --fresh --startup-from stored --reason "<why>".`);
  });

  it("control: an agent folder linked to a sibling inside the spec tree is accepted (and recorded as typed, OF-99)", async () => {
    const seat = await launchRig();
    retarget("bbbbbbb");
    const inside = path.join(releaseB, "agents", "impl-real");
    fs.renameSync(path.join(releaseB, "agents", "impl"), inside);
    fs.symlinkSync(inside, path.join(releaseB, "agents", "impl"));
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "inside link" });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    // OF-99: the agent is CONFINED by the guard's realpath but recorded as typed: the saved role file names the link, so a
    // later retarget of that link is followed on the next replay.
    const role = must(storedFiles(seat.node.id).find((f) => f.path === "guidance/role.md"));
    expect(role.absolutePath).toBe(path.join(releaseB, "agents", "impl", "guidance", "role.md"));
  });

  // N1: a launch that fails leaves the saved context (what --startup-from stored and restore replay) as it was.
  it("a fresh launch that fails keeps the saved startup files and provenance, so stored still replays them", async () => {
    const seat = await launchRig();
    retarget("bbbbbbb");
    adapter.launchHarness = () => Promise.resolve({ ok: false, error: "fixture: harness refused" });
    const failed = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "release b" });
    expect(failed.ok).toBe(false);
    expect(releaseOf(storedFiles(seat.node.id))).toEqual(["CULTURE.md:A", "guidance/role.md:A"]);
    expect(nodeSpec(seat.node.id).version).toBe("1.0.0");
    adapter.launchHarness = () => Promise.resolve({ ok: true, resumeToken: "native-uuid-2", resumeType: "claude_session_id" });
    delivered = [];
    const replay = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "back", startupFrom: "stored" });
    expect(replay.ok, JSON.stringify(replay)).toBe(true);
    expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:A", "guidance/role.md:A"]);
  });

  // N3: a seat the spec does not declare has only its saved files; it replays them with a warning instead of refusing,
  // so the TUI fresh choice and the rig up / rig start accept-fresh path (which cannot pass a flag) keep working.
  it("a seat the spec no longer declares replays its saved files with a warning", async () => {
    const seat = await launchRig();
    retarget("bbbbbbb");
    fs.writeFileSync(path.join(releaseB, "rig.yaml"), RIG().replace("id: impl", "id: other"));
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "dropped" });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:A", "guidance/role.md:A"]);
    expect(result).toMatchObject({ startupSource: { kind: "stored", reason: "not_in_spec" } });
    expect(result.warnings?.[0]).toContain(`does not declare dev.impl`);
  });

  it("a seat added with rig add after launch replays its saved files with a warning", async () => {
    const seat = await launchRig();
    const added = await inst.addMemberToPod(seat.rigId, "dev", { id: "extra", agent_ref: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "." },
      path.dirname(fs.realpathSync(linkSpec)), { admit: admitAnyTask, cwdOverride: workdir });
    expect(added.ok, JSON.stringify(added)).toBe(true);
    retarget("bbbbbbb");
    delivered = [];
    const plan = await service.planFresh({ seatRef: "dev-extra@team", fresh: true, stop: true });
    const result = await service.launchFresh({ seatRef: "dev-extra@team", fresh: true, stop: true, reason: "added seat" });
    expect(plan).toMatchObject({ ok: true, startup: { source: { kind: "stored", reason: "not_in_spec" } } });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(result).toMatchObject({ startupSource: { kind: "stored", reason: "not_in_spec" } });
    expect(result.warnings?.[0]).toContain("does not declare dev.extra");
  });

  // A seat removed and re-added (`rig add`) records agent_ref as an absolute `path:` into the release it was added from; the
  // spec says `local:agents/impl`. A fresh launch refuses it until `rig seat apply-spec --yes` realigns the recorded ref.
  it("a re-added declared seat launches from the spec once apply-spec has realigned its agent_ref", async () => {
    const seat = await launchRig();
    db.prepare("UPDATE nodes SET agent_ref = ? WHERE id = ?").run(`path:${path.join(releaseA, "agents", "impl")}`, seat.node.id);
    retarget("bbbbbbb");
    const refused = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "release b" });
    expect(refused).toMatchObject({ ok: false, code: "startup_source_changed" });
    const applied = await service.applySpec({ seatRef: seat.sessionName, yes: true, actor: "jim@host", reason: "realign re-added seat" });
    expect(applied, JSON.stringify(applied)).toMatchObject({ ok: true, written: true });
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "release b" });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(result).toMatchObject({ startupSource: { kind: "spec", specSource: linkSpec } });
    expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:B", "guidance/role.md:B"]);
  });

  describe("a surge seat (<member><N>, rig-here's add-seat <pod> <member><N> --as <member>)", () => {
    /** dev.impl2 beside the spec's dev.impl, in its own folder, as rig-here adds it (through rig add). */
    async function addSurge(rigId: string, agentRef: string, label?: string) {
      const surgeDir = path.join(root, "work-impl2");
      fs.mkdirSync(surgeDir);
      const added = await inst.addMemberToPod(mintRigId(rigId), "dev", { id: "impl2", agent_ref: agentRef, profile: "default", runtime: "claude-code", cwd: ".", model: "claude-sonnet-5", ...(label ? { label } : {}) },
        path.dirname(fs.realpathSync(linkSpec)), { admit: admitAnyTask, cwdOverride: surgeDir });
      expect(added.ok, JSON.stringify(added)).toBe(true);
      const node = must(must(rigRepo.getRig(mintRigId(rigId))).nodes.find((n) => n.logicalId === "dev.impl2"));
      return { node, surgeDir, sessionName: "dev-impl2@team" };
    }
    const identityAction = (nodeId: string) => must((JSON.parse((db.prepare("SELECT startup_actions_json FROM node_startup_context WHERE node_id = ?").get(nodeId) as { startup_actions_json: string }).startup_actions_json) as { builtin?: string; value: string }[])
      .find((a) => a.builtin === "session_identity")).value;

    it("a fresh launch reads its base member's persona from the spec and keeps the surge seat's own name, folder, skills owner and model", async () => {
      const seat = await launchRig();
      const surge = await addSurge(seat.rigId, "local:agents/impl");
      retarget("bbbbbbb");
      delivered = []; projected = []; reconciler.mockClear();
      const plan = await service.planFresh({ seatRef: surge.sessionName, fresh: true, stop: true });
      expect(plan).toMatchObject({ ok: true, startup: { source: { kind: "spec" } } });
      const result = await service.launchFresh({ seatRef: surge.sessionName, fresh: true, stop: true, reason: "surge from spec" });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(result).toMatchObject({ startupSource: { kind: "spec", specSource: linkSpec } });
      // The base member's persona and culture, from the release the spec reaches now.
      expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:B", "guidance/role.md:B"]);
      // The surge seat's own identity: its session name, its folder, its skills owner (not dev-impl@team's).
      expect(projected.at(-1)?.cwd).toBe(surge.surgeDir);
      const reconciles = reconciler.mock.calls.map(([call]) => `${String(call.apply)}:${call.cwd}:${call.topologyOwner ?? "undefined"}`);
      expect(reconciles).toContain(`true:${surge.surgeDir}:dev-impl2@team`);
      expect(reconciles.every((r) => r.endsWith(`:${surge.surgeDir}:dev-impl2@team`))).toBe(true);
      const identity = identityAction(surge.node.id);
      expect(identity.split("\n")[0]).toBe("dev-impl2@team");
      expect(identity).toContain("- member: impl2");
      expect(identity).toContain("- logical_id: dev.impl2");
      expect(identity).toContain("- session: dev-impl2@team");
      expect(identity).not.toContain("dev-impl@team");
      // Per-seat fields stay the surge seat's own; the base seat is untouched.
      const after = must(rigRepo.getRig(seat.rigId)).nodes;
      expect(after.find((n) => n.id === surge.node.id)).toMatchObject({ logicalId: "dev.impl2", cwd: surge.surgeDir, model: "claude-sonnet-5" });
      expect(after.find((n) => n.id === seat.node.id)).toMatchObject({ logicalId: "dev.impl", cwd: workdir });
      expect(alive.has(seat.sessionName)).toBe(true);
    });

    it("a surge seat recorded with an old release's path: ref is refused until apply-spec realigns it, then launches from the spec", async () => {
      const seat = await launchRig();
      const surge = await addSurge(seat.rigId, `path:${path.join(releaseA, "agents", "impl")}`);
      retarget("bbbbbbb");
      const refused = await service.launchFresh({ seatRef: surge.sessionName, fresh: true, stop: true, reason: "surge" });
      expect(refused).toMatchObject({ ok: false, code: "startup_source_changed" });
      const applied = await service.applySpec({ seatRef: surge.sessionName, yes: true, actor: "jim@host" });
      expect(applied, JSON.stringify(applied)).toMatchObject({ ok: true, written: true, surgeOf: "dev.impl" });
      delivered = [];
      const result = await service.launchFresh({ seatRef: surge.sessionName, fresh: true, stop: true, reason: "surge" });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:B", "guidance/role.md:B"]);
      expect(identityAction(surge.node.id)).toContain("- logical_id: dev.impl2");
    });

    // workspaces-o9o.12 (a): the identity hint is the surge seat's own (68c93fb), so its member_label is the label the seat was
    // added with, the one `rig whoami` reports from the node, not the base member's.
    describe("its identity hint's member_label", () => {
      const labelled = () => {
        for (const dir of [releaseA, releaseB]) fs.writeFileSync(path.join(dir, "rig.yaml"), RIG("team", "local:agents/impl", "\n        label: Base implementer"));
      };
      it("is the label the surge seat was added with, not the base member's", async () => {
        labelled();
        const seat = await launchRig();
        const surge = await addSurge(seat.rigId, "local:agents/impl", "Surge implementer two");
        expect(surge.node.label).toBe("Surge implementer two");
        retarget("bbbbbbb");
        const result = await service.launchFresh({ seatRef: surge.sessionName, fresh: true, stop: true, reason: "surge label" });
        expect(result.ok, JSON.stringify(result)).toBe(true);
        const lines = identityAction(surge.node.id).split("\n");
        expect(lines.filter((l) => l.startsWith("- member_label:"))).toEqual(["- member_label: Surge implementer two"]);
        // The base seat's own hint still carries the spec's label.
        expect(identityAction(seat.node.id)).toContain("- member_label: Base implementer");
      });

      it("falls back to the base member's label when the surge seat has none of its own", async () => {
        labelled();
        const seat = await launchRig();
        const surge = await addSurge(seat.rigId, "local:agents/impl");
        expect(surge.node.label ?? null).toBeNull();
        retarget("bbbbbbb");
        const result = await service.launchFresh({ seatRef: surge.sessionName, fresh: true, stop: true, reason: "surge label" });
        expect(result.ok, JSON.stringify(result)).toBe(true);
        expect(identityAction(surge.node.id).split("\n").filter((l) => l.startsWith("- member_label:"))).toEqual(["- member_label: Base implementer"]);
      });
    });

    // workspaces-o9o.12 (b): a surge seat's folder is its recorded cwd. With none recorded, the spec's cwd is the BASE member's,
    // so the two seats would share one folder and its managed CLAUDE.md. Refused before anything is stopped.
    it("a surge seat with no recorded folder is refused, not given its base member's folder", async () => {
      const seat = await launchRig();
      const surge = await addSurge(seat.rigId, "local:agents/impl");
      db.prepare("UPDATE nodes SET cwd = NULL WHERE id = ?").run(surge.node.id);
      retarget("bbbbbbb");
      delivered = []; projected = [];
      const result = await service.launchFresh({ seatRef: surge.sessionName, fresh: true, stop: true, reason: "surge no cwd" });
      expect(result).toMatchObject({ ok: false, code: "startup_source_unavailable" });
      expect((result as { message: string }).message).toMatch(/dev\.impl2 has no recorded folder.*dev\.impl/);
      expect(alive.has(surge.sessionName)).toBe(true);
      expect(delivered).toEqual([]);
      expect(projected).toEqual([]);
    });

    it("CONTROL: a declared (non-surge) seat with no recorded folder still takes its spec cwd", async () => {
      const seat = await launchRig();
      db.prepare("UPDATE nodes SET cwd = NULL WHERE id = ?").run(seat.node.id);
      retarget("bbbbbbb");
      const plan = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true });
      expect(plan).toMatchObject({ ok: true, startup: { source: { kind: "spec" } } });
    });
  });

  // X4: the identity a re-read delivers names the rig, not the spec (a project rig is named after its project).
  it("the re-read uses the rig's own name, not the name inside the spec", async () => {
    const seat = await launchRig();
    retarget("bbbbbbb");
    fs.writeFileSync(path.join(releaseB, "rig.yaml"), RIG("renamed-in-spec"));
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "release b" });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    const actions = JSON.parse((db.prepare("SELECT startup_actions_json FROM node_startup_context WHERE node_id = ?").get(seat.node.id) as { startup_actions_json: string }).startup_actions_json) as { builtin?: string; value: string }[];
    const identity = must(actions.find((a) => a.builtin === "session_identity")).value;
    expect(identity).toContain("- rig: team");
    expect(identity).not.toContain("renamed-in-spec");
  });

  // N5: a relative recorded source would depend on the daemon's working folder; it is refused.
  it("refuses a relative recorded spec source", async () => {
    const seat = await launchRig();
    rigRepo.setRigSpecSource(seat.rigId, "library/team/rig.yaml");
    const plan = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true });
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "relative" });
    expect(plan).toMatchObject({ ok: false, code: "startup_source_unavailable", launchable: false });
    expect(result).toMatchObject({ ok: false, code: "startup_source_unavailable" });
    expect(!result.ok && result.message).toContain("not an absolute path");
    expect(alive.has(seat.sessionName)).toBe(true);
  });

  it("a rig with no recorded source replays the stored files and says so", async () => {
    const seat = await launchRig({ record: false });
    retarget("bbbbbbb");
    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "legacy rig" });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:A", "guidance/role.md:A"]);
    expect(result).toMatchObject({ startupSource: { kind: "stored", reason: "no_recorded_source" } });
    expect(result.warnings?.[0]).toContain("records no spec source");
  });

  it("the preview reports the source and counts of the re-read, without writing", async () => {
    const seat = await launchRig();
    retarget("bbbbbbb");
    const before = storedFiles(seat.node.id);
    const plan = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true });
    expect(plan).toMatchObject({ ok: true, startup: { source: { kind: "spec", specSource: linkSpec, specPath: path.join(releaseB, "rig.yaml") } } });
    expect(storedFiles(seat.node.id)).toEqual(before);
    expect(nodeSpec(seat.node.id).version).toBe("1.0.0");
    expect(delivered).toEqual([]);
  });

  // OF-103. A fresh launch delivers the persona the recorded source names into a live seat, so it judges that source again
  // at every read, by the rules `rig spec-source set` applies: a rig recorded by `rig up` before OF-102 (any path), a link
  // retargeted or a file swapped after `set`, is not trusted for having been recorded. Deployed entrypoint: startup.ts
  // constructs PodRigInstantiator (specSourceTrust: the MCP spec roots) and hands it to SeatLifecycleService as the
  // seatStartupSource and to RestoreOrchestrator; their fresh paths call readSeatStartupFromSpec.
  describe("OF-103 the recorded source is judged again at every read", () => {
    it.each([
      ["no trusted root covers the recorded spelling", () => []],
      ["the spelling is outside the roots although the file it leads to is inside (typed rule)", () => [path.join(root, "releases")]],
      ["the spelling is inside the roots but the file it leads to is outside (a retargeted link)", () => [path.join(root, "library")]],
    ] as const)("refuses before stopping anything when %s, and says nothing was launched", async (_label, rootsOf) => {
      const seat = await launchRig();
      retarget("bbbbbbb");
      trustedRoots = [...rootsOf()];
      const stopped = killSessionSpy.mock.calls.length;

      const plan = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true });
      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "release b" });

      expect(result).toMatchObject({ ok: false, code: "startup_source_untrusted" });
      expect(!result.ok && result.guidance).toContain("--startup-from stored");
      expect(!result.ok && result.message).toContain(linkSpec);
      expect(!result.ok && result.message).toContain("not trusted for a fresh launch");
      expect(!result.ok && result.message).toContain("nothing was launched or changed for this seat");
      expect(plan).toMatchObject({ ok: false, code: "startup_source_untrusted", launchable: false });
      expect(killSessionSpy.mock.calls.length).toBe(stopped);
      expect(alive.has(seat.sessionName)).toBe(true);
      expect(delivered).toEqual([]);
      expect(releaseOf(storedFiles(seat.node.id))).toEqual(["CULTURE.md:A", "guidance/role.md:A"]);
    });

    // OF-107. An untrusted source is not repaired by restoring or fixing the file at its path (the old advice), so the refusal
    // names `rig spec-source set` with the rig's id (a rig name may be shared), and keeps the stored files as the other way.
    it("OF-107: the refusal's guidance records a trusted copy by rig id and keeps the stored escape; it does not say to fix the file", async () => {
      const seat = await launchRig();
      trustedRoots = [];

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "untrusted" });

      expect(result).toMatchObject({ ok: false, code: "startup_source_untrusted" });
      const guidance = !result.ok ? result.guidance ?? "" : "";
      expect(guidance).toContain(`rig spec-source set ${seat.rigId} <path-to-rig.yaml> --operator <address>`);
      expect(guidance).toContain(`rig spec-source show ${seat.rigId}`);
      expect(guidance).toContain("--startup-from stored");
      expect(guidance).not.toContain("Restore or fix the spec at that path");
    });

    it("OF-107: the command surface (the TUI's fresh action) gets the stored command, not the flag", async () => {
      const seat = await launchRig();
      trustedRoots = [];

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "untrusted", storedEscape: "command" });

      expect(result).toMatchObject({ ok: false, code: "startup_source_untrusted" });
      expect(!result.ok && result.guidance).toContain(`rig seat launch 'dev.impl@team' --fresh --startup-from stored --reason "<why>"`);
    });

    it("OF-150: the command surface names the rig by id when another rig shares its name", async () => {
      const seat = await launchRig();
      rigRepo.createRig("team");
      trustedRoots = [];

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "untrusted", storedEscape: "command" });

      expect(result).toMatchObject({ ok: false, code: "startup_source_untrusted" });
      expect(!result.ok && result.guidance).toContain(`rig seat launch 'dev.impl@${seat.rigId}' --fresh --startup-from stored --reason "<why>"`);
      expect(!result.ok && result.guidance).not.toContain("dev.impl@team");
    });

    it("OF-107: a source that stays unavailable (not untrusted) keeps the restore-or-fix advice", async () => {
      const seat = await launchRig();
      fs.unlinkSync(current);

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "gone" });

      expect(result).toMatchObject({ ok: false, code: "startup_source_unavailable" });
      expect(!result.ok && result.guidance).toContain("Restore or fix the spec at that path");
    });

    // OF-107. `rig up` from a spec outside every trusted root records it as the rig's source, and a later fresh launch
    // refuses it. Said at `rig up`, in the warnings the launch returns. Deployed entrypoint: BootstrapOrchestrator calls
    // PodRigInstantiator.instantiate with specSourcePath, and carries the result's warnings to the CLI.
    it("OF-107: rig up from a spec outside every trusted root warns, naming the fix by rig id; the seats still launch", async () => {
      trustedRoots = [];
      const realSpec = fs.realpathSync(linkSpec);

      const outcome = await inst.instantiate(fs.readFileSync(realSpec, "utf-8"), path.dirname(realSpec), { cwdOverride: workdir, specSourcePath: linkSpec });

      expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
      if (!outcome.ok) return;
      const warnings = outcome.result.warnings ?? [];
      const untrusted = warnings.filter((w) => w.includes("not a trusted spec source"));
      expect(untrusted).toHaveLength(1);
      expect(untrusted[0]).toContain(linkSpec);
      expect(untrusted[0]).toContain("startup_source_untrusted");
      expect(untrusted[0]).toContain(`rig spec-source set ${outcome.result.rigId} `);
      expect(untrusted[0]).toContain("--startup-from stored");
    });

    it("OF-107: rig up from a trusted spec gives no such warning, and neither does a rig up with no recorded source", async () => {
      const realSpec = fs.realpathSync(linkSpec);
      trustedRoots = [path.join(root, "library"), path.join(root, "releases")];
      const trusted = await inst.instantiate(fs.readFileSync(realSpec, "utf-8"), path.dirname(realSpec), { cwdOverride: workdir, specSourcePath: linkSpec });
      expect(trusted.ok, JSON.stringify(trusted)).toBe(true);
      expect(trusted.ok && (trusted.result.warnings ?? []).filter((w) => w.includes("not a trusted spec source"))).toEqual([]);
    });

    it("OF-107: rig up with no recorded source (specSourcePath absent) gives no such warning", async () => {
      trustedRoots = [];
      const realSpec = fs.realpathSync(linkSpec);
      const outcome = await inst.instantiate(fs.readFileSync(realSpec, "utf-8"), path.dirname(realSpec), { cwdOverride: workdir });
      expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
      expect(outcome.ok && (outcome.result.warnings ?? []).filter((w) => w.includes("not a trusted spec source"))).toEqual([]);
    });

    it("an instantiator that trusts no root refuses a recorded source: it never fails open (workspaces-c2w: trust is required; no roots is the old absent default)", async () => {
      const seat = await launchRig();
      (Reflect.get(inst, "deps") as { specSourceTrust?: unknown }).specSourceTrust = specSourceTrustOf(nodeSpecSourceFiles, { io: NODE_PATH_JUDGE_IO }, testSharedDocsRigsRoot);
      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "no trust wired" });
      expect(result).toMatchObject({ ok: false, code: "startup_source_untrusted" });
      expect(delivered).toEqual([]);
    });

    it("control: roots that cover the spelling and the file it leads to still deliver the new release", async () => {
      const seat = await launchRig();
      retarget("bbbbbbb");
      trustedRoots = [path.join(root, "library"), path.join(root, "releases")];
      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "release b" });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:B", "guidance/role.md:B"]);
    });

    it("the refusal never falls back by itself: the operator's own --startup-from stored still replays, and the result says it was asked", async () => {
      const seat = await launchRig();
      retarget("bbbbbbb");
      trustedRoots = [];
      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "keep persona", startupFrom: "stored" });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:A", "guidance/role.md:A"]);
      expect(result).toMatchObject({ startupSource: { kind: "stored", reason: "requested" } });
    });
  });

  // workspaces-th5v: a runtime cutover (rig remove, then rig add) leaves the seat's identity on its node while the recorded
  // spec still declares the old one, so every later fresh launch refused with startup_source_changed. An agent_ref that names
  // the same real persona folder under another spelling is the same agent; anything else is still refused, and a runtime
  // drift names the routes that work (apply-spec cannot change a runtime).
  describe("workspaces-th5v: a seat's identity against a spec that spells or declares it differently", () => {
    const realPersonaB = (): string => fs.realpathSync(path.join(releaseB, "agents", "impl"));

    it.each([
      ["an absolute path: to the same folder", (): string => `path:${realPersonaB()}`],
      ["a path: through a symlink to the same folder", (): string => {
        const link = path.join(root, "persona-link");
        fs.symlinkSync(realPersonaB(), link);
        return `path:${link}`;
      }],
    ] as const)("the spec spelling its local: agent as %s is the same agent, so the fresh launch goes ahead", async (_label, ref) => {
      const seat = await launchRig();
      retarget("bbbbbbb");
      fs.writeFileSync(path.join(releaseB, "rig.yaml"), RIG("team", ref()));

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "spelling" });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      // The role comes from release B's persona folder (recorded as typed, through a link where the spec has one: OF-99).
      const role = delivered.flat().filter((f) => f.path === "guidance/role.md").map((f) => fs.realpathSync(f.absolutePath));
      expect(role).toEqual([path.join(realPersonaB(), "guidance", "role.md")]);
      // The seat's own record is not rewritten: the launch adopts nothing.
      expect(must(must(rigRepo.getRig(seat.rigId)).nodes[0]).agentRef).toBe("local:agents/impl");
    });

    it("a seat recorded with a path: through a link is the same agent as the spec's local: ref that reaches that folder", async () => {
      // First launch from a spec that names the persona by an absolute path through the `current` link.
      for (const release of [releaseA, releaseB]) {
        fs.writeFileSync(path.join(release, "rig.yaml"), RIG("team", `path:${path.join(current, "rigs", "team", "agents", "impl")}`));
      }
      const seat = await launchRig();
      expect(seat.node.agentRef).toBe(`path:${path.join(current, "rigs", "team", "agents", "impl")}`);
      retarget("bbbbbbb");
      fs.writeFileSync(path.join(releaseB, "rig.yaml"), RIG("team", "local:agents/impl"));

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "spelling" });

      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:B", "guidance/role.md:B"]);
    });

    it.each([
      ["a copy of the persona in another folder", (): string => {
        const copy = path.join(root, "copy", "impl");
        fs.cpSync(realPersonaB(), copy, { recursive: true });
        return `path:${copy}`;
      }],
      ["a path: that does not exist", (): string => `path:${path.join(root, "no-such-persona")}`],
      ["a local: ref to another persona folder", (): string => {
        fs.cpSync(realPersonaB(), path.join(releaseB, "agents", "other"), { recursive: true });
        return "local:agents/other";
      }],
    ] as const)("the spec naming %s is still a changed agent, refused before anything stops", async (_label, ref) => {
      const seat = await launchRig();
      retarget("bbbbbbb");
      const spelled = ref();
      fs.writeFileSync(path.join(releaseB, "rig.yaml"), RIG("team", spelled));
      // The fake killSession takes a session out of `alive`, so an unchanged set means nothing was stopped.
      const live = [...alive].sort();

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "spelling" });

      expect(result).toMatchObject({ ok: false, code: "startup_source_changed" });
      expect(!result.ok && result.message).toContain(`agent_ref ${spelled}`);
      expect([...alive].sort()).toEqual(live);
      expect(live).toContain(seat.sessionName);
      expect(delivered).toEqual([]);
    });

    it("the same folder spelled differently does not hide a changed profile", async () => {
      const seat = await launchRig();
      retarget("bbbbbbb");
      fs.writeFileSync(path.join(releaseB, "rig.yaml"), RIG("team", `path:${realPersonaB()}`).replace("profile: default", "profile: other"));

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "spelling" });

      expect(result).toMatchObject({ ok: false, code: "startup_source_changed" });
      expect(!result.ok && result.message).toContain("profile other");
      expect(!result.ok && result.message).not.toContain("agent_ref path:");
    });

    // verify-qa N1: an agent_ref or profile drift offers the stored route only where the stored-replay rule allows it, in the
    // guidance; the refusal's message names apply-spec and no stored route of its own.
    it.each([
      ["readable", (nodeId: string): void => { expect(db.prepare("SELECT 1 FROM node_startup_context WHERE node_id = ?").get(nodeId)).toBeDefined(); }, true],
      ["missing", (nodeId: string): void => { db.prepare("DELETE FROM node_startup_context WHERE node_id = ?").run(nodeId); }, false],
      ["saved for another runtime", (nodeId: string): void => { db.prepare("UPDATE node_startup_context SET runtime = 'pi' WHERE node_id = ?").run(nodeId); }, false],
    ] as const)("a profile drift whose saved context is %s offers the stored route only when it would replay", async (_label, spoil, offered) => {
      const seat = await launchRig();
      retarget("bbbbbbb");
      fs.writeFileSync(path.join(releaseB, "rig.yaml"), RIG().replace("profile: default", "profile: other"));
      spoil(seat.node.id);

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "drift" });

      expect(result).toMatchObject({ ok: false, code: "startup_source_changed" });
      const message = !result.ok ? result.message : "";
      const guidance = !result.ok && "guidance" in result ? result.guidance ?? "" : "";
      expect(message).toContain("run rig seat apply-spec on this seat");
      expect(message).not.toContain("--startup-from stored");
      if (offered) {
        expect(guidance).toContain("run again with --startup-from stored to replay");
        expect(guidance).not.toContain("refused too");
      } else {
        expect(guidance).not.toContain("run again with --startup-from stored");
        expect(guidance).toContain("so rig seat launch --fresh --startup-from stored is refused too.");
      }
    });

    it("a runtime drift names the routes that work, not apply-spec, which cannot change a runtime", async () => {
      const seat = await launchRig();
      retarget("bbbbbbb");
      fs.writeFileSync(path.join(releaseB, "rig.yaml"), RIG().replace("runtime: claude-code", "runtime: codex"));

      const plan = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true });
      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "cutover" });

      // The preview keeps only the code and the guidance (its message may not carry startup text); the launch says what drifted.
      expect(!result.ok && result.message).toContain("runtime codex (seat: claude-code)");
      expect(!result.ok && result.message).toContain("rig seat apply-spec cannot change a runtime");
      for (const refused of [plan, result]) {
        expect(refused).toMatchObject({ ok: false, code: "startup_source_changed" });
        const text = !refused.ok ? `${refused.message} ${"guidance" in refused ? refused.guidance : ""}` : "";
        expect(text).not.toContain("run rig seat apply-spec");
        expect(text).toContain("--startup-from stored");
        // The recipe: a spec that declares the seat as it runs now, recorded as the rig's source, then a fresh launch.
        expect(text).toContain(`rig spec-source set team ${path.join(root, "shared-docs", "rigs", "team", "rig.yaml")}`);
        expect(text).toContain("runtime: claude-code, agent_ref: local:agents/impl, profile: default");
        expect(text).toContain("rig seat launch 'dev.impl@team' --fresh --stop");
      }
    });

    // verify-qa F002: the two refs are compared by the folder they reach, then the spec's ref is resolved again to read the
    // persona. A link retargeted in between must not let another persona through.
    it("a persona link retargeted after the refs were compared is refused, not read", async () => {
      const seat = await launchRig();
      retarget("bbbbbbb");
      const original = realPersonaB();
      const other = path.join(root, "other-persona");
      fs.cpSync(original, other, { recursive: true });
      fs.writeFileSync(path.join(other, "agent.yaml"), AGENT("3.0.0"));
      const link = path.join(root, "dynamic-persona");
      fs.symlinkSync(original, link);
      fs.writeFileSync(path.join(releaseB, "rig.yaml"), RIG("team", `path:${link}`));
      const realpath = agentFs.realpath;
      let swapped = false;
      // The spec's side of the comparison is the first read of the link, and the seat's side never reads it, so the first
      // other read after the link was read is the seat's side: the spec's folder is already taken, and the link moves then.
      let linkRead = false;
      agentFs.realpath = (p: string) => {
        const result = realpath(p);
        if (p === link) linkRead = true;
        else if (!swapped && linkRead) {
          swapped = true;
          fs.unlinkSync(link);
          fs.symlinkSync(other, link);
        }
        return result;
      };
      try {
        const result = await inst.readSeatStartupFromSpec({ rigId: seat.rigId, nodeId: seat.node.id, adapter, sessionName: seat.sessionName });
        expect(swapped).toBe(true);
        expect(result).toMatchObject({ kind: "refused", code: "startup_source_changed" });
        expect(result.kind === "refused" && result.message).toContain(`the persona read for this launch is at ${fs.realpathSync(other)}`);
      } finally {
        agentFs.realpath = realpath;
      }
    });

    // verify-qa F001: the stored route is offered only when the seat's saved context would launch.
    it.each([
      ["missing", (nodeId: string) => db.prepare("DELETE FROM node_startup_context WHERE node_id = ?").run(nodeId),
        "startup_context_missing", "Persisted startup context is missing"],
      ["saved for another runtime", (nodeId: string) => db.prepare("UPDATE node_startup_context SET runtime = 'pi' WHERE node_id = ?").run(nodeId),
        "startup_context_runtime_mismatch", "its runtime 'pi' is not the seat's 'claude-code'"],
    ] as const)("a runtime drift whose saved context is %s says the stored route is refused too, and keeps the spec route", async (_label, spoil, storedCode, reason) => {
      const seat = await launchRig();
      retarget("bbbbbbb");
      fs.writeFileSync(path.join(releaseB, "rig.yaml"), RIG().replace("runtime: claude-code", "runtime: codex"));
      spoil(seat.node.id);
      const stored = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true, startupFrom: "stored" });
      expect(stored).toMatchObject({ ok: false, code: storedCode });
      const spec = await service.planFresh({ seatRef: seat.sessionName, fresh: true, stop: true });
      expect(spec).toMatchObject({ ok: false, code: "startup_source_changed" });
      const guidance = spec.ok ? "" : spec.guidance ?? "";
      expect(guidance).toContain(`The seat's saved startup context cannot be replayed (${reason}`);
      expect(guidance).toContain("so --startup-from stored is refused too.");
      expect(guidance).not.toContain("--startup-from stored --stop");
      expect(guidance).not.toContain("To keep this seat as it runs now");
      expect(guidance).toContain("rig spec-source set");
    });

    // verify-qa F001, the same rule at the refusal's other two sites: a saved context for another runtime is not offered.
    it("an untrusted source whose saved context is for another runtime does not offer the stored command", async () => {
      const seat = await launchRig();
      trustedRoots = [];
      db.prepare("UPDATE node_startup_context SET runtime = 'pi' WHERE node_id = ?").run(seat.node.id);

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "untrusted", storedEscape: "command" });

      expect(result).toMatchObject({ ok: false, code: "startup_source_untrusted" });
      expect(!result.ok && result.guidance).not.toContain("--startup-from stored");
    });

    it("an unavailable source whose saved context is for another runtime says the stored route is refused too", async () => {
      const seat = await launchRig();
      fs.unlinkSync(current);
      db.prepare("UPDATE node_startup_context SET runtime = 'pi' WHERE node_id = ?").run(seat.node.id);

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "gone" });

      expect(result).toMatchObject({ ok: false, code: "startup_source_unavailable" });
      expect(!result.ok && result.guidance).toBe("Restore or fix the spec at that path. The seat's saved startup context cannot be used either (its runtime 'pi' is not the seat's 'claude-code'), so rig seat launch --fresh --startup-from stored is refused too.");
    });

    it("rig add of a seat its rig's recorded spec declares on another runtime prints the cutover recipe", async () => {
      const seat = await launchRig();
      retarget("bbbbbbb");
      // The cutover: the published spec still says codex while the seat is re-added on claude-code.
      fs.writeFileSync(path.join(releaseB, "rig.yaml"), RIG().replace("runtime: claude-code", "runtime: codex"));
      rigRepo.deleteNode(seat.node.id);
      alive.clear();

      const added = await inst.addMemberToPod(seat.rigId, "dev",
        { id: "impl", agent_ref: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "." }, releaseB, { admit: admitAnyTask, cwdOverride: workdir });

      expect(added.ok, JSON.stringify(added)).toBe(true);
      const warnings = added.ok ? added.result.warnings ?? [] : [];
      const note = warnings.filter((w) => w.includes("startup_source_changed"));
      expect(note).toHaveLength(1);
      expect(note[0]).toContain("runtime codex (seat: claude-code)");
      expect(note[0]).toContain(`rig spec-source set team ${path.join(root, "shared-docs", "rigs", "team", "rig.yaml")}`);
      // verify-qa N3: the offer itself, which the withheld sentence does not contain (it also names --startup-from stored).
      expect(note[0]).toContain("To keep this seat as it runs now");
      expect(note[0]).toContain("rig seat launch 'dev.impl@team' --fresh --stop --startup-from stored");
      expect(note[0]).not.toContain("refused too");
      expect(note[0]).toContain("rig seat apply-spec cannot change a runtime");
      expect(note[0]).not.toContain("run rig seat apply-spec");
    });

    // workspaces-1qjk: the recipe tells the operator to declare the seat in a spec copy under the shared-docs rigs folder. A local:
    // ref is relative to the root the seat was added with (here the release), so echoed into that copy it would not resolve.
    const cutoverNoteOfLocalAdd = async () => {
      const seat = await launchRig();
      retarget("bbbbbbb");
      fs.writeFileSync(path.join(releaseB, "rig.yaml"), RIG().replace("runtime: claude-code", "runtime: codex"));
      rigRepo.deleteNode(seat.node.id);
      alive.clear();
      const added = await inst.addMemberToPod(seat.rigId, "dev",
        { id: "impl", agent_ref: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "." }, releaseB, { admit: admitAnyTask, cwdOverride: workdir });
      expect(added.ok, JSON.stringify(added)).toBe(true);
      const note = (added.ok ? added.result.warnings ?? [] : []).filter((w) => w.includes("startup_source_changed"));
      expect(note).toHaveLength(1);
      return note[0] ?? "";
    };

    it("1qjk: a local: ref the seat was added with is declared in the recipe as path:<absolute folder>", async () => {
      const note = await cutoverNoteOfLocalAdd();
      expect(note).toContain(`agent_ref: path:${path.join(releaseB, "agents", "impl")},`);
      expect(note).not.toContain("agent_ref: local:");
    });

    it("1qjk: a local: ref inside the deployed agents release is declared as agents-release:<relative>", async () => {
      agentFs.agentsReleaseRoot = path.join(root, "releases", "bbbbbbb");
      const note = await cutoverNoteOfLocalAdd();
      expect(note).toContain("agent_ref: agents-release:rigs/team/agents/impl,");
      expect(note).not.toContain("agent_ref: local:");
    });

    // verify-qa N2: rig add's note asks the stored-replay rule a fresh launch's advice asks, over the context the launch saved,
    // not the launch's status. rig add's launch saves the context before the harness starts, so a refused harness leaves a
    // context that would replay, and the note offers it, as a fresh launch's advice would.
    it("the cutover note of a re-added seat whose harness was refused after its context was saved offers the stored route", async () => {
      const seat = await launchRig();
      retarget("bbbbbbb");
      fs.writeFileSync(path.join(releaseB, "rig.yaml"), RIG().replace("runtime: claude-code", "runtime: codex"));
      rigRepo.deleteNode(seat.node.id);
      alive.clear();
      const refused: HarnessLaunchResult = { ok: false, error: "fixture: harness refused" };
      adapter.launchHarness = () => Promise.resolve(refused);

      const added = await inst.addMemberToPod(seat.rigId, "dev",
        { id: "impl", agent_ref: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "." }, releaseB, { admit: admitAnyTask, cwdOverride: workdir });

      expect(added.ok, JSON.stringify(added)).toBe(true);
      expect(added.ok ? added.result.node.status : null).toBe("failed");
      const nodeId = added.ok ? added.result.node.nodeId : "";
      expect(db.prepare("SELECT runtime FROM node_startup_context WHERE node_id = ?").get(nodeId)).toEqual({ runtime: "claude-code" });
      const note = (added.ok ? added.result.warnings ?? [] : []).filter((w) => w.includes("startup_source_changed"));
      expect(note).toHaveLength(1);
      expect(note[0]).toContain("To keep this seat as it runs now");
      expect(note[0]).not.toContain("refused too");
    });

    it.each([
      ["missing", (nodeId: NodeId, cwd: string): StoredStartupRead => {
        db.prepare("DELETE FROM node_startup_context WHERE node_id = ?").run(nodeId);
        return readStoredStartupContext(new SqliteSeatStartupRecords(db), nodeId, cwd);
      }, "Persisted startup context is missing"],
      ["saved for another runtime", (nodeId: NodeId, cwd: string): StoredStartupRead => {
        db.prepare("UPDATE node_startup_context SET runtime = 'pi' WHERE node_id = ?").run(nodeId);
        return readStoredStartupContext(new SqliteSeatStartupRecords(db), nodeId, cwd);
      }, "its runtime 'pi' is not the seat's 'claude-code'"],
    ] as const)("the cutover note of a re-added seat whose saved context is %s says the stored route is refused too", async (_label, read, reason) => {
      const seat = await launchRig();
      retarget("bbbbbbb");
      fs.writeFileSync(path.join(releaseB, "rig.yaml"), RIG().replace("runtime: claude-code", "runtime: codex"));
      rigRepo.deleteNode(seat.node.id);
      alive.clear();
      storedRead = read;

      const added = await inst.addMemberToPod(seat.rigId, "dev",
        { id: "impl", agent_ref: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "." }, releaseB, { admit: admitAnyTask, cwdOverride: workdir });

      expect(added.ok, JSON.stringify(added)).toBe(true);
      const note = (added.ok ? added.result.warnings ?? [] : []).filter((w) => w.includes("startup_source_changed"));
      expect(note).toHaveLength(1);
      expect(note[0]).toContain(`The seat's saved startup context cannot be replayed (${reason}`);
      expect(note[0]).toContain("so --startup-from stored is refused too.");
      expect(note[0]).not.toContain("To keep this seat as it runs now");
      expect(note[0]).toContain("rig spec-source set");
    });

    it("rig add of a seat that matches its rig's recorded spec prints no cutover note", async () => {
      const seat = await launchRig();
      retarget("bbbbbbb");
      rigRepo.deleteNode(seat.node.id);
      alive.clear();

      const added = await inst.addMemberToPod(seat.rigId, "dev",
        { id: "impl", agent_ref: `path:${realPersonaB()}`, profile: "default", runtime: "claude-code", cwd: "." }, releaseB, { admit: admitAnyTask, cwdOverride: workdir });

      expect(added.ok, JSON.stringify(added)).toBe(true);
      expect((added.ok ? added.result.warnings ?? [] : []).filter((w) => w.includes("startup_source_changed"))).toEqual([]);
    });
  });
});

// verify-qa N4: a seat with no runtime matches no startup context, an empty one included (the spec path's plan runtime is not
// held non-empty by the saved-context parse, so the term is not redundant there).
describe("workspaces-th5v: a startup context against a seat with no runtime", () => {
  it.each([
    ["an empty context runtime against an empty seat runtime", "", "", "its runtime '' is not the seat's ''"],
    ["a context runtime against a null seat runtime", "claude-code", null, "its runtime 'claude-code' is not the seat's 'missing'"],
    ["a context runtime against an empty seat runtime", "claude-code", "", "its runtime 'claude-code' is not the seat's ''"],
    ["a context runtime against another", "pi", "claude-code", "its runtime 'pi' is not the seat's 'claude-code'"],
  ] as const)("%s is a mismatch", (_label, context, seat, reason) => {
    expect(contextRuntimeMismatch(context, seat)).toBe(reason);
  });

  it("a context runtime against the same seat runtime is no mismatch", () => {
    expect(contextRuntimeMismatch("claude-code", "claude-code")).toBeNull();
  });
});

describe("OF-32 a recorded shipped spec source follows the running install", () => {
  const running = "/opt/new/node_modules/@openrig/cli/daemon/specs";
  it.each([
    ["a packaged install, even while it exists", "/opt/old/node_modules/@openrig/cli/daemon/specs/rigs/launch/kernel/rig-claude-only.yaml", (): boolean => true, `${running}/rigs/launch/kernel/rig-claude-only.yaml`],
    ["a dev checkout whose file is gone", "/src/openrig/packages/daemon/specs/rigs/starter/rig.yaml", (): boolean => false, `${running}/rigs/starter/rig.yaml`],
    ["a dev checkout whose file is present", "/src/openrig/packages/daemon/specs/rigs/starter/rig.yaml", (): boolean => true, "/src/openrig/packages/daemon/specs/rigs/starter/rig.yaml"],
    ["a library link outside any install", "/home/u/.openrig/specs/team/rig.yaml", (): boolean => false, "/home/u/.openrig/specs/team/rig.yaml"],
  ] as const)("%s", (_label, recorded, exists, expected) => {
    expect(reanchorShippedSpecPath(recorded, running, exists)).toBe(expected);
  });
});
