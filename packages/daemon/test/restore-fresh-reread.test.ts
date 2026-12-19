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
import { SqliteSeatStartupRecords } from "../src/adapters/sqlite-seat-startup-records.js";
// OF-32 stage 3: a seat that comes up fresh through `rig up --existing` (or any restore) re-reads the rig's spec as it
// is now, exactly as `rig seat launch --fresh` does, with the same `stored` escape. An exact resume keeps its saved
// context. The snapshot hazard: a restore from a snapshot older than a re-read fresh launch used to write the
// snapshot's old startup files back over the seat's newer saved context.
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { stubOf } from "./helpers/tmux-stub.js";
import type { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import type { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import type { StartupFrom } from "../src/domain/seat-startup-source.js";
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
import { FIXTURE_SPEC_SOURCE_TRUST } from "./helpers/spec-source-trust.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { SqliteRigTeardownStorage, nodeRigTeardownFiles } from "../src/adapters/sqlite-rig-teardown.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { readStoredStartupContext } from "../src/domain/seat-startup-source.js";
import type { RuntimeAdapter, ResolvedStartupFile } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { guardedAgentRefFsOps, nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { mergeManagedBlock } from "../src/domain/managed-blocks.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const blockFs = {
  exists: (p: string) => fs.existsSync(p),
  readFile: (p: string) => fs.readFileSync(p, "utf-8"),
  writeFile: (p: string, c: string) => { fs.writeFileSync(p, c); },
  mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }),
};

const RIG = (name = "team") => `version: "0.2"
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
const AGENT = (version: string) => `name: impl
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

function writeRelease(dir: string, version: string) {
  fs.mkdirSync(path.join(dir, "agents", "impl", "guidance"), { recursive: true });
  fs.writeFileSync(path.join(dir, "rig.yaml"), RIG());
  fs.writeFileSync(path.join(dir, "CULTURE.md"), `# culture ${version}\n`);
  fs.writeFileSync(path.join(dir, "agents", "impl", "agent.yaml"), AGENT(version));
  fs.writeFileSync(path.join(dir, "agents", "impl", "guidance", "role.md"), `# role ${version}\n`);
}

describe("OF-32 stage 3: a seat restored fresh re-reads the rig's spec source", () => {
  let root: string;
  // OF-103: the roots a recorded spec source must lie under; the fixture folder by default.
  let trustedRoots: string[] = [];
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
  let inst: PodRigInstantiator;
  let service: SeatLifecycleService;
  let restore: RestoreOrchestrator;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "of32-restore-")));
    trustedRoots = [root];
    for (const [sha, version] of [["aaaaaaa", "1.0.0"], ["bbbbbbb", "2.0.0"], ["ccccccc", "3.0.0"]] as const) {
      writeRelease(path.join(root, "releases", sha, "rigs", "team"), version);
    }
    current = path.join(root, "releases", "current");
    fs.symlinkSync(path.join(root, "releases", "aaaaaaa"), current);
    fs.mkdirSync(path.join(root, "library"));
    fs.symlinkSync(path.join(current, "rigs", "team"), path.join(root, "library", "team"));
    linkSpec = path.join(root, "library", "team", "rig.yaml");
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
    adapter = {
      runtime: "claude-code",
      listInstalled: () => Promise.resolve([]),
      project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
      deliverStartup: (files, binding) => {
        delivered.push(files);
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
    inst = podRigInstantiatorOverSqlite(withSeatEffortReads(stubOf<Parameters<typeof podRigInstantiatorOverSqlite>[0]>({ env: process.env, host: fixedHostEnvironment(),
    catalogPathJudgeIo: NODE_PATH_JUDGE_IO, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS,
      specSourceTrust: { ...FIXTURE_SPEC_SOURCE_TRUST, roots: () => trustedRoots },
      db, inventory: inventoryOver(db), composedRigRepo, podRepo: new SqlitePodRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, nodeLauncher, startupOrchestrator,
      fsOps: stubOf<NonNullable<ConstructorParameters<typeof PodRigInstantiator>[0]["fsOps"]>>({ ...guardedAgentRefFsOps, readFile: (p: string) => fs.readFileSync(p, "utf-8"), exists: (p: string) => fs.existsSync(p) }),
      adapters: { "claude-code": adapter },
      tmuxAdapter: tmux,
      onboardingEnabledResolver: () => false,
    })));
    service = new SeatLifecycleService(testLifecycleDeps({ ...seatPersistence(db), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), host: fixedHostEnvironment(),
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

  async function launchRig(opts?: { record?: boolean }) {
    const realSpec = fs.realpathSync(linkSpec);
    const outcome = await inst.instantiate(fs.readFileSync(realSpec, "utf-8"), path.dirname(realSpec), {
      cwdOverride: workdir,
      ...(opts?.record === false ? {} : { specSourcePath: linkSpec }),
    });
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    if (!outcome.ok) throw new Error("launch failed");
    const node = must(must(rigRepo.getRig(outcome.result.rigId)).nodes[0]);
    delivered = [];
    return { rigId: outcome.result.rigId, nodeId: node.id, sessionName: "dev-impl@team" };
  }

  const releaseOf = (files: ResolvedStartupFile[]) => files
    .filter((f) => f.path === "guidance/role.md" || f.path === "CULTURE.md")
    .map((f) => {
      const sha = ["aaaaaaa", "bbbbbbb", "ccccccc"].find((s) => f.absolutePath.includes(`${path.sep}${s}${path.sep}`));
      return `${f.path}:${sha ? must(sha[0]).toUpperCase() : f.absolutePath}`;
    })
    .sort();
  const storedFiles = (nodeId: string) => JSON.parse((db.prepare("SELECT resolved_files_json FROM node_startup_context WHERE node_id = ?").get(nodeId) as { resolved_files_json: string }).resolved_files_json) as ResolvedStartupFile[];
  const nodeVersion = (nodeId: string) => (db.prepare("SELECT resolved_spec_version AS v FROM nodes WHERE id = ?").get(nodeId) as { v: string }).v;
  const retarget = (sha: string) => { fs.unlinkSync(current); fs.symlinkSync(path.join(root, "releases", sha), current); };
  const down = async (rigId: string) => {
    const result = await new RigTeardownOrchestrator({ platform: process.platform, sessionRecords: new SqliteSessionRecords(db), storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles, rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo), tmuxAdapter: tmux, snapshotCapture, eventBus }).teardown(mintRigId(rigId));
    expect(result.snapshotId, JSON.stringify(result)).toBeTruthy();
    delivered = [];
    return must(result.snapshotId);
  };
  const restoreFrom = (snapshotId: string, opts: { fresh?: boolean; startupFrom?: StartupFrom } = {}) => restore.restore(snapshotId, {
    adapters: { "claude-code": adapter },
    fsOps: { exists: (p: string) => fs.existsSync(p) },
    ...(opts.fresh === false ? {} : { freshLogicalIds: [mintLogicalId("dev.impl")] }),
    ...(opts.startupFrom ? { startupFrom: opts.startupFrom } : {}),
  });
  /** The seat's entry in the last restore.completed event: what anything reading events sees. */
  const eventSeat = () => {
    const row = db.prepare("SELECT payload FROM events WHERE type = 'restore.completed' ORDER BY seq DESC LIMIT 1").get() as { payload: string };
    return must(((JSON.parse(row.payload) as { result: { nodes: { logicalId: string; startupSource?: unknown }[] } }).result.nodes).find((n) => n.logicalId === "dev.impl"));
  };
  const specB = () => ({ kind: "spec", specSource: linkSpec, specPath: path.join(root, "releases", "bbbbbbb", "rigs", "team", "rig.yaml"), previousSpecVersion: "1.0.0", specVersion: "2.0.0" });
  const seatResult = (outcome: Awaited<ReturnType<RestoreOrchestrator["restore"]>>) => {
    expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
    if (!outcome.ok) throw new Error("restore refused");
    return must(outcome.result.nodes.find((n) => n.logicalId === "dev.impl"));
  };

  it("`rig up --existing --fresh <seat>` delivers the release the library link points at now, and records it", async () => {
    const seat = await launchRig();
    const snapshotId = await down(seat.rigId);
    retarget("bbbbbbb");

    const node = seatResult(await restoreFrom(snapshotId));

    expect(node.status, JSON.stringify(node)).toBe("fresh-primed");
    expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:B", "guidance/role.md:B"]);
    expect(releaseOf(storedFiles(seat.nodeId))).toEqual(["CULTURE.md:B", "guidance/role.md:B"]);
    expect(nodeVersion(seat.nodeId)).toBe("2.0.0");
    // Review must-fix 1: the result and the event say where the files came from and that the agent moved 1.0.0 -> 2.0.0.
    expect(node.startupSource).toEqual(specB());
    expect(eventSeat().startupSource).toEqual(specB());
  });

  // Jim's scope (2026-10-20): only a seat listed with --fresh re-reads the spec. A seat the restore starts fresh for
  // another reason (its restore policy, no history, a checkpoint rebuild) comes back on its saved setup, as at base.
  it.each(["relaunch_fresh", "checkpoint_only"])("a seat fresh by restore policy %s, not listed with --fresh, does not re-read: its version is unchanged", async (policy) => {
    const seat = await launchRig();
    db.prepare("UPDATE sessions SET restore_policy = ? WHERE node_id = ?").run(policy, seat.nodeId);
    const snapshotId = await down(seat.rigId);
    retarget("bbbbbbb");
    const reads = vi.spyOn(inst, "readSeatStartupFromSpec");

    const node = seatResult(await restoreFrom(snapshotId, { fresh: false }));

    expect(node.status, JSON.stringify(node)).toBe("fresh-primed");
    expect(reads).not.toHaveBeenCalled();
    expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:A", "guidance/role.md:A"]);
    expect(releaseOf(storedFiles(seat.nodeId))).toEqual(["CULTURE.md:A", "guidance/role.md:A"]);
    expect(nodeVersion(seat.nodeId)).toBe("1.0.0");
    // The output stays honest about where its files came from.
    expect(node.startupSource).toEqual({ kind: "stored", reason: "not_fresh_listed" });
    expect(eventSeat().startupSource).toEqual({ kind: "stored", reason: "not_fresh_listed" });
  });

  // The reviewer's probes PA2 / PA3 (rev-of32s3-probes.test.ts): both came up at base and must come up again for a seat
  // not listed with --fresh. Listed with --fresh, the same seat re-reads and is refused before its launch.
  const changedProfile = () => {
    const relB = path.join(root, "releases", "bbbbbbb", "rigs", "team");
    fs.writeFileSync(path.join(relB, "rig.yaml"), RIG().replace("profile: default", "profile: other"));
    fs.writeFileSync(path.join(relB, "agents", "impl", "agent.yaml"), AGENT("2.0.0").replace("  default: {}", "  default: {}\n  other: {}"));
    retarget("bbbbbbb");
  };
  const linkGone = () => { fs.unlinkSync(path.join(root, "library", "team")); };
  it.each([
    ["PA2 its spec now declares another profile", changedProfile, "profile other (seat: default)"],
    ["PA3 its recorded spec link is gone", linkGone, "no longer exists"],
  ] as const)("%s: a policy-fresh seat still comes up on its saved setup; listed with --fresh it is refused", async (_label, damage, reason) => {
    const seat = await launchRig();
    db.prepare("UPDATE sessions SET restore_policy = 'checkpoint_only' WHERE node_id = ?").run(seat.nodeId);
    const snapshotId = await down(seat.rigId);
    damage();

    const routine = seatResult(await restoreFrom(snapshotId, { fresh: false }));
    expect(routine.status, JSON.stringify(routine)).toBe("fresh-primed");
    expect(routine.error).toBeUndefined();
    expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:A", "guidance/role.md:A"]);

    await down(seat.rigId);
    const listed = seatResult(await restoreFrom(snapshotId));
    expect(listed.status).toBe("failed");
    expect(listed.error).toContain(reason);
    expect(listed.error).toContain("No session was started");
  });

  // OF-103: the recorded source is judged again at the restore's read, by the rules `rig spec-source set` applies. A rig
  // recorded by `rig up` before OF-102 (any path), or a link retargeted after `set`, is not trusted for having been recorded.
  // Only a seat listed with --fresh reads it, so a seat not listed still comes up on its saved setup. Restore-check predicts
  // the same refusal through the same decision (restore-check-predicts-skill-conflict.test.ts, OF-103 row).
  it("OF-103: a recorded source outside every trusted root refuses a seat listed with --fresh before launch; a seat not listed still comes up on its saved setup", async () => {
    const seat = await launchRig();
    db.prepare("UPDATE sessions SET restore_policy = 'checkpoint_only' WHERE node_id = ?").run(seat.nodeId);
    const snapshotId = await down(seat.rigId);
    retarget("bbbbbbb");
    trustedRoots = [];

    const routine = seatResult(await restoreFrom(snapshotId, { fresh: false }));
    expect(routine.status, JSON.stringify(routine)).toBe("fresh-primed");
    expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:A", "guidance/role.md:A"]);

    await down(seat.rigId);
    const listed = seatResult(await restoreFrom(snapshotId));
    expect(listed.status).toBe("failed");
    expect(listed.error).toContain("not trusted for a fresh launch");
    expect(listed.error).toContain(linkSpec);
    expect(listed.error).toContain("No session was started");
    expect(releaseOf(delivered.flat())).toEqual([]);
    expect(releaseOf(storedFiles(seat.nodeId))).toEqual(["CULTURE.md:A", "guidance/role.md:A"]);
  });

  // A seat not listed is validated before the restore exactly as at base, but on what it will replay: its own saved
  // setup. A required file that setup names is gone, so the whole restore is not attempted (base's D1/D4 gate).
  it("a seat not listed with --fresh is pre-validated on its own saved setup, as base validated what it replayed", async () => {
    const seat = await launchRig();
    db.prepare("UPDATE sessions SET restore_policy = 'checkpoint_only' WHERE node_id = ?").run(seat.nodeId);
    const snapshotId = await down(seat.rigId);
    const gone = path.join(root, "gone", "role.md");
    const saved = storedFiles(seat.nodeId).map((f) => (f.path === "guidance/role.md" ? { ...f, absolutePath: gone } : f));
    db.prepare("UPDATE node_startup_context SET resolved_files_json = ? WHERE node_id = ?").run(JSON.stringify(saved), seat.nodeId);

    const outcome = await restoreFrom(snapshotId, { fresh: false });

    expect(outcome.ok).toBe(false);
    expect(!outcome.ok && outcome.code).toBe("pre_restore_validation_failed");
    expect(!outcome.ok && "result" in outcome && JSON.stringify(outcome.result)).toContain(gone);
    expect(delivered).toEqual([]);
  });

  // The snapshot-hazard fix holds for every fresh seat, listed or not: a policy-fresh seat restored from an older
  // snapshot comes back on its own newer saved setup, not the snapshot's copy.
  it("the snapshot hazard is fixed for a seat not listed with --fresh too", async () => {
    const seat = await launchRig();
    db.prepare("UPDATE sessions SET restore_policy = 'checkpoint_only' WHERE node_id = ?").run(seat.nodeId);
    const oldSnapshot = snapshotCapture.captureSnapshot(seat.rigId, "manual").id;
    retarget("bbbbbbb");
    const fresh = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "release b" });
    expect(fresh.ok, JSON.stringify(fresh)).toBe(true);
    await down(seat.rigId);
    retarget("ccccccc");

    const node = seatResult(await restoreFrom(oldSnapshot, { fresh: false }));

    expect(node.status, JSON.stringify(node)).toBe("fresh-primed");
    expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:B", "guidance/role.md:B"]);
    expect(releaseOf(storedFiles(seat.nodeId))).toEqual(["CULTURE.md:B", "guidance/role.md:B"]);
    expect(nodeVersion(seat.nodeId)).toBe("2.0.0");
  });

  // The reviewer's PC1: at base a fresh restore reinstalled a skill entry from the saved selection. A seat not listed
  // with --fresh still does (its saved setup is replayed as before); a --fresh seat follows `rig seat launch --fresh`.
  it.each([[false, true], [true, false]] as const)("listed with --fresh %s: the saved skill entry is projected %s", async (listed, projectedSkill) => {
    const seat = await launchRig({ record: false });
    db.prepare("UPDATE sessions SET restore_policy = 'checkpoint_only' WHERE node_id = ?").run(seat.nodeId);
    const skillDir = path.join(root, "skills-src", "probe-skill");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: probe-skill\ndescription: probe\n---\n");
    const row = db.prepare("SELECT projection_entries_json FROM node_startup_context WHERE node_id = ?").get(seat.nodeId) as { projection_entries_json: string };
    const entries = JSON.parse(row.projection_entries_json) as unknown[];
    entries.push({ category: "skill", effectiveId: "probe-skill", sourceSpec: "agent", sourcePath: path.dirname(skillDir), resourcePath: "probe-skill", absolutePath: skillDir });
    db.prepare("UPDATE node_startup_context SET projection_entries_json = ? WHERE node_id = ?").run(JSON.stringify(entries), seat.nodeId);
    const projected: string[] = [];
    adapter.project = (plan) => { projected.push(...plan.entries.map((e) => `${e.category}:${e.effectiveId}`)); return Promise.resolve({ projected: [], skipped: [], failed: [] }); };
    const snapshotId = await down(seat.rigId);

    const node = seatResult(await restoreFrom(snapshotId, { fresh: listed }));

    expect(node.status, JSON.stringify(node)).toBe("fresh-primed");
    expect(projected.includes("skill:probe-skill")).toBe(projectedSkill);
  });

  it("an exact resume never re-reads and keeps the saved context", async () => {
    const seat = await launchRig();
    const snapshotId = await down(seat.rigId);
    retarget("bbbbbbb");
    const reads = vi.spyOn(inst, "readSeatStartupFromSpec");

    const outcome = await restoreFrom(snapshotId, { fresh: false });

    expect(reads).not.toHaveBeenCalled();
    // A resumed seat was given nothing new, so it names no startup source.
    expect(outcome.ok && outcome.result.nodes.every((n) => n.startupSource === undefined)).toBe(true);
    expect(releaseOf(storedFiles(seat.nodeId))).toEqual(["CULTURE.md:A", "guidance/role.md:A"]);
    expect(nodeVersion(seat.nodeId)).toBe("1.0.0");
  });

  it("a snapshot whose saved files were deleted does not block a fresh seat that re-reads", async () => {
    const seat = await launchRig();
    const snapshotId = await down(seat.rigId);
    retarget("bbbbbbb");
    fs.rmSync(path.join(root, "releases", "aaaaaaa"), { recursive: true });

    const node = seatResult(await restoreFrom(snapshotId));

    expect(node.status, JSON.stringify(node)).toBe("fresh-primed");
    expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:B", "guidance/role.md:B"]);
  });

  it("a spec that can no longer start the seat refuses it before launch, with the stored escape", async () => {
    const seat = await launchRig();
    const snapshotId = await down(seat.rigId);
    retarget("bbbbbbb");
    fs.rmSync(path.join(root, "releases", "bbbbbbb", "rigs", "team", "agents", "impl", "guidance", "role.md"));
    const createSessionMock = Reflect.get(tmux, "createSession") as ReturnType<typeof vi.fn>;
    const created = createSessionMock.mock.calls.length;

    const node = seatResult(await restoreFrom(snapshotId));

    expect(node.status).toBe("failed");
    expect(node.error).toContain(linkSpec);
    expect(node.error).toContain("required startup file guidance/role.md");
    expect(node.error).toContain(`rig seat launch 'dev.impl@team' --fresh --startup-from stored --reason "<why>"`);
    // Refused before launch: no session was created and nothing was delivered or saved.
    expect(createSessionMock.mock.calls.length).toBe(created);
    expect(delivered).toEqual([]);
    expect(releaseOf(storedFiles(seat.nodeId))).toEqual(["CULTURE.md:A", "guidance/role.md:A"]);
  });

  it("`--startup-from stored` replays the seat's saved files, not the snapshot's older copy", async () => {
    const seat = await launchRig();
    const oldSnapshot = snapshotCapture.captureSnapshot(seat.rigId, "manual").id;
    retarget("bbbbbbb");
    const fresh = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "release b" });
    expect(fresh.ok, JSON.stringify(fresh)).toBe(true);
    await down(seat.rigId);
    retarget("ccccccc");

    const node = seatResult(await restoreFrom(oldSnapshot, { startupFrom: "stored" }));

    expect(node.status, JSON.stringify(node)).toBe("fresh-primed");
    expect(node.startupSource).toEqual({ kind: "stored", reason: "requested" });
    expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:B", "guidance/role.md:B"]);
    expect(releaseOf(storedFiles(seat.nodeId))).toEqual(["CULTURE.md:B", "guidance/role.md:B"]);
    expect(nodeVersion(seat.nodeId)).toBe("2.0.0");
  });

  it("the snapshot hazard: restoring an older snapshot never writes its startup files over a newer re-read", async () => {
    const seat = await launchRig();
    const oldSnapshot = snapshotCapture.captureSnapshot(seat.rigId, "manual").id;
    retarget("bbbbbbb");
    const fresh = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "release b" });
    expect(fresh.ok, JSON.stringify(fresh)).toBe(true);
    await down(seat.rigId);

    const node = seatResult(await restoreFrom(oldSnapshot));

    expect(node.status, JSON.stringify(node)).toBe("fresh-primed");
    expect(releaseOf(storedFiles(seat.nodeId))).toEqual(["CULTURE.md:B", "guidance/role.md:B"]);
    expect(nodeVersion(seat.nodeId)).toBe("2.0.0");
  });

  it("a restore whose launch fails keeps the seat's saved context", async () => {
    const seat = await launchRig();
    const oldSnapshot = snapshotCapture.captureSnapshot(seat.rigId, "manual").id;
    retarget("bbbbbbb");
    const fresh = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "release b" });
    expect(fresh.ok, JSON.stringify(fresh)).toBe(true);
    await down(seat.rigId);
    retarget("ccccccc");
    adapter.launchHarness = () => Promise.resolve({ ok: false, error: "fixture: harness refused" });

    const node = seatResult(await restoreFrom(oldSnapshot));

    expect(node.status).toBe("failed");
    expect(releaseOf(storedFiles(seat.nodeId))).toEqual(["CULTURE.md:B", "guidance/role.md:B"]);
    expect(nodeVersion(seat.nodeId)).toBe("2.0.0");
  });

  it("a rig with no recorded source replays the seat's saved files and says so", async () => {
    const seat = await launchRig({ record: false });
    const snapshotId = await down(seat.rigId);
    retarget("bbbbbbb");

    const outcome = await restoreFrom(snapshotId);
    const node = seatResult(outcome);

    expect(node.status, JSON.stringify(node)).toBe("fresh-primed");
    expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:A", "guidance/role.md:A"]);
    expect(outcome.ok && outcome.result.warnings.some((w) => w.includes("dev.impl") && w.includes("records no spec source"))).toBe(true);
    expect(node.startupSource).toEqual({ kind: "stored", reason: "no_recorded_source" });
  });

  // Review must-fix 3 / N4: a saved context the strict reader cannot read is not a dead end. Restore replays the
  // snapshot's copy (as before stage 3), says so, and the launch saves a readable context again.
  it("a seat whose saved startup context cannot be read comes up from the snapshot's copy, says so, and is healed", async () => {
    const seat = await launchRig({ record: false });
    const snapshotId = await down(seat.rigId);
    db.prepare("UPDATE node_startup_context SET projection_entries_json = ? WHERE node_id = ?").run(JSON.stringify([{ category: "memory" }]), seat.nodeId);

    const outcome = await restoreFrom(snapshotId);
    const node = seatResult(outcome);

    expect(node.status, JSON.stringify(node)).toBe("fresh-primed");
    expect(node.startupSource).toEqual({ kind: "snapshot", reason: "saved_context_unreadable" });
    expect(eventSeat().startupSource).toEqual({ kind: "snapshot", reason: "saved_context_unreadable" });
    expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:A", "guidance/role.md:A"]);
    // OF-36: the warning names the snapshot whose copy is replayed (here the restored one: it was taken before the break).
    expect(outcome.ok && outcome.result.warnings.some((w) => w.includes("dev.impl") && w.includes("cannot be used") && w.includes(`replays the copy of its startup files saved in snapshot ${snapshotId}`))).toBe(true);
    expect((JSON.parse((db.prepare("SELECT projection_entries_json AS e FROM node_startup_context WHERE node_id = ?").get(seat.nodeId) as { e: string }).e) as { category: string }[])
      .some((e) => e.category === "memory")).toBe(false);
  });

  // N-C2. The refusal's guidance is what an operator types next, so each claim in it was measured: `rig launch` (the
  // path launchSingleNode serves) against the restore path `rig up --existing --fresh <seat> --startup-from stored`,
  // for a context that is JSON of the wrong shape and for one that is not JSON, under both restore policies.
  const malformed = (nodeId: string, how: "shape" | "json") => {
    if (how === "shape") db.prepare("UPDATE node_startup_context SET projection_entries_json = ? WHERE node_id = ?").run(JSON.stringify([{ category: "memory" }]), nodeId);
    else db.prepare("UPDATE node_startup_context SET resolved_files_json = ? WHERE node_id = ?").run("{not json", nodeId);
  };
  const storedReads = (nodeId: string) => { const r = readStoredStartupContext(new SqliteSeatStartupRecords(db), mintNodeId(nodeId), "."); return r.ok ? "ok" : r.refusal.code; };
  const launchWithoutFresh = (rigId: string) => restore.launchSingleNode(mintRigId(rigId), mintLogicalId("dev.impl"), { adapters: { "claude-code": adapter }, fsOps: { exists: (p: string) => fs.existsSync(p) } });

  // N-C2, review of f55023a1: the advice depends on what the refusal knows. Restated here independently of the source.
  // One row per way the saved context can be unreadable (the five `malformedStartupContext` shape sites, plus not JSON).
  const SHAPE_VARIANTS: [string, string, string][] = [
    ["bad projection entry", "projection_entries_json", JSON.stringify([{ category: "memory" }])],
    ["R1 not-array projection entries", "projection_entries_json", "{}"],
    ["R1 not-array resolved files", "resolved_files_json", "{}"],
    ["R1 not-array startup actions", "startup_actions_json", "{}"],
    ["R1 null projection entries", "projection_entries_json", "null"],
    ["R1 blank runtime", "runtime", " "],
    ["bad resolved file", "resolved_files_json", JSON.stringify([{ path: 1 }])],
    ["R3 bad startup action (D5)", "startup_actions_json", JSON.stringify([{ type: "x" }])],
    ["bad startup proof", "startup_actions_json", JSON.stringify([{ type: "startup_proof", value: "bogus", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true }])],
  ];
  const JSON_VARIANTS: [string, string, string][] = [
    ["not JSON", "resolved_files_json", "{not json"],
    ["empty string", "projection_entries_json", ""],
  ];
  const corrupt = (nodeId: string, column: string, value: string) => { db.prepare(`UPDATE node_startup_context SET ${column} = ? WHERE node_id = ?`).run(value, nodeId); };
  // OF-36 rewrote the restore half of this advice: restore now passes over a copy it cannot use and replays the newest
  // valid one, or refuses the seat (restore-own-row-fallback.test.ts; the commands are run in the CLI integration test).
  // OF-36 Q1: `rig down` snapshots the rig with no copy for a seat whose context is not JSON, so both kinds of damage
  // get the same restore route; only the clause about rig down's snapshot differs.
  const VIA_RESTORE = (rigId: string, notJson: boolean) => `A restore that starts this seat fresh replays the newest snapshot copy of its startup files that is valid and saves it as its new context: rig down ${rigId}, then rig up 'team' --existing --fresh 'dev.impl' --startup-from stored (this stops and restarts every seat; the snapshot rig down takes ${notJson ? "holds no copy of this context" : "carries the damage"} and is passed over). If no snapshot holds a valid copy, that restore refuses this seat and starts nothing for it; then the saved row has to be repaired outside restore. Note that rig launch ${rigId} dev.impl on its own resumes a seat that has a resume token under the default restore policy (resume_if_possible), delivers nothing and leaves the context unreadable.`;
  const VIA_RESTORE_SHAPE = (rigId: string) => VIA_RESTORE(rigId, false);
  const VIA_RESTORE_JSON = (rigId: string) => VIA_RESTORE(rigId, true);
  // OF-36 Q2: the advice opens with the snapshot route; these rows take no snapshot, so it says there is none.
  const NO_SNAPSHOT_COPY = "No snapshot of this rig holds a valid copy of this seat's startup files. ";
  const SPEC_ROUTE_ADVICE = (rigId: string, notJson: boolean) => `${NO_SNAPSHOT_COPY}Or start it from the rig's recorded spec instead: rig seat launch 'dev.impl@team' --fresh --stop --reason "<why>". That re-reads the spec and delivers the spec's current startup files, not the saved ones, saves them as the seat's new context, and leaves the other seats running. If the spec can no longer start the seat, that launch is refused and changes nothing. ${notJson ? VIA_RESTORE_JSON(rigId) : VIA_RESTORE_SHAPE(rigId)}`;

  const NO_SPEC_SHAPE_ADVICE = (rigId: string) => `The saved startup context is not a valid startup setup, and there is no spec to re-read for this seat. ${NO_SNAPSHOT_COPY}${VIA_RESTORE_SHAPE(rigId)}`;
  for (const [name, column, value] of [...SHAPE_VARIANTS, ...JSON_VARIANTS]) {
    it(`${name}, spec recorded and --startup-from stored: names \`rig seat launch --fresh --stop\` (spec's current files), and that command heals the row`, async () => {
      const seat = await launchRig();
      corrupt(seat.nodeId, column, value);

      const refused = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "unreadable", startupFrom: "stored" });
      expect(refused).toMatchObject({ ok: false, code: "startup_context_malformed" });
      expect(!refused.ok && refused.guidance).toBe(SPEC_ROUTE_ADVICE(seat.rigId, JSON_VARIANTS.some(([n]) => n === name)));

      // The command the guidance names, exactly: default --startup-from spec.
      delivered = [];
      const healed = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "probe-spec" });
      expect(healed.ok, JSON.stringify(healed)).toBe(true);
      expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:A", "guidance/role.md:A"]);
      expect(storedReads(seat.nodeId)).toBe("ok");
      const again = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "again", startupFrom: "stored" });
      expect(again.ok, JSON.stringify(again)).toBe(true);
    });
  }

  for (const [name, column, value] of SHAPE_VARIANTS) {
    it(`${name}, no spec recorded: names rig down + rig up --existing --fresh --startup-from stored (newest valid snapshot copy), and never the looping rig launch`, async () => {
      const seat = await launchRig({ record: false });
      corrupt(seat.nodeId, column, value);

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "unreadable" });

      expect(result).toMatchObject({ ok: false, code: "startup_context_malformed" });
      expect(!result.ok && result.guidance).toBe(NO_SPEC_SHAPE_ADVICE(seat.rigId));
    });
  }

  for (const [name, column, value] of JSON_VARIANTS) {
    it(`${name}, no spec recorded: names rig down + rig up --existing --fresh --startup-from stored (rig down now snapshots the rig without this copy)`, async () => {
      const seat = await launchRig({ record: false });
      corrupt(seat.nodeId, column, value);

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "unreadable" });

      expect(result).toMatchObject({ ok: false, code: "startup_context_malformed" });
      // N-C2 re-check N5: no restore_error claim. (N2's `rig seat stop` is no longer printed: OF-36 Q1 lets rig down snapshot the rig.)
      expect(!result.ok && result.guidance).toBe(`A column of the saved startup context is not JSON, and there is no spec to re-read for this seat. ${NO_SNAPSHOT_COPY}${VIA_RESTORE_JSON(seat.rigId)}`);
    });
  }

  // OF-107. "Start it from the rig's recorded spec" is not offered when that source is refused as untrusted: the advice
  // would send the operator to a command that is refused. Each site that builds this advice is one row.
  describe("OF-107 advice never offers a start from an untrusted recorded spec", () => {
    it("malformed context, --startup-from stored, spec recorded but untrusted: no spec route in the guidance", async () => {
      const seat = await launchRig();
      corrupt(seat.nodeId, "projection_entries_json", JSON.stringify([{ category: "memory" }]));
      trustedRoots = [];

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "unreadable", startupFrom: "stored" });

      expect(result).toMatchObject({ ok: false, code: "startup_context_malformed" });
      expect(!result.ok && result.guidance).toBe(`The saved startup context is not a valid startup setup, and there is no spec to re-read for this seat. ${NO_SNAPSHOT_COPY}${VIA_RESTORE_SHAPE(seat.rigId)}`);
    });

    it("restore of a seat listed with --fresh --startup-from stored, own row unreadable, no snapshot copy, spec untrusted: the refusal names the trusted-copy route", async () => {
      const seat = await launchRig();
      corrupt(seat.nodeId, "projection_entries_json", JSON.stringify([{ category: "memory" }]));
      const snapshotId = await down(seat.rigId);
      trustedRoots = [];

      const node = seatResult(await restoreFrom(snapshotId, { startupFrom: "stored" }));

      expect(node.status, JSON.stringify(node)).toBe("failed");
      expect(node.error).toContain("no snapshot of this rig holds a readable copy of its startup files");
      expect(node.error).toContain("recorded spec source is not trusted");
      expect(node.error).toContain(`rig spec-source set ${seat.rigId} <path-to-rig.yaml>`);
      expect(node.error).not.toContain("To start it from the rig's recorded spec instead");
      expect(node.error).toContain("No session was started.");
    });

    // `rig launch` has no pre-restore validation, so it is refused where restore launches the seat (restoreNodeUnisolated).
    it("rig launch of a checkpoint_only seat whose context and snapshot copy are unreadable, spec untrusted: the refusal names the trusted-copy route", async () => {
      const seat = await launchRig();
      db.prepare("UPDATE sessions SET restore_policy = 'checkpoint_only' WHERE node_id = ?").run(seat.nodeId);
      malformed(seat.nodeId, "shape");
      await down(seat.rigId);
      trustedRoots = [];

      const launched = await launchWithoutFresh(seat.rigId);

      const text = JSON.stringify(launched);
      expect(text).toContain("no snapshot of this rig holds a readable copy of its startup files");
      expect(text).toContain(`rig spec-source set ${seat.rigId} <path-to-rig.yaml>`);
      expect(text).not.toContain("To start it from the rig's recorded spec instead");
    });

    it.each([false, true])("rig launch no-copy remedy names its reachable rig handle (duplicate=%s)", async (duplicate) => {
      const seat = await launchRig();
      db.prepare("UPDATE sessions SET restore_policy = 'checkpoint_only' WHERE node_id = ?").run(seat.nodeId);
      malformed(seat.nodeId, "shape");
      await down(seat.rigId);
      if (duplicate) rigRepo.createRig("team");

      const launched = await launchWithoutFresh(seat.rigId);
      const error = launched.launched?.[0]?.error;
      expect(error).toContain("no snapshot of this rig holds a readable copy of its startup files");
      expect(error).toContain(`rig seat launch 'dev.impl@${duplicate ? seat.rigId : "team"}' --fresh --reason "<why>"`);
      expect(error).toContain("No session was started.");
    });

    it("control: the same rig launch with a trusted spec still offers the start from the recorded spec", async () => {
      const seat = await launchRig();
      db.prepare("UPDATE sessions SET restore_policy = 'checkpoint_only' WHERE node_id = ?").run(seat.nodeId);
      malformed(seat.nodeId, "shape");
      await down(seat.rigId);

      const launched = await launchWithoutFresh(seat.rigId);

      const text = JSON.stringify(launched);
      expect(text).toContain("To start it from the rig's recorded spec instead");
      expect(text).not.toContain("spec-source set");
    });

    it("a recorded spec whose file is gone is unavailable, not untrusted: the guidance keeps the spec route", async () => {
      const seat = await launchRig();
      corrupt(seat.nodeId, "projection_entries_json", JSON.stringify([{ category: "memory" }]));
      linkGone();

      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "unreadable", startupFrom: "stored" });

      expect(result).toMatchObject({ ok: false, code: "startup_context_malformed" });
      expect(!result.ok && result.guidance).toBe(SPEC_ROUTE_ADVICE(seat.rigId, false));
    });

    it("control: the same refusal with a trusted spec still offers the start from the recorded spec", async () => {
      const seat = await launchRig();
      corrupt(seat.nodeId, "projection_entries_json", JSON.stringify([{ category: "memory" }]));
      const snapshotId = await down(seat.rigId);

      const node = seatResult(await restoreFrom(snapshotId, { startupFrom: "stored" }));

      expect(node.status, JSON.stringify(node)).toBe("failed");
      expect(node.error).toContain("To start it from the rig's recorded spec instead");
      expect(node.error).not.toContain("not trusted");
    });
  });

  // N-C2 re-check N6: the spec-gone refusal offered `--startup-from stored`, whose refusal (the saved row is unreadable)
  // printed the spec route back. When the saved context cannot be used, that escape is not offered.
  it("N6 the recorded spec is gone and the saved context cannot be used: the refusal does not offer --startup-from stored", async () => {
    const seat = await launchRig();
    corrupt(seat.nodeId, "startup_actions_json", JSON.stringify([{ type: "x" }]));
    linkGone();

    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "spec gone" });

    expect(result).toMatchObject({ ok: false, code: "startup_source_unavailable" });
    expect(!result.ok && result.guidance).toBe(`Restore or fix the spec at that path. The seat's saved startup context cannot be used either (Persisted startup context is malformed for node ${seat.nodeId}: startup_actions_json contains an invalid entry.), so rig seat launch --fresh --startup-from stored is refused too.`);
    const stored = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "stored", startupFrom: "stored" });
    expect(stored).toMatchObject({ ok: false, code: "startup_context_malformed" });
  });

  it("N6 control: the recorded spec is gone and the saved context is fine: the refusal still offers --startup-from stored", async () => {
    const seat = await launchRig();
    linkGone();

    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "spec gone" });

    expect(result).toMatchObject({ ok: false, code: "startup_source_unavailable" });
    expect(!result.ok && result.guidance).toContain("or run again with --startup-from stored");
  });

  it("--startup-from stored on a rig that records no spec has no spec route either: the no-spec advice is printed", async () => {
    const seat = await launchRig({ record: false });
    corrupt(seat.nodeId, "startup_actions_json", JSON.stringify([{ type: "x" }]));

    const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "unreadable", startupFrom: "stored" });

    expect(result).toMatchObject({ ok: false, code: "startup_context_malformed" });
    expect(!result.ok && result.guidance).toBe(NO_SPEC_SHAPE_ADVICE(seat.rigId));
  });

  it("a recorded spec that does not declare the seat has no spec route: the no-spec advice is printed", async () => {
    const seat = await launchRig();
    corrupt(seat.nodeId, "startup_actions_json", JSON.stringify([{ type: "x" }]));
    // The spec as it is now drops the seat's agent profile out of the rig: only `rig add`ed seats are undeclared, so
    // model it as the reader reporting `undeclared`.
    const original: unknown = Reflect.get(inst, "readSeatStartupFromSpec");
    Reflect.set(inst, "readSeatStartupFromSpec", () => Promise.resolve({ kind: "undeclared", specSource: linkSpec }));
    try {
      const result = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "unreadable" });
      expect(result).toMatchObject({ ok: false, code: "startup_context_malformed" });
      expect(!result.ok && result.guidance).toBe(NO_SPEC_SHAPE_ADVICE(seat.rigId));
    } finally {
      Reflect.set(inst, "readSeatStartupFromSpec", original);
    }
  });

  it("the guidance holds, shape-invalid context, default policy: rig launch resumes and leaves the context unreadable", async () => {
    const seat = await launchRig({ record: false });
    db.prepare("UPDATE sessions SET restore_policy = 'resume_if_possible' WHERE node_id = ?").run(seat.nodeId);
    await down(seat.rigId);
    malformed(seat.nodeId, "shape");

    const launched = await launchWithoutFresh(seat.rigId);

    expect(launched.ok, JSON.stringify(launched)).toBe(false);
    expect(launched.launched?.[0]?.status).toBe("attention_required");
    expect(releaseOf(delivered.flat())).toEqual([]);
    expect(storedReads(seat.nodeId)).toBe("startup_context_malformed");
  });

  // OF-36: the snapshot `rig down` takes copies the broken row, and restore passes that copy over. With an earlier
  // snapshot it replays that one's copy and heals the row; with none it refuses the seat (it used to replay the damage,
  // which for this shape happened to drop the bad entry).
  it("the guidance holds, shape-invalid context, default policy: rig down then rig up --fresh --startup-from stored replays an earlier snapshot's copy and heals", async () => {
    const seat = await launchRig({ record: false });
    db.prepare("UPDATE sessions SET restore_policy = 'resume_if_possible' WHERE node_id = ?").run(seat.nodeId);
    const first = await restoreFrom(await down(seat.rigId));
    // The newest snapshot taken before the break: that restore's own pre-restore capture.
    const before = first.ok ? first.result.preRestoreSnapshotId : null;
    expect(before).toBeTruthy();
    malformed(seat.nodeId, "shape");
    const snapshotId = await down(seat.rigId);
    delivered = [];

    const outcome = await restoreFrom(snapshotId, { startupFrom: "stored" });
    const node = seatResult(outcome);

    expect(node.status, JSON.stringify(node)).toBe("fresh-primed");
    expect(node.startupSource).toEqual({ kind: "snapshot", reason: "saved_context_unreadable", snapshotId: before });
    expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:A", "guidance/role.md:A"]);
    expect(storedReads(seat.nodeId)).toBe("ok");
  });

  it("the guidance holds, shape-invalid context, no earlier snapshot: rig down then rig up --fresh --startup-from stored refuses the seat and starts nothing", async () => {
    const seat = await launchRig({ record: false });
    malformed(seat.nodeId, "shape");
    const snapshotId = await down(seat.rigId);

    const node = seatResult(await restoreFrom(snapshotId, { startupFrom: "stored" }));

    expect(node.status, JSON.stringify(node)).toBe("failed");
    expect(node.error).toMatch(/^Fresh start refused: dev\.impl: no snapshot of this rig holds a readable copy of its startup files/);
    expect(node.error).toContain("No session was started.");
    expect(releaseOf(delivered.flat())).toEqual([]);
    expect(storedReads(seat.nodeId)).toBe("startup_context_malformed");
  });

  it("the guidance holds, context not JSON, checkpoint_only: rig launch starts it from the snapshot's copy and heals it", async () => {
    const seat = await launchRig({ record: false });
    db.prepare("UPDATE sessions SET restore_policy = 'checkpoint_only' WHERE node_id = ?").run(seat.nodeId);
    await down(seat.rigId);
    malformed(seat.nodeId, "json");

    const launched = await launchWithoutFresh(seat.rigId);

    expect(launched.ok, JSON.stringify(launched)).toBe(true);
    expect(launched.ok && must(launched.launched).map((n) => n.startupSource)).toEqual([{ kind: "snapshot", reason: "saved_context_unreadable" }]);
    expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:A", "guidance/role.md:A"]);
    expect(storedReads(seat.nodeId)).toBe("ok");
  });

  it("the guidance holds, context not JSON, default policy: rig launch resumes and leaves it unreadable", async () => {
    const seat = await launchRig({ record: false });
    db.prepare("UPDATE sessions SET restore_policy = 'resume_if_possible' WHERE node_id = ?").run(seat.nodeId);
    await down(seat.rigId);
    malformed(seat.nodeId, "json");

    const launched = await launchWithoutFresh(seat.rigId);

    expect(launched.ok, JSON.stringify(launched)).toBe(false);
    expect(launched.launched?.[0]?.status).toBe("attention_required");
    expect(releaseOf(delivered.flat())).toEqual([]);
    expect(storedReads(seat.nodeId)).toBe("startup_context_malformed");
  });

  // N-C3: the pre-restore capture no longer throws on a column that is not JSON, so restore reaches the fallback: the
  // snapshot taken before the break holds a valid copy, which is replayed and saved. (It used to end in restore_error.)
  it("context not JSON, earlier snapshot: rig up --existing --fresh --startup-from stored replays its copy and heals", async () => {
    const seat = await launchRig({ record: false });
    const snapshotId = await down(seat.rigId);
    malformed(seat.nodeId, "json");

    const restored = await restoreFrom(snapshotId, { startupFrom: "stored" });
    const node = seatResult(restored);

    expect(node.status, JSON.stringify(node)).toBe("fresh-primed");
    expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:A", "guidance/role.md:A"]);
    expect(storedReads(seat.nodeId)).toBe("ok");
    expect(restored.ok && restored.result.warnings.some((w) => w.includes("the pre-restore snapshot holds no copy of its saved startup context, which is not JSON"))).toBe(true);
  });

  // D5 (reviewer BLK-1; S5 = R3, S2b = R1): `rig down` snapshots the row as it is. OF-36: restore passes that copy over
  // instead of replaying it, so with no earlier snapshot the seat is refused before its launch (it used to come back
  // fresh-primed with the row still broken, or fail after its launch).
  it("rig down then rig up --fresh --startup-from stored, bad startup action (D5), no earlier snapshot: refused, nothing delivered", async () => {
    const seat = await launchRig({ record: false });
    corrupt(seat.nodeId, "startup_actions_json", JSON.stringify([{ type: "x" }]));
    const snapshotId = await down(seat.rigId);

    const node = seatResult(await restoreFrom(snapshotId, { startupFrom: "stored" }));

    expect(node.status, JSON.stringify(node)).toBe("failed");
    expect(node.error).toMatch(/^Fresh start refused: /);
    expect(releaseOf(delivered.flat())).toEqual([]);
    expect(storedReads(seat.nodeId)).toBe("startup_context_malformed");
  });

  it("rig down then rig up --fresh --startup-from stored, not-array resolved files (R1), no earlier snapshot: refused before its launch", async () => {
    const seat = await launchRig({ record: false });
    corrupt(seat.nodeId, "resolved_files_json", "{}");
    const snapshotId = await down(seat.rigId);

    const node = seatResult(await restoreFrom(snapshotId, { startupFrom: "stored" }));

    expect(node.status, JSON.stringify(node)).toBe("failed");
    expect(node.error).toMatch(/^Fresh start refused: /);
    expect(releaseOf(delivered.flat())).toEqual([]);
    expect(storedReads(seat.nodeId)).toBe("startup_context_malformed");
  });

  // --- OF-36 Q2 (Jim, 2026-10-20): `--startup-from snapshot:<id>` names a snapshot's copy explicitly ----------------
  const sessionIds = (nodeId: string) => (db.prepare("SELECT id FROM sessions WHERE node_id = ? ORDER BY id").all(nodeId) as { id: string }[]).map((r) => r.id);
  const snapshotWith = (rigId: string) => snapshotCapture.captureSnapshot(mintRigId(rigId), "manual").id;

  it("Q2 rig seat launch --fresh --startup-from snapshot:<id>: replays that snapshot's copy, saves it, reports it", async () => {
    const seat = await launchRig({ record: false });
    const s1 = snapshotWith(seat.rigId);
    corrupt(seat.nodeId, "startup_actions_json", JSON.stringify([{ type: "x" }]));

    const launched = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "q2", startupFrom: `snapshot:${s1}` });

    expect(launched.ok, JSON.stringify(launched)).toBe(true);
    expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:A", "guidance/role.md:A"]);
    expect(storedReads(seat.nodeId)).toBe("ok");
    expect(launched.ok && launched.startupSource).toEqual({ kind: "snapshot", snapshotId: s1 });
  });

  for (const [name, prepare, expected] of [
    ["the snapshot does not exist", () => "01NOSUCHSNAPSHOT", "does not exist"],
    ["the snapshot belongs to another rig", () => snapshotWith(rigRepo.createRig("other").id), "belongs to another rig"],
    ["the snapshot's copy is broken", (rigId: string, nodeId: string) => { corrupt(nodeId, "resolved_files_json", "{}"); return snapshotWith(rigId); }, "cannot be used: projection entries, resolved files, and startup actions must be arrays"],
    ["the snapshot's copy names another runtime", (rigId: string, nodeId: string) => { corrupt(nodeId, "runtime", "codex"); const id = snapshotWith(rigId); corrupt(nodeId, "runtime", "claude-code"); return id; }, "it names runtime 'codex', not the seat's runtime 'claude-code'"],
    ["the snapshot does not hold the seat", (rigId: string) => {
      const id = snapshotWith(rigId);
      const data = JSON.parse((db.prepare("SELECT data FROM snapshots WHERE id = ?").get(id) as { data: string }).data) as { nodes: { logicalId: string }[] };
      for (const n of data.nodes) n.logicalId = "dev.other";
      db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), id);
      return id;
    }, "does not hold seat dev.impl"],
  ] as const) {
    it(`Q2 refused before anything is stopped when ${name}`, async () => {
      const seat = await launchRig({ record: false });
      const good = snapshotWith(seat.rigId);
      const id = await (prepare as (rigId: string, nodeId: string) => string | Promise<string>)(seat.rigId, seat.nodeId);
      const before = sessionIds(seat.nodeId);

      const refused = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "q2", startupFrom: `snapshot:${id}` });

      expect(refused).toMatchObject({ ok: false, code: "startup_source_unavailable" });
      expect(!refused.ok && refused.message).toContain(expected);
      // The way out names the newest copy that can be used (the one taken first; for the broken-copy row the second
      // snapshot is newer but unusable).
      expect(!refused.ok && refused.guidance).toContain(`--startup-from snapshot:${good}.`);
      expect(sessionIds(seat.nodeId), "nothing was stopped or launched").toEqual(before);
      expect(delivered).toEqual([]);
    });
  }

  it("Q2 rig up --existing --fresh <seat> --startup-from snapshot:<id>: the listed seat replays that copy", async () => {
    const seat = await launchRig({ record: false });
    const s1 = snapshotWith(seat.rigId);
    corrupt(seat.nodeId, "projection_entries_json", "{}");
    const snapshotId = await down(seat.rigId);

    const outcome = await restoreFrom(snapshotId, { startupFrom: `snapshot:${s1}` });
    const node = seatResult(outcome);

    expect(node.status, JSON.stringify(node)).toBe("fresh-primed");
    expect(node.startupSource).toEqual({ kind: "snapshot", reason: "requested", snapshotId: s1 });
    expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:A", "guidance/role.md:A"]);
    expect(storedReads(seat.nodeId)).toBe("ok");
  });

  it("Q2 rig up --existing --fresh <seat> --startup-from snapshot:<id> with an unusable copy: the seat is refused before its launch", async () => {
    const seat = await launchRig({ record: false });
    const snapshotId = await down(seat.rigId);
    const foreign = snapshotWith(rigRepo.createRig("other").id);

    const outcome = await restoreFrom(snapshotId, { startupFrom: `snapshot:${foreign}` });
    const node = seatResult(outcome);

    expect(node.status).toBe("failed");
    expect(node.error).toMatch(new RegExp(`^Fresh start refused: Snapshot ${foreign} belongs to another rig, not this seat's\\. `));
    // The newest copy that can be used is the one this restore's own pre-restore capture just took.
    expect(outcome.ok && node.error).toContain(`--startup-from snapshot:${outcome.ok ? fixtureOptionalText(outcome.result.preRestoreSnapshotId) : "?"}.`);
    expect(releaseOf(delivered.flat())).toEqual([]);
  });

  it("Q2 the unreadable-context refusal names the snapshot route when a snapshot holds a valid copy", async () => {
    const seat = await launchRig({ record: false });
    const s1 = snapshotWith(seat.rigId);
    corrupt(seat.nodeId, "startup_actions_json", JSON.stringify([{ type: "x" }]));
    const created = (db.prepare("SELECT created_at FROM snapshots WHERE id = ?").get(s1) as { created_at: string }).created_at;

    const refused = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "unreadable" });

    expect(refused).toMatchObject({ ok: false, code: "startup_context_malformed" });
    expect(!refused.ok && refused.guidance).toBe(`The saved startup context is not a valid startup setup, and there is no spec to re-read for this seat. To start only this seat from the newest snapshot copy of its startup files that is valid, leaving the other seats running: rig seat launch 'dev.impl@team' --fresh --stop --startup-from snapshot:${s1} --reason "<why>" (snapshot ${s1}, manual, taken ${created}; the launch saves that copy as the seat's new context). ${VIA_RESTORE_SHAPE(seat.rigId)}`);
    // The command it names, exactly: heals the row and leaves the stored launch readable again.
    const healed = await service.launchFresh({ seatRef: seat.sessionName, fresh: true, stop: true, reason: "probe", startupFrom: `snapshot:${s1}` });
    expect(healed.ok, JSON.stringify(healed)).toBe(true);
    expect(storedReads(seat.nodeId)).toBe("ok");
  });

  // Reviewer's PIN-M7 (review of fc2d5b96, rev-of32s3-pin.test.ts), adopted as written.
  it("PIN-M7 a seat refused before launch gets its prior binding and session states back", async () => {
    const seat = await launchRig();
    db.prepare("UPDATE sessions SET restore_policy = 'checkpoint_only' WHERE node_id = ?").run(seat.nodeId);
    const snapshotId = await down(seat.rigId);
    // A seat that was bound and detached (not exited) when the restore began.
    seedSeatBinding(sessionRegistry, seat.nodeId, { tmuxSession: "dev-impl@team" });
    const latest = db.prepare("SELECT id FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(seat.nodeId) as { id: string };
    forceSessionStatus(sessionRegistry, latest.id, "detached");
    fs.unlinkSync(path.join(root, "library", "team"));
    const before = { binding: sessionRegistry.getBindingForNode(seat.nodeId)?.tmuxSession ?? null,
      statuses: db.prepare("SELECT id, status FROM sessions WHERE node_id = ? ORDER BY id").all(seat.nodeId) };
    // Jim's scope: only a --fresh seat can be refused before its launch, so the pin restores it listed.
    const node = seatResult(await restoreFrom(snapshotId));
    expect(node.status).toBe("failed");
    expect(node.error).toContain("Fresh start refused");
    const after = { binding: sessionRegistry.getBindingForNode(seat.nodeId)?.tmuxSession ?? null,
      statuses: db.prepare("SELECT id, status FROM sessions WHERE node_id = ? ORDER BY id").all(seat.nodeId) };
    expect(before.binding).toBe("dev-impl@team");
    expect(after).toEqual(before);
  });

  // The guidance check after the launch asks whether the seat's CLAUDE.md holds the blocks the seat was GIVEN (here
  // release B's), not the blocks the snapshot's older selection names: release A also merged an SOP that B dropped.
  it("the post-restore guidance check looks for what the seat was given, not the snapshot's older selection", async () => {
    const agentA = path.join(root, "releases", "aaaaaaa", "rigs", "team", "agents", "impl");
    fs.writeFileSync(path.join(agentA, "guidance", "sop.md"), "# sop 1.0.0\n");
    fs.writeFileSync(path.join(agentA, "agent.yaml"), AGENT("1.0.0").replace("  actions: []", "    - path: guidance/sop.md\n      delivery_hint: guidance_merge\n      required: false\n  actions: []"));
    const seat = await launchRig();
    expect(storedFiles(seat.nodeId).some((f) => f.path === "guidance/sop.md")).toBe(true);
    const snapshotId = await down(seat.rigId);
    retarget("bbbbbbb");

    const outcome = await restoreFrom(snapshotId);
    const node = seatResult(outcome);

    expect(node.status, JSON.stringify(node)).toBe("fresh-primed");
    expect(releaseOf(delivered.flat())).toEqual(["CULTURE.md:B", "guidance/role.md:B"]);
    expect(node.guidanceGaps).toBeUndefined();
    expect(outcome.ok && outcome.result.warnings.some((w) => w.includes("running without part of its guidance"))).toBe(false);
  });

  it("under --startup-from stored, a seat left awaiting a decision is told the stored command", async () => {
    const seat = await launchRig();
    db.prepare("UPDATE sessions SET resume_token = NULL WHERE node_id = ?").run(seat.nodeId);
    const snapshotId = await down(seat.rigId);

    const node = seatResult(await restoreFrom(snapshotId, { fresh: false, startupFrom: "stored" }));

    expect(node.status).toBe("awaiting-decision");
    expect(node.error).toContain(`rig seat launch 'dev.impl@team' --fresh --startup-from stored --reason "<why>"`);
  });
});
