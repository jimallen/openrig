import { requirePresent } from "./helpers/require-present.js";
import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeRestoreOrchestrator } from "../src/adapters/sqlite-restore-composition.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
// OPR.0.3.4.11 — launchNodeSubset tests: managed partial restore for held seats.

import { hostOfAdapter } from "./helpers/host-environment.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { RestoreOrchestrator } from "../src/domain/restore-orchestrator.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { createFullTestDb } from "./helpers/test-app.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { probeSessionFromHasSession } from "./helpers/probe-from-has-session.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
type SnapshotData = Parameters<SnapshotRepository["createSnapshot"]>[2];

function makeTmux() {
  const sendKeys = vi.fn<TmuxAdapter["sendKeys"]>(() => Promise.resolve({ ok: true as const }));
  return {
    createSession: vi.fn<TmuxAdapter["createSession"]>(() => Promise.resolve({ ok: true as const })),
    probeSession: probeSessionFromHasSession,
    hasSession: vi.fn<(name: string) => Promise<boolean>>(() => Promise.resolve(false)),
    sendKeys,
    capturePaneContent: vi.fn<TmuxAdapter["capturePaneContent"]>(() => Promise.resolve("")),
    getPaneCommand: vi.fn<TmuxAdapter["getPaneCommand"]>(() => Promise.resolve(null)),
    getPanePid: vi.fn<TmuxAdapter["getPanePid"]>(() => Promise.resolve(null)),
    listPanes: vi.fn<TmuxAdapter["listPanes"]>(() => Promise.resolve([{ id: "%1", index: 0, cwd: "/", width: 80, height: 24, active: true }])),
    listSessions: vi.fn<TmuxAdapter["listSessions"]>(() => Promise.resolve([])),
    startPipePane: vi.fn<TmuxAdapter["startPipePane"]>(() => Promise.resolve({ ok: true as const })),
    killSession: vi.fn<TmuxAdapter["killSession"]>(() => Promise.resolve({ ok: true as const })),
  };
}

// A fresh pod-aware launch starts its harness through StartupOrchestrator, which needs the
// node's startup context and a runtime adapter (#107 refuses fresh-primed without them).
const emptyStartupContext = (runtime: string) => ({ projectionEntries: [], resolvedStartupFiles: [], startupActions: [], runtime });
function readyAdapter(runtime: string) {
  return {
    runtime,
    listInstalled: vi.fn(() => Promise.resolve([])),
    project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
    deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
    launchHarness: vi.fn(() => Promise.resolve({ ok: true as const })),
    checkReady: vi.fn(() => Promise.resolve({ ready: true })),
  };
}

describe("RestoreOrchestrator.launchNodeSubset", () => {
  let db: Database.Database;
  let composedRigRepo: ReturnType<typeof composeRigRepository>;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let snapshotRepo: SnapshotRepository;
  let tmux: ReturnType<typeof makeTmux>;
  let orchestrator: RestoreOrchestrator;
  let processes: NativeProcessRow[];
  let listProcesses: ReturnType<typeof vi.fn<() => Promise<NativeProcessRow[]>>>;

  beforeEach(() => {
    db = createFullTestDb();
    composedRigRepo = composeRigRepository(db); rigRepo = composedRigRepo.repository;
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    eventBus = new EventBus(new SqliteRigEventLog(db));
    snapshotRepo = new SqliteSnapshotRepository(db);
    tmux = makeTmux();
    processes = [];
    listProcesses = vi.fn(() => Promise.resolve(processes));
    const checkpointStore = new SqliteCheckpointStore(db);
    const snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
    const tmuxAdapter = stubOf<TmuxAdapter>(tmux);
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter, host: hostOfAdapter(tmux), db });
    orchestrator = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db),
      db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher, tmuxAdapter, host: hostOfAdapter(tmux),
      claudeResume: new ClaudeResumeAdapter(tmuxAdapter),
      codexResume: new CodexResumeAdapter(tmuxAdapter),
      listProcesses,
    })).orchestrator;
  });

  afterEach(() => { db.close(); });

  function seedPodAwareRig(): { rigId: string; nodeIds: string[] } {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run("pod-1", rig.id, "dev", "Dev");
    const n1 = rigRepo.addNode(rig.id, mintLogicalId("dev.driver"), { role: "driver", runtime: "claude-code", podId: "pod-1" });
    const n2 = rigRepo.addNode(rig.id, mintLogicalId("dev.guard"), { role: "guard", runtime: "codex", podId: "pod-1" });
    return { rigId: rig.id, nodeIds: [n1.id, n2.id] };
  }

  /** Capture the supplied private roster and startup contexts for subset-launch checks. */
  function seedSnapshot(rigId: string, nodeIds: string[], nodeStartupContext: Record<string, unknown> = {}) {
    const sessions = nodeIds.map((nid, i) => ({
      nodeId: nid,
      id: `sess-${String(i)}`,
      sessionName: `seat-${String(i)}@test-rig`,
      status: "running",
      resumeType: "none",
      resumeToken: null,
      restorePolicy: "relaunch_fresh",
    }));
    const data = stubOf<SnapshotData>({
      rig: stubOf<SnapshotData["rig"]>({ id: mintRigId(rigId), name: "test-rig" }),
      nodes: nodeIds.map((nid, i) => stubOf<SnapshotData["nodes"][number]>({
        id: mintNodeId(nid),
        logicalId: mintLogicalId(i === 0 ? "dev.driver" : "dev.guard"),
        rigId: mintRigId(rigId),
        runtime: i === 0 ? "claude-code" : "codex",
        podId: "pod-1",
      })),
      sessions: sessions.map((s) => stubOf<SnapshotData["sessions"][number]>({ ...s, nodeId: mintNodeId(s.nodeId), sessionName: mintSessionName(s.sessionName), status: "running", resumeType: "none", restorePolicy: "relaunch_fresh" })),
      edges: [],
      checkpoints: {},
      nodeStartupContext: nodeStartupContext as SnapshotData["nodeStartupContext"],
    });
    const snap = snapshotRepo.createSnapshot(mintRigId(rigId), "manual", data);
    return snap.id;
  }

  it.each([
    ["codex", "claude-code"],
    ["claude-code", "codex"],
  ])("saved startup %s stops live %s before subset launch", async (saved, live) => {
    const { rigId, nodeIds } = seedPodAwareRig();
    const snapshotId = seedSnapshot(rigId, nodeIds, { [requirePresent(nodeIds[0])]: emptyStartupContext(saved) });
    db.prepare("UPDATE nodes SET runtime = ? WHERE id = ?").run(live, nodeIds[0]);
    const before = db.prepare("SELECT * FROM sessions ORDER BY id").all();
    const result = await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")], { snapshotId });
    expect(result.ok).toBe(false); // A non-running seat makes the subset outcome unsuccessful.
    expect(result.launched?.[0]).toMatchObject({ status: "awaiting-decision", error: "No session was started for this seat. Restore a snapshot whose saved startup runtime matches the seat's current runtime." });
    expect(tmux.createSession).not.toHaveBeenCalled();
    expect(db.prepare("SELECT * FROM sessions ORDER BY id").all()).toEqual(before);
  });

  it("returns rig_not_found for unknown rig", async () => {
    const result = await orchestrator.launchNodeSubset(mintRigId("nonexistent"), [mintLogicalId("dev.driver")]);
    expect(result.ok).toBe(false);
    expect(result.code).toBe("rig_not_found");
  });

  it("returns no_usable_snapshot when no snapshot exists", async () => {
    const { rigId } = seedPodAwareRig();
    const result = await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")]);
    expect(result.ok).toBe(false);
    expect(result.code).toBe("no_usable_snapshot");
  });

  it("returns no_matching_nodes for unknown logical id", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);
    const result = await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("nonexistent.node")]);
    expect(result.ok).toBe(false);
    expect(result.code).toBe("no_matching_nodes");
  });

  it("launches target and holds non-target with default reason", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);

    const result = await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")]);

    expect(result.ok).toBe(false);
    expect(result.launched).toHaveLength(1);
    expect(requirePresent(requirePresent(result.launched)[0]).logicalId).toBe("dev.driver");
    expect(result.held).toHaveLength(1);
    expect(requirePresent(requirePresent(result.held)[0]).logicalId).toBe("dev.guard");
    expect(requirePresent(requirePresent(result.held)[0]).reason).toBe("excluded_from_subset");
    expect(result.nonTargetEffects).toMatchObject({ mode: "detach_and_hold", reason: "excluded_from_subset" });
  });

  it("single-node launch leaves non-target rows, bindings, startup state, and events unchanged", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds, { [requirePresent(nodeIds[0])]: emptyStartupContext("claude-code") });
    const nonTarget = sessionRegistry.registerSession(mintNodeId(requirePresent(nodeIds[1])), mintSessionName("dev-guard@test-rig"));
    forceSessionStatus(sessionRegistry, nonTarget.id, "running");
    seedSeatBinding(sessionRegistry, mintNodeId(requirePresent(nodeIds[1])), { tmuxSession: "dev-guard@test-rig", tmuxPane: "%9" });
    db.prepare("UPDATE sessions SET startup_status = ? WHERE id = ?").run("attention_required", nonTarget.id);
    const before = {
      session: db.prepare("SELECT * FROM sessions WHERE id = ?").get(nonTarget.id),
      binding: db.prepare("SELECT * FROM bindings WHERE node_id = ?").get(nodeIds[1]),
      events: db.prepare("SELECT COUNT(*) AS n FROM events WHERE node_id = ?").get(nodeIds[1]) as { n: number },
    };

    const adapter = readyAdapter("claude-code");
    const result = await orchestrator.launchSingleNode(mintRigId(rigId), mintLogicalId("dev.driver"), { adapters: { "claude-code": adapter } });

    expect(result.ok).toBe(true);
    expect(result.launched).toEqual([
      expect.objectContaining({ logicalId: "dev.driver", status: "fresh-primed" }),
    ]);
    expect(adapter.launchHarness).toHaveBeenCalledOnce();
    expect(result.nonTargetEffects).toEqual({ mode: "unchanged", reason: null, affected: [] });
    expect(db.prepare("SELECT * FROM sessions WHERE id = ?").get(nonTarget.id)).toEqual(before.session);
    expect(db.prepare("SELECT * FROM bindings WHERE node_id = ?").get(nodeIds[1])).toEqual(before.binding);
    expect((db.prepare("SELECT COUNT(*) AS n FROM events WHERE node_id = ?").get(nodeIds[1]) as { n: number }).n).toBe(before.events.n);
  });

  it("failed single-node launch also leaves non-target state unchanged", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);
    const nonTarget = sessionRegistry.registerSession(mintNodeId(requirePresent(nodeIds[1])), mintSessionName("dev-guard@test-rig"));
    forceSessionStatus(sessionRegistry, nonTarget.id, "running");
    seedSeatBinding(sessionRegistry, mintNodeId(requirePresent(nodeIds[1])), { tmuxSession: "dev-guard@test-rig", tmuxPane: "%9" });
    db.prepare("UPDATE sessions SET startup_status = ? WHERE id = ?").run("attention_required", nonTarget.id);
    const before = {
      session: db.prepare("SELECT * FROM sessions WHERE id = ?").get(nonTarget.id),
      binding: db.prepare("SELECT * FROM bindings WHERE node_id = ?").get(nodeIds[1]),
      events: db.prepare("SELECT COUNT(*) AS n FROM events WHERE node_id = ?").get(nodeIds[1]) as { n: number },
    };
    tmux.createSession.mockResolvedValue({ ok: false, code: "tmux_error", message: "launch failed" });

    const result = await orchestrator.launchSingleNode(mintRigId(rigId), mintLogicalId("dev.driver"));

    expect(result.ok).toBe(false);
    expect(result.launched).toEqual([
      expect.objectContaining({ logicalId: "dev.driver", status: "failed", error: "launch failed" }),
    ]);
    expect(result.nonTargetEffects).toEqual({ mode: "unchanged", reason: null, affected: [] });
    expect(db.prepare("SELECT * FROM sessions WHERE id = ?").get(nonTarget.id)).toEqual(before.session);
    expect(db.prepare("SELECT * FROM bindings WHERE node_id = ?").get(nodeIds[1])).toEqual(before.binding);
    expect((db.prepare("SELECT COUNT(*) AS n FROM events WHERE node_id = ?").get(nodeIds[1]) as { n: number }).n).toBe(before.events.n);
  });

  it("exact snapshot selection overrides automatic ranking before a narrow launch", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    const manualId = seedSnapshot(rigId, nodeIds);
    db.prepare("UPDATE snapshots SET created_at = ? WHERE id = ?").run("2026-04-28 10:00:00", manualId);
    const autoId = seedSnapshot(rigId, nodeIds);
    db.prepare("UPDATE snapshots SET kind = ?, created_at = ? WHERE id = ?").run("auto-pre-down", "2026-04-27 10:00:00", autoId);

    const result = await orchestrator.launchSingleNode(mintRigId(rigId), mintLogicalId("dev.driver"), { snapshotId: manualId });

    expect(result.ok).toBe(false);
    expect(result.snapshotSelection).toMatchObject({ snapshotId: manualId, mode: "explicit", kind: "manual" });
  });

  it("rejects an exact snapshot from another rig before any launch mutation", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);
    const otherRig = rigRepo.createRig("other-rig");
    const otherNode = rigRepo.addNode(otherRig.id, mintLogicalId("other.worker"), { runtime: "codex" });
    const otherSnapshot = snapshotRepo.createSnapshot(otherRig.id, "manual", stubOf<SnapshotData>({
      rig: otherRig,
      nodes: [stubOf<SnapshotData["nodes"][number]>(otherNode)],
      sessions: [],
      edges: [],
      checkpoints: {},
    }));
    const before = {
      sessions: db.prepare("SELECT COUNT(*) AS n FROM sessions").get(),
      events: db.prepare("SELECT COUNT(*) AS n FROM events").get(),
    };

    const result = await orchestrator.launchSingleNode(mintRigId(rigId), mintLogicalId("dev.driver"), { snapshotId: otherSnapshot.id });

    expect(result).toMatchObject({ ok: false, code: "snapshot_wrong_rig" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual(before.sessions);
    expect(db.prepare("SELECT COUNT(*) AS n FROM events").get()).toEqual(before.events);
  });

  it("does not launch a current node excluded from the selected snapshot's intended roster", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    const snapshotId = seedSnapshot(rigId, nodeIds);
    const snapshot = requirePresent(snapshotRepo.getSnapshot(snapshotId));
    const data = JSON.parse(JSON.stringify(snapshot.data)) as { topologyRoster?: unknown };
    data.topologyRoster = { version: 1, source: "operator_explicit", intendedNodeIds: [nodeIds[0]] };
    db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), snapshotId);
    const beforeEvents = db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number };

    const result = await orchestrator.launchSingleNode(mintRigId(rigId), mintLogicalId("dev.guard"), { snapshotId });

    expect(result).toMatchObject({ ok: false, code: "no_matching_nodes" });
    expect(tmux.createSession).not.toHaveBeenCalled();
    expect((db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n).toBe(beforeEvents.n);
  });

  it("plans multi-seat non-target effects without mutating sessions or events", () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);
    const before = {
      sessions: db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number },
      events: db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number },
    };

    const result = orchestrator.planNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")], { holdReason: "operator hold" });

    expect(result).toMatchObject({
      ok: true,
      planOnly: true,
      snapshotSelection: { mode: "automatic" },
      nonTargetEffects: {
        mode: "detach_and_hold",
        reason: "operator hold",
        affected: [{ logicalId: "dev.guard", reason: "operator hold" }],
      },
    });
    expect(db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual(before.sessions);
    expect(db.prepare("SELECT COUNT(*) AS n FROM events").get()).toEqual(before.events);
  });

  it("workspaces-3u67m: a seat named by its node id is launched exactly as the plan for the same reference says", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);
    const byNodeId = [mintLogicalId(requirePresent(nodeIds[0]))];

    const plan = orchestrator.planNodeSubset(mintRigId(rigId), byNodeId);
    const result = await orchestrator.launchNodeSubset(mintRigId(rigId), byNodeId);

    expect(plan).toMatchObject({ ok: true, targetNodes: [{ logicalId: "dev.driver" }], unmatchedIds: [] });
    expect(result.code).not.toBe("no_matching_nodes");
    expect(result.launched?.map((entry) => entry.logicalId)).toEqual(["dev.driver"]);
    expect(result.held?.map((entry) => entry.logicalId)).toEqual(["dev.guard"]);
  });

  it("plans single-node subset by node id with nonTargetMode unchanged (#887)", () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);

    const result = orchestrator.planNodeSubset(mintRigId(rigId), [mintLogicalId(requirePresent(nodeIds[0]))], { nonTargetMode: "unchanged" });

    expect(result).toMatchObject({
      ok: true,
      planOnly: true,
      targetNodes: [{ nodeId: nodeIds[0], logicalId: "dev.driver" }],
      unmatchedIds: [],
      nonTargetEffects: {
        mode: "unchanged",
        reason: null,
        affected: [],
      },
    });
  });

  it("emits restore.subset_completed for launched targets only", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);

    await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")]);

    const events = db.prepare("SELECT type, payload FROM events WHERE type = 'restore.subset_completed'").all() as { type: string; payload: string }[];
    expect(events).toHaveLength(1);
    const payload = JSON.parse(requirePresent(events[0]).payload) as { result: { nodes: { logicalId: string }[] } };
    expect(payload.result.nodes).toHaveLength(1);
    expect(requirePresent(payload.result.nodes[0]).logicalId).toBe("dev.driver");
  });

  it("emits node.held for non-running held non-targets", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);

    await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")]);

    const events = db.prepare("SELECT type, payload FROM events WHERE type = 'node.held'").all() as { type: string; payload: string }[];
    expect(events).toHaveLength(1);
    const payload = JSON.parse(requirePresent(events[0]).payload) as { logicalId: string; reason: string };
    expect(payload.logicalId).toBe("dev.guard");
    expect(payload.reason).toBe("excluded_from_subset");
  });

  it("uses operator hold reason when provided", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);

    await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")], { holdReason: "codex auth expired" });

    const events = db.prepare("SELECT payload FROM events WHERE type = 'node.held'").all() as { payload: string }[];
    const payload = JSON.parse(requirePresent(events[0]).payload) as { reason: string };
    expect(payload.reason).toBe("codex auth expired");
  });

  it("reports already_running for live targets (tmux alive)", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);
    const session = sessionRegistry.registerSession(mintNodeId(requirePresent(nodeIds[0])), mintSessionName("dev-driver@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    tmux.hasSession.mockImplementation((name: string) => Promise.resolve(name === "dev-driver@test-rig"));

    const result = await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")]);

    expect(result.ok).toBe(true);
    expect(result.alreadyRunning).toHaveLength(1);
    expect(requirePresent(requirePresent(result.alreadyRunning)[0]).logicalId).toBe("dev.driver");
    expect(result.launched).toHaveLength(0);
  });

  function seedPreservedShell(runtime = "claude-code") {
    const { rigId, nodeIds } = seedPodAwareRig();
    const snapshotId = seedSnapshot(rigId, nodeIds);
    db.prepare("UPDATE nodes SET runtime = ? WHERE id = ?").run(runtime, nodeIds[0]);
    const data = JSON.parse((db.prepare("SELECT data FROM snapshots WHERE id = ?").get(snapshotId) as { data: string }).data) as MutableSnapshotData;
    requirePresent(data.nodes[0]).runtime = runtime;
    db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), snapshotId);
    const session = sessionRegistry.registerSession(mintNodeId(requirePresent(nodeIds[0])), mintSessionName("dev-driver@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, mintNodeId(requirePresent(nodeIds[0])), { tmuxSession: session.sessionName, tmuxPane: "%1" });
    tmux.hasSession.mockResolvedValue(true);
    tmux.getPaneCommand.mockResolvedValue("bash");
    tmux.getPanePid.mockResolvedValue(10);
    processes = [{ pid: 10, ppid: 1, pgid: 10, tpgid: 10, command: "/bin/bash", executableName: "bash", startedAt: "Fri Oct 9 07:00:00 2026" }];
    return { rigId, nodeIds, session, snapshotId };
  }

  interface MutableSnapshotSession {
    id: string;
    nodeId: string;
    sessionName: string;
    [key: string]: unknown;
  }
  interface MutableSnapshotData {
    nodes: { runtime: string; [key: string]: unknown }[];
    sessions: MutableSnapshotSession[];
    activeOccupantsByNode?: Record<string, unknown>;
    activeSessionIdByNode?: Record<string, string | null>;
    nodeStartupContext?: Record<string, unknown>;
  }
  /** Every seat's saved session as its resolved occupant (a snapshot with an occupant map needs an entry per seat). */
  const occupantsOf = (data: MutableSnapshotData) => Object.fromEntries(data.sessions.map((x) => [x.nodeId, { kind: "resolved", sessionId: x.id }]));
  function editSnapshot(snapshotId: string, edit: (data: MutableSnapshotData) => void) {
    const data = JSON.parse((db.prepare("SELECT data FROM snapshots WHERE id = ?").get(snapshotId) as { data: string }).data) as MutableSnapshotData;
    edit(data);
    db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), snapshotId);
  }

  function setSavedSession(snapshotId: string, fields: Record<string, unknown>) {
    const data = JSON.parse((db.prepare("SELECT data FROM snapshots WHERE id = ?").get(snapshotId) as { data: string }).data) as MutableSnapshotData;
    Object.assign(requirePresent(data.sessions[0]), fields);
    db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), snapshotId);
  }

  // pda L2a (T18, census row 12): a pda seat whose runner exited leaves its shell preserved, like the other agents.
  it.each(["claude-code", "codex", "pi"])("reports an exited %s agent without replacing its preserved shell", async (runtime) => {
    const { rigId, nodeIds, session } = seedPreservedShell(runtime);
    const before = sessionRegistry.getBindingForNode(mintNodeId(requirePresent(nodeIds[0])));
    const result = await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")]);
    expect(result.alreadyRunning).toEqual([]);
    expect(result.launched).toEqual([expect.objectContaining({ logicalId: "dev.driver", status: "attention_required", error: expect.stringContaining("Session alive, agent not running") as unknown })]);
    expect(requirePresent(requirePresent(result.launched)[0]).error).toContain(session.sessionName);
    expect(requirePresent(requirePresent(result.launched)[0]).error).toContain("restart the agent");
    expect(tmux.createSession).not.toHaveBeenCalled();
    expect(tmux.killSession).not.toHaveBeenCalled();
    expect(tmux.sendKeys).not.toHaveBeenCalled();
    expect(sessionRegistry.getBindingForNode(mintNodeId(requirePresent(nodeIds[0])))).toEqual(before);
    expect(sessionRegistry.getSessionsForRig(mintRigId(rigId)).find(s => s.id === session.id)?.status).toBe("running");
  });

  it.each([
    ["a resumable saved session", { restorePolicy: "resume_if_possible", resumeType: "claude_id", resumeToken: "token-1" }, "launch resumes from that snapshot's resume token"],
    ["a relaunch_fresh policy", { restorePolicy: "relaunch_fresh", resumeType: "claude_id", resumeToken: "token-1" }, "restore policy 'relaunch_fresh', so launch would start a fresh conversation"],
    ["a missing resume token", { restorePolicy: "resume_if_possible", resumeType: "claude_id", resumeToken: null }, "has no resume token for this seat, so launch would start nothing and ask for a decision"],
  ])("with %s, says what stopping and launching would actually do", async (saved, fields, says) => {
    const { rigId, session, snapshotId } = seedPreservedShell();
    setSavedSession(snapshotId, fields);
    const error = requirePresent(requirePresent(requirePresent((await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")])).launched)[0]).error);
    expect(error).toContain(says);
    const resumable = saved === "a resumable saved session";
    // The resume route is offered only when it can resume, and it pins the snapshot that was checked.
    expect(error.includes(`rig seat stop ${session.sessionName} --reason`)).toBe(resumable);
    expect(error.includes(`rig launch ${rigId} dev.driver --snapshot-id ${snapshotId}`)).toBe(resumable);
    if (!resumable) expect(error).toContain(`launching from snapshot ${snapshotId} won't resume this conversation`);
    // The fresh route and the pane by hand are always there.
    expect(error).toContain(`rig seat launch ${session.sessionName} --fresh --stop --reason`);
    expect(error).toContain(`attach to tmux session '${session.sessionName}'`);
  });

  // OF-44: the advice is worded from the same decision restore makes (decideSeatLaunchOutcome), so every gate restore runs
  // before it launches a seat shapes the advice the same way. Production consequence: the person is told "stop it and launch
  // resumes your conversation" and the launch skips the seat (continuity `restoring`) or stops it instead.
  it.each([
    ["continuity restoring on a resumable session", { restorePolicy: "resume_if_possible", resumeType: "claude_id", resumeToken: "token-1" },
      (ctx: { snapshotId: string; nodeId: string }) => db.prepare("INSERT OR REPLACE INTO continuity_state (pod_id, node_id, status) VALUES ('pod-1', ?, 'restoring')").run(ctx.nodeId),
      "continuity state is 'restoring', which restore skips, so launch would start nothing", false],
    ["a token with no recorded resume source", { restorePolicy: "resume_if_possible", resumeType: null, resumeToken: "token-1" }, undefined,
      "records no resume source for this seat, so launch would start a fresh conversation", false],
    ["an earlier occupant's token and none running at capture", { restorePolicy: "resume_if_possible", resumeType: "claude_id", resumeToken: "token-1" },
      (ctx: { snapshotId: string; nodeId: string }) => { editSnapshot(ctx.snapshotId, (data) => { data.activeOccupantsByNode = { ...occupantsOf(data), [ctx.nodeId]: { kind: "absent" } }; data.activeSessionIdByNode = { ...Object.fromEntries(data.sessions.map((x) => [x.nodeId, x.id])), [ctx.nodeId]: null }; }); },
      "an earlier occupant left a 'claude_id' resume token, so launch would start nothing and ask for a decision", false],
    ["an earlier token with a malformed saved source", { restorePolicy: "resume_if_possible", resumeType: { unexpected: "not a source" }, resumeToken: "token-1" },
      (ctx: { snapshotId: string; nodeId: string }) => { editSnapshot(ctx.snapshotId, (data) => { data.activeOccupantsByNode = { ...occupantsOf(data), [ctx.nodeId]: { kind: "absent" } }; data.activeSessionIdByNode = { ...Object.fromEntries(data.sessions.map((x) => [x.nodeId, x.id])), [ctx.nodeId]: null }; }); },
      "an earlier occupant left a resume token with an unreadable source, so launch would start nothing and ask for a decision", false],
    ["an ambiguous occupant", { restorePolicy: "resume_if_possible", resumeType: "claude_id", resumeToken: "token-1" },
      (ctx: { snapshotId: string; nodeId: string }) => { editSnapshot(ctx.snapshotId, (data) => {
        data.sessions.push({ ...requirePresent(data.sessions[0]), id: "sess-other", sessionName: "seat-other@test-rig" });
        data.activeOccupantsByNode = { ...occupantsOf(data), [ctx.nodeId]: { kind: "ambiguous", candidateIds: ["sess-0", "sess-other"] } };
      }); },
      "can't tell which saved session is this seat's, so launch would fail", false],
    ["a runtime the snapshot did not save the startup context under", { restorePolicy: "resume_if_possible", resumeType: "claude_id", resumeToken: "token-1" },
      (ctx: { snapshotId: string; nodeId: string }) => { editSnapshot(ctx.snapshotId, (data) => { data.nodeStartupContext = { [ctx.nodeId]: { runtime: "codex" } }; }); },
      "saved startup runtime matches the seat's current runtime., so launch would start nothing and ask for a decision", false],
  ])("with %s, the advice follows the restore decision", async (_name, fields, shape, says, resumable) => {
    const { rigId, nodeIds, session, snapshotId } = seedPreservedShell();
    setSavedSession(snapshotId, fields);
    shape?.({ snapshotId, nodeId: requirePresent(nodeIds[0]) });
    const error = requirePresent(requirePresent(requirePresent((await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")])).launched)[0]).error);
    expect(error).toContain(says);
    expect(error.includes(`rig seat stop ${session.sessionName} --reason`)).toBe(resumable);
  });

  it.each(["subset", "single-seat"])("%s launch leaves an agent starting between the two samples running, not told to restart", async (route) => {
    const { rigId } = seedPreservedShell();
    const startedAt = "Fri Oct 9 07:00:01 2026";
    // The first sample is the idle shell; by the second, a foreground wrapper has taken the terminal.
    listProcesses.mockResolvedValueOnce([...processes]).mockResolvedValue([
      { ...requirePresent(processes[0]), tpgid: 12 },
      { pid: 12, ppid: 10, pgid: 12, tpgid: 12, command: "bash ./start-agent.sh", executableName: "bash", startedAt },
    ]);
    const result = route === "subset"
      ? await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")])
      : await orchestrator.launchSingleNode(mintRigId(rigId), mintLogicalId("dev.driver"));
    expect(result.alreadyRunning).toHaveLength(1);
    expect(result.launched ?? []).toEqual([]);
    expect(tmux.createSession).not.toHaveBeenCalled();
  });

  it("does not read a bound pane that no longer belongs to the session", async () => {
    const { rigId } = seedPreservedShell();
    tmux.listPanes.mockResolvedValue([{ id: "%7", index: 0, cwd: "/", width: 80, height: 24, active: true }]);
    const result = await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")]);
    expect(result.alreadyRunning).toHaveLength(1);
    expect(listProcesses).not.toHaveBeenCalled();
  });

  // A seat removed and grown back keeps its logical id but has a new node id; its live session and pane belong to the
  // NEW node. The snapshot (and so the launch target) still names the old one.
  function regrowPreservedShell(liveRuntime: string) {
    const seeded = seedPreservedShell("claude-code");
    db.prepare("DELETE FROM nodes WHERE id = ?").run(seeded.nodeIds[0]);
    const grown = rigRepo.addNode(mintRigId(seeded.rigId), mintLogicalId("dev.driver"), { role: "driver", runtime: liveRuntime, podId: "pod-1" });
    const session = sessionRegistry.registerSession(grown.id, seeded.session.sessionName);
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, grown.id, { tmuxSession: session.sessionName, tmuxPane: "%1" });
    return { ...seeded, grown, session };
  }

  it.each(["subset", "single-seat"])("%s launch of a regrown seat whose agent exited reports its preserved shell on the NEW node id", async (route) => {
    const { rigId, nodeIds, grown } = regrowPreservedShell("claude-code");
    expect(grown.id).not.toBe(nodeIds[0]);
    const result = route === "subset"
      ? await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")])
      : await orchestrator.launchSingleNode(mintRigId(rigId), mintLogicalId("dev.driver"));
    expect(result.ok).toBe(false);
    expect(result.alreadyRunning).toEqual([]);
    expect(result.launched).toEqual([expect.objectContaining({ nodeId: grown.id, logicalId: "dev.driver", status: "attention_required", error: expect.stringContaining("Session alive, agent not running") as unknown })]);
    expect(tmux.createSession).not.toHaveBeenCalled();
  });

  it("launch of a regrown seat judges its preserved shell by the LIVE seat's runtime, not the snapshot's", async () => {
    // The snapshot says claude-code (an agent runtime, so an idle shell means an exited agent); the live seat is a
    // plain terminal, whose shell is simply what it runs.
    const { rigId, grown } = regrowPreservedShell("terminal");
    const result = await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")]);
    expect(result.launched ?? []).toEqual([]);
    expect(result.alreadyRunning).toEqual([{ nodeId: grown.id, logicalId: "dev.driver" }]);
    expect(tmux.createSession).not.toHaveBeenCalled();
  });

  it("single-seat launch also reports the stopped agent", async () => {
    const { rigId } = seedPreservedShell();
    const result = await orchestrator.launchSingleNode(mintRigId(rigId), mintLogicalId("dev.driver"));
    expect(result.alreadyRunning).toEqual([]);
    expect(requirePresent(requirePresent(result.launched)[0]).error).toContain("Session alive, agent not running");
    expect(result.nonTargetEffects).toEqual({ mode: "unchanged", reason: null, affected: [] });
  });

  it("preserves a live child behind a shell wrapper", async () => {
    const { rigId } = seedPreservedShell();
    processes.push({ pid: 11, ppid: 10, pgid: 10, tpgid: 10, command: "node agent.js", executableName: "node", startedAt: "Fri Oct 9 07:00:01 2026" });
    const result = await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")]);
    expect(result.alreadyRunning).toHaveLength(1);
    expect(result.launched).toEqual([]);
  });

  it("does not classify an intentional terminal shell as an exited agent", async () => {
    const { rigId } = seedPreservedShell("terminal");
    const result = await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")]);
    expect(result.alreadyRunning).toHaveLength(1);
    expect(listProcesses).not.toHaveBeenCalled();
  });

  it("does not replace a live session when process inspection fails", async () => {
    const { rigId } = seedPreservedShell();
    listProcesses.mockRejectedValue(new Error("ps unavailable"));
    const result = await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")]);
    expect(result.alreadyRunning).toHaveLength(1);
    expect(tmux.createSession).not.toHaveBeenCalled();
  });

  it("uses the current terminal runtime even when the selected snapshot named an agent", async () => {
    const { rigId, nodeIds } = seedPreservedShell();
    db.prepare("UPDATE nodes SET runtime = 'terminal' WHERE id = ?").run(nodeIds[0]);
    const result = await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")]);
    expect(result.alreadyRunning).toHaveLength(1);
    expect(listProcesses).not.toHaveBeenCalled();
  });

  it("keeps a newly resumed foreground agent running", async () => {
    const { rigId } = seedPreservedShell();
    tmux.getPaneCommand.mockResolvedValueOnce("bash").mockResolvedValue("claude");
    const result = await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")]);
    expect(result.alreadyRunning).toHaveLength(1);
    expect(result.launched).toEqual([]);
  });

  it("does not emit node.held for running non-targets", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);
    const session = sessionRegistry.registerSession(mintNodeId(requirePresent(nodeIds[1])), mintSessionName("dev-guard@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    tmux.hasSession.mockImplementation((name: string) => Promise.resolve(name === "dev-guard@test-rig"));

    await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")]);

    const events = db.prepare("SELECT payload FROM events WHERE type = 'node.held'").all();
    expect(events).toHaveLength(0);
  });

  it("does not emit restore.subset_completed when no targets launched", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);
    const session = sessionRegistry.registerSession(mintNodeId(requirePresent(nodeIds[0])), mintSessionName("dev-driver@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    tmux.hasSession.mockImplementation((name: string) => Promise.resolve(name === "dev-driver@test-rig"));

    await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")]);

    const events = db.prepare("SELECT type FROM events WHERE type = 'restore.subset_completed'").all();
    expect(events).toHaveLength(0);
  });

  // OPR.0.4.3.28 correction — INVERT fail-closed-on-unknown for launch liveness. A tmux
  // probe error is NOT positive evidence of a live seat (only a TRUE hasSession is). Was:
  // failedTargets + hard 503. Now: PROCEED to launch + surface a non-blocking
  // liveness_probe_unknown warning so an operator can verify no live seat was squatted.
  it("proceed-on-unknown: tmux probe error LAUNCHES the node with a liveness warning (not failedTargets)", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);
    const session = sessionRegistry.registerSession(mintNodeId(requirePresent(nodeIds[0])), mintSessionName("dev-driver@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    tmux.hasSession.mockRejectedValue(new Error("tmux unavailable"));

    const result = await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")]);

    expect(result.ok).toBe(false);
    expect(result.launched).toHaveLength(1);
    expect(requirePresent(requirePresent(result.launched)[0]).logicalId).toBe("dev.driver");
    expect(result.failedTargets ?? []).toHaveLength(0);
    expect(result.warnings?.some((w) => w.includes("liveness_probe_unknown") && w.includes("dev.driver"))).toBe(true);
  });

  // B1 regression: non-target with tmux probe error does NOT get node.held
  // Multi-target success: both targets launched, restore.subset_completed contains both
  it("launches multiple targets in one call with restore.subset_completed containing both", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);

    const result = await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver"), mintLogicalId("dev.guard")]);

    expect(result.ok).toBe(false);
    expect(result.launched).toHaveLength(2);
    const launchedIds = requirePresent(result.launched).map((n) => n.logicalId).sort();
    expect(launchedIds).toEqual(["dev.driver", "dev.guard"]);
    expect(result.held).toHaveLength(0);

    const events = db.prepare("SELECT payload FROM events WHERE type = 'restore.subset_completed'").all() as { payload: string }[];
    expect(events).toHaveLength(1);
    const payload = JSON.parse(requirePresent(events[0]).payload) as { result: { nodes: { logicalId: string }[] } };
    const eventNodeIds = payload.result.nodes.map((n) => n.logicalId).sort();
    expect(eventNodeIds).toEqual(["dev.driver", "dev.guard"]);
  });

  it("does not emit node.held for non-target with tmux probe error (fail-closed)", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);
    const session = sessionRegistry.registerSession(mintNodeId(requirePresent(nodeIds[1])), mintSessionName("dev-guard@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    tmux.hasSession.mockImplementation((name: string) => {
      if (name === "dev-guard@test-rig") return Promise.reject(new Error("tmux unavailable"));
      return Promise.resolve(false);
    });

    await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")]);

    const events = db.prepare("SELECT payload FROM events WHERE type = 'node.held'").all();
    expect(events).toHaveLength(0);
  });

  // B1 regression: mixed valid/invalid seats reports unmatchedIds
  it("reports unmatchedIds for seats that do not match any node", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);

    const result = await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver"), mintLogicalId("typo.seat")]);

    expect(result.ok).toBe(false);
    expect(result.launched).toHaveLength(1);
    expect(requirePresent(requirePresent(result.launched)[0]).logicalId).toBe("dev.driver");
    expect(result.unmatchedIds).toEqual(["typo.seat"]);
  });

  // B4 regression: stale non-target DB-running sessions marked detached so inventory projects heldReason
  it("marks stale non-target DB-running sessions detached before emitting node.held", async () => {
    const { rigId, nodeIds } = seedPodAwareRig();
    seedSnapshot(rigId, nodeIds);
    const session = sessionRegistry.registerSession(mintNodeId(requirePresent(nodeIds[1])), mintSessionName("dev-guard@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    // tmux says guard is dead
    tmux.hasSession.mockResolvedValue(false);

    await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")]);

    // Session should now be detached, not running
    const row = db.prepare("SELECT status FROM sessions WHERE id = ?").get(session.id) as { status: string };
    expect(row.status).toBe("detached");
    // And node.held should be emitted
    const events = db.prepare("SELECT payload FROM events WHERE type = 'node.held'").all() as { payload: string }[];
    expect(events).toHaveLength(1);
    expect((JSON.parse(requirePresent(events[0]).payload) as { logicalId: string }).logicalId).toBe("dev.guard");
  });

  // hc cutover N4 (OF-177): on hc an unreachable core is not a seat that is gone. The holder keeps every program alive through
  // a core outage, so a row the daemon says is running must not be marked detached, nor its seat held, on that answer.
  // workspaces-43k2.5: a restore never wakes an archived rig, through any of the orchestrator's doors, so no route can skip it.
  describe("an archived rig (workspaces-43k2.5)", () => {
    function archivedRigWithSnapshot(): { rigId: string; snapshotId: string } {
      const { rigId, nodeIds } = seedPodAwareRig();
      const snapshotId = seedSnapshot(rigId, nodeIds);
      expect(rigRepo.archiveRig(mintRigId(rigId))).toBe(true);
      return { rigId, snapshotId };
    }

    it("restore refuses it with rig_archived before any session is made", async () => {
      const { snapshotId } = archivedRigWithSnapshot();
      const result = await orchestrator.restore(snapshotId);
      expect(result).toMatchObject({ ok: false, code: "rig_archived" });
      expect(tmux.createSession).not.toHaveBeenCalled();
    });

    it("rehydrate entry points refuse an archived rig before capturing", async () => {
      const { rigId } = archivedRigWithSnapshot();
      const rig = requirePresent(rigRepo.getRig(mintRigId(rigId)));
      const node = requirePresent(rig.nodes[0]);
      const snapshotsBefore = snapshotRepo.listSnapshots(mintRigId(rigId)).length;
      expect(orchestrator.prepareSeatRehydrate(rig, node)).toMatchObject({ ok: false, code: "rig_archived" });
      expect(await orchestrator.restoreRehydrating(rig)).toMatchObject({ kind: "refused", code: "rig_archived" });
      expect(snapshotRepo.listSnapshots(mintRigId(rigId))).toHaveLength(snapshotsBefore);
      expect(tmux.createSession).not.toHaveBeenCalled();
    });

    it("launchSingleNode refuses it with rig_archived", async () => {
      const { rigId } = archivedRigWithSnapshot();
      const result = await orchestrator.launchSingleNode(mintRigId(rigId), mintLogicalId("dev.driver"));
      expect(result).toMatchObject({ ok: false, code: "rig_archived" });
      expect(tmux.createSession).not.toHaveBeenCalled();
    });

    it("launchNodeSubset and its plan refuse it with rig_archived", async () => {
      const { rigId } = archivedRigWithSnapshot();
      expect(await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")])).toMatchObject({ ok: false, code: "rig_archived" });
      expect(orchestrator.planNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")])).toMatchObject({ ok: false, code: "rig_archived" });
      expect(tmux.createSession).not.toHaveBeenCalled();
    });
  });


  describe("on an hc host whose core does not answer", () => {
    const unreachable = () => Promise.resolve({ state: "transport_unavailable" as const, cause: "hc core not reachable" });
    const hostIsHc = (probe: () => Promise<{ state: "transport_unavailable"; cause: string } | { state: "absent" } | { state: "present" }>) => {
      Object.assign(tmux, { hostKind: "hc" as const, probeSession: vi.fn(probe) });
    };

    it("a non-target seat is left running: not detached, not held", async () => {
      const { rigId, nodeIds } = seedPodAwareRig();
      seedSnapshot(rigId, nodeIds);
      const session = sessionRegistry.registerSession(mintNodeId(requirePresent(nodeIds[1])), mintSessionName("dev-guard@test-rig"));
      forceSessionStatus(sessionRegistry, session.id, "running");
      hostIsHc(unreachable);

      await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")]);

      expect((db.prepare("SELECT status FROM sessions WHERE id = ?").get(session.id) as { status: string }).status).toBe("running");
      expect(db.prepare("SELECT payload FROM events WHERE type = 'node.held'").all()).toHaveLength(0);
    });

    it("control: the same seat with the core answering 'absent' is detached and held", async () => {
      const { rigId, nodeIds } = seedPodAwareRig();
      seedSnapshot(rigId, nodeIds);
      const session = sessionRegistry.registerSession(mintNodeId(requirePresent(nodeIds[1])), mintSessionName("dev-guard@test-rig"));
      forceSessionStatus(sessionRegistry, session.id, "running");
      hostIsHc(() => Promise.resolve({ state: "absent" }));

      await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")]);

      expect((db.prepare("SELECT status FROM sessions WHERE id = ?").get(session.id) as { status: string }).status).toBe("detached");
      expect(db.prepare("SELECT payload FROM events WHERE type = 'node.held'").all()).toHaveLength(1);
    });

    it("a target whose core does not answer is launched with the liveness_probe_unknown warning, as an unreadable probe is", async () => {
      const { rigId, nodeIds } = seedPodAwareRig();
      seedSnapshot(rigId, nodeIds);
      const session = sessionRegistry.registerSession(mintNodeId(requirePresent(nodeIds[0])), mintSessionName("dev-driver@test-rig"));
      forceSessionStatus(sessionRegistry, session.id, "running");
      hostIsHc(unreachable);

      const result = await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")]);

      expect(result.warnings?.some((w) => w.includes("liveness_probe_unknown") && w.includes("dev.driver"))).toBe(true);
    });

    it("control: a target the core says is absent is launched with no such warning", async () => {
      const { rigId, nodeIds } = seedPodAwareRig();
      seedSnapshot(rigId, nodeIds);
      const session = sessionRegistry.registerSession(mintNodeId(requirePresent(nodeIds[0])), mintSessionName("dev-driver@test-rig"));
      forceSessionStatus(sessionRegistry, session.id, "running");
      hostIsHc(() => Promise.resolve({ state: "absent" }));

      const result = await orchestrator.launchNodeSubset(mintRigId(rigId), [mintLogicalId("dev.driver")]);

      expect(result.warnings?.some((w) => w.includes("liveness_probe_unknown")) ?? false).toBe(false);
    });
  });
});
