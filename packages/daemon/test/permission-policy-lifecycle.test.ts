import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeRestoreOrchestrator } from "../src/adapters/sqlite-restore-composition.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { admitAnyTask } from "./helpers/admit-any-task.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { senderAlias } from "./helpers/sender-alias.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { mockShellCommand } from "./helpers/shell-command-mock.js";
// OPR.0.4.8.3 Seam B — Guard-correction lifecycle pins (NOT-CLEAR at 9e94c274), RED-first.
// Production-altitude proofs for the four findings:
//   F1: rig-level custom provenance is restart-complete (organic seats, structured
//       add-member with a DIFFERENT operation root, successor continuity).
//   F2: materialize-time provenance writes are load-bearing (a real write failure fails
//       the operation — never a silent partial commit).
//   F3: unreadable custom content at restore uses the PERSISTED posture, never a silent
//       floor.
//   F4: real RestoreOrchestrator restores (legacy + pod-aware altitude: the resume adapter
//       receives the posture) + real adapter COMMAND pins for floor/full_bypass on all
//       three harnesses incl. the Codex native-fork path (Pi wording = resource trust).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { createFullTestDb, createTestApp, migrationsForFullTestDb } from "./helpers/test-app.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { SqliteNodeLauncherStorage } from "../src/adapters/sqlite-node-launcher-storage.js";
import { ClaudeCodeAdapter, type ClaudeAdapterFsOps } from "../src/adapters/claude-code-adapter.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import type { ClaudeResumeAdapter, ResumeResult } from "../src/adapters/claude-resume.js";
import type { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";
import type { NodeBinding, RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { claudePostureFlag, codexPostureArg, piTrust } from "../src/adapters/yolo-mode.js";
import { observeClaudePermission } from "../src/domain/permission-drift.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";
import { probeSessionFromHasSession } from "./helpers/probe-from-has-session.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
// OF-69: launch refuses a seat folder that does not exist, so the fixture seats get a real one.
const SEAT_DIR = existingRigRoot("seat");

const CUSTOM_POLICY = `---
policy_schema_version: 1
name: operator-full
source: custom
description: full-bypass flag policy (Seam-A-complete fixture)
surface: flag
launch_posture: full_bypass
---
# Operator full
`;

const DECLARING_ROOT = existingRigRoot("original-root");

function agentYaml(name: string): string {
  return `name: ${name}\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []`;
}

function fsOps(policyReadable = true) {
  return {
    readFile: (p: string) => {
      if (p.includes("agents/impl")) return agentYaml("impl");
      if (p.includes("policies/operator-full.md")) {
        if (!policyReadable) throw new Error("EACCES: unreadable");
        return CUSTOM_POLICY;
      }
      throw new Error(`Not found: ${p}`);
    },
    exists: (p: string) => p.includes("agents/impl") || (policyReadable && p.includes("policies/operator-full.md")),
  };
}

function rigLevelSpec(extraMembers: Record<string, unknown>[] = []): Record<string, unknown> {
  return {
    version: "0.2",
    name: "lifecycle-rig",
    permission_policy: "policies/operator-full.md", // RIG-level CUSTOM flag/full_bypass
    pods: [{
      id: "dev",
      label: "Dev",
      members: [
        { id: "impl", agent_ref: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "." },
        ...extraMembers,
      ],
      edges: [],
    }],
    edges: [],
  };
}

function mockTmux(): TmuxAdapter {
  return mockShellCommand(stubOf<TmuxAdapter>({
    createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    get sendMessage() { return senderAlias(this, "sendText"); },
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    get sendKeystrokes() { return senderAlias(this, "sendKeys"); },
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    getPaneCommand: vi.fn(() => Promise.resolve("claude")),
    capturePaneContent: vi.fn(() => Promise.resolve("")),
    listSessions: vi.fn(() => Promise.resolve([])),
    listWindows: vi.fn(() => Promise.resolve([])),
    listPanes: vi.fn(() => Promise.resolve([])),
    probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => Promise.resolve(false)),
  }));
}

describe("F1 — rig-level custom provenance is RESTART-COMPLETE", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "seamb-f1-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("RED-1: organic seat (direct addNode, no member ref) + DB REOPEN + REAL legacy restore keeps full_bypass", async () => {
    const dbFile = join(dir, "d.sqlite");
    const db1 = createDb(dbFile);
    migrate(db1, migrationsForFullTestDb);
    const setup1 = createTestApp(db1, { podInstantiatorFsOps: fsOps() });
    const outcome = await setup1.podInstantiator.materializeStructured(rigLevelSpec(), DECLARING_ROOT);
    expect(outcome.ok).toBe(true);
    const rigId = (outcome as { ok: true; result: { rigId: string } }).result.rigId;
    // ORGANIC seat: claim/self-attach shape — direct addNode, NO member spec, NO node provenance
    const organic = setup1.rigRepo.addNode(mintRigId(rigId), mintLogicalId("dev.organic"), { runtime: "claude-code", cwd: SEAT_DIR });
    // a resumable session for the organic seat (legacy restore path)
    const session = setup1.sessionRegistry.registerSession(organic.id, mintSessionName("dev-organic@lifecycle-rig"));
    forceSessionStatus(setup1.sessionRegistry, session.id, "running");
    db1.prepare("UPDATE sessions SET resume_type = 'claude_id', resume_token = 'tok-123' WHERE id = ?").run(session.id);
    const intendedNodeIds = setup1.rigRepo.getRig(mintRigId(rigId))!.nodes.map((node) => node.id);
    const snap = setup1.snapshotCapture.captureSnapshot(mintRigId(rigId), "manual", { intendedNodeIds });
    setup1.rigRepo.setRigNonInterruptive(mintRigId(rigId), true);
    db1.close(); // ── restart boundary ──

    const db2 = createDb(dbFile);
    const composedRigRepo2 = composeRigRepository(db2), rigRepo2 = composedRigRepo2.repository;
    const sessionRegistry2 = new SessionRegistry(new SqliteSessionRecords(db2));
    const eventBus2 = new EventBus(new SqliteRigEventLog(db2));
    const snapshotRepo2 = new SqliteSnapshotRepository(db2);
    const checkpointStore2 = new SqliteCheckpointStore(db2);
    const snapshotCapture2 = new SnapshotCapture({ db: db2, podRepo: new SqlitePodRepository(db2), composedRigRepo: composeRigRepository(db2), sessionRegistry: sessionRegistry2, sessionRecords: sessionRegistry2.sessionRecords, eventBus: eventBus2, snapshotRepo: snapshotRepo2, checkpointStore: checkpointStore2, continuityStates: new SqliteContinuityStates(db2) });
    const tmux = mockTmux();
    const claudeResume = stubOf<ClaudeResumeAdapter>({
      canResume: vi.fn((t: string | null) => t === "claude_id" || t === "claude_name"),
      resume: vi.fn((): Promise<ResumeResult> => Promise.resolve().then(() => ({
        ok: true,
        appliedLaunch: observeClaudePermission("--dangerously-skip-permissions"),
      }))),
    });
    const orch = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db2), seatHistory: testSeatHistory(db2), seatInventoryFacts: testSeatInventoryFacts(db2), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db2)), ...testSeatStartupPorts(db2), seatWriter: new SqliteSeatWriter(db2, sessionRegistry2), outboxPorts: testOutboxPorts(db2), host: fixedHostEnvironment(),
      db: db2, composedRigRepo: composedRigRepo2, sessionRecords: sessionRegistry2.sessionRecords, eventBus: eventBus2,
      snapshotRepo: snapshotRepo2, snapshotCapture: snapshotCapture2, checkpointStore: checkpointStore2,
      nodeLauncher: new NodeLauncher({ cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles,  seatWriter: new SqliteSeatWriter(db2, sessionRegistry2), launchGenerations: testLaunchGenerations(db2, sessionRegistry2), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, storage: new SqliteNodeLauncherStorage(db2), rigRepo: rigRepo2, sessionRegistry: sessionRegistry2, sessionRecords: sessionRegistry2.sessionRecords, eventBus: eventBus2, tmuxAdapter: tmux }),
      tmuxAdapter: tmux,
      claudeResume,
      codexResume: stubOf<CodexResumeAdapter>({ canResume: vi.fn(() => false), resume: vi.fn() }),
    })).orchestrator;
    const snapId = snap.id;
    // policy file readable at restore: served from the ORIGINAL declaring root
    await orch.restore(snapId);
    // PRODUCTION-ALTITUDE assertion: the resume adapter received the rig-inherited posture
    const call = (claudeResume.resume as ReturnType<typeof vi.fn>).mock.calls.find((c) => c[2] === "tok-123");
    expect(call, "organic seat resume should have been attempted").toBeDefined();
    expect(call![4]).toBe("full_bypass"); // 5th arg = resolvedPosture from RIG provenance
    expect(call![9]).toBe(true); // saved launch choice survives the database reopen
    expect(new SqliteAppliedLaunchObservations(db2).readCurrent(organic.id)).toMatchObject({
      runtime: "claude-code",
      axis: "permission",
      state: "observed",
      value: "bypassPermissions",
    });
    db2.close();
  });

  it("RED-2: structured add-member inherits the ORIGINAL rig attachment (original declaring root), member override still wins", async () => {
    const db = createFullTestDb();
    const reads: string[] = [];
    const ops = fsOps();
    const spyOps = {
      readFile: (p: string) => { reads.push(p); return ops.readFile(p); },
      exists: ops.exists,
    };
    const setup = createTestApp(db, { podInstantiatorFsOps: spyOps });
    const outcome = await setup.podInstantiator.materializeStructured(rigLevelSpec(), DECLARING_ROOT);
    expect(outcome.ok).toBe(true);
    const rigId = (outcome as { ok: true; result: { rigId: string } }).result.rigId;

    // add_member through the STRUCTURED path with a DIFFERENT operation root
    const OTHER_ROOT = existingRigRoot("somewhere-else-entirely");
    const addOutcome = await setup.podInstantiator.addMemberToPod(
      mintRigId(rigId), "dev",
      { id: "late", runtime: "claude-code", agent_ref: "local:agents/impl", profile: "default", cwd: "." },
      OTHER_ROOT, { admit: admitAnyTask },
    );
    expect(addOutcome.ok).toBe(true);
    const lateNode = (db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev.late'").get() as { id: string } | undefined);
    expect(lateNode, "dev.late node should exist").toBeDefined();
    const prov = setup.rigRepo.getNodePolicyProvenance(mintNodeId(lateNode!.id));
    // The inherited rig attachment must resolve against the ORIGINAL declaring root —
    // never the add-member operation's unrelated root.
    expect(prov).toMatchObject({
      origin: "custom",
      launchPosture: "full_bypass",
      declaringDir: DECLARING_ROOT,
      resolvedTarget: `${DECLARING_ROOT}/policies/operator-full.md`,
    });
    // member override still wins
    const addOverride = await setup.podInstantiator.addMemberToPod(
      mintRigId(rigId), "dev",
      { id: "locked1", runtime: "claude-code", agent_ref: "local:agents/impl", profile: "default", cwd: ".", permission_policy: "builtin:locked" },
      OTHER_ROOT, { admit: admitAnyTask },
    );
    expect(addOverride.ok).toBe(true);
    const lockedNode = (db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev.locked1'").get() as { id: string } | undefined);
    expect(lockedNode, "dev.locked1 node should exist").toBeDefined();
    expect(setup.rigRepo.getNodePolicyProvenance(mintNodeId(lockedNode!.id))).toMatchObject({ origin: "builtin", launchPosture: "floor" });
    db.close();
  });

  it("RED-3: successor continuity for an INHERITED rig attachment preserves posture (organic seat, no node provenance)", async () => {
    const db = createFullTestDb();
    const setup = createTestApp(db, { podInstantiatorFsOps: fsOps() });
    const outcome = await setup.podInstantiator.materializeStructured(rigLevelSpec(), DECLARING_ROOT);
    expect(outcome.ok).toBe(true);
    const rigId = (outcome as { ok: true; result: { rigId: string } }).result.rigId;
    const organic = setup.rigRepo.addNode(mintRigId(rigId), mintLogicalId("dev.organic2"), { runtime: "claude-code", cwd: SEAT_DIR });
    // the same read the seat-handover successor path performs:
    const nodeProv = setup.rigRepo.getNodePolicyProvenance(organic.id);
    const rigProv = setup.rigRepo.getRigPolicyProvenance(mintRigId(rigId));
    const successorPosture = nodeProv?.launchPosture ?? rigProv?.launchPosture;
    expect(successorPosture).toBe("full_bypass"); // inherited rig policy carries to the successor
    db.close();
  });
});

describe("F2 — materialize-time provenance writes are LOAD-BEARING", () => {
  it("RED: a real provenance write failure fails materialization (no silent partial commit)", async () => {
    const db = createFullTestDb();
    const setup = createTestApp(db, { podInstantiatorFsOps: fsOps() });
    // Inject a REAL write failure (not a missing legacy column): break the UPDATE by
    // dropping the provenance column AFTER migration, simulating a hard SQLite failure.
    const original = setup.rigRepo.setNodePolicyProvenance.bind(setup.rigRepo);
    void original;
    vi.spyOn(setup.rigRepo, "setNodePolicyProvenance").mockImplementation(() => {
      throw new Error("SQLITE_IOERR: disk I/O error (injected)");
    });
    const outcome = await setup.podInstantiator.materializeStructured(rigLevelSpec(), DECLARING_ROOT);
    expect(outcome.ok).toBe(false); // must NOT report success
    // and the partial node state must not have committed
    const count = (db.prepare("SELECT COUNT(*) AS c FROM nodes").get() as { c: number }).c;
    expect(count).toBe(0);
    db.close();
  });
});

describe("F3 — unreadable custom content at restore uses the PERSISTED posture", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "seamb-f3-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("RED: reopened DB + persisted full_bypass + UNREADABLE custom file → restore launches at full_bypass", async () => {
    const dbFile = join(dir, "d.sqlite");
    const db1 = createDb(dbFile);
    migrate(db1, migrationsForFullTestDb);
    const setup1 = createTestApp(db1, { podInstantiatorFsOps: fsOps() });
    // ORGANIC seat (legacy restore path) with node provenance persisted at attach time —
    // the resolvedTarget path does NOT exist on this real filesystem = unreadable at restore.
    const rig = setup1.rigRepo.createRig("f3-rig");
    const rigId = rig.id;
    const implNode = setup1.rigRepo.addNode(rigId, mintLogicalId("dev.impl"), { runtime: "claude-code", cwd: SEAT_DIR });
    setup1.rigRepo.setNodePolicyProvenance(implNode.id, {
      origin: "custom",
      resolvedTarget: `${DECLARING_ROOT}/policies/operator-full.md`,
      declaringDir: DECLARING_ROOT,
      launchPosture: "full_bypass",
    });
    db1.prepare("UPDATE nodes SET permission_policy = 'policies/operator-full.md' WHERE id = ?").run(implNode.id);
    const session = setup1.sessionRegistry.registerSession(implNode.id, mintSessionName("dev-impl@f3-rig"));
    forceSessionStatus(setup1.sessionRegistry, session.id, "running");
    db1.prepare("UPDATE sessions SET resume_type = 'claude_id', resume_token = 'tok-f3' WHERE id = ?").run(session.id);
    const snap = setup1.snapshotCapture.captureSnapshot(rigId, "manual");
    db1.close(); // ── restart; the persisted target path is unreadable on this real fs ──

    const db2 = createDb(dbFile);
    const composedRigRepo2 = composeRigRepository(db2), rigRepo2 = composedRigRepo2.repository;
    const sessionRegistry2 = new SessionRegistry(new SqliteSessionRecords(db2));
    const eventBus2 = new EventBus(new SqliteRigEventLog(db2));
    const snapshotRepo2 = new SqliteSnapshotRepository(db2);
    const checkpointStore2 = new SqliteCheckpointStore(db2);
    const snapshotCapture2 = new SnapshotCapture({ db: db2, podRepo: new SqlitePodRepository(db2), composedRigRepo: composeRigRepository(db2), sessionRegistry: sessionRegistry2, sessionRecords: sessionRegistry2.sessionRecords, eventBus: eventBus2, snapshotRepo: snapshotRepo2, checkpointStore: checkpointStore2, continuityStates: new SqliteContinuityStates(db2) });
    const tmux = mockTmux();
    const claudeResume = stubOf<ClaudeResumeAdapter>({
      canResume: vi.fn((t: string | null) => t === "claude_id" || t === "claude_name"),
      resume: vi.fn((): Promise<ResumeResult> => Promise.resolve({ ok: true })),
    });
    const orch = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db2), seatHistory: testSeatHistory(db2), seatInventoryFacts: testSeatInventoryFacts(db2), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db2)), ...testSeatStartupPorts(db2), seatWriter: new SqliteSeatWriter(db2, sessionRegistry2), outboxPorts: testOutboxPorts(db2), host: fixedHostEnvironment(),
      db: db2, composedRigRepo: composedRigRepo2, sessionRecords: sessionRegistry2.sessionRecords, eventBus: eventBus2,
      snapshotRepo: snapshotRepo2, snapshotCapture: snapshotCapture2, checkpointStore: checkpointStore2,
      nodeLauncher: new NodeLauncher({ cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles,  seatWriter: new SqliteSeatWriter(db2, sessionRegistry2), launchGenerations: testLaunchGenerations(db2, sessionRegistry2), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, storage: new SqliteNodeLauncherStorage(db2), rigRepo: rigRepo2, sessionRegistry: sessionRegistry2, sessionRecords: sessionRegistry2.sessionRecords, eventBus: eventBus2, tmuxAdapter: tmux }),
      tmuxAdapter: tmux,
      claudeResume,
      codexResume: stubOf<CodexResumeAdapter>({ canResume: vi.fn(() => false), resume: vi.fn() }),
    })).orchestrator;
    const snapId = snap.id;
    await orch.restore(snapId);
    const call = (claudeResume.resume as ReturnType<typeof vi.fn>).mock.calls.find((c) => c[2] === "tok-f3");
    expect(call, "impl seat resume should have been attempted").toBeDefined();
    // DECLARING_ROOT exists (OF-63: a launch folder must) but has no policies/operator-full.md → unreadable.
    // The persisted posture must carry — never a silent floor.
    expect(call![4]).toBe("full_bypass");
    db2.close();
  });
});

describe("F4 — REAL adapter command pins (floor + full_bypass on every launch path)", () => {
  function claudeMockFs(): ClaudeAdapterFsOps {
    const store: Record<string, string> = {};
    return {
      readFile: (p: string) => { if (p in store) return store[p]!; throw new Error(`Not found: ${p}`); },
      writeFile: (p: string, c: string) => { store[p] = c; },
      exists: (p: string) => p in store,
      mkdirp: () => {},
      copyFile: () => {},
      listFiles: () => [],
    };
  }
  function binding(posture?: "floor" | "full_bypass"): NodeBinding {
    return { id: "b1", nodeId: "n1", tmuxSession: "s1", tmuxWindow: null, tmuxPane: null, updatedAt: "", cwd: "/project", ...(posture ? { launchPosture: posture } : {}) } as NodeBinding;
  }

  it("Claude FRESH: binding full_bypass emits the bypass flag; binding floor pins acceptEdits even under env YOLO", async () => {
    vi.stubEnv("OPENRIG_YOLO", "1");
    try {
      for (const [posture, expected] of [["full_bypass", "--dangerously-skip-permissions"], ["floor", "--permission-mode acceptEdits"]] as const) {
        const tmux = mockTmux();
        const adapter = new ClaudeCodeAdapter({ tmux, fsOps: claudeMockFs(), sessionIdFactory: () => "11111111-1111-4111-8111-111111111111" });
        const result = await adapter.launchHarness(binding(posture), { name: mintSessionName("dev-impl@test-rig") });
        const cmd = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as string;
        expect(cmd).toContain(expected);
        expect(result.ok && result.appliedLaunch).toMatchObject({
          runtime: "claude-code",
          axis: "permission",
          state: "observed",
          value: posture === "floor" ? "acceptEdits" : "bypassPermissions",
        });
        if (posture === "floor") expect(cmd).not.toContain("--dangerously-skip-permissions");
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it("Codex FRESH + NATIVE-FORK: binding posture drives -s danger-full-access vs the workspace-write floor", { timeout: 30000 }, async () => {
    const codexFs = { readFile: () => { throw new Error("nf"); }, writeFile: () => {}, exists: () => false, mkdirp: () => {}, listFiles: () => [] };
    // fresh
    for (const [posture, expected, absent] of [["full_bypass", " -s danger-full-access", ""], ["floor", " -s workspace-write", "danger-full-access"]] as const) {
      const tmux = mockTmux();
      const result = await new CodexRuntimeAdapter({ sleep: async () => {}, tmux, fsOps: codexFs }).launchHarness(binding(posture), { name: mintSessionName("dev-qa@test-rig") });
      const cmd = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as string;
      expect(cmd).toContain(expected);
      expect(result.ok && result.appliedLaunch).toMatchObject({ axis: "sandbox", state: "observed", value: posture === "floor" ? "workspace-write" : "danger-full-access" });
      if (absent) expect(cmd).not.toContain(absent);
    }
    // native fork (the Slice-02 helper remains the only flag translator)
    for (const [posture, expected] of [["full_bypass", " -s danger-full-access"], ["floor", " -s workspace-write"]] as const) {
      const tmux = mockTmux();
      const result = await new CodexRuntimeAdapter({ sleep: async () => {}, tmux, fsOps: codexFs }).launchHarness(binding(posture), { name: mintSessionName("dev-qa@test-rig"), forkSource: { kind: "native_id", value: "parent-thread-1" } });
      const cmd = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as string;
      expect(cmd).toContain("fork");
      expect(cmd).toContain(expected);
      if (result.ok) expect(result.appliedLaunch).toMatchObject({ axis: "sandbox", value: posture === "floor" ? "workspace-write" : "danger-full-access" });
    }
  });

  it("Claude RESUME: the threaded posture drives the resume command (floor pins acceptEdits under env YOLO)", async () => {
    vi.stubEnv("OPENRIG_YOLO", "1");
    try {
      const { ClaudeResumeAdapter: RealClaudeResume } = await import("../src/adapters/claude-resume.js");
      for (const [posture, expected] of [["full_bypass", "--dangerously-skip-permissions"], ["floor", "--permission-mode acceptEdits"]] as const) {
        const tmux = mockTmux();
        const adapter = new RealClaudeResume(tmux);
        const result = await adapter.resume(mintSessionName("s1"), "claude_id", "tok-1", "/w", posture);
        const cmd = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as string;
        expect(cmd).toContain("claude");
        expect(cmd).toContain("--resume");
        expect(cmd).toContain(expected);
        expect(result.ok && result.appliedLaunch).toMatchObject({ axis: "permission", value: posture === "floor" ? "acceptEdits" : "bypassPermissions" });
      }
    } finally { vi.unstubAllEnvs(); }
  });
});

// ── Guard round-2 (NOT-CLEAR at 8232199a) ──────────────────────────────────────

const MALFORMED_POLICY = "---\nname: broken\nsurface: flag\nlaunch_posture: full_bypass\n# unclosed frontmatter — no closing fence\n# body follows\n";
const UNUSABLE_FLAG_POLICY = `---\npolicy_schema_version: 1\nname: no-posture\nsource: custom\ndescription: flag policy MISSING launch_posture (Seam-A invalid flag contract)\nsurface: flag\n---\nbody\n`;

describe("GF1 — READABLE but malformed/unusable custom content uses the PERSISTED posture", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "seamb-gf1-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  async function reopenedRestorePosture(kind: "node" | "rig", policyBody: string): Promise<unknown> {
    const { writeFileSync: wf, mkdirSync: mk } = await import("node:fs");
    const declRoot = join(dir, "declaring-root");
    mk(join(declRoot, "policies"), { recursive: true });
    wf(join(declRoot, "policies", "operator-full.md"), policyBody); // READABLE on the real fs
    const dbFile = join(dir, `${kind}.sqlite`);
    const db1 = createDb(dbFile);
    migrate(db1, migrationsForFullTestDb);
    const setup1 = createTestApp(db1, { podInstantiatorFsOps: fsOps() });
    const rig = setup1.rigRepo.createRig(`gf1-${kind}`);
    const node = setup1.rigRepo.addNode(rig.id, mintLogicalId("dev.seat"), { runtime: "claude-code", cwd: SEAT_DIR });
    if (kind === "node") {
      setup1.rigRepo.setNodePolicyProvenance(node.id, {
        origin: "custom", resolvedTarget: join(declRoot, "policies", "operator-full.md"),
        declaringDir: declRoot, launchPosture: "full_bypass",
      });
      db1.prepare("UPDATE nodes SET permission_policy = 'policies/operator-full.md' WHERE id = ?").run(node.id);
    } else {
      setup1.rigRepo.setRigPermissionPolicy(rig.id, "policies/operator-full.md");
      setup1.rigRepo.setRigPolicyProvenance(rig.id, {
        origin: "custom", resolvedTarget: join(declRoot, "policies", "operator-full.md"),
        declaringDir: declRoot, launchPosture: "full_bypass",
      });
    }
    const session = setup1.sessionRegistry.registerSession(node.id, mintSessionName(`dev-seat@gf1-${kind}`));
    forceSessionStatus(setup1.sessionRegistry, session.id, "running");
    db1.prepare("UPDATE sessions SET resume_type = 'claude_id', resume_token = 'tok-gf1' WHERE id = ?").run(session.id);
    const snap = setup1.snapshotCapture.captureSnapshot(rig.id, "manual");
    db1.close();

    const db2 = createDb(dbFile);
    const composedRigRepo2 = composeRigRepository(db2), rigRepo2 = composedRigRepo2.repository;
    const sessionRegistry2 = new SessionRegistry(new SqliteSessionRecords(db2));
    const eventBus2 = new EventBus(new SqliteRigEventLog(db2));
    const snapshotRepo2 = new SqliteSnapshotRepository(db2);
    const checkpointStore2 = new SqliteCheckpointStore(db2);
    const snapshotCapture2 = new SnapshotCapture({ db: db2, podRepo: new SqlitePodRepository(db2), composedRigRepo: composeRigRepository(db2), sessionRegistry: sessionRegistry2, sessionRecords: sessionRegistry2.sessionRecords, eventBus: eventBus2, snapshotRepo: snapshotRepo2, checkpointStore: checkpointStore2, continuityStates: new SqliteContinuityStates(db2) });
    const tmux = mockTmux();
    const claudeResume = stubOf<ClaudeResumeAdapter>({
      canResume: vi.fn((t: string | null) => t === "claude_id"),
      resume: vi.fn((): Promise<ResumeResult> => Promise.resolve({ ok: true })),
    });
    const orch = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db2), seatHistory: testSeatHistory(db2), seatInventoryFacts: testSeatInventoryFacts(db2), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db2)), ...testSeatStartupPorts(db2), seatWriter: new SqliteSeatWriter(db2, sessionRegistry2), outboxPorts: testOutboxPorts(db2), host: fixedHostEnvironment(),
      db: db2, composedRigRepo: composedRigRepo2, sessionRecords: sessionRegistry2.sessionRecords, eventBus: eventBus2,
      snapshotRepo: snapshotRepo2, snapshotCapture: snapshotCapture2, checkpointStore: checkpointStore2,
      nodeLauncher: new NodeLauncher({ cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles,  seatWriter: new SqliteSeatWriter(db2, sessionRegistry2), launchGenerations: testLaunchGenerations(db2, sessionRegistry2), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, storage: new SqliteNodeLauncherStorage(db2), rigRepo: rigRepo2, sessionRegistry: sessionRegistry2, sessionRecords: sessionRegistry2.sessionRecords, eventBus: eventBus2, tmuxAdapter: tmux }),
      tmuxAdapter: tmux,
      claudeResume,
      codexResume: stubOf<CodexResumeAdapter>({ canResume: vi.fn(() => false), resume: vi.fn() }),
    })).orchestrator;
    await orch.restore(snap.id);
    db2.close();
    const call = (claudeResume.resume as ReturnType<typeof vi.fn>).mock.calls.find((c) => c[2] === "tok-gf1");
    expect(call, "seat resume should have been attempted").toBeDefined();
    return call![4];
  }

  it("RED: NODE provenance + readable MALFORMED frontmatter → persisted full_bypass (never silent floor)", async () => {
    expect(await reopenedRestorePosture("node", MALFORMED_POLICY)).toBe("full_bypass");
  });

  it("RED: NODE provenance + readable UNUSABLE flag contract (missing launch_posture) → persisted full_bypass", async () => {
    expect(await reopenedRestorePosture("node", UNUSABLE_FLAG_POLICY)).toBe("full_bypass");
  });

  it("RED: inherited RIG provenance + readable MALFORMED frontmatter → persisted full_bypass", async () => {
    expect(await reopenedRestorePosture("rig", MALFORMED_POLICY)).toBe("full_bypass");
  });

  it("valid readable content still RE-DERIVES (the ruling's re-validation stays live)", async () => {
    expect(await reopenedRestorePosture("node", CUSTOM_POLICY)).toBe("full_bypass");
  });
});

describe("GF2 — the COMPLETE production-altitude launch/restore matrix", () => {
  function binding2(posture?: "floor" | "full_bypass"): NodeBinding {
    return { id: "b1", nodeId: "n1", tmuxSession: "s1", tmuxWindow: null, tmuxPane: null, updatedAt: "", cwd: "/project", ...(posture ? { launchPosture: posture } : {}) } as NodeBinding;
  }

  it("POD-AWARE restore: the reconstructed binding's posture reaches the REAL adapter's harness command", { timeout: 30000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "seamb-podaware-"));
    try {
      const dbFile = join(dir, "d.sqlite");
      const db1 = createDb(dbFile);
      migrate(db1, migrationsForFullTestDb);
      const setup1 = createTestApp(db1, { podInstantiatorFsOps: fsOps() });
      const outcome = await setup1.podInstantiator.materializeStructured(rigLevelSpec(), DECLARING_ROOT);
      expect(outcome.ok).toBe(true);
      const rigId = (outcome as { ok: true; result: { rigId: string } }).result.rigId;
      const implNode = db1.prepare("SELECT id FROM nodes WHERE logical_id = 'dev.impl'").get() as { id: string };
      // pod-aware = snapshot carries podId nodes; the materialized member has one
      const session = setup1.sessionRegistry.registerSession(mintNodeId(implNode.id), mintSessionName("dev-impl@lifecycle-rig"));
      forceSessionStatus(setup1.sessionRegistry, session.id, "running");
      db1.prepare("UPDATE sessions SET resume_type = 'claude_id', resume_token = 'tok-pod' WHERE id = ?").run(session.id);
      const snap = setup1.snapshotCapture.captureSnapshot(mintRigId(rigId), "manual");
      // pod-aware startup replay requires nodeStartupContext (captured at original launch;
      // seeded here the same way the shipped restore tests do)
      {
        const row = db1.prepare("SELECT data FROM snapshots WHERE id = ?").get(snap.id) as { data: string };
        const data = JSON.parse(row.data) as { nodeStartupContext?: Record<string, unknown> };
        data.nodeStartupContext = data.nodeStartupContext ?? {};
        data.nodeStartupContext[implNode.id] = { projectionEntries: [], resolvedStartupFiles: [], startupActions: [], runtime: "claude-code" };
        db1.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), snap.id);
      }
      db1.close();

      const db2 = createDb(dbFile);
      const composedRigRepo2 = composeRigRepository(db2), rigRepo2 = composedRigRepo2.repository;
      const sessionRegistry2 = new SessionRegistry(new SqliteSessionRecords(db2));
      const eventBus2 = new EventBus(new SqliteRigEventLog(db2));
      const snapshotRepo2 = new SqliteSnapshotRepository(db2);
      const checkpointStore2 = new SqliteCheckpointStore(db2);
      const snapshotCapture2 = new SnapshotCapture({ db: db2, podRepo: new SqlitePodRepository(db2), composedRigRepo: composeRigRepository(db2), sessionRegistry: sessionRegistry2, sessionRecords: sessionRegistry2.sessionRecords, eventBus: eventBus2, snapshotRepo: snapshotRepo2, checkpointStore: checkpointStore2, continuityStates: new SqliteContinuityStates(db2) });
      const tmux = mockTmux();
      const createSessionSpy = vi.spyOn(tmux, "createSession");
      // The old seat is gone; the newly created seat must be live for real readiness.
      vi.spyOn(tmux, "hasSession").mockImplementation(() => Promise.resolve().then(() => createSessionSpy.mock.calls.length > 0));
      // Model the resumed occupant too: the final restore join needs one pane
      // and the saved token in its native process lineage, not just a launch command.
      vi.spyOn(tmux, "listPanes").mockResolvedValue([
        { id: "%1", index: 0, cwd: DECLARING_ROOT, width: 80, height: 24, active: true },
      ]);
      tmux.getPanePid = vi.fn(() => Promise.resolve(1234));
      const realClaude = new ClaudeCodeAdapter({ sleep: async () => {}, tmux, fsOps: (function () {
        const store: Record<string, string> = {};
        return { readFile: (p: string) => { if (p in store) return store[p]!; throw new Error("nf"); }, writeFile: (p: string, c: string) => { store[p] = c; }, exists: (p: string) => p in store, mkdirp: () => {}, copyFile: () => {}, listFiles: () => [] };
      })(), sessionIdFactory: () => "11111111-1111-4111-8111-111111111111" });
      const orch = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db2), seatHistory: testSeatHistory(db2), seatInventoryFacts: testSeatInventoryFacts(db2), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db2)), ...testSeatStartupPorts(db2), seatWriter: new SqliteSeatWriter(db2, sessionRegistry2), outboxPorts: testOutboxPorts(db2), host: fixedHostEnvironment(),
        db: db2, composedRigRepo: composedRigRepo2, sessionRecords: sessionRegistry2.sessionRecords, eventBus: eventBus2,
        snapshotRepo: snapshotRepo2, snapshotCapture: snapshotCapture2, checkpointStore: checkpointStore2,
        listProcesses: () => Promise.resolve([
          { pid: 1234, ppid: 1, command: "claude --resume tok-pod" },
        ]),
        nodeLauncher: new NodeLauncher({ cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles,  seatWriter: new SqliteSeatWriter(db2, sessionRegistry2), launchGenerations: testLaunchGenerations(db2, sessionRegistry2), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, storage: new SqliteNodeLauncherStorage(db2), rigRepo: rigRepo2, sessionRegistry: sessionRegistry2, sessionRecords: sessionRegistry2.sessionRecords, eventBus: eventBus2, tmuxAdapter: tmux }),
        tmuxAdapter: tmux,
        claudeResume: stubOf<ClaudeResumeAdapter>({ canResume: vi.fn(() => false), resume: vi.fn() }),
        codexResume: stubOf<CodexResumeAdapter>({ canResume: vi.fn(() => false), resume: vi.fn() }),
      })).orchestrator;
      const restored = await orch.restore(snap.id, { adapters: { "claude-code": realClaude } });
      expect(restored).toMatchObject({ ok: true, result: { nodes: [
        { nodeId: implNode.id, status: "resumed" },
      ] } });
      expect(sessionRegistry2.getSessionsForRig(mintRigId(rigId)).find((s) => s.nodeId === implNode.id && s.status === "running")?.startupStatus, JSON.stringify(restored)).toBe("ready");
      const cmds = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[1]));
      const launchCmd = cmds.find((c) => c.includes("claude"));
      expect(launchCmd, `expected a claude harness launch among: ${cmds.join(" | ")}`).toBeDefined();
      // rig-level custom flag/full_bypass provenance → the harness command carries the bypass
      expect(launchCmd!).toContain("--dangerously-skip-permissions");
      db2.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("Codex RESUME command: full_bypass forces danger-full-access; floor HOLDS workspace-write under env YOLO", { timeout: 30000 }, async () => {
    vi.stubEnv("OPENRIG_YOLO", "1");
    try {
      const { CodexResumeAdapter: RealCodexResume } = await import("../src/adapters/codex-resume.js");
      for (const [posture, expected, absent] of [["full_bypass", " -s danger-full-access", ""], ["floor", " -s workspace-write", "danger-full-access"]] as const) {
        const tmux = mockTmux();
        const adapter = new RealCodexResume(tmux, { sleep: async () => {} });
        (tmux.getPaneCommand as ReturnType<typeof vi.fn>).mockResolvedValue("codex");
        (tmux.capturePaneContent as ReturnType<typeof vi.fn>).mockResolvedValue("OpenAI Codex (v0.0.0)\n› Ask Codex to do anything");
        const result = await adapter.resume(mintSessionName("s1"), "codex_id", "thread-1", "/w", null, posture);
        const cmd = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as string;
        expect(cmd).toContain("codex");
        expect(cmd).toContain("resume");
        expect(cmd).toContain(expected);
        expect(result.ok && result.appliedLaunch).toMatchObject({ axis: "sandbox", value: posture === "floor" ? "workspace-write" : "danger-full-access" });
        if (absent) expect(cmd).not.toContain(absent);
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it("Pi FRESH + RESUME: posture drives RESOURCE TRUST (approve vs no-approve), floor holding under env YOLO", { timeout: 30000 }, async () => {
    vi.stubEnv("OPENRIG_YOLO", "1");
    try {
      const { PiRuntimeAdapter } = await import("../src/adapters/pi-runtime-adapter.js");
      const { PiResumeAdapter } = await import("../src/adapters/pi-resume.js");
      const piFs = { readFile: () => "{}", writeFile: () => {}, exists: () => true, mkdirp: () => {}, listFiles: () => [] };
      for (const [posture, expectedTrust] of [["full_bypass", "approve"], ["floor", "no-approve"]] as const) {
        const tmux = mockTmux();
        const adapter = new PiRuntimeAdapter({ tmux, fsOps: piFs, stateRoot: "/tmp/pi-state", runnerEntryPath: "/tmp/pi-runner.js", sleep: async () => {} });
        await adapter.launchHarness(binding2(posture), { name: mintSessionName("dev-pi@test-rig") });
        const cmd = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as string;
        // RESOURCE TRUST wording: Pi's --approve/--no-approve govern resource trust, not permissions
        if (expectedTrust === "approve") { expect(cmd).toMatch(/--approve/); expect(cmd).not.toMatch(/--no-approve/); }
        else expect(cmd).toContain("--no-approve");
      }
      for (const [posture, expectedTrust] of [["full_bypass", "approve"], ["floor", "no-approve"]] as const) {
        const tmux = mockTmux();
        const adapter = new PiResumeAdapter(tmux, piFs, { stateRoot: "/tmp/pi-state", runnerEntryPath: "/tmp/pi-runner.js" }, { sleep: async () => {} });
        await adapter.resume(mintSessionName("s1"), "pi_session_file", "/tmp/pi-state/session.json", "/w", null, posture);
        const cmd = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as string;
        if (expectedTrust === "approve") { expect(cmd).toMatch(/--approve/); expect(cmd).not.toMatch(/--no-approve/); }
        else expect(cmd).toContain("--no-approve");
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it("Claude NATIVE-FORK command: posture drives the flag on the fork path too (floor holds under env YOLO)", { timeout: 30000 }, async () => {
    vi.stubEnv("OPENRIG_YOLO", "1");
    try {
      for (const [posture, expected] of [["full_bypass", "--dangerously-skip-permissions"], ["floor", "--permission-mode acceptEdits"]] as const) {
        const tmux = mockTmux();
        const store: Record<string, string> = {};
        const adapter = new ClaudeCodeAdapter({ sleep: async () => {}, tmux, fsOps: { readFile: (p: string) => { if (p in store) return store[p]!; throw new Error("nf"); }, writeFile: (p: string, c: string) => { store[p] = c; }, exists: (p: string) => p in store, mkdirp: () => {}, copyFile: () => {}, listFiles: () => [] }, sessionIdFactory: () => "11111111-1111-4111-8111-111111111111" });
        await adapter.launchHarness(binding2(posture), { name: mintSessionName("dev-impl@test-rig"), forkSource: { kind: "native_id", value: "parent-session-1" } });
        const cmd = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as string;
        expect(cmd).toContain("claude");
        expect(cmd).toContain(expected);
        if (posture === "floor") expect(cmd).not.toContain("--dangerously-skip-permissions");
      }
    } finally { vi.unstubAllEnvs(); }
  });
});

// ── R2 terminal at 954d97a0: TRUE ABSENCE = the locked MINIMUM FLOOR ────────────
// README v4 (absence "floor-only"; founder amendment "DEFAULT IF NONE ATTACHED = the
// minimum floor (nothing more)") + FINAL2: posture binds explicitly across
// fresh/resume/fork; ambient OPENRIG_YOLO must NOT widen a seat with no attachment.
// Absence stays HONEST (no fabricated attachment, no provenance rows) — only the
// lifecycle BINDING carries the explicit floor.

describe("ABSENCE = locked floor at every lifecycle surface (R2 HIGH at 954d97a0)", () => {
  const captureAdapter = (bindings: NodeBinding[]): RuntimeAdapter => stubOf<RuntimeAdapter>({
    runtime: "claude-code",
    listInstalled: () => Promise.resolve([]),
    project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
    deliverStartup: () => Promise.resolve({ delivered: 0, failed: [] }),
    launchHarness: (binding: NodeBinding) => { bindings.push(binding); return Promise.resolve({ ok: true }); },
    checkReady: () => Promise.resolve({ ready: true }),
  });

  it("RED: fresh structured launch with NO attachment binds EXPLICIT floor (never undefined), even under env YOLO", async () => {
    vi.stubEnv("OPENRIG_YOLO", "1");
    try {
      const bindings: NodeBinding[] = [];
      const db = createFullTestDb();
      const setup = createTestApp(db, {
        adapters: { "claude-code": captureAdapter(bindings) },
        podInstantiatorFsOps: fsOps(),
      });
      const bare = { version: "0.2", name: "bare-rig", pods: [{ id: "dev", label: "Dev", members: [{ id: "impl", agent_ref: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "." }], edges: [] }], edges: [] };
      const outcome = await setup.podInstantiator.materializeStructured(bare, existingRigRoot("rig"));
      expect(outcome.ok).toBe(true);
      const rigId = (outcome as { ok: true; result: { rigId: string } }).result.rigId;
      const added = await setup.podInstantiator.addMemberToPod(mintRigId(rigId), "dev", { id: "late", runtime: "claude-code", agent_ref: "local:agents/impl", profile: "default", cwd: "." }, existingRigRoot("rig"), { admit: admitAnyTask });
      expect(added.ok).toBe(true);
      expect(bindings).toHaveLength(1);
      expect(bindings[0]!.launchPosture).toBe("floor"); // explicit, not undefined
      // honesty preserved: NO fabricated provenance for the absent attachment
      const lateId = (db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev.late'").get() as { id: string }).id;
      expect(setup.rigRepo.getNodePolicyProvenance(mintNodeId(lateId))).toBeNull();
      db.close();
    } finally { vi.unstubAllEnvs(); }
  });

  it("RED: restore with NO provenance anywhere returns EXPLICIT floor to the resume adapter, even under env YOLO", async () => {
    vi.stubEnv("OPENRIG_YOLO", "1");
    const dir = mkdtempSync(join(tmpdir(), "seamb-absent-"));
    try {
      const dbFile = join(dir, "d.sqlite");
      const db1 = createDb(dbFile);
      migrate(db1, migrationsForFullTestDb);
      const setup1 = createTestApp(db1, { podInstantiatorFsOps: fsOps() });
      const rig = setup1.rigRepo.createRig("absent-rig");
      const node = setup1.rigRepo.addNode(rig.id, mintLogicalId("dev.bare"), { runtime: "claude-code", cwd: SEAT_DIR });
      const session = setup1.sessionRegistry.registerSession(node.id, mintSessionName("dev-bare@absent-rig"));
      forceSessionStatus(setup1.sessionRegistry, session.id, "running");
      db1.prepare("UPDATE sessions SET resume_type = 'claude_id', resume_token = 'tok-abs' WHERE id = ?").run(session.id);
      const snap = setup1.snapshotCapture.captureSnapshot(rig.id, "manual");
      db1.close();

      const db2 = createDb(dbFile);
      const composedRigRepo2 = composeRigRepository(db2), rigRepo2 = composedRigRepo2.repository;
      const sessionRegistry2 = new SessionRegistry(new SqliteSessionRecords(db2));
      const eventBus2 = new EventBus(new SqliteRigEventLog(db2));
      const snapshotRepo2 = new SqliteSnapshotRepository(db2);
      const checkpointStore2 = new SqliteCheckpointStore(db2);
      const snapshotCapture2 = new SnapshotCapture({ db: db2, podRepo: new SqlitePodRepository(db2), composedRigRepo: composeRigRepository(db2), sessionRegistry: sessionRegistry2, sessionRecords: sessionRegistry2.sessionRecords, eventBus: eventBus2, snapshotRepo: snapshotRepo2, checkpointStore: checkpointStore2, continuityStates: new SqliteContinuityStates(db2) });
      const tmux = mockTmux();
      const claudeResume = stubOf<ClaudeResumeAdapter>({
        canResume: vi.fn((t: string | null) => t === "claude_id"),
        resume: vi.fn((): Promise<ResumeResult> => Promise.resolve({ ok: true })),
      });
      const orch = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db2), seatHistory: testSeatHistory(db2), seatInventoryFacts: testSeatInventoryFacts(db2), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db2)), ...testSeatStartupPorts(db2), seatWriter: new SqliteSeatWriter(db2, sessionRegistry2), outboxPorts: testOutboxPorts(db2), host: fixedHostEnvironment(),
        db: db2, composedRigRepo: composedRigRepo2, sessionRecords: sessionRegistry2.sessionRecords, eventBus: eventBus2,
        snapshotRepo: snapshotRepo2, snapshotCapture: snapshotCapture2, checkpointStore: checkpointStore2,
        nodeLauncher: new NodeLauncher({ cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles,  seatWriter: new SqliteSeatWriter(db2, sessionRegistry2), launchGenerations: testLaunchGenerations(db2, sessionRegistry2), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, storage: new SqliteNodeLauncherStorage(db2), rigRepo: rigRepo2, sessionRegistry: sessionRegistry2, sessionRecords: sessionRegistry2.sessionRecords, eventBus: eventBus2, tmuxAdapter: tmux }),
        tmuxAdapter: tmux,
        claudeResume,
        codexResume: stubOf<CodexResumeAdapter>({ canResume: vi.fn(() => false), resume: vi.fn() }),
      })).orchestrator;
      await orch.restore(snap.id);
      const call = (claudeResume.resume as ReturnType<typeof vi.fn>).mock.calls.find((c) => c[2] === "tok-abs");
      expect(call, "bare seat resume should have been attempted").toBeDefined();
      expect(call![4]).toBe("floor"); // explicit floor — ambient YOLO must not widen
      db2.close();
    } finally { rmSync(dir, { recursive: true, force: true }); vi.unstubAllEnvs(); }
  });

  // (successor-absence pin lives at PRODUCTION altitude in seat-handover-service.test.ts —
  //  the helper-only variant was removed per Guard at c203812f: it re-computed the fallback
  //  chain instead of driving SeatHandoverService.)

  it("adapter parity under env YOLO: an ABSENT-attachment lifecycle binding (explicit floor) emits FLOOR commands on all three families", () => {
    vi.stubEnv("OPENRIG_YOLO", "1");
    try {
      expect(claudePostureFlag(process.env, "floor")).toBe("--permission-mode acceptEdits");
      expect(codexPostureArg("", process.env, "floor")).toBe(" -s workspace-write");
      expect(piTrust(undefined, process.env, "floor")).toBe("no-approve"); // resource trust
    } finally { vi.unstubAllEnvs(); }
  });
});
