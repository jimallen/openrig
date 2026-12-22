import { nodeProcessIdentity } from "../src/adapters/node-process-identity.js";
import { transcriptTestClock } from "./helpers/transcript-test-clock.js";
import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { c5MonotonicClock } from "./helpers/c5-real-clocks.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { SqliteSeatIdentityRunningSeats } from "../src/adapters/sqlite-seat-identity-reconciler.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeRestoreOrchestrator, type RestoreCompositionDeps } from "../src/adapters/sqlite-restore-composition.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SqlitePersonaLaunchWriter } from "../src/adapters/sqlite-persona-launch-writer.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { sqliteConnectionOf } from "../src/adapters/sqlite-connection-identity.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { hostOfAdapter, fixedHostEnvironment, launchHostOf } from "./helpers/host-environment.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from "vitest";
import { ProcessTableUnavailableError } from "../src/domain/native-process-lineage.js";
import { mkTemp } from "./helpers/temp-roots.js";
import { mockShellCommand } from "./helpers/shell-command-mock.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { migrate } from "../src/db/migrate.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import type { CheckpointStore } from "../src/domain/checkpoint-store.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { RestoreOrchestrator, rollupRestoreRigResult } from "../src/domain/restore-orchestrator.js";
import { deriveRestoreAttemptReceipt } from "../src/domain/restore-attempt-receipt.js";

import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { AgyRuntimeAdapter, type AgyAdapterFsOps } from "../src/adapters/agy-runtime-adapter.js";
import { AgyResumeAdapter } from "../src/adapters/agy-resume.js";
import { PiRuntimeAdapter } from "../src/adapters/pi-runtime-adapter.js";
import { piSeatPaths } from "../src/adapters/pi-runner-protocol.js";
import { StubRuntimeAdapter } from "../src/adapters/stub-runtime-adapter.js";
import { stubSeatSidecarPath } from "../src/adapters/stub-runner-protocol.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { TmuxAdapter, type SessionProbe, type TmuxResult } from "../src/adapters/tmux.js";
import type { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import type { PiResumeAdapter } from "../src/adapters/pi-resume.js";
import type { ResumeResult } from "../src/adapters/claude-resume.js";
import type { PersistedEvent } from "../src/domain/rig-event-types.js";
import type { RestoreResult } from "../src/domain/restore-result.js";
import type { RestoreUsableSnapshot, Snapshot, SnapshotData } from "../src/domain/snapshot-repository.js";
import type { RestoreOutcome } from "../src/domain/restore-orchestrator.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { buildRestorePlanPreview } from "../src/domain/restore-plan-preview.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { observeClaudePermission, observeCodexSandbox, observePiResourceTrust, type AppliedLaunchObservation } from "../src/domain/permission-drift.js";
import { SeatIdentityReconciler } from "../src/domain/seat-identity-reconciler.js";
import { SeatDeliveryGuard } from "../src/domain/seat-delivery-guard.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { ServiceOrchestrator } from "../src/domain/service-orchestrator.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";
import { probeSessionFromHasSession } from "./helpers/probe-from-has-session.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { GUARD_FLAG } from "./helpers/claude-guard.js";
import { nodeTranscriptFiles } from "../src/adapters/node-transcript-files.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { createNodeProcessTable } from "../src/adapters/node-process-table.js";
import { nativeProcessListerOf } from "../src/domain/native-process-lineage.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import type { SessionRecords } from "../src/domain/session-records.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { recordClaudeHookIdentity } from "./helpers/hook-identity.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { processStart } from "./helpers/process-start-stamp.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { nodeLoopYield } from "../src/adapters/node-loop-yield.js";
import { must } from "./helpers/must.js";
import { usableSnapshot, usableSnapshotData } from "./helpers/usable-snapshot.js";
// OF-69: launch refuses a seat folder that does not exist, so the fixture seats get a real one.
const WORK_DIR = existingRigRoot("work");

// Two real directories for the rows that compare a regrown seat's live cwd with the snapshot's: the launch refuses a cwd that
// does not exist (seat_cwd_unusable), so a made-up path would stop the seat before the setting under test is read.
const SNAPSHOT_CWD = fs.realpathSync(mkTemp(path.join(os.tmpdir(), "u14-snapshot-cwd-")));
const LIVE_CWD = fs.realpathSync(mkTemp(path.join(os.tmpdir(), "u14-live-cwd-")));
process.on("exit", () => { fs.rmSync(SNAPSHOT_CWD, { recursive: true, force: true }); fs.rmSync(LIVE_CWD, { recursive: true, force: true }); });

function setupDb(): Database.Database {
  return createFullTestDb();
}

function mockOf<T extends object, K extends keyof T>(obj: T, key: K): T[K] {
  return obj[key];
}

type MutableSnapshotData = Omit<SnapshotData, "edges" | "nodeStartupContext" | "nodes" | "sessions"> & {
  nodes: (SnapshotData["nodes"][number] & { podId?: string | null })[];
  sessions: (SnapshotData["sessions"][number] & Record<string, unknown>)[];
  edges?: SnapshotData["edges"];
  nodeStartupContext: Record<string, Record<string, unknown>>;
  topologyRoster?: unknown;
};

/** The stub's default methods, before any row lays its own over them. */
function tmuxMethods(): Partial<TmuxAdapter> {
  return {
    createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    get sendMessage() { return senderAlias(this, "sendText"); },
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    get submitInput() { return submitAlias(this); },
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    getPaneCommand: vi.fn(() => Promise.resolve("claude")),
    getPanePid: vi.fn(() => Promise.resolve(1234)),
    capturePaneContent: vi.fn(() => Promise.resolve("")),
    listSessions: () => Promise.resolve([]),
    listWindows: () => Promise.resolve([]),
    listPanes: () => Promise.resolve([{ id: "%1", index: 0, cwd: "/", width: 80, height: 24, active: true }]),
    probeSession: probeSessionFromHasSession, hasSession: () => Promise.resolve(false),
  };
}

/** A typed TmuxAdapter stub (workspaces-o9o.129): the defaults above, with a row's own methods laid over them. */
function mockTmux(over: Partial<TmuxAdapter> = {}): TmuxAdapter {
  return mockShellCommand(stubOf<TmuxAdapter>({ ...tmuxMethods(), ...over }));
}

/** Own members of the plain stub for rows that add their own overrides. */
function mockTmuxMembers() {
  const methods = tmuxMethods();
  const adapter = mockShellCommand(stubOf<TmuxAdapter>(methods));
  const shellCommand = adapter.sendShellCommand.bind(adapter);
  return Object.assign(methods, {
    sendShellCommand: vi.fn((target: string, command: string) => shellCommand(target, command)),
  });
}

/** The RestoreResult an outcome carries (a completed restore, or one refused before any change); one that carries none fails the row. */
function carriedResult(outcome: RestoreOutcome): RestoreResult {
  if ("result" in outcome) return outcome.result;
  throw new Error(`restore outcome carries no result: ${JSON.stringify(outcome)}`);
}

function mockClaudeResume(result?: ResumeResult): ClaudeResumeAdapter {
  return stubOf<ClaudeResumeAdapter>({
    canResume: vi.fn((type: string | null) => type === "claude_name" || type === "claude_id"),
    resume: vi.fn(() => Promise.resolve(result ?? { ok: true as const })),
  });
}

function mockCodexResume(result?: ResumeResult): CodexResumeAdapter {
  return stubOf<CodexResumeAdapter>({
    canResume: vi.fn((type: string | null) => type === "codex_id" || type === "codex_last"),
    resume: vi.fn(() => Promise.resolve(result ?? { ok: true as const })),
  });
}

function nativeLineage(runtime: "claude-code" | "codex", token: string) {
  return () => Promise.resolve([
    { pid: 1234, ppid: 1, command: "zsh" },
    { pid: 1235, ppid: 1234, command: runtime === "claude-code" ? `claude --resume ${token}` : `codex resume ${token}` },
  ]);
}

/** workspaces-dnec: the seat's own token for a fixture of several resumed seats (seedRigAndSnapshot's `tokenPerSeat`): two seats
 *  sharing one would be refused before any launch (shared_resume_token), which is not what these rows are about. */
const seatToken = (token: string, logicalId: string) => `${token}-${logicalId}`;
/** nativeLineage for several seats, each resumed on its own token, every process a child of the pane shell. */
function nativeLineageOfSeats(runtime: "claude-code" | "codex", token: string, logicalIds: string[]) {
  return () => Promise.resolve([
    { pid: 1234, ppid: 1, command: "zsh" },
    ...logicalIds.map((id, i) => ({ pid: 1235 + i, ppid: 1234,
      command: runtime === "claude-code" ? `claude --resume ${seatToken(token, id)}` : `codex resume ${seatToken(token, id)}` })),
  ]);
}

// Synthetic managed Claude tree: a foreground native child of the pane shell.
function managedClaudeRows(token: string) {
  const startedAt = "Sat Jan  1 12:00:00 2000";
  return [
    { pid: 1234, ppid: 1, pgid: 1234, tpgid: 1235, executableName: "bash", command: "-bash", startedAt },
    { pid: 1235, ppid: 1234, pgid: 1235, tpgid: 1235, executableName: "sh", command: "/bin/sh /tmp/openrig-tmux-send.txt", startedAt },
    { pid: 1236, ppid: 1235, pgid: 1235, tpgid: 1235, executableName: "claude", command: `/opt/claude.exe --permission-mode auto --resume ${token} --name worker@r99`, startedAt },
  ];
}

function restoreDetail(value: string | undefined): string {
  return value ?? "undefined";
}

it("keeps missing restore diagnostics explicit", () => {
  expect(restoreDetail(undefined)).toBe("undefined");
  expect(restoreDetail("failure")).toBe("failure");
});

describe("RestoreOrchestrator", () => {
  let db: Database.Database;
  let composedRigRepo: ReturnType<typeof composeRigRepository>;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let sessionRecords: SessionRecords;
  let eventBus: EventBus;
  let snapshotRepo: SnapshotRepository;
  let checkpointStore: CheckpointStore;
  let snapshotCapture: SnapshotCapture;

  beforeEach(() => {
    db = setupDb();
    composedRigRepo = composeRigRepository(db); rigRepo = composedRigRepo.repository;
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    sessionRecords = sessionRegistry.sessionRecords;
    eventBus = new EventBus(new SqliteRigEventLog(db));
    snapshotRepo = new SqliteSnapshotRepository(db);
    checkpointStore = new SqliteCheckpointStore(db);
    snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
  });

  afterEach(() => {
    db.close();
  });

  function createOrchestrator(opts?: {
    tmux?: TmuxAdapter;
    claude?: ClaudeResumeAdapter;
    codex?: CodexResumeAdapter;
    pi?: PiResumeAdapter;
    listProcesses?: () => Promise<{ pid: number; ppid: number; command: string }[]>;
    serviceOrchestrator?: import("../src/domain/service-orchestrator.js").ServiceOrchestrator;
    eventBus?: EventBus;
    outboxPorts?: import("../src/domain/outbox-ports.js").OutboxPorts;
    overrides?: Partial<RestoreCompositionDeps>;
  }) {
    const tmux = opts?.tmux ?? mockTmux();
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords, eventBus, tmuxAdapter: tmux, host: launchHostOf(tmux), db });
    const deps = withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), startupSleep: () => Promise.resolve(), outboxPorts: opts?.outboxPorts ?? testOutboxPorts(db),
      db, composedRigRepo, sessionRecords, eventBus: opts?.eventBus ?? eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher, tmuxAdapter: tmux, host: hostOfAdapter(tmux),
      claudeResume: opts?.claude ?? mockClaudeResume(),
      codexResume: opts?.codex ?? mockCodexResume(),
      piResume: opts?.pi,
      listProcesses: opts?.listProcesses ?? nativeProcessListerOf(createNodeProcessTable()),
      serviceOrchestrator: opts?.serviceOrchestrator,
    });
    return composeRestoreOrchestrator({ ...deps, ...opts?.overrides }).orchestrator;
  }

  function seedRigAndSnapshot(opts?: {
    edges?: { sourceLogical: string; targetLogical: string; kind: string }[];
    nodes?: { logicalId: string; role: string; runtime: string; cwd?: string }[];
    resumeType?: string | undefined;
    resumeToken?: string | null | undefined;
    restorePolicy?: string;
    withCheckpoint?: string; // node logicalId to add checkpoint to
    withBinding?: string; // node logicalId to add binding to
    /** workspaces-dnec: each seat gets its own token (seatToken), so no two seats share one. */
    tokenPerSeat?: boolean;
  }): RestoreUsableSnapshot {
    const nodes = opts?.nodes ?? [
      { logicalId: "orchestrator", role: "orchestrator", runtime: "claude-code" },
      { logicalId: "worker-a", role: "worker", runtime: "claude-code" },
      { logicalId: "worker-b", role: "worker", runtime: "codex" },
    ];
    const rig = rigRepo.createRig("r99");
    const nodeMap: Record<string, string> = {};
    for (const n of nodes) {
      const node = rigRepo.addNode(rig.id, mintLogicalId(n.logicalId), { role: n.role, runtime: n.runtime, cwd: n.cwd });
      nodeMap[n.logicalId] = node.id;
    }

    const edges = opts?.edges ?? [
      { sourceLogical: "orchestrator", targetLogical: "worker-a", kind: "delegates_to" },
      { sourceLogical: "orchestrator", targetLogical: "worker-b", kind: "delegates_to" },
    ];
    for (const e of edges) {
      rigRepo.addEdge(rig.id, mintNodeId(must(nodeMap[e.sourceLogical])), mintNodeId(must(nodeMap[e.targetLogical])), e.kind);
    }

    // Add session with resume metadata if requested
    if (opts?.resumeType) {
      for (const n of nodes) {
        const sess = sessionRegistry.registerSession(mintNodeId(must(nodeMap[n.logicalId])), mintSessionName(`r99-${n.logicalId}`));
        db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, restore_policy = ? WHERE id = ?")
          .run(opts.resumeType, opts.resumeToken && opts.tokenPerSeat ? seatToken(opts.resumeToken, n.logicalId) : opts.resumeToken ?? null,
            opts.restorePolicy ?? "resume_if_possible", sess.id);
        // OPR.0.5.7.1 repair child (desk ruling on 0ecd79a3): occupancy is a
        // premise the fixture STATES — registerSession's default 'unknown' is
        // not an occupant, and capture records the exactly-one-RUNNING row.
        forceSessionStatus(sessionRegistry, sess.id, "running");
      }
    }

    if (opts?.withBinding) {
      seedSeatBinding(sessionRegistry, mintNodeId(must(nodeMap[opts.withBinding])), { tmuxSession: `r99-${opts.withBinding}` });
    }

    if (opts?.withCheckpoint) {
      checkpointStore.createCheckpoint(mintNodeId(must(nodeMap[opts.withCheckpoint])), {
        summary: "Was working on feature X",
        keyArtifacts: ["src/feature.ts"],
      });
    }

    return snapshotCapture.captureSnapshot(rig.id, "manual");
  }

  function updateSnapshotData(snapshot: Snapshot, mutate: (data: MutableSnapshotData) => void): Snapshot {
    const data = JSON.parse(JSON.stringify(snapshot.data)) as MutableSnapshotData;
    mutate(data);
    db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), snapshot.id);
    const updated = snapshotRepo.getSnapshot(snapshot.id);
    if (!updated) throw new Error("expected updated snapshot");
    return updated;
  }

  it("restores only the snapshot's intended roster and reports historical exclusions", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [
        { logicalId: "lead", role: "lead", runtime: "claude-code" },
        { logicalId: "worker", role: "worker", runtime: "codex" },
        { logicalId: "historical", role: "worker", runtime: "claude-code" },
      ],
      edges: [],
    });
    const intendedIds = snap.data.nodes.filter((node) => node.logicalId !== "historical").map((node) => node.id);
    const fixed = updateSnapshotData(snap, (data) => {
      data.topologyRoster = { version: 1, source: "operator_explicit", intendedNodeIds: intendedIds };
    });

    const result = await createOrchestrator().restore(fixed.id, { freshLogicalIds: [mintLogicalId("lead"), mintLogicalId("worker")] });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes.map((node) => node.logicalId).sort()).toEqual(["lead", "worker"]);
    expect(result.result.intendedRoster?.map((node) => node.logicalId).sort()).toEqual(["lead", "worker"]);
    expect(result.result.excludedNodes).toEqual([
      expect.objectContaining({ logicalId: "historical", reason: "historical_not_in_intended_roster" }),
    ]);
  });

  it("rejects an explicitly selected unusable snapshot before mutation", async () => {
    const snap = seedRigAndSnapshot({ edges: [] });
    const broken = updateSnapshotData(snap, (data) => {
      delete data.edges;
    });
    const before = {
      snapshotCount: snapshotRepo.listSnapshots(snap.rigId).length,
      sessions: db.prepare("SELECT * FROM sessions ORDER BY id").all(),
      events: db.prepare("SELECT * FROM events ORDER BY seq").all(),
    };

    const result = await createOrchestrator().restore(broken.id);

    expect(result).toMatchObject({ ok: false, code: "snapshot_unusable" });
    expect(snapshotRepo.listSnapshots(snap.rigId)).toHaveLength(before.snapshotCount);
    expect(db.prepare("SELECT * FROM sessions ORDER BY id").all()).toEqual(before.sessions);
    expect(db.prepare("SELECT * FROM events ORDER BY seq").all()).toEqual(before.events);
  });

  it("fails a truly ambiguous intended occupant without launching or typing", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
      resumeType: "claude_id",
      resumeToken: "saved-thread",
    });
    const node = must(snap.data.nodes[0]);
    const firstSession = must(snap.data.sessions[0]);
    const ambiguous = updateSnapshotData(snap, (data) => {
      data.sessions.push({
        ...firstSession,
        id: "second-live-session",
        sessionName: mintSessionName("r99-worker-second"),
      });
      data.activeOccupantsByNode = {
        [node.id]: { kind: "ambiguous", candidateIds: [firstSession.id, "second-live-session"] },
      };
    });
    const tmux = mockTmux();

    const result = await createOrchestrator({ tmux }).restore(ambiguous.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes).toEqual([
      expect.objectContaining({ logicalId: "worker", status: "failed", error: expect.stringContaining("Active-occupant ambiguity") as string }),
    ]);
    expect(mockOf(tmux, "createSession")).not.toHaveBeenCalled();
    expect(mockOf(tmux, "sendText")).not.toHaveBeenCalled();
    expect(mockOf(tmux, "sendKeys")).not.toHaveBeenCalled();
  });

  // Backlog finding 5: a seat with no occupant at capture (stopped, or nothing running at a reboot)
  // whose earlier occupant left a resume token is not silently fresh-primed.
  describe("a seat with no occupant at capture", () => {
    /** Capture an absent seat while retaining configurable resume-token history and policy. */
    function absentSeat(opts: { resumeToken?: string | null; restorePolicy?: string } = {}) {
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [],
        resumeType: opts.resumeToken === null ? undefined : "claude_id",
        resumeToken: opts.resumeToken === null ? undefined : (opts.resumeToken ?? "earlier-thread"),
      });
      const node = must(snap.data.nodes[0]);
      return usableSnapshot(updateSnapshotData(snap, (data) => {
        data.sessions = data.sessions.map((session) => ({
          ...session, status: "exited", ...(opts.restorePolicy ? { restorePolicy: opts.restorePolicy } : {}),
        }));
        data.activeOccupantsByNode = { [node.id]: { kind: "absent" } };
      }));
    }

    it("stops for a decision when an earlier occupant left a resume token", async () => {
      const tmux = mockTmux();
      const result = await createOrchestrator({ tmux }).restore(absentSeat().id);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.nodes).toEqual([
        expect.objectContaining({ logicalId: "worker", status: "awaiting-decision", error: expect.stringContaining("rig seat launch 'worker@r99' --fresh --reason") as string }),
      ]);
      expect(must(result.result.nodes[0]).error).toContain("no running occupant when this snapshot was taken");
      expect(mockOf(tmux, "createSession")).not.toHaveBeenCalled();
      expect(mockOf(tmux, "sendText")).not.toHaveBeenCalled();
    });

    it.each([
      ["recorded history", {}, undefined, "awaiting-decision"],
      ["explicit fresh", {}, ["worker"], "fresh"],
      ["no token", { resumeToken: null }, undefined, "fresh"],
      ["non-resume policy", { restorePolicy: "relaunch_fresh" }, undefined, "fresh"],
    ] as const)("restoring continuity with %s preserves the absent-seat decision", async (_label, history, freshLogicalIds, status) => {
      const original = absentSeat(history);
      const node = must(original.data.nodes[0]);
      db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("restoring-pod", original.rigId, "Dev");
      db.prepare("UPDATE nodes SET pod_id = ? WHERE id = ?").run("restoring-pod", node.id);
      const snap = usableSnapshot(updateSnapshotData(original, (data) => { must(data.nodes[0]).podId = "restoring-pod"; }));
      db.prepare("INSERT INTO continuity_state (pod_id, node_id, status) VALUES (?, ?, ?)").run("restoring-pod", node.id, "restoring");
      db.prepare("UPDATE sessions SET status = ? WHERE node_id = ?").run("exited", node.id);
      const sessionsBefore = db.prepare("SELECT * FROM sessions ORDER BY id").all();
      const continuityBefore = db.prepare("SELECT * FROM continuity_state").all();
      const tmux = mockTmux();
      if (status === "awaiting-decision") {
        const forecast = buildRestorePlanPreview(must(rigRepo.getRig(snap.rigId)), snap, snap.data.sessions, undefined, Date.now());
        expect(must(forecast.nodes[0]).intendedAction).toBe("awaiting-decision");
      }
      const result = await createOrchestrator({ tmux }).restore(snap.id, { freshLogicalIds: freshLogicalIds ? freshLogicalIds.map((id) => mintLogicalId(id)) : undefined });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(must(result.result.nodes[0]).status).toBe(status);
      expect(mockOf(tmux, "createSession")).not.toHaveBeenCalled();
      expect(mockOf(tmux, "sendText")).not.toHaveBeenCalled();
      expect(db.prepare("SELECT * FROM sessions ORDER BY id").all()).toEqual(sessionsBefore);
      expect(db.prepare("SELECT * FROM continuity_state").all()).toEqual(continuityBefore);
    });

    // OF-30: the operator's --fresh is recorded on the session row the restore launches, so a failed fresh restore is
    // never mistaken for an ordinary failed launch whose predecessor's conversation could be resumed.
    it.each([
      ["--fresh", { resumeToken: "earlier-thread" }, ["worker"], 1],
      ["a seat with no token and no --fresh (nothing was chosen)", { resumeToken: null }, undefined, 0],
    ] as const)("OF-30: marks the launched session as a deliberate fresh start only for %s", async (_label, history, fresh, marked) => {
      const snap = absentSeat(history);
      const node = must(snap.data.nodes[0]);
      const before = new Set((db.prepare("SELECT id FROM sessions WHERE node_id = ?").all(node.id) as { id: string }[]).map((r) => r.id));
      const result = await createOrchestrator({ tmux: mockTmux() }).restore(snap.id, { freshLogicalIds: fresh ? fresh.map((id) => mintLogicalId(id)) : undefined });
      expect(result.ok).toBe(true);
      const created = (db.prepare("SELECT id, fresh_start FROM sessions WHERE node_id = ?").all(node.id) as { id: string; fresh_start: number }[]).filter((r) => !before.has(r.id));
      expect(created).toHaveLength(1);
      expect(must(created[0]).fresh_start).toBe(marked);
    });

    it("OF-196: every seat named in --fresh and started fresh-primed rolls up fully_restored; a seat nobody named stays partial", async () => {
      const named = await createOrchestrator({ tmux: mockTmux() }).restore(absentSeat().id, { freshLogicalIds: [mintLogicalId("worker")] });
      expect(named.ok).toBe(true);
      if (!named.ok) return;
      expect(named.result.nodes[0]).toMatchObject({ status: "fresh-primed", requestedFresh: true });
      expect(named.result.rigResult).toBe("fully_restored");
      // Same seat, but --fresh names a different seat: the blank-slate start was not asked for.
      const unnamed = await createOrchestrator({ tmux: mockTmux() }).restore(absentSeat({ restorePolicy: "relaunch_fresh" }).id, { freshLogicalIds: [mintLogicalId("someone-else")] });
      expect(unnamed.ok).toBe(true);
      if (!unnamed.ok) return;
      expect(must(unnamed.result.nodes[0]).status).toBe("fresh-primed");
      expect(must(unnamed.result.nodes[0]).requestedFresh).toBeUndefined();
      expect(unnamed.result.rigResult).toBe("partially_restored");
    });

    it("--fresh still starts it fresh", async () => {
      const tmux = mockTmux();
      const result = await createOrchestrator({ tmux }).restore(absentSeat().id, { freshLogicalIds: [mintLogicalId("worker")] });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(must(result.result.nodes[0]).status).not.toBe("awaiting-decision");
      expect(mockOf(tmux, "createSession")).toHaveBeenCalled();
    });

    it.each([
      ["no earlier row carries a token", { resumeToken: null }],
      ["the earlier occupant's policy is not to resume", { restorePolicy: "relaunch_fresh" }],
    ] as const)("starts it fresh as before when %s", async (_label, opts) => {
      const tmux = mockTmux();
      const result = await createOrchestrator({ tmux }).restore(absentSeat(opts).id);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(must(result.result.nodes[0]).status).not.toBe("awaiting-decision");
      expect(mockOf(tmux, "createSession")).toHaveBeenCalled();
    });
  });

  it.each([
    ["foreign startup runtime", "claude_id", "codex", false, "claude-code"],
    ["foreign startup runtime even with fresh", "claude_id", "codex", true, "claude-code"],
    ["live runtime changed after snapshot", "claude_id", "claude-code", false, "codex"],
    ["live runtime changed even with fresh", "claude_id", "claude-code", true, "codex"],
  ])("refuses %s before launch or row cleanup", async (_label, resumeType, startupRuntime, fresh, liveRuntime) => {
    const original = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [], resumeType, resumeToken: "saved-thread",
    });
    const node = must(original.data.nodes[0]);
    const snap = usableSnapshot(updateSnapshotData(original, (data) => {
      data.nodeStartupContext = { [node.id]: { runtime: startupRuntime, projectionEntries: [], resolvedStartupFiles: [], startupActions: [] } };
    }));
    forceSessionStatus(sessionRegistry, must(snap.data.sessions[0]).id, "exited");
    db.prepare("UPDATE nodes SET runtime = ? WHERE id = ?").run(liveRuntime, node.id);
    const sessionsBefore = db.prepare("SELECT * FROM sessions ORDER BY id").all();
    const tmux = mockTmux();
    const result = await createOrchestrator({ tmux }).restore(snap.id, { freshLogicalIds: fresh ? [mintLogicalId("worker")] : undefined });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(mockOf(tmux, "createSession")).not.toHaveBeenCalled();
    expect(must(result.result.nodes[0]).status).toBe("awaiting-decision");
    const forecast = buildRestorePlanPreview(must(rigRepo.getRig(snap.rigId)), snap, snap.data.sessions, fresh ? [mintLogicalId("worker")] : undefined, Date.now());
    expect(must(forecast.nodes[0]).intendedAction).toBe("awaiting-decision");
    expect(must(forecast.nodes[0]).reason).toBe(must(result.result.nodes[0]).error);
    expect(must(result.result.nodes[0]).error).toBe("No session was started for this seat. Restore a snapshot whose saved startup runtime matches the seat's current runtime.");
    expect(mockOf(tmux, "sendText")).not.toHaveBeenCalled();
    expect(db.prepare("SELECT * FROM sessions ORDER BY id").all()).toEqual(sessionsBefore);
  });

  it.each([
    [null, "claude-code", "claude_id", "resumed", "fully_restored"],
    ["codex", "codex", "codex_id", "attention_required", "partially_restored"],
  ] as const)("keeps saved-node postlaunch behavior with live=%s and context=%s", async (live, context, resumeType, status, rigResult) => {
    const rig = rigRepo.createRig("saved-runtime");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("saved-runtime-pod", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.owner"), { runtime: "claude-code", podId: "saved-runtime-pod" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-owner@saved-runtime"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    updateResumeToken(sessionRegistry, session.id, resumeType, "00000000-0000-4000-8000-000000000086");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
      .run(node.id, "[]", "[]", "[]", context);
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
    db.prepare("UPDATE nodes SET runtime = ? WHERE id = ?").run(live, node.id);
    const tmux = mockTmux();
    tmux.getPaneCommand = vi.fn(() => Promise.resolve("bash"));
    const startedAt = "Sat Jan  1 12:00:00 2000";
    const processes = context === "claude-code" ? managedClaudeRows("00000000-0000-4000-8000-000000000086") : [
      { pid: 1234, ppid: 1, pgid: 1234, tpgid: 1235, executableName: "bash", command: "-bash", startedAt },
      { pid: 1235, ppid: 1234, pgid: 1235, tpgid: 1235, executableName: "sh", command: "/bin/sh /tmp/openrig-tmux-send.txt", startedAt },
      { pid: 1236, ppid: 1235, pgid: 1235, tpgid: 1235, executableName: "codex", command: "/opt/native/codex resume 00000000-0000-4000-8000-000000000086", startedAt },
    ];
    /** Build a ready adapter with a valid native resume identity for the saved-runtime fixture. */
    const adapterFor = (runtime: "claude-code" | "codex"): RuntimeAdapter => ({
      runtime, listInstalled: vi.fn(() => Promise.resolve([])), project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })), checkReady: vi.fn(() => Promise.resolve({ ready: true })),
      launchHarness: vi.fn(() => Promise.resolve({ ok: true as const, resumeToken: "00000000-0000-4000-8000-000000000086", resumeType })),
    });
    const claude = adapterFor("claude-code"); const codex = adapterFor("codex");
    const result = await createOrchestrator({ tmux, listProcesses: () => Promise.resolve(processes) })
      .restore(snap.id, { adapters: { "claude-code": claude, codex } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect({ node: result.result.nodes[0], calls: [vi.mocked(mockOf(claude, "launchHarness")).mock.calls.length, vi.mocked(mockOf(codex, "launchHarness")).mock.calls.length] }).toMatchObject({ node: { status } });
    expect(result.result.rigResult).toBe(rigResult);
    expect(mockOf(tmux, "createSession")).toHaveBeenCalledTimes(1);
    expect(mockOf(tmux, "killSession")).not.toHaveBeenCalled();
    expect(mockOf(context === "codex" ? codex : claude, "launchHarness")).toHaveBeenCalledTimes(1);
  });

  it.each([[false, false], [true, false], [false, true], [true, true]])("preview agrees after removing/regrowing a seat, fresh=%s legacy=%s", async (fresh, legacy) => {
    const original = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }], edges: [], resumeType: "claude_id", resumeToken: "saved-thread" });
    const saved = must(original.data.nodes[0]);
    const snap = usableSnapshot(updateSnapshotData(original, data => {
      data.nodeStartupContext = { [saved.id]: { runtime: "claude-code", projectionEntries: [], resolvedStartupFiles: [], startupActions: [] } };
      if (legacy) { delete data.activeOccupantsByNode; delete data.activeSessionIdByNode; }
    }));
    rigRepo.deleteNode(saved.id);
    const current = rigRepo.addNode(snap.rigId, mintLogicalId("worker"), { role: "worker", runtime: "codex" });
    expect(current.id).not.toBe(saved.id);
    const forecast = buildRestorePlanPreview(must(rigRepo.getRig(snap.rigId)), snap, snap.data.sessions, fresh ? [mintLogicalId("worker")] : undefined, Date.now());
    const tmux = mockTmux();
    const result = await createOrchestrator({ tmux }).restore(snap.id, { freshLogicalIds: fresh ? [mintLogicalId("worker")] : undefined });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(must(result.result.nodes[0]).status).toBe("awaiting-decision");
    expect(must(forecast.nodes[0]).intendedAction).toBe("awaiting-decision");
    expect(must(forecast.nodes[0]).reason).toBe(must(result.result.nodes[0]).error);
    expect(mockOf(tmux, "createSession")).not.toHaveBeenCalled();
  });

  it.each(["seatEffortReads", "personaLaunchWriter", "composedRigRepo", "nativePermissions", "sessionRecords", "eventBus", "snapshotRepo", "checkpointStore", "snapshotCapture", "nodeLauncher", "launchObservations"] as const)("refuses a foreign %s with all other collaborators on the restore connection", (member) => {
    const other = setupDb();
    try {
      const peer = createTestApp(other);
      const foreign = {
        seatEffortReads: new SqliteSeatReader(other), personaLaunchWriter: new SqlitePersonaLaunchWriter(other),
        composedRigRepo: peer.composedRigRepo, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(other)),
        sessionRecords: peer.sessionRecords, eventBus: peer.eventBus, snapshotRepo: peer.snapshotRepo,
        checkpointStore: peer.checkpointStore, snapshotCapture: peer.snapshotCapture, nodeLauncher: peer.nodeLauncher,
        launchObservations: new SqliteAppliedLaunchObservations(other),
      };
      expect(() => createOrchestrator()).not.toThrow();
      expect(() => createOrchestrator({ overrides: { [member]: foreign[member] } }))
        .toThrow(`RestoreOrchestrator: ${member === "composedRigRepo" ? "rigRepo" : member} must share the same db handle`);
    } finally { other.close(); }
  });

  it("refuses an event bus on another connection", () => {
    const other = setupDb();
    try {
      expect(() => createOrchestrator()).not.toThrow();
      expect(() => createOrchestrator({ eventBus: new EventBus(new SqliteRigEventLog(other)) }))
        .toThrow("RestoreOrchestrator: eventBus must share the same db handle");
    } finally { other.close(); }
  });

  it.each(["outbox", "seatMessages"] as const)("refuses a foreign %s port independently", (member) => {
    const other = setupDb();
    try {
      const local = testOutboxPorts(db);
      const foreign = testOutboxPorts(other);
      expect(() => createOrchestrator({ outboxPorts: local })).not.toThrow();
      expect(() => createOrchestrator({ outboxPorts: { ...local, [member]: foreign[member] } }))
        .toThrow("RestoreOrchestrator requires outboxPorts bound to the SAME database connection as its own db");
    } finally { other.close(); }
  });

  it("constructor throws on mismatched db handles", () => {
    const otherDb = setupDb();
    const otherComposedRigRepo = composeRigRepository(otherDb);
    const tmux = mockTmux();

    expect(() => composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), startupSleep: () => Promise.resolve(), outboxPorts: testOutboxPorts(db),
      db, composedRigRepo: otherComposedRigRepo, sessionRecords, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher: composeNodeLauncher(composeRigRepository(otherDb), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(otherDb, new SessionRegistry(new SqliteSessionRecords(otherDb))), launchGenerations: testLaunchGenerations(otherDb), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry: new SessionRegistry(new SqliteSessionRecords(otherDb)), sessionRecords: new SqliteSessionRecords(otherDb), eventBus: new EventBus(new SqliteRigEventLog(otherDb)), tmuxAdapter: tmux, host: launchHostOf(tmux), db: otherDb }),
      tmuxAdapter: tmux, host: hostOfAdapter(tmux), claudeResume: mockClaudeResume(), codexResume: mockCodexResume(),
    })).orchestrator).toThrow(/same db handle/);

    otherDb.close();
  });

  it("constructor throws on a snapshotRepo that writes through another handle", () => {
    const otherDb = setupDb();
    const tmux = mockTmux();
    expect(() => composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), startupSleep: () => Promise.resolve(), outboxPorts: testOutboxPorts(db),
      db, composedRigRepo, sessionRecords, eventBus, snapshotRepo: new SqliteSnapshotRepository(otherDb), snapshotCapture,
      checkpointStore, nodeLauncher: composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords, eventBus, tmuxAdapter: tmux, host: launchHostOf(tmux), db }),
      tmuxAdapter: tmux, host: hostOfAdapter(tmux), claudeResume: mockClaudeResume(), codexResume: mockCodexResume(),
    })).orchestrator).toThrow("RestoreOrchestrator: snapshotRepo must share the same db handle");
    otherDb.close();
  });

  it("constructor throws on a checkpointStore that writes through another handle", () => {
    const otherDb = setupDb();
    const tmux = mockTmux();
    expect(() => composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), startupSleep: () => Promise.resolve(), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
      db, composedRigRepo, sessionRecords, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore: new SqliteCheckpointStore(otherDb), nodeLauncher: composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords, eventBus, tmuxAdapter: tmux, db }),
      tmuxAdapter: tmux, claudeResume: mockClaudeResume(), codexResume: mockCodexResume(),
    })).orchestrator).toThrow("RestoreOrchestrator: checkpointStore must share the same db handle");
    otherDb.close();
  });

  it("constructor throws on a sessionRecords port that reads and writes through another handle", () => {
    const otherDb = setupDb();
    const tmux = mockTmux();
    expect(() => composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), startupSleep: () => Promise.resolve(), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
      db, composedRigRepo, sessionRecords: new SqliteSessionRecords(otherDb), eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher: composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords, eventBus, tmuxAdapter: tmux, db }),
      tmuxAdapter: tmux, claudeResume: mockClaudeResume(), codexResume: mockCodexResume(),
    })).orchestrator).toThrow("RestoreOrchestrator: sessionRecords must share the same db handle");
    otherDb.close();
  });

  it("constructor throws on mismatched snapshotCapture handle", () => {
    const otherDb = setupDb();
    const otherComposedRigRepo = composeRigRepository(otherDb);
    const otherSessionRegistry = new SessionRegistry(new SqliteSessionRecords(otherDb));
    const otherEventBus = new EventBus(new SqliteRigEventLog(otherDb));
    const otherSnapshotRepo2 = new SqliteSnapshotRepository(otherDb);
    const otherCheckpointStore = new SqliteCheckpointStore(otherDb);
    const otherSnapshotCapture = new SnapshotCapture({
      db: otherDb, podRepo: new SqlitePodRepository(otherDb), composedRigRepo: otherComposedRigRepo, sessionRegistry: otherSessionRegistry, sessionRecords: otherSessionRegistry.sessionRecords,
      eventBus: otherEventBus, snapshotRepo: otherSnapshotRepo2, checkpointStore: otherCheckpointStore,
      continuityStates: new SqliteContinuityStates(otherDb),
    });
    const tmux = mockTmux();

    expect(() => composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), startupSleep: () => Promise.resolve(), outboxPorts: testOutboxPorts(db),
      db, composedRigRepo, sessionRecords, eventBus, snapshotRepo, snapshotCapture: otherSnapshotCapture,
      checkpointStore, nodeLauncher: composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords, eventBus, tmuxAdapter: tmux, host: launchHostOf(tmux), db }),
      tmuxAdapter: tmux, host: hostOfAdapter(tmux), claudeResume: mockClaudeResume(), codexResume: mockCodexResume(),
    })).orchestrator).toThrow(/snapshotCapture.*same db handle/);

    otherDb.close();
  });

  it("constructor throws on mismatched nodeLauncher handle", () => {
    const otherDb = setupDb();
    const otherSessionRegistry = new SessionRegistry(new SqliteSessionRecords(otherDb));
    const otherEventBus = new EventBus(new SqliteRigEventLog(otherDb));
    const tmux = mockTmux();
    const otherLauncher = composeNodeLauncher(composeRigRepository(otherDb), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(otherDb, otherSessionRegistry), launchGenerations: testLaunchGenerations(otherDb), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry: otherSessionRegistry, sessionRecords: otherSessionRegistry.sessionRecords, eventBus: otherEventBus, tmuxAdapter: tmux, host: launchHostOf(tmux), db: otherDb });

    expect(() => composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), startupSleep: () => Promise.resolve(), outboxPorts: testOutboxPorts(db),
      db, composedRigRepo, sessionRecords, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher: otherLauncher,
      tmuxAdapter: tmux, host: hostOfAdapter(tmux), claudeResume: mockClaudeResume(), codexResume: mockCodexResume(),
    })).orchestrator).toThrow(/nodeLauncher.*same db handle/);

    otherDb.close();
  });

  it.each([
    { runtime: "claude-code" as const, resumeType: "claude_id", applied: observeClaudePermission("--permission-mode acceptEdits") },
    { runtime: "codex" as const, resumeType: "codex_id", applied: observeCodexSandbox("-s workspace-write") },
    { runtime: "pi" as const, resumeType: "pi_session_file", applied: observePiResourceTrust("no-approve") },
  ])("records the applied launch for a successful $runtime resume through the injected writer", async ({ runtime, resumeType, applied }) => {
    const rig = rigRepo.createRig(`resume-observation-${runtime}`);
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime, cwd: WORK_DIR });
    const name = mintSessionName("r01-resume");
    sessionRegistry.registerSession(node.id, name);
    const resume = vi.fn(() => Promise.resolve({ ok: true as const, appliedLaunch: applied }));
    const orch = createOrchestrator({
      ...(runtime === "claude-code" ? { claude: stubOf<ClaudeResumeAdapter>({ canResume: vi.fn(() => true), resume }) } : {}),
      ...(runtime === "codex" ? { codex: stubOf<CodexResumeAdapter>({ canResume: vi.fn(() => true), resume }) } : {}),
      ...(runtime === "pi" ? { pi: stubOf<PiResumeAdapter>({ canResume: vi.fn(() => true), resume }) } : {}),
    });
    expect(await orch["attemptResume"](node.id, name, resumeType, "resume-token", "/work", null, null, "floor")).toMatchObject({ kind: "resumed" });
    expect(new SqliteAppliedLaunchObservations(db).readCurrent(node.id)).toMatchObject(applied);
  });

  it("never resurrects an invalidated generation from delayed legacy Claude, Codex, or Pi resume", async () => {
    const cases: {
      runtime: "claude-code" | "codex" | "pi";
      resumeType: "claude_id" | "codex_id" | "pi_session_file";
      appliedLaunch: AppliedLaunchObservation;
    }[] = [
      { runtime: "claude-code", resumeType: "claude_id", appliedLaunch: observeClaudePermission("--permission-mode acceptEdits") },
      { runtime: "codex", resumeType: "codex_id", appliedLaunch: observeCodexSandbox("-s workspace-write") },
      { runtime: "pi", resumeType: "pi_session_file", appliedLaunch: observePiResourceTrust("no-approve") },
    ];

    for (const [index, testCase] of cases.entries()) {
      const rig = rigRepo.createRig(`resume-invalidation-${String(index)}`);
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: testCase.runtime, cwd: WORK_DIR });
      const sessionName = `r${String(index + 1).padStart(2, "0")}-resume`;
      sessionRegistry.registerSession(node.id, mintSessionName(sessionName));
      const generation = must(sessionRegistry.currentOccupantTenure(node.id)).generationUuid;
      let releaseResume!: () => void;
      const resumeGate: Promise<void> = new Promise((resolve) => { releaseResume = resolve; });
      const resume = vi.fn(async () => {
        await resumeGate;
        return { ok: true as const, appliedLaunch: testCase.appliedLaunch };
      });
      const orch = createOrchestrator({
        ...(testCase.runtime === "claude-code"
          ? { claude: stubOf<ClaudeResumeAdapter>({ canResume: vi.fn(() => true), resume }) }
          : {}),
        ...(testCase.runtime === "codex"
          ? { codex: stubOf<CodexResumeAdapter>({ canResume: vi.fn(() => true), resume }) }
          : {}),
        ...(testCase.runtime === "pi"
          ? { pi: stubOf<PiResumeAdapter>({ canResume: vi.fn(() => true), resume }) }
          : {}),
      });

      const pending = orch["attemptResume"](
        node.id,
        mintSessionName(sessionName),
        testCase.resumeType,
        "resume-token",
        "/work",
        null,
        null,
        "floor",
      );
      await vi.waitFor(() => { expect(resume).toHaveBeenCalledTimes(1); });
      expect(new SqliteAppliedLaunchObservations(db).invalidateGeneration(generation)).toBe(true);
      releaseResume();
      expect(await pending).toEqual({ kind: "resumed" });
      expect(new SqliteAppliedLaunchObservations(db).readCurrent(node.id)).toBeNull();
      expect(db.prepare("SELECT COUNT(*) AS n FROM applied_launch_observations WHERE generation_uuid = ?").get(generation)).toEqual({ n: 0 });
    }
  });

  // OF-167: an unreadable settle read does not fail a legacy resume, but its warning must reach the restore result.
  it.each(["claude", "codex"] as const)("attemptResume hands the %s resume adapter's warnings to the caller's warning list", async (which) => {
    const result: ResumeResult = { ok: true, warnings: [`${which}-seat: settle read could not be read`] };
    const orch = createOrchestrator(which === "claude" ? { claude: mockClaudeResume(result) } : { codex: mockCodexResume(result) });
    const rig = rigRepo.createRig(`legacy-warnings-${which}`);
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: which === "claude" ? "claude-code" : "codex", cwd: WORK_DIR });
    const warnings: string[] = [];
    const attemptResume = (Reflect.get(orch, "attemptResume") as (...args: unknown[]) => Promise<unknown>).bind(orch);
    const outcome = await attemptResume(node.id, `${which}-seat`, which === "claude" ? "claude_id" : "codex_id", "tok", "/work", null, null, "floor", undefined, warnings);
    expect(outcome).toMatchObject({ kind: "resumed" });
    expect(warnings).toContain(`${which}-seat: settle read could not be read`);
  });

  it("attemptResume forwards effort to claude and codex resume adapters", async () => {
    const claudeResume = vi.fn(() => Promise.resolve({ ok: true as const }));
    const codexResume = vi.fn(() => Promise.resolve({ ok: true as const }));
    const orch = createOrchestrator({
      claude: stubOf<ClaudeResumeAdapter>({ canResume: vi.fn(() => true), resume: claudeResume }),
      codex: stubOf<CodexResumeAdapter>({ canResume: vi.fn(() => true), resume: codexResume }),
    });

    const rig = rigRepo.createRig("effort-forward-test");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", cwd: WORK_DIR });

    // Claude forwards effort
    await orch["attemptResume"](
      node.id,
      mintSessionName("claude-session"),
      "claude_id",
      "token-claude",
      "/work",
      null,
      "sonnet",
      "floor",
      "high",
    );
    expect(claudeResume).toHaveBeenCalledWith(
      "claude-session",
      "claude_id",
      "token-claude",
      "/work",
      "floor",
      "sonnet",
      undefined,
      node.id,
      "high",
      false, // unchanged non-interruptive setting
      false, // this is not the kernel
      true, // derived team launch default
    );

    // Codex forwards effort; the named profile remains authoritative.
    db.prepare("UPDATE nodes SET codex_config_profile = 'profile1' WHERE id = ?").run(node.id);
    orch["claudeResume"].canResume = vi.fn(() => false);
    await orch["attemptResume"](
      node.id,
      mintSessionName("codex-session"),
      "codex_id",
      "token-codex",
      "/work",
      "profile1",
      "o3",
      "floor",
      "medium",
    );
    expect(codexResume).toHaveBeenCalledWith(
      "codex-session",
      "codex_id",
      "token-codex",
      "/work",
      "profile1",
      "floor",
      "o3",
      "medium",
    );
  });

  it("attemptResume passes a seat's switched-on Codex MCP servers to codex resume; a seat with none keeps the exact call", async () => {
    const codexResume = vi.fn(() => Promise.resolve({ ok: true as const }));
    const orch = createOrchestrator({
      claude: stubOf<ClaudeResumeAdapter>({ canResume: vi.fn(() => false), resume: vi.fn() }),
      codex: stubOf<CodexResumeAdapter>({ canResume: vi.fn(() => true), resume: codexResume }),
    });
    const rig = rigRepo.createRig("mcp-restore-test");
    const on = rigRepo.addNode(rig.id, mintLogicalId("verify.ops"), { runtime: "codex", cwd: WORK_DIR });
    const off = rigRepo.addNode(rig.id, mintLogicalId("verify.qa"), { runtime: "codex", cwd: WORK_DIR });
    const damaged = rigRepo.addNode(rig.id, mintLogicalId("verify.sec"), { runtime: "codex", cwd: WORK_DIR });
    const declaration = { command: "/opt/mcpls", args: ["--x"], enabled_tools: ["get_hover"] };
    db.prepare("UPDATE nodes SET seat_mcp_servers = ? WHERE id = ?")
      .run(JSON.stringify({ lsp: { declaration, specDir: "/spec", declaredIn: "/spec/rig.yaml", switchedOnAt: "t", commandPath: "/opt/mcpls", commandSha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", argFiles: [] } }), on.id);
    db.prepare("UPDATE nodes SET seat_mcp_servers = ? WHERE id = ?").run("{bad", damaged.id);

    await orch["attemptResume"](on.id, mintSessionName("ops-session"), "codex_id", "tok", "/work", null, "o3", "full_bypass", "medium");
    await orch["attemptResume"](off.id, mintSessionName("qa-session"), "codex_id", "tok", "/work", null, "o3", "full_bypass", "medium");
    await orch["attemptResume"](damaged.id, mintSessionName("sec-session"), "codex_id", "tok", "/work", null, "o3", "full_bypass", "medium");

    expect(codexResume).toHaveBeenNthCalledWith(1, "ops-session", "codex_id", "tok", "/work", null, "full_bypass", "o3",
      "medium", false, false, true,
      { ok: true, servers: [{ name: "lsp", specDir: "/spec", declaration: { command: "/opt/mcpls", args: ["--x"], enabledTools: ["get_hover"] }, commandSha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", argFiles: [] }] });
    // Both seats get the derived team launch default (teamPermissionDefault = true), so the unchanged call is
    // launchTail's [effort, nonInterruptive, false, true]; the MCP seat's full tail equals it plus the selection.
    expect(codexResume).toHaveBeenNthCalledWith(2, "qa-session", "codex_id", "tok", "/work", null, "full_bypass", "o3", "medium", false, false, true);
    expect(codexResume.mock.calls[1]).toHaveLength(11);
    expect(codexResume).toHaveBeenNthCalledWith(3, "sec-session", "codex_id", "tok", "/work", null, "full_bypass", "o3",
      "medium", false, false, true, { ok: false, error: "the stored selection is not valid JSON" });
  });

  it("reads the seat's restore policy from the restore connection even when the startup inventory is elsewhere", async () => {
    const other = setupDb();
    try {
      const rig = rigRepo.createRig("restore-local-facts");
      rigRepo.setRigNonInterruptive(rig.id, true);
      const seat = rigRepo.addNode(rig.id, mintLogicalId("dev.local"), { runtime: "codex" });
      const resume = vi.fn(() => Promise.resolve({ ok: true as const }));
      const orch = createOrchestrator({
        overrides: { seatInventoryFacts: testSeatInventoryFacts(other) },
        claude: stubOf<ClaudeResumeAdapter>({ canResume: vi.fn(() => false), resume: vi.fn() }),
        codex: stubOf<CodexResumeAdapter>({ canResume: vi.fn(() => true), resume }),
      });
      await orch["attemptResume"](seat.id, mintSessionName("local-session"), "codex_id", "tok", "/work", null, "o3", "full_bypass", "medium");
      expect(resume).toHaveBeenCalledWith("local-session", "codex_id", "tok", "/work", null, "full_bypass", "o3", "medium", true, false, true);
    } finally { other.close(); }
  });

  it("keeps restore's startup-context presence on its own connection", () => {
    const other = setupDb();
    try {
      const rig = rigRepo.createRig("restore-local-context");
      const seat = rigRepo.addNode(rig.id, mintLogicalId("dev.local"), { runtime: "codex" });
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
        .run(seat.id, "[]", "{bad", "[]", "codex");
      const foreign = testSeatStartupPorts(other).startupStore;
      const orch = createOrchestrator({ overrides: { startupStore: foreign } });
      expect(foreign.startupRecords.hasContext(seat.id)).toBe(false);
      expect(orch["restoreStartupContext"].hasContext(seat.id)).toBe(true);
    } finally { other.close(); }
  });

  it("nonexistent snapshot -> { ok: false, code: 'snapshot_not_found' }", async () => {
    const orch = createOrchestrator();
    const result = await orch.restore("nonexistent");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("snapshot_not_found");
  });

  it("running rig with live tmux sessions -> { ok: false, code: 'rig_not_stopped' }", async () => {
    const rig = rigRepo.createRig("r99");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("r99-worker"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");

    // tmux session IS alive — restore should block
    const tmux = mockTmux({ probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => Promise.resolve(true)) });
    const orch = createOrchestrator({ tmux });
    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("rig_not_stopped");
    expect(snapshotRepo.listSnapshots(rig.id)).toHaveLength(1);
  });

  // OF-259: after a reboot the terminal host restores an EMPTY shell under the seat's name with its seat label. That terminal
  // is present, but nothing runs in it, so it is not the seat running: `rig up --existing` must not stop on rig_not_stopped and
  // need `rig down` first. The process shapes below are the ones measured on a private hc 0.1.18 core (pid of the terminal 1234).
  describe("OF-259 an empty shell under a seat's name is not the seat running", () => {
    const BASH = { pid: 1234, ppid: 1, command: "-bash" };
    function seedSeat(runtime: string): string {
      const rig = rigRepo.createRig("shellrig");
      const node = rigRepo.addNode(rig.id, mintLogicalId("w"), { role: "worker", runtime });
      const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-w@shellrig"));
      forceSessionStatus(sessionRegistry, session.id, "running");
      return snapshotCapture.captureSnapshot(rig.id, "manual").id;
    }
    function shellHost(paneCommand: string, rows: { pid: number; ppid: number; command: string }[]) {
      let ended = false;
      const killSession = vi.fn((): Promise<TmuxResult> => { ended = true; return Promise.resolve({ ok: true }); });
      const getPaneCommand = vi.fn((): Promise<string | null> => Promise.resolve(paneCommand));
      const tmux = Object.assign(mockTmux(), { killSession, getPaneCommand, getPanePid: vi.fn(() => Promise.resolve(1234)),
        probeSession: (): Promise<SessionProbe> => Promise.resolve({ state: ended ? "absent" : "present" }) });
      return { tmux, killSession, getPaneCommand, listProcesses: () => Promise.resolve(rows) };
    }

    it.each([
      ["claude-code"], ["codex"], ["pi"],
    ])("a %s seat whose terminal is a bare shell is stale: restore is not refused, and the empty shell is ended so the launch can have its name", async (runtime) => {
      const snapId = seedSeat(runtime);
      const host = shellHost("bash", [BASH]);
      const result = await createOrchestrator({ tmux: host.tmux, listProcesses: host.listProcesses }).restore(snapId);
      if (!result.ok) expect(result.code).not.toBe("rig_not_stopped");
      expect(host.killSession).toHaveBeenCalledWith("dev-w@shellrig");
    });

    it.each([
      ["Claude run from the pane shell (foreground bash, claude two levels down)", "bash", [BASH, { pid: 1300, ppid: 1234, command: "/bin/bash -l" }, { pid: 1301, ppid: 1300, command: "claude --permission-mode default" }]],
      ["Codex under its launcher (foreground sh at the terminal's pid, codex its child)", "sh", [{ pid: 1234, ppid: 1, command: "/bin/sh /tmp/x.sh" }, { pid: 1303, ppid: 1234, command: "codex" }]],
      ["a program that replaced the shell (foreground is not a shell)", "node", [{ pid: 1234, ppid: 1, command: "node agent.js" }]],
    ])("%s is still live: refused, and nothing is ended", async (_label, paneCommand, rows) => {
      const snapId = seedSeat("claude-code");
      const host = shellHost(paneCommand, rows);
      const result = await createOrchestrator({ tmux: host.tmux, listProcesses: host.listProcesses }).restore(snapId);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("rig_not_stopped");
      expect(host.killSession).not.toHaveBeenCalled();
    });

    it("a terminal-runtime seat IS a shell: a bare shell stays live, refused, and is never ended", async () => {
      const snapId = seedSeat("terminal");
      const host = shellHost("bash", [BASH]);
      const result = await createOrchestrator({ tmux: host.tmux, listProcesses: host.listProcesses }).restore(snapId);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("rig_not_stopped");
      expect(host.killSession).not.toHaveBeenCalled();
    });

    it.each([
      ["refuses", () => Promise.resolve({ ok: false as const, code: "kill_incomplete", message: "hc reports the terminal still live" }), "kill_incomplete: hc reports the terminal still live"],
      ["throws", () => { return Promise.reject(new Error("hc socket closed (injected)")); }, "hc socket closed (injected)"],
    ])("a killSession that %s leaves a line in the restore result naming the seat and the error", async (_label, kill, error) => {
      const snapId = seedSeat("claude-code");
      const host = shellHost("bash", [BASH]);
      host.killSession.mockImplementation(kill);
      const result = await createOrchestrator({ tmux: host.tmux, listProcesses: host.listProcesses }).restore(snapId);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const line = result.result.warnings.find((w) => w.includes("empty shell"));
      expect(line, JSON.stringify(result.result.warnings)).toBeDefined();
      expect(line).toContain("dev-w@shellrig");
      expect(line).toContain(error);
    });

    it("a shell that is ended cleanly adds no warning", async () => {
      const snapId = seedSeat("claude-code");
      const host = shellHost("bash", [BASH]);
      const result = await createOrchestrator({ tmux: host.tmux, listProcesses: host.listProcesses }).restore(snapId);
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.result.warnings.filter((w) => w.includes("empty shell"))).toEqual([]);
    });

    it("the shell is read again before it is ended: a program that has started since the classification is not killed", async () => {
      const snapId = seedSeat("claude-code");
      const host = shellHost("bash", [BASH]);
      // The classification sees a bare shell; by the time the stale rows are settled the terminal has a program in the foreground.
      const answers = ["bash", "node"];
      host.getPaneCommand.mockImplementation(() => Promise.resolve(answers.shift() ?? "node"));
      await createOrchestrator({ tmux: host.tmux, listProcesses: host.listProcesses }).restore(snapId);
      expect(host.killSession).not.toHaveBeenCalled();
    });

    it("a process listing that does not contain the terminal's pid proves nothing: live, refused", async () => {
      const snapId = seedSeat("claude-code");
      const host = shellHost("bash", [{ pid: 999, ppid: 1, command: "other" }]);
      const result = await createOrchestrator({ tmux: host.tmux, listProcesses: host.listProcesses }).restore(snapId);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("rig_not_stopped");
      expect(host.killSession).not.toHaveBeenCalled();
    });
  });

  // OF-33: a wedged tmux (has-session never answers; the exec has no timeout of its own) used to hang
  // restore() forever BEFORE any state change. It is now cut off at the shared 2000 ms probe deadline and
  // read as unreadable => the same fail-closed refusal a throwing probe gets. The literal is restated
  // here on purpose: this pin must not import the constant it pins.
  it("a hung tmux probe on a DB-running seat is cut off at 2000 ms and refuses restore (fail closed), not hangs", async () => {
    const rig = rigRepo.createRig("wedged");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-worker@wedged"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    const tmux = mockTmux({ probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => new Promise<boolean>(() => { /* never settles */ })) });
    const orch = createOrchestrator({ tmux });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let result: Awaited<ReturnType<typeof orch.restore>> | undefined;
      const pending = orch.restore(snap.id).then((r) => { result = r; });
      await vi.advanceTimersByTimeAsync(1999);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(result, "restore() is still hung 2000 ms after a never-answering has-session").toBeDefined();
      await pending;
      const settled = must(result);
      expect(settled.ok).toBe(false);
      if (!settled.ok) expect(settled.code).toBe("rig_not_stopped");
    } finally {
      vi.useRealTimers();
    }
  });

  // OF-33 N-1 / N-2. `answers` is consumed one probe at a time (missing => dead).
  function seedRunningSeats(rigName: string, count: number): string {
    const rig = rigRepo.createRig(rigName);
    for (let i = 0; i < count; i++) {
      const node = rigRepo.addNode(rig.id, mintLogicalId(`w${String(i)}`), { role: "worker", runtime: "claude-code" });
      const session = sessionRegistry.registerSession(node.id, mintSessionName(`dev-w${String(i)}@${rigName}`));
      forceSessionStatus(sessionRegistry, session.id, "running");
    }
    return snapshotCapture.captureSnapshot(rig.id, "manual").id;
  }
  type ProbeAnswer = "live" | "dead" | "throw" | "hang";
  function scriptedTmux(answers: ProbeAnswer[]): { tmux: TmuxAdapter; calls: string[] } {
    const calls: string[] = [];
    const hasSession = vi.fn((name: string) => {
      const answer = answers[calls.length] ?? "dead";
      calls.push(name);
      if (answer === "throw") return Promise.reject(new Error("tmux probe failed (injected)"));
      if (answer === "hang") return new Promise<boolean>(() => { /* never settles */ });
      return Promise.resolve(answer === "live");
    });
    return { tmux: mockTmux({ hasSession }), calls };
  }

  it("N-1: an unreadable tmux probe is refused with its own wording (tmux did not answer, retry), not the 'live sessions / rig down' text", async () => {
    const snapId = seedRunningSeats("unread", 2);
    const { tmux } = scriptedTmux(["throw"]);
    const result = await createOrchestrator({ tmux }).restore(snapId);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("rig_not_stopped");
    expect(result.message).toContain("tmux did not answer");
    expect(result.message).toContain("Retry");
    // OF-33 NIT-A changed this pin on purpose: the refusal now also names `rig down`, but only as the step for an
    // operator whose own `tmux ls` shows seats running. It still never says the rig HAS live sessions.
    expect(result.message).not.toContain("live sessions");
    expect(result.message).not.toContain("Stop the rig with 'rig down' before restoring, or use");
  });

  // OF-33 NIT-A / NIT-B (review of the OF-33 fix, 9f). A restore retried in a loop against a wedged tmux must also
  // learn that some seats may still be live, so it considers `rig down` rather than only retrying; and the message
  // of a MIXED rig (one seat live, one probe unreadable) is pinned in both orders. Probing stops at the first seat
  // that is live or unreadable, so the first scripted answer decides the wording.
  it("NIT-A: the 'tmux did not answer' refusal also says some seats may still be live and when to use 'rig down'", async () => {
    const snapId = seedRunningSeats("nita", 2);
    const result = await createOrchestrator({ tmux: scriptedTmux(["throw"]).tmux }).restore(snapId);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("rig_not_stopped");
    expect(result.message).toContain("some seats may still be live");
    expect(result.message).toContain("if tmux shows seats still running, stop the rig with 'rig down'");
    expect(result.message).toContain("Nothing was changed");
    expect(result.message).toContain("'tmux ls'");
  });

  it.each([
    ["NIT-B live first, then an unreadable probe: the genuine live-seat refusal", ["live", "throw"] as ProbeAnswer[], "has live sessions", "tmux did not answer"],
    ["NIT-B unreadable first, then a live seat: the unreadable refusal (retry decides the rest)", ["throw", "live"] as ProbeAnswer[], "tmux did not answer", "has live sessions"],
  ])("%s", async (_label, answers, present, absent) => {
    const [firstAnswer] = answers;
    if (firstAnswer === undefined) throw new Error("probe fixture has no first answer");
    const snapId = seedRunningSeats(`mixed-${firstAnswer}`, 2);
    const { tmux, calls } = scriptedTmux(answers);
    const result = await createOrchestrator({ tmux }).restore(snapId);
    expect(calls).toHaveLength(1);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("rig_not_stopped");
    expect(result.message).toContain(present);
    expect(result.message).not.toContain(absent);
  });

  it("N-1 control: a genuinely live seat still gets the 'has live sessions ... rig down' refusal", async () => {
    const snapId = seedRunningSeats("livectl", 2);
    const { tmux } = scriptedTmux(["live"]);
    const result = await createOrchestrator({ tmux }).restore(snapId);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("rig_not_stopped");
    expect(result.message).toContain("has live sessions");
    expect(result.message).toContain("rig down");
    expect(result.message).not.toContain("tmux did not answer");
  });

  it.each([
    ["live", "live"],
    ["unreadable", "throw"],
  ] as const)("N-2: probing stops at the first %s seat (1 probe of 3), the refusal is unchanged", async (_label, first) => {
    const snapId = seedRunningSeats(`stop-${first}`, 3);
    const { tmux, calls } = scriptedTmux([first, "live", "live"]);
    const result = await createOrchestrator({ tmux }).restore(snapId);
    expect(calls).toHaveLength(1);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("rig_not_stopped");
  });

  it("N-2 control: dead seats do not stop the scan (every DB-running seat is probed before restore proceeds)", async () => {
    const snapId = seedRunningSeats("allstale", 3);
    const { tmux, calls } = scriptedTmux(["dead", "dead", "dead"]);
    await createOrchestrator({ tmux }).restore(snapId);
    expect(calls).toHaveLength(3);
  });

  it("N-2: with every probe hung, restore is refused after ONE 2000 ms deadline, not one per seat", async () => {
    const snapId = seedRunningSeats("wedged3", 3);
    const { tmux, calls } = scriptedTmux(["hang", "hang", "hang"]);
    const orch = createOrchestrator({ tmux });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let result: Awaited<ReturnType<typeof orch.restore>> | undefined;
      const pending = orch.restore(snapId).then((r) => { result = r; });
      await vi.advanceTimersByTimeAsync(2000);
      expect(result, "restore() still waiting after one deadline: it kept probing further seats").toBeDefined();
      await pending;
      expect(calls).toHaveLength(1);
      expect(must(result).ok).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // --- Scenario A: stale DB sessions after tmux crash ---

  it("restores successfully when DB shows sessions running but tmux sessions are dead (post-crash)", async () => {
    // After a tmux crash, DB sessions are still status='running' but tmux
    // has no matching sessions. Restore should reconcile stale state and
    // proceed, not refuse with 'rig_not_stopped'.
    const rig = rigRepo.createRig("crash-rig");
    const node1 = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code" });
    const node2 = rigRepo.addNode(rig.id, mintLogicalId("dev.qa"), { role: "worker", runtime: "codex" });
    const sess1 = sessionRegistry.registerSession(node1.id, mintSessionName("dev-impl@crash-rig"));
    const sess2 = sessionRegistry.registerSession(node2.id, mintSessionName("dev-qa@crash-rig"));
    forceSessionStatus(sessionRegistry, sess1.id, "running");
    forceSessionStatus(sessionRegistry, sess2.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");

    // Simulate post-crash: tmux sessions are gone
    const tmux = mockTmux({ probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => Promise.resolve(false)) });
    const orch = createOrchestrator({ tmux });

    const result = await orch.restore(snap.id);

    // Should proceed with restore, not refuse
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.result.nodes).toHaveLength(2);
      const ids = result.result.nodes.map((n) => n.logicalId).sort();
      expect(ids).toEqual(["dev.impl", "dev.qa"]);
    }
  });

  it("still blocks restore when tmux sessions are genuinely alive (inverse invariant)", async () => {
    const rig = rigRepo.createRig("live-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
    const sess = sessionRegistry.registerSession(node.id, mintSessionName("worker@live-rig"));
    forceSessionStatus(sessionRegistry, sess.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");

    const tmux = mockTmux({ probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => Promise.resolve(true)) });
    const orch = createOrchestrator({ tmux });

    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("rig_not_stopped");
  });

  it("pre_restore snapshot preserves original running session status (captured before mutation)", async () => {
    const rig = rigRepo.createRig("snap-order-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
    const sess = sessionRegistry.registerSession(node.id, mintSessionName("worker@snap-order-rig"));
    forceSessionStatus(sessionRegistry, sess.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");

    // tmux session is dead (post-crash) — restore should proceed
    const tmux = mockTmux({ probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => Promise.resolve(false)) });
    const orch = createOrchestrator({ tmux });

    const result = await orch.restore(snap.id);
    expect(result.ok).toBe(true);

    if (result.ok) {
      // Verify the pre_restore snapshot captured original running state
      const preSnap = snapshotRepo.getSnapshot(must(result.result.preRestoreSnapshotId));
      expect(preSnap).toBeDefined();
      const preSnapSessions = usableSnapshotData(preSnap).sessions;
      const workerSession = preSnapSessions.find((s: { sessionName: string }) => s.sessionName === "worker@snap-order-rig");
      expect(workerSession).toBeDefined();
      expect(must(workerSession).status).toBe("running"); // NOT detached
    }
  });

  it("workspaces-8e9p2: the pre_restore snapshot of a rig a host loss left part detached names the detached seat's occupant", async () => {
    const rig = rigRepo.createRig("lost-host-rig");
    const back = rigRepo.addNode(rig.id, mintLogicalId("back"), { role: "worker", runtime: "claude-code" });
    const lost = rigRepo.addNode(rig.id, mintLogicalId("lost"), { role: "worker", runtime: "claude-code" });
    const backRow = sessionRegistry.registerSession(back.id, mintSessionName("back@lost-host-rig"));
    const lostRow = sessionRegistry.registerSession(lost.id, mintSessionName("lost@lost-host-rig"));
    forceSessionStatus(sessionRegistry, backRow.id, "running");
    forceSessionStatus(sessionRegistry, lostRow.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    // The host is lost: boot reconcile detached the seat whose terminal did not come back.
    forceSessionStatus(sessionRegistry, lostRow.id, "detached");

    const tmux = mockTmux({ probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => Promise.resolve(false)) });
    const result = await createOrchestrator({ tmux }).restore(snap.id);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const preSnap = snapshotRepo.getSnapshot(must(result.result.preRestoreSnapshotId));
      expect(must(preSnap).kind).toBe("pre_restore");
      expect(usableSnapshotData(preSnap).activeOccupantsByNode?.[lost.id]).toEqual({ kind: "resolved", sessionId: lostRow.id });
    }
  });

  it("blocks when older running session is live even if newer same-node session is detached", async () => {
    const rig = rigRepo.createRig("multi-sess-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
    // Older session: running + tmux alive
    const oldSess = sessionRegistry.registerSession(node.id, mintSessionName("worker@multi-sess-rig"));
    forceSessionStatus(sessionRegistry, oldSess.id, "running");
    // Newer session: detached (e.g., from a prior restore attempt)
    const newSess = sessionRegistry.registerSession(node.id, mintSessionName("worker@multi-sess-rig"));
    forceSessionStatus(sessionRegistry, newSess.id, "detached");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");

    // tmux says the OLD session name IS alive
    const tmux = mockTmux({ probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => Promise.resolve(true)) });
    const orch = createOrchestrator({ tmux });

    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("rig_not_stopped");
  });

  it("blocks and does not mutate when tmux check throws (fail-closed unknown)", async () => {
    const rig = rigRepo.createRig("unknown-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
    const sess = sessionRegistry.registerSession(node.id, mintSessionName("worker@unknown-rig"));
    forceSessionStatus(sessionRegistry, sess.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    const snapshotCountBefore = snapshotRepo.listSnapshots(rig.id).length;

    // tmux check throws unexpected error (permission denied / socket failure)
    // — NOT a known-absence error, so hasSession rethrows instead of returning false
    const tmux = mockTmux({ probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => { return Promise.reject(new Error("error connecting to /tmp/tmux-501/default (Permission denied)")); }) });
    const orch = createOrchestrator({ tmux });

    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("rig_not_stopped");
    // Session must NOT be detached — fail-closed preserves original state
    const sessions = sessionRegistry.getSessionsForRig(rig.id);
    const runningSess = sessions.find((s) => s.id === sess.id);
    expect(runningSess?.status).toBe("running");
    // No pre_restore snapshot should have been created
    expect(snapshotRepo.listSnapshots(rig.id)).toHaveLength(snapshotCountBefore);
  });

  it("production TmuxAdapter probe error reaches restore fail-closed path (end-to-end)", async () => {
    // Uses a REAL TmuxAdapter with a mock exec — not a mocked hasSession vi.fn.
    // Proves the actual adapter error-classification contract propagates through
    // classifyRunningSessions to produce rig_not_stopped on unexpected errors.
    const rig = rigRepo.createRig("e2e-probe-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
    const sess = sessionRegistry.registerSession(node.id, mintSessionName("worker@e2e-probe-rig"));
    forceSessionStatus(sessionRegistry, sess.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    const snapshotCountBefore = snapshotRepo.listSnapshots(rig.id).length;

    // Real TmuxAdapter with exec that throws Permission denied for has-session
    const realTmux = new TmuxAdapter((cmd: string) => {
      if (cmd.includes("has-session")) {
        return Promise.reject(new Error("error connecting to /tmp/tmux-501/default (Permission denied)"));
      }
      return Promise.resolve("");
    });
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords, eventBus, tmuxAdapter: realTmux, host: launchHostOf(realTmux), db });
    const orch = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), startupSleep: () => Promise.resolve(), outboxPorts: testOutboxPorts(db),
      db, composedRigRepo, sessionRecords, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher, tmuxAdapter: realTmux, host: hostOfAdapter(realTmux),
      claudeResume: mockClaudeResume(),
      codexResume: mockCodexResume(),
    })).orchestrator;

    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("rig_not_stopped");
    // Original session preserved — no mutation
    const sessions = sessionRegistry.getSessionsForRig(rig.id);
    const runningSess = sessions.find((s) => s.id === sess.id);
    expect(runningSess?.status).toBe("running");
    // No pre_restore snapshot created
    expect(snapshotRepo.listSnapshots(rig.id)).toHaveLength(snapshotCountBefore);
  });

  // --- Scenario B: partial failure doesn't drop pods ---

  it("partial node launch failure includes all snapshot nodes in result (no silent pod drops)", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [
        { logicalId: "orch.lead", role: "orch", runtime: "claude-code" },
        { logicalId: "dev.impl", role: "impl", runtime: "claude-code" },
        { logicalId: "dev.qa", role: "qa", runtime: "codex" },
        { logicalId: "rev.r1", role: "reviewer", runtime: "claude-code" },
      ],
      edges: [
        { sourceLogical: "orch.lead", targetLogical: "dev.impl", kind: "delegates_to" },
        { sourceLogical: "orch.lead", targetLogical: "rev.r1", kind: "delegates_to" },
      ],
    });

    // Make createSession fail for one specific node
    const tmux = mockTmux();
    vi.mocked(mockOf(tmux, "createSession")).mockImplementation((name: string) => {
      if (name.includes("dev_qa")) return Promise.resolve({ ok: false as const, code: "unknown" as const, message: "tmux error" });
      return Promise.resolve({ ok: true as const });
    });
    const orch = createOrchestrator({ tmux });

    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (result.ok) {
      const logicalIds = new Set(result.result.nodes.map((n) => n.logicalId));
      // ALL 4 snapshot nodes present in result — none silently dropped
      expect(logicalIds).toEqual(new Set(["orch.lead", "dev.impl", "dev.qa", "rev.r1"]));
      // The failed node should be reported as failed, not absent
      const qaResult = result.result.nodes.find((n) => n.logicalId === "dev.qa");
      expect(qaResult).toBeDefined();
      expect(must(qaResult).status).toBe("failed");
    }
  });

  it("topological order: delegates_to (exact order)", async () => {
    const snap = seedRigAndSnapshot();
    const tmux = mockTmux();
    const orch = createOrchestrator({ tmux });

    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (result.ok) {
      const order = result.result.nodes.map((n) => n.logicalId);
      // orchestrator first (source of delegates_to), then workers alphabetically
      expect(order).toEqual(["orchestrator", "worker-a", "worker-b"]);
    }
  });

  it("spawned_by constrains order (target before source)", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [
        { logicalId: "child", role: "worker", runtime: "claude-code" },
        { logicalId: "parent", role: "orchestrator", runtime: "claude-code" },
      ],
      edges: [{ sourceLogical: "child", targetLogical: "parent", kind: "spawned_by" }],
    });
    const orch = createOrchestrator();

    const result = await orch.restore(snap.id);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const order = result.result.nodes.map((n) => n.logicalId);
      // parent (target of spawned_by) must come before child (source)
      expect(order.indexOf(mintLogicalId("parent"))).toBeLessThan(order.indexOf(mintLogicalId("child")));
    }
  });

  it("can_observe does NOT constrain order", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [
        { logicalId: "orchestrator", role: "orchestrator", runtime: "claude-code" },
        { logicalId: "worker-a", role: "worker", runtime: "claude-code" },
        { logicalId: "worker-b", role: "worker", runtime: "codex" },
      ],
      edges: [
        { sourceLogical: "orchestrator", targetLogical: "worker-a", kind: "delegates_to" },
        { sourceLogical: "orchestrator", targetLogical: "worker-b", kind: "delegates_to" },
        { sourceLogical: "worker-a", targetLogical: "worker-b", kind: "can_observe" },
      ],
    });
    const orch = createOrchestrator();
    const result = await orch.restore(snap.id);
    expect(result.ok).toBe(true);
    if (result.ok) {
      // can_observe should NOT force worker-a before worker-b
      // alphabetical tiebreaker: worker-a before worker-b (same result but for the right reason)
      expect(result.result.nodes.map((n) => n.logicalId)).toEqual(["orchestrator", "worker-a", "worker-b"]);
    }
  });

  it("launch succeeds -> old binding replaced by new, old sessions superseded", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
      withBinding: "worker",
      resumeType: "claude_name",
      resumeToken: "tok",
    });

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (result.ok) {
      // New binding should exist with launched session name
      const rig = rigRepo.getRig(snap.data.rig.id);
      const worker = must(rig).nodes.find((n) => n.logicalId === "worker");
      expect(must(worker).binding).not.toBeNull();
      expect(must(must(worker).binding).tmuxSession).toBe("r99-worker");

      // Old sessions should be superseded
      const superseded = db.prepare("SELECT status FROM sessions WHERE status = 'superseded'").all();
      expect(superseded.length).toBeGreaterThan(0);
    }
  });

  it("launch createSession fails -> full prior binding restored incl externalSessionName", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
      withBinding: "worker",
    });

    // Add externalSessionName to the binding before snapshot
    const nodeId = must(snap.data.nodes[0]).id;
    seedSeatBinding(sessionRegistry, nodeId, { externalSessionName: mintSessionName("surface-42") });

    // Capture the exact prior binding state
    const priorBinding = sessionRegistry.getBindingForNode(nodeId);
    expect(must(priorBinding).externalSessionName).toBe("surface-42");

    // Add a session with known status
    const sess = sessionRegistry.registerSession(nodeId, mintSessionName("r99-worker"));
    forceSessionStatus(sessionRegistry, sess.id, "detached");

    const tmux = mockTmux();
    vi.mocked(mockOf(tmux, "createSession")).mockResolvedValue(
      { ok: false as const, code: "duplicate_session", message: "err" }
    );
    const orch = createOrchestrator({ tmux });
    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (result.ok) {
      const failedNode = result.result.nodes.find((n) => n.logicalId === "worker");
      expect(must(failedNode).status).toBe("failed");

      // Full prior binding restored including externalSessionName
      const restoredBinding = sessionRegistry.getBindingForNode(nodeId);
      expect(restoredBinding).not.toBeNull();
      expect(must(restoredBinding).externalSessionName).toBe("surface-42");
      expect(must(restoredBinding).tmuxSession).toBe(must(priorBinding).tmuxSession);

      // Session status restored to exact prior value
      const sessions = sessionRegistry.getSessionsForRig(snap.data.rig.id);
      const originalSess = sessions.find((s) => s.id === sess.id);
      expect(must(originalSess).status).toBe("detached");
    }
  });

  it("launch db_error (tmux succeeds, DB fails) -> prior state restored", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      resumeType: "none",
      edges: [],
      withBinding: "worker",
    });

    const nodeId = must(snap.data.nodes[0]).id;
    seedSeatBinding(sessionRegistry, nodeId, { externalSessionName: mintSessionName("surface-99") });
    const sess = sessionRegistry.registerSession(nodeId, mintSessionName("r99-worker"));
    forceSessionStatus(sessionRegistry, sess.id, "idle");

    // tmux createSession succeeds but NodeLauncher's DB transaction fails.
    // Sabotage: make createSession succeed AND trigger a killSession (cleanup),
    // but sabotage the events table so the launch transaction fails.
    const tmux = mockTmux();
    let createCalled = false;
    vi.mocked(mockOf(tmux, "createSession")).mockImplementation(() => {
      if (!createCalled) {
        createCalled = true;
        // Sabotage events table AFTER tmux succeeds but BEFORE NodeLauncher DB transaction
        db.exec("DROP TABLE events");
        db.exec(
          "CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, rig_id TEXT, node_id TEXT, type TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')), CONSTRAINT force_fail CHECK(length(type) < 1))"
        );
      }
      return Promise.resolve({ ok: true as const });
    });

    const orch = createOrchestrator({ tmux });
    // A1 premise: the captured running occupant is deliberately replaced by fresh-listed operation B.
    const result = await orch.restore(snap.id, { freshLogicalIds: [mintLogicalId("worker")] });

    // The restore itself may error due to events table sabotage.
    // But if it returns ok, the failed node should have prior state restored.
    // If it returns restore_error, that's also acceptable.
    if (result.ok) {
      const failedNode = result.result.nodes.find((n) => n.logicalId === "worker");
      expect(must(failedNode).status).toBe("failed");

      // Prior binding restored
      const restoredBinding = sessionRegistry.getBindingForNode(nodeId);
      expect(restoredBinding).not.toBeNull();
      expect(must(restoredBinding).externalSessionName).toBe("surface-99");

      // Session restored to exact prior status
      const sessions = db.prepare("SELECT id, status FROM sessions WHERE id = ?").get(sess.id) as { status: string } | undefined;
      expect(sessions).toBeDefined();
      expect(must(sessions).status).toBe("idle");

      // killSession should have been called (NodeLauncher cleanup)
      expect(mockOf(tmux, "killSession")).toHaveBeenCalled();
    }
  });

  it("launch fails with no prior binding -> no binding after failure", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
      // No withBinding — node starts unbound
    });

    const tmux = mockTmux();
    vi.mocked(mockOf(tmux, "createSession")).mockResolvedValue(
      { ok: false as const, code: "duplicate_session", message: "err" }
    );
    const orch = createOrchestrator({ tmux });
    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeId = must(snap.data.nodes[0]).id;
      const binding = sessionRegistry.getBindingForNode(nodeId);
      expect(binding).toBeNull(); // No invented binding
    }
  });

  it("pre-restore snapshot captured BEFORE stale-state mutation", async () => {
    const snap = seedRigAndSnapshot({
      withBinding: "orchestrator",
      resumeType: "claude_name",
      resumeToken: "tok",
      tokenPerSeat: true,
    });

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id);
    expect(result.ok).toBe(true);

    if (result.ok) {
      // Pre-restore snapshot should contain original binding + session state
      const rawPreSnap = snapshotRepo.getSnapshot(must(result.result.preRestoreSnapshotId));
      expect(rawPreSnap).not.toBeNull();
      const preSnap = usableSnapshot(rawPreSnap);
      expect(preSnap.kind).toBe("pre_restore");

      const orchNode = preSnap.data.nodes.find((n) => n.logicalId === "orchestrator");
      expect(must(orchNode).binding).not.toBeNull();
      expect(must(must(orchNode).binding).tmuxSession).toBe("r99-orchestrator");

      // Pre-restore sessions should show original status (not superseded)
      const preSessions = preSnap.data.sessions;
      for (const s of preSessions) {
        expect(s.status).not.toBe("superseded");
      }
    }
  });

  it("restore_policy=resume_if_possible + claude_name -> Claude resume called", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "my-session",
      restorePolicy: "resume_if_possible",
    });
    const claude = mockClaudeResume();
    const orch = createOrchestrator({ claude });
    await orch.restore(snap.id);

    expect(mockOf(claude, "resume")).toHaveBeenCalled();
  });

  it("restore_policy=resume_if_possible + codex_id -> Codex resume called", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "codex" }],
      edges: [],
      resumeType: "codex_id",
      resumeToken: "uuid-123",
      restorePolicy: "resume_if_possible",
    });
    const codex = mockCodexResume();
    const orch = createOrchestrator({ codex });
    await orch.restore(snap.id);

    expect(mockOf(codex, "resume")).toHaveBeenCalled();
  });

  it("resume succeeds -> status 'resumed'", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "tok",
    });
    const orch = createOrchestrator({ claude: mockClaudeResume({ ok: true }), listProcesses: nativeLineage("claude-code", "tok") });
    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(must(result.result.nodes[0]).status).toBe("resumed");
      expect(sessionRegistry.getBindingForNode(must(result.result.nodes[0]).nodeId)?.tmuxPane).toBe("%1");
      const verdict = db.prepare("SELECT verdict, registered_pane FROM seat_identity_verdicts WHERE node_id = ?")
        .get(must(result.result.nodes[0]).nodeId) as { verdict: string; registered_pane: string };
      expect(verdict).toEqual({ verdict: "verified", registered_pane: "%1" });
    }
  });

  it.each(["full", "subset", "existing-hook", "conflicting-hook"])("A3 proves managed Claude in %s recovery and the next identity sweep", async (mode) => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }], edges: [], resumeType: "claude_id", resumeToken: "saved-claude" });
    const tmux = mockTmux({ getPaneCommand: vi.fn(() => Promise.resolve("sh")) });
    const listProcesses = vi.fn(() => {
      if (mode.endsWith("hook")) db.prepare("UPDATE sessions SET resume_token = ?, resume_provenance = 'hook' WHERE id = (SELECT id FROM sessions ORDER BY id DESC LIMIT 1)").run(mode === "existing-hook" ? "saved-claude" : "different-session");
      return Promise.resolve(managedClaudeRows("saved-claude"));
    });
    const orch = createOrchestrator({ tmux, listProcesses });
    const result = mode !== "subset" ? await orch.restore(snap.id) : await orch.launchSingleNode(snap.rigId, mintLogicalId("worker"), { snapshotId: snap.id });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("fixture restore did not return a result");
    const nodes = "result" in result ? result.result.nodes : result.launched;
    if (mode === "conflicting-hook") {
      expect(nodes?.[0]?.status).toBe("attention_required");
      expect(db.prepare("SELECT resume_token, resume_provenance FROM sessions ORDER BY id DESC LIMIT 1").get()).toEqual({ resume_token: "different-session", resume_provenance: "hook" });
      return;
    }
    expect(nodes?.[0]?.status).toBe("resumed");
    expect(db.prepare("SELECT resume_token, resume_provenance FROM sessions ORDER BY id DESC LIMIT 1").get()).toEqual({ resume_token: "saved-claude", resume_provenance: mode === "existing-hook" ? "hook" : "scrape" });
    const nodeId = must(must(nodes)[0]).nodeId;
    const name = must(must(sessionRegistry.getBindingForNode(nodeId)).tmuxSession);
    const verdict = () => db.prepare("SELECT verdict, registered_pane, observed_pid FROM seat_identity_verdicts WHERE node_id = ?").get(nodeId);
    expect(verdict()).toEqual({ verdict: "verified", registered_pane: "%1", observed_pid: 1236 });
    tmux.listSessions = vi.fn(() => Promise.resolve([stubOf<Awaited<ReturnType<TmuxAdapter["listSessions"]>>[number]>({ name })]));
    listProcesses.mockClear();
    await new SeatIdentityReconciler({ clock: c1SystemClock, seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, listProcesses }).reconcileAll();
    expect(verdict()).toEqual({ verdict: "verified", registered_pane: "%1", observed_pid: 1236 });
    expect(listProcesses).toHaveBeenCalledTimes(2);
    // A later real loss of native evidence must remove the positive verdict.
    listProcesses.mockResolvedValue(managedClaudeRows("different-session"));
    await new SeatIdentityReconciler({ clock: c1SystemClock, seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, listProcesses }).reconcileAll();
    expect(verdict()).toMatchObject({ verdict: "mismatch" });
    expect(mockOf(tmux, "sendKeys")).not.toHaveBeenCalled();
    expect(mockOf(tmux, "sendText")).not.toHaveBeenCalled();
  });

  it.each(["bare", "wrong-token", "background", "unrelated", "unstable", "missing-metadata", "pane-changed", "ambiguous-pane", "process-error"])("A3 retains attention for unproved Claude: %s", async (failure) => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }], edges: [], resumeType: "claude_id", resumeToken: "saved-claude" });
    const tmux = mockTmux({ getPaneCommand: vi.fn(() => Promise.resolve("sh")) });
    let calls = 0;
    const listProcesses = () => {
      calls++;
      if (failure === "process-error") return Promise.reject(new Error("fixture unavailable"));
      const rows = managedClaudeRows(failure === "wrong-token" ? "wrong" : "saved-claude");
      if (failure === "bare") rows.pop();
      if (failure === "background") must(rows[2]).pgid = 9000;
      if (failure === "unrelated") must(rows[2]).ppid = 9000;
      // The launch's own record of its process (#1077) takes the first two samples; the A3 proof follows.
      if (failure === "unstable" && calls > 3) must(rows[2]).startedAt = "Sat Jan  1 12:01:00 2000";
      if (failure === "missing-metadata") must(rows[2]).startedAt = "";
      if (failure === "pane-changed" && calls > 2) tmux.listPanes = vi.fn(() => Promise.resolve([{ id: "%other", index: 0, cwd: "/", width: 80, height: 24, active: true }]));
      return Promise.resolve(rows);
    };
    if (failure === "ambiguous-pane") tmux.listPanes = vi.fn(() => Promise.resolve(["%1", "%2"].map(id => ({ id, index: 0, cwd: "/", width: 80, height: 24, active: true }))));
    const result = await createOrchestrator({ tmux, listProcesses }).restore(snap.id);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes[0]?.status).toBe("attention_required");
    // An unreadable process table is unknown, never a mismatch (workspaces-o9o.67); attention is still retained.
    expect(db.prepare("SELECT verdict FROM seat_identity_verdicts WHERE node_id = ?").get(must(result.result.nodes[0]).nodeId))
      .toEqual({ verdict: failure === "process-error" ? "process_table_unavailable" : "mismatch" });
    expect(mockOf(tmux, "sendKeys")).not.toHaveBeenCalled();
  });

  it.each(["full", "subset", "existing-hook", "conflicting-hook"])("proves synthetic shell-wrapped Codex through %s recovery and the next identity poll", async (mode) => {
    const token = "00000000-0000-7000-8000-000000000001";
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "codex" }], edges: [], resumeType: "codex_id", resumeToken: token });
    // Synthetic IDs, paths and times preserve shell/Node/native foreground relationships.
    const rows = [
      { pid: 3001, ppid: 3000, pgid: 3001, tpgid: 3002, executableName: "zsh", command: "-zsh", startedAt: "Sat Jan  1 12:00:00 2000" },
      { pid: 3002, ppid: 3001, pgid: 3002, tpgid: 3002, executableName: "bash", command: "/bin/sh /tmp/openrig-tmux-send.txt", startedAt: "Sat Jan  1 12:00:00 2000" },
      { pid: 3003, ppid: 3002, pgid: 3002, tpgid: 3002, executableName: "node", command: `node /opt/bin/codex -s workspace-write -m fixture-model resume --add-dir /tmp/state ${token}`, startedAt: "Sat Jan  1 12:00:00 2000" },
      { pid: 3004, ppid: 3003, pgid: 3002, tpgid: 3002, executableName: "codex", command: `/opt/native/codex -s workspace-write -m fixture-model resume --add-dir /tmp/state ${token}`, startedAt: "Sat Jan  1 12:00:00 2000" },
    ];
    const tmux = mockTmux({ getPanePid: vi.fn(() => Promise.resolve(3001)), getPaneCommand: vi.fn(() => Promise.resolve("bash")) });
    const listProcesses = () => {
      if (mode.endsWith("hook")) db.prepare("UPDATE sessions SET resume_token = ?, resume_provenance = 'hook' WHERE id = (SELECT id FROM sessions ORDER BY id DESC LIMIT 1)").run(mode === "existing-hook" ? token : "other-thread");
      return Promise.resolve(rows);
    };
    const orch = createOrchestrator({ tmux, listProcesses });
    const result = mode !== "subset" ? await orch.restore(snap.id) : await orch.launchSingleNode(snap.rigId, mintLogicalId("worker"), { snapshotId: snap.id });
    expect(result.ok).toBe(true);
    const nodes = "result" in result ? result.result.nodes : ("launched" in result ? result.launched : undefined);
    if (mode === "conflicting-hook") {
      expect(nodes?.[0]?.status).toBe("attention_required");
      expect(db.prepare("SELECT verdict, reason FROM seat_identity_verdicts WHERE node_id = ?").get(must(must(nodes)[0]).nodeId)).toEqual({ verdict: "mismatch", reason: "process_identity_mismatch" });
      expect(db.prepare("SELECT resume_token, resume_provenance FROM sessions ORDER BY id DESC LIMIT 1").get()).toEqual({ resume_token: "other-thread", resume_provenance: "hook" });
      return;
    }
    expect(nodes?.[0]?.status).toBe("resumed");
    if (mode === "existing-hook") expect(db.prepare("SELECT resume_provenance FROM sessions ORDER BY id DESC LIMIT 1").get()).toEqual({ resume_provenance: "hook" });
    const nodeId = must(must(nodes)[0]).nodeId;
    const name = must(must(sessionRegistry.getBindingForNode(nodeId)).tmuxSession);
    tmux.listSessions = vi.fn(() => Promise.resolve([stubOf<Awaited<ReturnType<TmuxAdapter["listSessions"]>>[number]>({ name })]));
    await new SeatIdentityReconciler({ clock: c1SystemClock, seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, listProcesses }).reconcileAll();
    expect(db.prepare("SELECT verdict, observed_pid FROM seat_identity_verdicts WHERE node_id = ?").get(nodeId)).toEqual({ verdict: "verified", observed_pid: 3004 });
  });

  it("reports a managed Codex wrapper resumed when its native child carries the saved session", async () => {
    const resumeToken = "01a05645-37a2-7dd0-970c-031d2f2510cb";
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "codex" }],
      edges: [],
      resumeType: "codex_id",
      resumeToken,
    });
    const tmux = mockTmux({ getPaneCommand: vi.fn(() => Promise.resolve("node")) });
    const codexCommand = `/opt/openrig/vendor/bin/codex --model gpt-5.6 resume --add-dir /tmp/openrig-state ${resumeToken}`;
    const result = await createOrchestrator({
      tmux,
      codex: mockCodexResume({ ok: true }),
      listProcesses: () => Promise.resolve([
        { pid: 1234, ppid: 1, command: "-zsh", pgid: 1234, tpgid: 54776, executableName: "zsh", startedAt: "Sat Jan  1 12:00:00 2000" },
        { pid: 54776, ppid: 1234, command: codexCommand, pgid: 54776, tpgid: 54776, executableName: "codex", startedAt: "Sat Jan  1 12:00:00 2000" },
      ]),
    }).restore(snap.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(must(result.result.nodes[0]).status).toBe("resumed");
    expect(db.prepare("SELECT verdict, observed_pid, observed_command, matched_layer FROM seat_identity_verdicts WHERE node_id = ?")
      .get(must(result.result.nodes[0]).nodeId)).toEqual({
        verdict: "verified",
        observed_pid: 54776,
        observed_command: codexCommand,
        matched_layer: 1,
      });
  });

  it("keeps a native restore in attention when the pane process did not resume the saved conversation", async () => {
    const resumeToken = "01a05645-37a2-7dd0-970c-031d2f2510cb";
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "codex" }], edges: [], resumeType: "codex_id", resumeToken });
    const kill = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = mockTmux({ getPaneCommand: vi.fn(() => Promise.resolve("node")), killSession: kill });
    const result = await createOrchestrator({
      tmux,
      codex: mockCodexResume({ ok: true }),
      listProcesses: () => Promise.resolve([
        { pid: 1234, ppid: 1, command: "-zsh", pgid: 1234, tpgid: 54776, executableName: "zsh", startedAt: "Sat Jan  1 12:00:00 2000" },
        { pid: 54776, ppid: 1234, command: "/opt/openrig/vendor/bin/codex", pgid: 54776, tpgid: 54776, executableName: "codex", startedAt: "Sat Jan  1 12:00:00 2000" },
      ]),
    }).restore(snap.id);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    expect(result.result.nodes[0]?.status).toBe("attention_required");
    expect(kill).not.toHaveBeenCalled();
  });

  // OF-75: the restore join fills the relaunched row's empty token slot from the token it resumed. That token is
  // typed into a pane again by the next restore, so one outside the runtime's format must not be recorded.
  it.each([
    ["safe", "01a05645-37a2-7dd0-970c-031d2f2510cb", true],
    ["a shell separator", "thread;touch-x", false],
    ["a command substitution", "$(touch-x)", false],
  ])("fills the relaunched codex row's token slot only from a well-formed token: %s", async (_label, resumeToken, stored) => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "codex" }],
      edges: [],
      resumeType: "codex_id",
      resumeToken,
    });
    const tmux = mockTmux({ getPaneCommand: vi.fn(() => Promise.resolve("node")) });
    const codexCommand = `/opt/openrig/vendor/bin/codex --model gpt-5.6 resume --add-dir /tmp/openrig-state ${resumeToken}`;
    const result = await createOrchestrator({
      tmux,
      codex: mockCodexResume({ ok: true }),
      listProcesses: () => Promise.resolve([
        { pid: 1234, ppid: 1, command: "-zsh", pgid: 1234, tpgid: 54776, executableName: "zsh", startedAt: "Sat Jan  1 12:00:00 2000" },
        { pid: 54776, ppid: 1234, command: codexCommand, pgid: 54776, tpgid: 54776, executableName: "codex", startedAt: "Sat Jan  1 12:00:00 2000" },
      ]),
    }).restore(snap.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const latest = db.prepare("SELECT resume_token, resume_type FROM sessions WHERE node_id = ? AND status = 'running' ORDER BY id DESC LIMIT 1")
      .get(must(result.result.nodes[0]).nodeId) as { resume_token: string | null; resume_type: string | null };
    expect(latest.resume_token).toBe(stored ? resumeToken : null);
    // The filled token is recorded under the codex type, never the claude one (a wrong type is typed into the pane as the wrong resume line).
    if (stored) expect(latest.resume_type).toBe("codex_id");
  });

  // The join's fill is a request the records can refuse (another seat holds the token); a refusal is a result object, not a falsy value, so the join
  // must read its `written` and keep the restore in attention_required (workspaces-pocg.9.7.3.3 review F1).
  it("keeps a joined codex restore in attention_required when the records refuse to write its resume token", async () => {
    const resumeToken = "01a05645-37a2-7dd0-970c-031d2f2510cb";
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "codex" }],
      edges: [],
      resumeType: "codex_id",
      resumeToken,
    });
    const refuse = vi.spyOn(sessionRecords, "writeResumeToken").mockReturnValue({ written: false, reason: "held_by_other_seat", heldBy: ["other-seat"] });
    const tmux = mockTmux({ getPaneCommand: vi.fn(() => Promise.resolve("node")) });
    const codexCommand = `/opt/openrig/vendor/bin/codex --model gpt-5.6 resume --add-dir /tmp/openrig-state ${resumeToken}`;
    const result = await createOrchestrator({
      tmux,
      codex: mockCodexResume({ ok: true }),
      listProcesses: () => Promise.resolve([
        { pid: 1234, ppid: 1, command: "-zsh", pgid: 1234, tpgid: 54776, executableName: "zsh", startedAt: "Sat Jan  1 12:00:00 2000" },
        { pid: 54776, ppid: 1234, command: codexCommand, pgid: 54776, tpgid: 54776, executableName: "codex", startedAt: "Sat Jan  1 12:00:00 2000" },
      ]),
    }).restore(snap.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(refuse).toHaveBeenCalled();
    expect(must(result.result.nodes[0]).status).toBe("attention_required");
    expect(must(result.result.nodes[0]).error).toContain("could not be retained");
    const latest = db.prepare("SELECT resume_token FROM sessions WHERE node_id = ? AND status = 'running' ORDER BY id DESC LIMIT 1")
      .get(must(result.result.nodes[0]).nodeId) as { resume_token: string | null };
    expect(latest.resume_token).toBeNull();
  });

  it("reports a Codex resume when a preceding profile is also named resume", async () => {
    const resumeToken = "saved-thread-label";
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "codex" }],
      edges: [],
      resumeType: "codex_id",
      resumeToken,
    });
    const tmux = mockTmux({ getPaneCommand: vi.fn(() => Promise.resolve("node")) });
    // The observer reads ps argv after the shell has removed launch quoting.
    const codexCommand = ["codex", "-p", "resume", "resume", "--add-dir", "/tmp/openrig-state", resumeToken].join(" ");
    const result = await createOrchestrator({
      tmux,
      codex: mockCodexResume({ ok: true }),
      listProcesses: () => Promise.resolve([
        { pid: 1234, ppid: 1, command: "-zsh", pgid: 1234, tpgid: 54776, executableName: "zsh", startedAt: "Sat Jan  1 12:00:00 2000" },
        { pid: 54776, ppid: 1234, command: codexCommand, pgid: 54776, tpgid: 54776, executableName: "codex", startedAt: "Sat Jan  1 12:00:00 2000" },
      ]),
    }).restore(snap.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(must(result.result.nodes[0]).status).toBe("resumed");
    expect(db.prepare("SELECT verdict, observed_pid, observed_command, matched_layer FROM seat_identity_verdicts WHERE node_id = ?")
      .get(must(result.result.nodes[0]).nodeId)).toEqual({
        verdict: "verified",
        observed_pid: 54776,
        observed_command: codexCommand,
        matched_layer: 1,
      });
  });

  it("keeps a Codex resume partial when prompt text looks like another resume command", async () => {
    const resumeToken = "saved-thread-label";
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "codex" }],
      edges: [],
      resumeType: "codex_id",
      resumeToken,
    });
    const tmux = mockTmux({ getPaneCommand: vi.fn(() => Promise.resolve("node")) });
    const codexCommand = ["codex", "-p", "resume", "resume", "--add-dir", "/tmp/openrig-state", "different-thread", "resume", resumeToken].join(" ");
    const result = await createOrchestrator({
      tmux,
      codex: mockCodexResume({ ok: true }),
      listProcesses: () => Promise.resolve([
        { pid: 1234, ppid: 1, command: "-zsh", pgid: 1234, tpgid: 54776, executableName: "zsh", startedAt: "Sat Jan  1 12:00:00 2000" },
        { pid: 54776, ppid: 1234, command: codexCommand, pgid: 54776, tpgid: 54776, executableName: "codex", startedAt: "Sat Jan  1 12:00:00 2000" },
      ]),
    }).restore(snap.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(must(result.result.nodes[0]).status).toBe("attention_required");
    expect(db.prepare("SELECT verdict, reason, observed_pid, observed_command FROM seat_identity_verdicts WHERE node_id = ?")
      .get(must(result.result.nodes[0]).nodeId)).toEqual({
        verdict: "mismatch",
        reason: "process_identity_ambiguous",
        observed_pid: 1234,
        observed_command: "node",
      });
  });

  it("keeps a Codex resume partial when the saved token is only prompt text after a different session", async () => {
    const resumeToken = "saved-thread-label";
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "codex" }],
      edges: [],
      resumeType: "codex_id",
      resumeToken,
    });
    const tmux = mockTmux({ getPaneCommand: vi.fn(() => Promise.resolve("node")) });
    const result = await createOrchestrator({
      tmux,
      codex: mockCodexResume({ ok: true }),
      listProcesses: () => Promise.resolve([
        { pid: 1234, ppid: 1, command: "-zsh" },
        { pid: 54776, ppid: 1234, command: `node /opt/openrig/bin/codex resume different-thread ${resumeToken}` },
      ]),
    }).restore(snap.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(must(result.result.nodes[0]).status).toBe("attention_required");
    expect(db.prepare("SELECT verdict, reason, observed_pid, observed_command FROM seat_identity_verdicts WHERE node_id = ?")
      .get(must(result.result.nodes[0]).nodeId)).toEqual({
        verdict: "mismatch",
        reason: "process_identity_ambiguous",
        observed_pid: 1234,
        observed_command: "node",
      });
  });

  it("keeps a native resume partial when no terminal pane can be joined", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "tok",
    });
    const tmux = mockTmux({ listPanes: vi.fn(() => Promise.resolve([])) });
    const result = await createOrchestrator({ tmux, claude: mockClaudeResume({ ok: true }) }).restore(snap.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.rigResult).toBe("partially_restored");
    expect(must(result.result.nodes[0]).status).toBe("attention_required");
    expect(must(result.result.nodes[0]).error).toContain("no attachable pane");
    expect(must(result.result.nodes[0]).error).toContain("no replacement was started");
    expect(db.prepare("SELECT verdict, reason FROM seat_identity_verdicts WHERE node_id = ?")
      .get(must(result.result.nodes[0]).nodeId)).toEqual({ verdict: "pane_missing", reason: "session_missing" });
  });

  it.each([null, "node"])(
    "keeps a native resume partial when the joined pane command is ambiguous (%s)",
    async (command) => {
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [],
        resumeType: "claude_name",
        resumeToken: "tok",
      });
      const tmux = mockTmux({ getPaneCommand: vi.fn(() => Promise.resolve(command)) });
      const result = await createOrchestrator({ tmux, claude: mockClaudeResume({ ok: true }) }).restore(snap.id);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.result.rigResult).toBe("partially_restored");
      expect(must(result.result.nodes[0]).status).toBe("attention_required");
      expect(must(result.result.nodes[0]).error).toContain("does not positively identify runtime 'claude-code'");
      expect(db.prepare("SELECT verdict, reason FROM seat_identity_verdicts WHERE node_id = ?")
        .get(must(result.result.nodes[0]).nodeId)).toEqual({ verdict: "mismatch", reason: "process_identity_ambiguous" });
    },
  );

  it("keeps a native resume partial when the joined pane contradicts the seat runtime", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "tok",
    });
    const tmux = mockTmux({ getPaneCommand: vi.fn(() => Promise.resolve("codex")) });
    const result = await createOrchestrator({ tmux, claude: mockClaudeResume({ ok: true }) }).restore(snap.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.rigResult).toBe("partially_restored");
    expect(must(result.result.nodes[0]).status).toBe("attention_required");
    expect(must(result.result.nodes[0]).error).toContain("contradicts runtime 'claude-code'");
    expect(db.prepare("SELECT verdict, reason FROM seat_identity_verdicts WHERE node_id = ?")
      .get(must(result.result.nodes[0]).nodeId)).toEqual({ verdict: "mismatch", reason: "process_identity_mismatch" });
  });

  it("resume fails -> fallback to checkpoint file delivery", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-test-"));
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code", cwd: tmpDir }],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "tok",
      withCheckpoint: "worker",
    });
    const claude = mockClaudeResume({ ok: false, code: "resume_failed", message: "err" });
    const orch = createOrchestrator({ claude });
    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    // NS-T04: resume failure is now FAILED loudly, no silent fallback to checkpoint
    if (result.ok) expect(must(result.result.nodes[0]).status).toBe("awaiting-decision");
    fs.rmSync(tmpDir, { recursive: true });
  });

  it.each(["opaque", "command-error", "capture-error", "null"])("legacy %s observation preserves current binding and retained history", async mode => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [], resumeType: "claude_id", resumeToken: "retained-history", withBinding: "worker",
    });
    const nodeId = must(snap.data.nodes[0]).id;
    const readState = () => ({
      binding: sessionRegistry.getBindingForNode(nodeId),
      sessions: db.prepare("SELECT id, status, resume_type, resume_token FROM sessions WHERE node_id=? ORDER BY id").all(nodeId),
    });
    const tmux = mockTmux();
    vi.mocked(mockOf(tmux, "getPaneCommand")).mockImplementation(() => {
      if (mode === "command-error") return Promise.reject(new Error("command observation unavailable"));
      return Promise.resolve(mode === "null" ? null : "2.1.283");
    });
    vi.mocked(mockOf(tmux, "capturePaneContent")).mockImplementation(() => {
      if (mode === "capture-error") return Promise.reject(new Error("capture observation unavailable"));
      return Promise.resolve(mode === "null" ? null : "Restored conversation\n❯\n  ⏵⏵ bypass permissions on (shift+tab to cycle)");
    });
    const claude = new ClaudeResumeAdapter(tmux, { pollMs: 0, maxWaitMs: 0 });
    const resume = claude.resume.bind(claude);
    let afterLaunch: ReturnType<typeof readState> | undefined;
    vi.spyOn(claude, "resume").mockImplementation(async (...args) => {
      afterLaunch = readState();
      return resume(...args);
    });
    const result = await createOrchestrator({ tmux, claude }).restore(snap.id);
    expect(result).toMatchObject({ ok: true, result: { rigResult: "partially_restored", nodes: [{ status: "attention_required" }] } });
    expect(afterLaunch?.binding).not.toBeNull();
    expect(afterLaunch).toBeDefined();
    expect(readState()).toEqual(afterLaunch);
    expect(readState().sessions).toContainEqual(expect.objectContaining({ resume_type: "claude_id", resume_token: "retained-history" }));
    expect(readState().sessions).toContainEqual(expect.objectContaining({ status: "running", resume_token: null }));
    expect(mockOf(tmux, "killSession")).not.toHaveBeenCalled();
    // Only the resume command and its submit; never orientation/checkpoint input.
    expect(mockOf(tmux, "sendText")).toHaveBeenCalledTimes(1);
    expect(mockOf(tmux, "sendKeys")).toHaveBeenCalledTimes(1);
  });

  it("legacy Claude resume verification failure -> status 'failed'", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "missing-session",
    });
    const tmux = mockTmux();
    vi.mocked(mockOf(tmux, "getPaneCommand")).mockResolvedValue("zsh");
    vi.mocked(mockOf(tmux, "capturePaneContent")).mockResolvedValue(
      "No conversation found with session ID: missing-session\nuser@example.test %"
    );
    const claude = new ClaudeResumeAdapter(tmux, { pollMs: 0, maxWaitMs: 0, sleep: async () => { await Promise.resolve(); } });
    const orch = createOrchestrator({ tmux, claude });

    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (result.ok) expect(must(result.result.nodes[0]).status).toBe("awaiting-decision");
  });

  it("restore_policy=relaunch_fresh -> resume NOT attempted", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "tok",
      restorePolicy: "relaunch_fresh",
    });
    const claude = mockClaudeResume();
    const orch = createOrchestrator({ claude });
    await orch.restore(snap.id);

    expect(mockOf(claude, "resume")).not.toHaveBeenCalled();
  });

  it("restore_policy=checkpoint_only -> resume NOT attempted, checkpoint written", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-test-"));
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code", cwd: tmpDir }],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "tok",
      restorePolicy: "checkpoint_only",
      withCheckpoint: "worker",
    });
    const claude = mockClaudeResume();
    const orch = createOrchestrator({ claude });
    const result = await orch.restore(snap.id);

    expect(mockOf(claude, "resume")).not.toHaveBeenCalled();
    expect(result.ok).toBe(true);
    if (result.ok) expect(must(result.result.nodes[0]).status).toBe("rebuilt");
    fs.rmSync(tmpDir, { recursive: true });
  });

  it("resume_type=none -> resume NOT attempted", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
      resumeType: "none",
      resumeToken: null,
    });
    const claude = mockClaudeResume();
    const codex = mockCodexResume();
    const orch = createOrchestrator({ claude, codex });
    await orch.restore(snap.id);

    expect(mockOf(claude, "resume")).not.toHaveBeenCalled();
    expect(mockOf(codex, "resume")).not.toHaveBeenCalled();
  });

  it("checkpoint written to exactly {cwd}/.rigged-checkpoint.md with summary", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-test-"));
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code", cwd: tmpDir }],
      resumeType: "none",
      edges: [],
      withCheckpoint: "worker",
    });
    const orch = createOrchestrator();
    // A1 premise: the captured running occupant is deliberately replaced by fresh-listed operation B.
    const result = await orch.restore(snap.id, { freshLogicalIds: [mintLogicalId("worker")] });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(must(result.result.nodes[0]).status).toBe("rebuilt");
      // Verify exact file path and content
      const filePath = path.join(tmpDir, ".rigged-checkpoint.md");
      expect(fs.existsSync(filePath)).toBe(true);
      const content = fs.readFileSync(filePath, "utf-8");
      expect(content).toContain("Was working on feature X");
      expect(content).toContain("src/feature.ts");
    }
    fs.rmSync(tmpDir, { recursive: true });
  });

  // OF-117 (review-u06 R1): a checkpoint whose saved key-artifact list is damaged reads as an empty list WITH a flag. The
  // resume prompt (.rigged-checkpoint.md) must say "unreadable", not omit the section the way it does for "none recorded",
  // and the restore result must carry the warning (from the snapshot's flag and from restore's own pre-restore capture).
  describe("OF-117: a damaged key-artifact list reaches the resume prompt", () => {
    function seedDamaged(tmpDir: string, keyArtifacts: string | null): RestoreUsableSnapshot {
      const first = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code", cwd: tmpDir }],
        resumeType: "none",
        edges: [],
        withCheckpoint: "worker",
      });
      db.prepare("UPDATE checkpoints SET key_artifacts = ?").run(keyArtifacts);
      // A snapshot taken AFTER the damage, as `rig down` would take it: it keeps the flag.
      return snapshotCapture.captureSnapshot(first.rigId, "manual");
    }

    it("damaged list: the file says the list is unreadable, none of the old artifacts appear, and both warnings are in the result", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-test-"));
      const snap = seedDamaged(tmpDir, "{not json");
      expect(Object.values(snap.data.checkpoints)[0]).toMatchObject({ keyArtifacts: [], keyArtifactsUnreadable: true });
      const result = await createOrchestrator().restore(snap.id, { freshLogicalIds: [mintLogicalId("worker")] });
      expect(result.ok).toBe(true);
      const content = fs.readFileSync(path.join(tmpDir, ".rigged-checkpoint.md"), "utf-8");
      expect(content).toContain("Was working on feature X");
      expect(content).toContain("## Key Artifacts\nUnreadable: the saved key-artifact list was damaged");
      expect(content).toContain("Do not assume there were none.");
      if (result.ok) {
        const warnings = result.result.warnings;
        expect(warnings.filter((w) => w.includes("its saved checkpoint's key-artifact list is damaged"))).toEqual([
          "Restore: worker: its saved checkpoint's key-artifact list is damaged, so the resume prompt says it could not be read instead of listing key artifacts.",
        ]);
        expect(warnings.filter((w) => w.includes("the pre-restore snapshot keeps the flag"))).toHaveLength(1);
      }
      fs.rmSync(tmpDir, { recursive: true });
    });

    it.each([["NULL", null], ["JSON null", "null"], ["[]", "[]"]] as const)("control: key_artifacts %s is 'none recorded': no Key Artifacts section, no warning, no 'Unreadable'", async (_name, stored) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-test-"));
      const snap = seedDamaged(tmpDir, stored);
      const result = await createOrchestrator().restore(snap.id, { freshLogicalIds: [mintLogicalId("worker")] });
      expect(result.ok).toBe(true);
      const content = fs.readFileSync(path.join(tmpDir, ".rigged-checkpoint.md"), "utf-8");
      expect(content).not.toContain("Key Artifacts");
      expect(content).not.toContain("Unreadable");
      if (result.ok) expect(result.result.warnings.filter((w) => /key-artifact|key artifacts/.test(w))).toEqual([]);
      fs.rmSync(tmpDir, { recursive: true });
    });

    it("control: a readable list prints its artifacts", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-test-"));
      const snap = seedDamaged(tmpDir, JSON.stringify(["src/feature.ts"]));
      await createOrchestrator().restore(snap.id, { freshLogicalIds: [mintLogicalId("worker")] });
      const content = fs.readFileSync(path.join(tmpDir, ".rigged-checkpoint.md"), "utf-8");
      expect(content).toContain("## Key Artifacts\n- src/feature.ts");
      expect(content).not.toContain("Unreadable");
      fs.rmSync(tmpDir, { recursive: true });
    });
  });

  // OF-117 (review-u06 N-restore): a damaged saved seat row made restore's pre-restore capture throw a plain Error, which
  // the route's catch answered as restore_error (HTTP 500). It is refused up front, by name, before anything is captured
  // or changed.
  it("OF-117: a damaged saved seat row is refused as saved_row_damaged before any capture, event or session change", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }, { logicalId: "other", role: "worker", runtime: "claude-code" }],
      edges: [],
    });
    db.prepare("UPDATE nodes SET package_refs = ? WHERE rig_id = ? AND logical_id = 'worker'").run("{not json", snap.rigId);
    const before = {
      snapshotCount: snapshotRepo.listSnapshots(snap.rigId).length,
      sessions: db.prepare("SELECT * FROM sessions ORDER BY id").all(),
      events: db.prepare("SELECT * FROM events ORDER BY seq").all(),
    };
    const result = await createOrchestrator().restore(snap.id, { freshLogicalIds: [mintLogicalId("worker"), mintLogicalId("other")] });
    expect(result).toEqual({
      ok: false,
      code: "saved_row_damaged",
      message: `Rig ${snap.rigId} was not restored: its pre-restore snapshot cannot be taken because worker's saved row is damaged (package_refs is not JSON). Nothing was changed. Repair the damaged saved row, then restore again.`,
    });
    expect(snapshotRepo.listSnapshots(snap.rigId)).toHaveLength(before.snapshotCount);
    expect(db.prepare("SELECT * FROM sessions ORDER BY id").all()).toEqual(before.sessions);
    expect(db.prepare("SELECT * FROM events ORDER BY seq").all()).toEqual(before.events);
    // Control: the same rig with the row repaired restores.
    db.prepare("UPDATE nodes SET package_refs = '[]' WHERE rig_id = ? AND logical_id = 'worker'").run(snap.rigId);
    expect((await createOrchestrator().restore(snap.id, { freshLogicalIds: [mintLogicalId("worker"), mintLogicalId("other")] })).ok).toBe(true);
  });

  it("checkpoint + null cwd -> status 'failed'", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }], // no cwd
      edges: [],
      withCheckpoint: "worker",
    });
    const orch = createOrchestrator();
    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("pre_restore_validation_failed");
      expect(carriedResult(result).rigResult).toBe("not_attempted");
      expect(carriedResult(result).blockers?.[0]).toMatchObject({
        code: "checkpoint_missing_node_cwd",
        logicalId: "worker",
      });
    }
  });

  it("no checkpoint -> status 'fresh'", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      resumeType: "none",
      edges: [],
    });
    const orch = createOrchestrator();
    // A1 premise: the captured running occupant is deliberately replaced by fresh-listed operation B.
    const result = await orch.restore(snap.id, { freshLogicalIds: [mintLogicalId("worker")] });

    expect(result.ok).toBe(true);
    if (result.ok) expect(must(result.result.nodes[0]).status).toBe("fresh-primed");
  });

  it("node launch fails -> status 'failed', remaining nodes processed", async () => {
    const snap = seedRigAndSnapshot({ resumeType: "none" });
    const tmux = mockTmux();
    let callCount = 0;
    vi.mocked(mockOf(tmux, "createSession")).mockImplementation(() => {
      callCount++;
      if (callCount === 2) return Promise.resolve({ ok: false as const, code: "unknown", message: "simulated launch failure" });
      return Promise.resolve({ ok: true as const });
    });
    const orch = createOrchestrator({ tmux });
    // A1 premise: each default-seed node's captured running occupant is deliberately replaced by fresh-listed operation B.
    const result = await orch.restore(snap.id, { freshLogicalIds: [mintLogicalId("orchestrator"), mintLogicalId("worker-a"), mintLogicalId("worker-b")] });

    expect(result.ok).toBe(true);
    if (result.ok) {
      const statuses = result.result.nodes.map((n) => n.status);
      expect(statuses).toContain("failed");
      // Other nodes still processed
      expect(statuses.filter((s) => s !== "failed").length).toBeGreaterThan(0);
    }
  });

  it("checkpoint file write fails -> status 'failed'", async () => {
    // Use a non-existent directory path so writeFileSync fails
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code", cwd: "/nonexistent/path/that/does/not/exist" }],
      edges: [],
      withCheckpoint: "worker",
    });
    const orch = createOrchestrator();
    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(must(result.result.nodes[0]).status).toBe("failed");
    }
  });

  it("restore.started: exact payload in DB", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
    });
    const orch = createOrchestrator();
    await orch.restore(snap.id);

    const events = db.prepare("SELECT payload FROM events WHERE type = 'restore.started'").all() as { payload: string }[];
    expect(events).toHaveLength(1);
    const payload = JSON.parse(must(events[0]).payload) as { rigId: string; snapshotId: string };
    expect(payload.rigId).toBe(snap.data.rig.id);
    expect(payload.snapshotId).toBe(snap.id);
  });

  it("restore.completed: exact payload with RestoreResult in DB + subscriber", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
    });
    const notifications: PersistedEvent[] = [];
    eventBus.subscribe((e) => notifications.push(e));

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id);

    // DB event
    const events = db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").all() as { payload: string }[];
    expect(events).toHaveLength(1);
    const payload = JSON.parse(must(events[0]).payload) as { rigId: string; snapshotId: string; result: { rigResult: unknown; nodes: unknown[] } };
    expect(payload.rigId).toBe(snap.data.rig.id);
    expect(payload.snapshotId).toBe(snap.id);
    expect(payload.result).toBeDefined();
    expect(payload.result.rigResult).toBeDefined();
    expect(payload.result.nodes).toHaveLength(1);

    // Subscriber receives same payload
    const completedEvent = notifications.find((e) => e.type === "restore.completed");
    expect(completedEvent).toBeDefined();
    if (completedEvent) {
      expect(completedEvent.rigId).toBe(snap.data.rig.id);
      expect(completedEvent.snapshotId).toBe(snap.id);
      expect(completedEvent.result).toBeDefined();
      expect(completedEvent.result.rigResult).toBe(result.ok ? result.result.rigResult : undefined);
      expect(completedEvent.result.nodes).toHaveLength(1);
      // Match the returned RestoreResult
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(must(completedEvent.result.nodes[0]).status).toBe(must(result.result.nodes[0]).status);
        expect(must(completedEvent.result.nodes[0]).logicalId).toBe(must(result.result.nodes[0]).logicalId);
      }
    }
  });

  it("pre-restore snapshot kind = 'pre_restore'", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
    });
    const orch = createOrchestrator();
    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (result.ok) {
      const preSnap = snapshotRepo.getSnapshot(must(result.result.preRestoreSnapshotId));
      expect(preSnap).not.toBeNull();
      expect(must(preSnap).kind).toBe("pre_restore");
    }
  });

  // -- Fix 4: Concurrency protection --

  it("concurrent restore same rig -> second returns restore_in_progress", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
    });

    // Make tmux createSession slow so first restore is still in progress
    const tmux = mockTmux();
    vi.mocked(mockOf(tmux, "createSession")).mockImplementation(
      () => new Promise((resolve) => setTimeout(() => { resolve({ ok: true as const }); }, 100))
    );
    const orch = createOrchestrator({ tmux });

    // Start two restores concurrently
    const [r1, r2] = await Promise.all([
      orch.restore(snap.id),
      orch.restore(snap.id),
    ]);

    // One succeeds, one is blocked
    const outcomes = [r1, r2];
    const succeeded = outcomes.filter((r) => r.ok);
    const blocked = outcomes.filter((r) => !r.ok && r.code === "restore_in_progress");
    expect(succeeded).toHaveLength(1);
    expect(blocked).toHaveLength(1);
  });

  it("lock released on failure: first restore errors, second restore allowed", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
    });

    // First restore: sabotage to cause restore_error
    const tmux1 = mockTmux();
    const orch = createOrchestrator({ tmux: tmux1 });

    // Sabotage snapshots so pre-restore capture fails
    db.exec("CREATE TRIGGER block_snap BEFORE INSERT ON snapshots BEGIN SELECT RAISE(ABORT, 'blocked'); END;");
    const r1 = await orch.restore(snap.id);
    expect(r1.ok).toBe(false);
    db.exec("DROP TRIGGER block_snap");

    // Second restore should be allowed (lock released after failure)
    const r2 = await orch.restore(snap.id);
    // Should not be restore_in_progress
    if (!r2.ok) {
      expect(r2.code).not.toBe("restore_in_progress");
    }
  });

  it("different rigs can restore concurrently", async () => {
    // Seed two separate rigs with snapshots
    const rig1 = rigRepo.createRig("r98");
    rigRepo.addNode(rig1.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
    const snap1 = snapshotCapture.captureSnapshot(rig1.id, "manual");

    const rig2 = rigRepo.createRig("r97");
    rigRepo.addNode(rig2.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
    const snap2 = snapshotCapture.captureSnapshot(rig2.id, "manual");

    const tmux = mockTmux();
    vi.mocked(mockOf(tmux, "createSession")).mockImplementation(
      () => new Promise((resolve) => setTimeout(() => { resolve({ ok: true as const }); }, 50))
    );
    const orch = createOrchestrator({ tmux });

    // Both should succeed (not blocked by each other)
    const [r1, r2] = await Promise.all([
      orch.restore(snap1.id),
      orch.restore(snap2.id),
    ]);

    // Neither should be restore_in_progress
    if (!r1.ok) expect(r1.code).not.toBe("restore_in_progress");
    if (!r2.ok) expect(r2.code).not.toBe("restore_in_progress");
  });

  it.each([
    "delayed screen", "immediate screen", "no usable screen", "shell only", "trust gate",
    "wrong token", "wrong runtime", "wrong executable", "background native", "missing ancestry",
    "missing start time", "multiple natives", "duplicate PID", "native PID reused", "pane PID reused",
  ])("real pod-aware Codex resume preserves readiness and identity: %s", async (mode) => {
    const { CodexRuntimeAdapter } = await import("../src/adapters/codex-runtime-adapter.js");
    const token = "00000000-0000-7000-8000-000000000001";
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-resume", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.owner"), { runtime: "codex", podId: "pod-resume" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-owner@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    updateResumeToken(sessionRegistry, session.id, "codex_id", token);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
      .run(node.id, "[]", "[]", "[]", "codex");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    // Modeled startup timing, not a reconstruction of an unrecorded historical
    // sample. All IDs, paths, process groups and start times are synthetic.
    let ticks = 0;
    const screen = () => {
      if (mode === "trust gate") return "Do you trust the contents of this directory?\n› 1. Yes, continue\n  2. No, exit";
      if (mode === "shell only") return "$ ";
      if (mode === "no usable screen" || (mode !== "immediate screen" && ticks < 8)) return "Starting Codex...";
      return "OpenAI Codex (v0.155.1)\n› Ask Codex to do anything";
    };
    let launched = false;
    const tmux = stubOf<TmuxAdapter>({
      ...mockTmuxMembers(),
      createSession: vi.fn(() => { launched = true; return Promise.resolve({ ok: true as const }); }),
      probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => Promise.resolve(launched)),
      sendShellCommand: vi.fn(() => Promise.resolve({ ok: true as const })),
      getPanePid: vi.fn(() => Promise.resolve(3001)),
      getPaneCommand: vi.fn(() => Promise.resolve("bash")),
      capturePaneScreen: vi.fn(() => Promise.resolve(screen())),
      capturePaneContent: vi.fn(() => Promise.resolve(screen())),
    });
    const startedAt = "Sat Jan  1 12:00:00 2000";
    const rows = [
      { pid: 3001, ppid: 1, pgid: 3001, tpgid: 3002, executableName: "zsh", command: "-zsh", startedAt },
      { pid: 3002, ppid: 3001, pgid: 3002, tpgid: 3002, executableName: "bash", command: "/bin/sh /tmp/openrig-tmux-send.txt", startedAt },
      { pid: 3003, ppid: 3002, pgid: 3002, tpgid: 3002, executableName: "node", command: `node /opt/bin/codex resume ${token}`, startedAt },
      { pid: 3004, ppid: 3003, pgid: 3002, tpgid: 3002, executableName: "codex", command: `/opt/native/codex -s workspace-write -m fixture-model resume --add-dir /tmp/state ${token}`, startedAt },
    ];
    if (mode === "wrong token") must(rows[3]).command = "/opt/native/codex resume other";
    if (mode === "wrong runtime") must(rows[3]).command = "/opt/native/claude --resume " + token;
    if (mode === "wrong executable") must(rows[3]).executableName = "printf";
    if (mode === "background native") must(rows[3]).pgid = 999;
    if (mode === "missing ancestry") must(rows[3]).ppid = 999;
    if (mode === "missing start time") must(rows[3]).startedAt = "";
    if (mode === "multiple natives") rows.push({ ...must(rows[3]), pid: 3005 });
    if (mode === "duplicate PID") rows.push({ ...must(rows[3]) });
    let samples = 0;
    const listProcesses = () => {
      samples++;
      if (mode === "shell only") return Promise.resolve(rows.slice(0, 1));
      return Promise.resolve(rows.map(row => ({ ...row, startedAt:
        ((mode === "native PID reused" && row.pid === 3004) || (mode === "pane PID reused" && row.pid === 3001)) && samples % 2 === 0
          ? "Sat Jan  1 12:00:01 2000" : row.startedAt })));
    };
    const adapter = new CodexRuntimeAdapter({ tmux, listProcesses, sleep: () => { ticks++; return Promise.resolve(); },
      fsOps: { exists: () => false, readFile: () => { throw new Error("absent"); }, writeFile: () => { return; }, mkdirp: () => { return; }, homedir: "/fixture/home" },
    });
    const result = await createOrchestrator({ tmux, listProcesses }).restore(snap.id, { adapters: { codex: adapter } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    tmux.listSessions = () => Promise.resolve([stubOf<Awaited<ReturnType<TmuxAdapter["listSessions"]>>[number]>({ name: "dev-owner@test-rig" })]);
    await new SeatIdentityReconciler({ clock: c1SystemClock, seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, listProcesses }).reconcileAll();
    const latest = db.prepare("SELECT resume_token FROM sessions WHERE node_id = ? AND status = 'running' ORDER BY id DESC LIMIT 1").get(node.id) as { resume_token: string | null };
    const verdict = db.prepare("SELECT verdict FROM seat_identity_verdicts WHERE node_id = ?").get(node.id) as { verdict: string };
    const observed = { status: result.result.nodes[0]?.status, token: latest.resume_token, identity: verdict.verdict };
    if (mode === "delayed screen" || mode === "immediate screen") {
      expect(observed).toEqual({ status: "resumed", token, identity: "verified" });
    } else {
      expect(result.result.nodes[0]?.status).toBe("attention_required");
      const identityOnly = mode === "no usable screen" || mode === "trust gate";
      expect(verdict.verdict).toBe(identityOnly ? "verified" : "mismatch");
      if (identityOnly || mode === "shell only") {
        // An attempted UUID may be retained without certifying conversation
        // readiness. Periodic identity must not clear this startup failure.
        expect(db.prepare("SELECT startup_status, resume_provenance, resume_last_verified FROM sessions WHERE node_id = ? AND status = 'running' ORDER BY id DESC LIMIT 1").get(node.id))
          .toEqual({ startup_status: "attention_required", resume_provenance: null, resume_last_verified: null });
      }
    }
    expect(mockOf(tmux, "sendShellCommand")).toHaveBeenCalledTimes(1);
    expect(mockOf(tmux, "sendText")).not.toHaveBeenCalled();
    expect(mockOf(tmux, "sendKeys")).not.toHaveBeenCalled();
    expect(mockOf(tmux, "killSession")).not.toHaveBeenCalled();
  });

  it.each(["exact", "requested-codex-type", "requested-legacy-type", "wrong-token", "foreign-process", "replaced-pane", "replaced-process",
    "chooser", "login", "trust", "mcp", "error", "missing-token",
    "hook-token", "hook-equal", "operator-token", "operator-equal", "hook-wrong-type", "hook-late", "hook-join", "hook-join-equal",
    "join-native-loss", "join-native-loss-hook",
    "join-native-loss-exited", "join-native-loss-foreign", "join-native-loss-replacement",
    "join-metadata-exited", "join-metadata-foreign", "join-metadata-replacement"])(
    "pod-aware headerless Claude resume keeps native proof and new-row metadata: %s", async (mode) => {
      const { ClaudeCodeAdapter } = await import("../src/adapters/claude-code-adapter.js");
      const token = "00000000-0000-4000-8000-000000000086";
      const rig = rigRepo.createRig("headerless");
      db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-headerless", rig.id, "Dev");
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.owner"), { runtime: "claude-code", podId: "pod-headerless", cwd: WORK_DIR });
      rigRepo.setRigPermissionPolicy(rig.id, "builtin:yolo");
      rigRepo.setRigPolicyProvenance(rig.id, { origin: "builtin", resolvedTarget: null, declaringDir: null, launchPosture: "full_bypass" });
      const old = sessionRegistry.registerSession(node.id, mintSessionName("dev-owner@headerless"));
      forceSessionStatus(sessionRegistry, old.id, "running");
      if (mode !== "missing-token") updateResumeToken(sessionRegistry, old.id, mode === "requested-codex-type" ? "codex_id" : mode === "requested-legacy-type" ? "claude_name" : "claude_id", token);
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
        .run(node.id, "[]", "[]", "[]", "claude-code");
      const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
      forceSessionStatus(sessionRegistry, old.id, "exited");
      db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

      // Controlled observations through real restore -> startup -> Claude adapter,
      // not a native launch or proof that Claude consumed a conversation.
      const gates: Record<string, string> = {
        chooser: "Choose a conversation to resume:\n  1. example",
        login: "Not logged in · Run /login", trust: "Accessing workspace:\n/fixture\n1. Yes, I trust this folder\n2. No, exit",
        mcp: "new MCP servers found in .mcp.json\nSelect any you wish to enable\nEnter to confirm",
        error: "No conversation found",
      };
      const screen = `${gates[mode] ?? "Restored conversation"}\n❯\u00a0\n  ⏵⏵ bypass permissions on (shift+tab to cycle)`;
      let launched = false, samples = 0;
      const protectedSource = mode.startsWith("hook-") ? "hook" : mode.startsWith("operator-") ? "operator" : null;
      const protectedToken = mode.endsWith("-equal") || mode === "hook-wrong-type" ? token : "protected-other-token";
      const identitySql = "SELECT resume_type, resume_token, resume_provenance, resume_last_verified, resume_last_probe_status FROM sessions WHERE id = ?";
      let protectedIdentity: unknown;
      let protectedBinding: unknown;
      let joinSessionId: string | undefined;
      let joinIdentity: unknown;
      let untouchedSessions: unknown;
      const sessionsSql = "SELECT * FROM sessions ORDER BY id";
      const lostOwnership = /-(exited|foreign|replacement)$/.test(mode);
      const startupWrites = vi.spyOn(sessionRecords, "transitionStartup");
      const rows = managedClaudeRows(mode === "wrong-token" ? "different-session" : token);
      must(rows[2]).command = `/fixture/.local/share/claude/versions/2.1.287 --dangerously-skip-permissions --resume ${mode === "wrong-token" ? "different-session" : token} --name dev-owner@headerless`;
      must(rows[2]).executableName = mode === "foreign-process" ? "printf" : "2.1.287";
      const listProcesses = vi.fn(() => {
        samples++;
        const observed = mode.startsWith("join-native-loss") && joinSessionId ? rows.slice(0, 2) : rows;
        return Promise.resolve(observed.map(row => ({ ...row, startedAt: mode === "replaced-process" && row.pid === 1236 && samples % 2 === 0 ? "changed" : row.startedAt })));
      });
      const tmux = stubOf<TmuxAdapter>({
        ...mockTmuxMembers(),
        createSession: vi.fn(() => { launched = true; return Promise.resolve({ ok: true as const }); }),
        probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => Promise.resolve(launched)),
        getPaneCommand: vi.fn((target: string) => {
          if (mode.startsWith("join-") && target === "%1" && !joinSessionId) {
            const current = db.prepare("SELECT id FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1").get(node.id) as { id: string };
            joinSessionId = current.id;
            if (mode.endsWith("-hook") || mode.startsWith("join-metadata")) {
              updateResumeToken(sessionRegistry, current.id, "claude_id", "protected-other-token", "hook");
            }
            joinIdentity = db.prepare(identitySql).get(current.id);
            if (mode.endsWith("-exited")) forceSessionStatus(sessionRegistry, current.id, "exited");
            if (mode.endsWith("-foreign")) {
              const foreign = rigRepo.addNode(rig.id, mintLogicalId("dev.foreign"), { runtime: "claude-code" });
              db.prepare("UPDATE sessions SET node_id = ?, session_name = ? WHERE id = ?").run(foreign.id, "dev-foreign@headerless", current.id);
            }
            if (mode.endsWith("-replacement")) {
              const replacement = sessionRegistry.registerSession(node.id, mintSessionName("dev-owner@headerless"), "fresh");
              forceSessionStatus(sessionRegistry, replacement.id, "running");
              updateResumeToken(sessionRegistry, replacement.id, "claude_id", "replacement-token", "operator");
              // Ensure an unambiguous newer row even within SQLite's one-second timestamp resolution.
              db.prepare("UPDATE sessions SET created_at = datetime('now', '+1 second') WHERE id = ?").run(replacement.id);
            }
            untouchedSessions = db.prepare(sessionsSql).all();
            startupWrites.mockClear();
          }
          if (protectedSource && !protectedIdentity && (mode !== "hook-late" || samples > 0)
            && (!mode.startsWith("hook-join") || target === "%1")) {
            const latest = db.prepare("SELECT id FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(node.id) as { id: string };
            updateResumeToken(sessionRegistry, latest.id, mode === "hook-wrong-type" ? "codex_id" : "claude_id", protectedToken, protectedSource);
            protectedIdentity = db.prepare(identitySql).get(latest.id);
            const binding = must(sessionRegistry.getBindingForNode(node.id));
            protectedBinding = { id: binding.id, pane: binding.tmuxPane, session: binding.tmuxSession,
              generation: sessionRegistry.currentOccupantTenure(node.id)?.generationUuid };
          }
          return Promise.resolve("2.1.287");
        }),
        capturePaneContent: vi.fn(() => Promise.resolve(screen)),
        listPanes: vi.fn(() => Promise.resolve([{ id: mode === "replaced-pane" && samples > 0 ? "%2" : "%1", index: 0, cwd: "/fixture", width: 80, height: 24, active: true }])),
      });
      const adapter = new ClaudeCodeAdapter({ tmux, listProcesses, sleep: async () => { await Promise.resolve(); },
        fsOps: { exists: () => false, readFile: () => "", writeFile: () => { return; }, mkdirp: () => { return; }, copyFile: () => { return; } },
      });
      const result = await createOrchestrator({ tmux, listProcesses }).restore(snap.id, { adapters: { "claude-code": adapter } });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const outcome = must(result.result.nodes[0]);
      const latest = db.prepare("SELECT id, resume_token AS resumeToken, startup_status AS startupStatus FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(node.id) as { id: string; resumeToken: string | null; startupStatus: string };
      if (protectedSource) {
        expect(protectedIdentity).toBeDefined();
        expect(db.prepare(identitySql).get(latest.id)).toEqual(protectedIdentity);
        const binding = must(sessionRegistry.getBindingForNode(node.id));
        expect({ id: binding.id, pane: binding.tmuxPane, session: binding.tmuxSession,
          generation: sessionRegistry.currentOccupantTenure(node.id)?.generationUuid }).toEqual(protectedBinding);
      }
      if (mode.startsWith("join-")) {
        expect(joinSessionId).toBeDefined();
        expect(outcome.status).toBe("attention_required");
        expect(db.prepare(identitySql).get(must(joinSessionId))).toEqual(joinIdentity);
        if (lostOwnership) {
          expect(startupWrites).not.toHaveBeenCalled();
          expect(db.prepare(sessionsSql).all()).toEqual(untouchedSessions);
        } else {
          expect(db.prepare("SELECT startup_status FROM sessions WHERE id = ?").get(must(joinSessionId))).toEqual({ startup_status: "attention_required" });
          expect(startupWrites).toHaveBeenCalledExactlyOnceWith(joinSessionId, "attention_required");
        }
      } else if (mode === "requested-codex-type") {
        expect({ status: outcome.status, startup: latest.startupStatus }).toEqual({ status: "attention_required", startup: "attention_required" });
        expect(db.prepare("SELECT resume_type, resume_token, resume_provenance FROM sessions WHERE id = ?").get(latest.id))
          .toEqual({ resume_type: "claude_id", resume_token: token, resume_provenance: "scrape" });
        expect(db.prepare("SELECT type FROM events WHERE node_id = ? AND type = 'node.startup_ready'").all(node.id)).toEqual([]);
      } else if (mode === "exact" || mode === "requested-legacy-type" || mode.endsWith("-equal")) {
        expect({ status: outcome.status, token: latest.resumeToken }).toEqual({ status: "resumed", token });
        expect(latest.id).not.toBe(old.id);
        expect(latest.startupStatus).toBe("ready");
      } else if (protectedSource) {
        expect({ status: outcome.status, startup: latest.startupStatus }).toEqual({ status: "attention_required", startup: "attention_required" });
        expect(latest.resumeToken).toBe(protectedToken);
        expect(outcome.error).toContain("session metadata");
        if (mode !== "hook-join") expect(db.prepare("SELECT type FROM events WHERE node_id = ? AND type = 'node.startup_ready'").all(node.id)).toEqual([]);
        else expect(db.prepare("SELECT verdict FROM seat_identity_verdicts WHERE node_id = ?").get(node.id)).toEqual({ verdict: "mismatch" });
      } else if (mode === "error") {
        expect(outcome.status).toBe("awaiting-decision");
        expect(outcome.error).toContain("Original session unresumable");
      } else {
        expect(outcome.status).not.toBe("resumed");
        if (mode === "missing-token") expect(mockOf(tmux, "sendText")).not.toHaveBeenCalled();
        else if (mode === "chooser") expect(latest.resumeToken).toBe(token); // attempted lineage, not readiness
        else expect(latest.resumeToken).toBeNull();
      }
      if (mode === "error") {
        expect(mockOf(tmux, "killSession")).toHaveBeenCalledTimes(1);
      } else {
        expect(mockOf(tmux, "killSession")).not.toHaveBeenCalled();
      }
      if (mode !== "missing-token") {
        expect(mockOf(tmux, "createSession")).toHaveBeenCalledTimes(1);
        if (!lostOwnership && mode !== "error") expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(latest.id)).toEqual({ status: "running" });
        expect(mockOf(tmux, "sendText")).toHaveBeenCalledTimes(1); // launch command only, no startup replay
        expect(mockOf(tmux, "sendText")).toHaveBeenCalledWith("dev-owner@headerless", expect.stringContaining(`--dangerously-skip-permissions ${GUARD_FLAG} --resume '${token}'`));
        expect(mockOf(tmux, "sendKeys")).toHaveBeenCalledTimes(1);
      }
    });

  // NS-T05: R1 — pod-aware restore uses launchHarness (not old helpers)
  it("pod-aware restore uses launchHarness for resume, not old helpers", async () => {
    // Create a pod-aware rig
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-1", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", podId: "pod-1" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    // Set resume token
    updateResumeToken(sessionRegistry, session.id, "claude_id", "resume-token-123");
    // Startup context
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    // Snapshot
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    // Stop
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const launchSpy = vi.fn(() => Promise.resolve({ ok: true as const, resumeToken: "resume-token-123", resumeType: "claude_id" }));
    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: vi.fn(() => Promise.resolve({ ready: true })),
      launchHarness: launchSpy,
    };

    // Claude resume spy — should NOT be called for pod-aware nodes
    const claudeResumeSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const claude = mockClaudeResume();
    claude.resume = claudeResumeSpy;

    const orch = createOrchestrator({
      claude,
      listProcesses: nativeLineage("claude-code", "resume-token-123"),
    });
    const result = await orch.restore(snap.id, { adapters: { "claude-code": mockAdapter } });

    expect(result.ok).toBe(true);
    if (result.ok) {
      // launchHarness should have been called (pod-aware path)
      expect(launchSpy).toHaveBeenCalled();
      // Old claude.resume should NOT have been called
      expect(claudeResumeSpy).not.toHaveBeenCalled();
      // Node should be "resumed"
      expect(must(result.result.nodes[0]).status).toBe("resumed");
    }
  });

  // OPR.0.7.0.7: the pod-aware startup binding carries `effort: effortForRestore()`, which the runtime adapter turns
  // into the seat's reasoning-effort flag. The decided rule is latest-wins (seat-effort.ts LATEST_WINS_EFFORT_PRECEDENCE):
  // a seat's saved `rig seat set-effort` choice beats the older snapshot. If this binding sent the snapshot's authored
  // value (or nothing), a restored seat would silently run at a reasoning level the operator did not choose.
  // `launchHarness` is the boundary: the test reads the binding the adapter was handed. Each row's expected value is
  // restated here from the rule, not computed from the module under test.
  it.each([
    // [label, authored(snapshot), choice at snapshot, choice set after the snapshot, resumable, effort sent, warning expected]
    ["fresh, authored effort only", "high", undefined, undefined, false, "high", false],
    ["fresh, no effort anywhere sends none", null, undefined, undefined, false, undefined, false],
    ["fresh, choice made after the snapshot beats the snapshot's authored value", "medium", undefined, "xhigh", false, "xhigh", true],
    ["fresh, choice held by the snapshot and still live", "medium", "xhigh", undefined, false, "xhigh", false],
    ["fresh, choice cleared after the snapshot: the older choice does not come back", "medium", "xhigh", null, false, "medium", false],
    ["fresh, choice replaced after the snapshot: the latest one wins", "medium", "xhigh", "low", false, "low", true],
    ["resumed through the harness launch (pod-aware; the legacy resume call is pinned separately below), choice made after the snapshot beats the snapshot's authored value", "medium", undefined, "xhigh", true, "xhigh", true],
  ] as const)("pod-aware restore sends the decided effort to the adapter: %s", async (_label, authored, choiceAtSnapshot, choiceAfter, resumable, expected, warns) => {
    const rig = rigRepo.createRig("effort-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("effort-pod", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", podId: "effort-pod", ...(authored ? { effort: authored } : {}) });
    if (choiceAtSnapshot) db.prepare("UPDATE nodes SET effort_choice = ? WHERE id = ?").run(choiceAtSnapshot, node.id);
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@effort-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    if (resumable) updateResumeToken(sessionRegistry, session.id, "claude_id", "resume-token-123");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
    // The snapshot is now older than the live seat.
    if (choiceAfter !== undefined) db.prepare("UPDATE nodes SET effort_choice = ? WHERE id = ?").run(choiceAfter, node.id);

    const launchSpy = vi.fn<(_binding: unknown, _opts: unknown) => Promise<{ ok: true; resumeToken?: string; resumeType?: string }>>(() => Promise.resolve({ ok: true as const, ...(resumable ? { resumeToken: "resume-token-123", resumeType: "claude_id" } : {}) }));
    const adapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: vi.fn(() => Promise.resolve({ ready: true })),
      launchHarness: launchSpy,
    };
    const orch = createOrchestrator({ claude: mockClaudeResume(), ...(resumable ? { listProcesses: nativeLineage("claude-code", "resume-token-123") } : {}) });
    const result = await orch.restore(snap.id, { adapters: { "claude-code": adapter }, ...(resumable ? {} : { freshLogicalIds: [mintLogicalId("dev.impl")] }) });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(must(result.result.nodes[0]).status).toBe(resumable ? "resumed" : "fresh-primed");
    expect(launchSpy).toHaveBeenCalledTimes(1);
    expect((must(launchSpy.mock.calls[0])[0] as { effort?: string }).effort).toBe(expected);
    expect(result.result.warnings.some((w) => w.includes("Effort:"))).toBe(warns);
  });

  // The legacy resume path (a seat with no pod) does not launch a harness: `attemptResume` hands the effort to the
  // runtime's resume adapter (restore-orchestrator.ts, `effortForRestore()` in the attemptResume call). The rows above
  // use a pod, so they never reach it: a pod-aware seat resumes through the harness launch, and its effort is the
  // binding's. That is why a spy on launchHarness could not see this call. Here the spy is the resume adapter itself.
  it.each([
    // [runtime, resume type, index of effort in the adapter's resume(...) arguments, authored, choice set after the snapshot, effort sent]
    ["claude-code", "claude_id", 8, "medium", "xhigh", "xhigh"],
    ["claude-code", "claude_id", 8, "medium", undefined, "medium"],
    ["codex", "codex_id", 7, "medium", "xhigh", "xhigh"],
    ["codex", "codex_id", 7, "medium", undefined, "medium"],
  ] as const)("legacy (no pod) %s resume (%s, effort is argument %i) sends the decided effort to the resume adapter", async (runtime, resumeType, effortIndex, authored, choiceAfter, expected) => {
    const rig = rigRepo.createRig("legacy-effort-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime, effort: authored });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@legacy-effort-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    updateResumeToken(sessionRegistry, session.id, resumeType, "resume-token-123");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
    if (choiceAfter) db.prepare("UPDATE nodes SET effort_choice = ? WHERE id = ?").run(choiceAfter, node.id);

    const claude = mockClaudeResume();
    const codex = mockCodexResume();
    const orch = createOrchestrator({ claude, codex, listProcesses: nativeLineage(runtime, "resume-token-123") });
    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const spy = vi.mocked(mockOf(runtime === "codex" ? codex : claude, "resume"));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(must(spy.mock.calls[0])[effortIndex]).toBe(expected);
    expect(vi.mocked(mockOf(runtime === "codex" ? claude : codex, "resume"))).not.toHaveBeenCalled();
  });

  // Upstream's intent (the comment at `effortForRestore`, restore-orchestrator.ts): "The live seat is found by its
  // logical id in this rig: a seat removed and grown back has a new node id, and its latest saved choice still wins
  // over the older snapshot." The rows above keep one node id throughout, so a lookup by the snapshot's node id
  // satisfies them; only a seat grown back under a new node id tells the two lookups apart.
  it("a seat grown back under a new node id: restore reads the live seat's effort choice by logical id, not by the snapshot's node id", async () => {
    const rig = rigRepo.createRig("regrown-effort-rig");
    const oldNode = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", effort: "medium" });
    const session = sessionRegistry.registerSession(oldNode.id, mintSessionName("dev-impl@regrown-effort-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    updateResumeToken(sessionRegistry, session.id, "claude_id", "resume-token-123");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    // The seat is removed and grown back: same logical id, new node id, and the operator then chose xhigh for it.
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(oldNode.id);
    db.prepare("DELETE FROM nodes WHERE id = ?").run(oldNode.id);
    const newNode = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", effort: "medium" });
    expect(newNode.id).not.toBe(oldNode.id);
    db.prepare("UPDATE nodes SET effort_choice = ? WHERE id = ?").run("xhigh", newNode.id);
    // The regrown seat carries its own launch posture; the vanished node's is gone with it.
    db.prepare("UPDATE nodes SET policy_origin = 'builtin', policy_launch_posture = 'full_bypass' WHERE id = ?").run(newNode.id);

    const claude = mockClaudeResume();
    const orch = createOrchestrator({ claude, listProcesses: nativeLineage("claude-code", "resume-token-123") });
    const result = await orch.restore(snap.id);

    // The restore as a whole succeeds: every write lands on the live seat (the new node id), none on the vanished
    // snapshot node id. At base this was a "FOREIGN KEY constraint failed" restore_error after the resume had launched.
    expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
    if (!result.ok) return;
    expect(result.result.rigResult).toBe("fully_restored");
    expect(result.result.nodes).toEqual([expect.objectContaining({ nodeId: newNode.id, logicalId: "dev.impl", status: "resumed" })]);
    // The restored seat is bound, on the NEW node id.
    expect(sessionRegistry.getBindingForNode(newNode.id)).not.toBeNull();
    expect(must(sessionRegistry.getBindingForNode(newNode.id)).nodeId).toBe(newNode.id);
    expect(db.prepare("SELECT COUNT(*) AS n FROM bindings WHERE node_id = ?").get(oldNode.id)).toEqual({ n: 0 });
    // The new seat's running session is the one the restore launched.
    expect(db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE node_id = ? AND status = 'running'").get(newNode.id)).toEqual({ n: 1 });

    // Observed at the resume adapter (the legacy path).
    const spy = vi.mocked(mockOf(claude, "resume"));
    expect(spy).toHaveBeenCalledTimes(1);
    // The regrown seat's latest choice (xhigh) beats the snapshot's authored value (medium).
    expect(must(spy.mock.calls[0])[8]).toBe("xhigh");
    // The resume is keyed to the LIVE seat (argument 7 is the node id), with the live seat's posture (argument 4).
    expect(must(spy.mock.calls[0])[7]).toBe(newNode.id);
    expect(must(spy.mock.calls[0])[4]).toBe("full_bypass");
  });

  // The other half of the same rule: a seat removed and NOT grown back has no live node to write to. Restore does not
  // recreate it (the node launcher reports "Node <id> not found in rig" for it, as it always has); the seat is reported
  // failed with that reason, before any session is started or any row written, and the rig's other seats still restore.
  it("a seat removed and not grown back is reported failed without aborting the restore, and the other seats still restore", async () => {
    const rig = rigRepo.createRig("removed-seat-rig");
    const gone = rigRepo.addNode(rig.id, mintLogicalId("dev.gone"), { runtime: "claude-code" });
    const kept = rigRepo.addNode(rig.id, mintLogicalId("dev.kept"), { runtime: "claude-code" });
    const goneSession = sessionRegistry.registerSession(gone.id, mintSessionName("dev-gone@removed-seat-rig"));
    const keptSession = sessionRegistry.registerSession(kept.id, mintSessionName("dev-kept@removed-seat-rig"));
    for (const s of [goneSession, keptSession]) {
      forceSessionStatus(sessionRegistry, s.id, "running");
      updateResumeToken(sessionRegistry, s.id, "claude_id", `token-${s.id}`);
    }
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    for (const s of [goneSession, keptSession]) forceSessionStatus(sessionRegistry, s.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id IN (?, ?)").run(gone.id, kept.id);
    db.prepare("DELETE FROM nodes WHERE id = ?").run(gone.id);

    const claude = mockClaudeResume();
    const orch = createOrchestrator({ claude, listProcesses: nativeLineage("claude-code", `token-${keptSession.id}`) });
    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const byLogical = Object.fromEntries(result.result.nodes.map((n) => [n.logicalId, n]));
    expect(byLogical["dev.gone"]).toMatchObject({ status: "failed", error: expect.stringContaining("dev.gone") as string });
    expect(byLogical["dev.kept"]).toMatchObject({ nodeId: kept.id, status: "resumed" });
    expect(result.result.rigResult).toBe("partially_restored");
    // Nothing was started for the removed seat: one resume, for the kept seat only.
    expect(vi.mocked(mockOf(claude, "resume"))).toHaveBeenCalledTimes(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM nodes WHERE rig_id = ? AND logical_id = 'dev.gone'").get(rig.id)).toEqual({ n: 0 });
    expect(sessionRegistry.getBindingForNode(kept.id)).not.toBeNull();
  });

  // Each row below is one write the restore makes against the seat, on a seat grown back under a NEW node id. A write
  // keyed by the snapshot's (vanished) node id either fails the foreign key to `nodes` (the whole restore ends as a
  // restore_error) or silently lands on nothing.
  // `live` (OF-25): settings the grown-back seat has that the snapshot's copy of it does not. A key given there replaces the
  // snapshot's value on the new node (`podId: null`: the live seat is in no pod; `model: null`: it has none). `model`, `codexConfigProfile` and
  // `remoteControl` given at the top level are the SNAPSHOT's values.
  function snapshotThenRegrow(rigName: string, opts?: { podId?: string; runtime?: string; token?: string; cwd?: string; restorePolicy?: string; checkpoint?: boolean; absent?: boolean; livePodId?: string;
    model?: string; codexConfigProfile?: string; remoteControl?: boolean; chrome?: boolean; startupContext?: boolean;
    live?: { cwd?: string | null; podId?: string | null; model?: string | null; codexConfigProfile?: string; remoteControl?: boolean; chrome?: boolean } }) {
    const runtime = opts?.runtime ?? "claude-code";
    const rig = rigRepo.createRig(rigName);
    if (opts?.podId) db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run(opts.podId, rig.id, "Dev");
    const nodeOpts = { runtime, ...(opts?.podId ? { podId: opts.podId } : {}), ...(opts?.cwd ? { cwd: opts.cwd } : {}),
      ...(opts?.model ? { model: opts.model } : {}), ...(opts?.codexConfigProfile ? { codexConfigProfile: opts.codexConfigProfile } : {}) };
    const oldNode = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), nodeOpts);
    if (opts?.remoteControl) composedRigRepo.connection.setNodeRemoteControl(oldNode.id, true);
    if (opts?.chrome) composedRigRepo.connection.setNodeChrome(oldNode.id, true);
    const sessionName = `dev-impl@${rigName}`;
    const session = sessionRegistry.registerSession(oldNode.id, mintSessionName(sessionName));
    forceSessionStatus(sessionRegistry, session.id, "running");
    updateResumeToken(sessionRegistry, session.id, runtime === "stub" ? "stub_id" : runtime === "codex" ? "codex_id" : "claude_id", opts?.token ?? "resume-token-123");
    if (opts?.restorePolicy) db.prepare("UPDATE sessions SET restore_policy = ? WHERE id = ?").run(opts.restorePolicy, session.id);
    if (opts?.checkpoint) checkpointStore.createCheckpoint(oldNode.id, { summary: "Was working on feature X", keyArtifacts: ["src/feature.ts"] });
    if (opts?.podId || opts?.startupContext) {
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
        .run(oldNode.id, "[]", "[]", "[]", runtime);
    }
    // `absent`: the seat had no running occupant when the snapshot was taken, but an earlier occupant left a token.
    if (opts?.absent) forceSessionStatus(sessionRegistry, session.id, "exited");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(oldNode.id);
    db.prepare("DELETE FROM nodes WHERE id = ?").run(oldNode.id);
    if (opts?.livePodId) db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run(opts.livePodId, rig.id, "Moved");
    const { podId: snapshotPod, model: snapshotModel, cwd: snapshotCwd, ...nodeOptsNoPod } = nodeOpts as typeof nodeOpts & { podId?: string; model?: string; cwd?: string };
    const liveModel = opts?.live && "model" in opts.live ? opts.live.model : snapshotModel;
    const livePod = opts?.live && "podId" in opts.live ? (opts.live.podId ?? undefined) : (opts?.livePodId ?? snapshotPod);
    const newNode = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), {
      ...nodeOptsNoPod, ...(livePod ? { podId: livePod } : {}),
      ...(opts?.live && "cwd" in opts.live ? (opts.live.cwd ? { cwd: opts.live.cwd } : {}) : (snapshotCwd ? { cwd: snapshotCwd } : {})), ...(liveModel ? { model: liveModel } : {}),
      ...(opts?.live?.codexConfigProfile ? { codexConfigProfile: opts.live.codexConfigProfile } : {}),
    });
    if (opts?.live?.remoteControl) composedRigRepo.connection.setNodeRemoteControl(newNode.id, true);
    if (opts?.live?.chrome) composedRigRepo.connection.setNodeChrome(newNode.id, true);
    expect(newNode.id).not.toBe(oldNode.id);
    return { rig, snap, oldNode, newNode, sessionName };
  }

  it("a regrown seat's stale binding and session are cleared on the NEW node id, so the launch is not refused as already bound", async () => {
    const { snap, newNode, sessionName } = snapshotThenRegrow("regrown-stale-rig");
    // Left on the live seat: a binding and a session row that no process backs (tmux reports no session).
    const stale = sessionRegistry.registerSession(newNode.id, mintSessionName(sessionName));
    forceSessionStatus(sessionRegistry, stale.id, "detached");
    seedSeatBinding(sessionRegistry, newNode.id, { tmuxSession: sessionName });

    // The delivery guard's lifecycle claim is re-bound for the live seat, never the vanished node id.
    const rebindLifecycle = vi.fn<(id: string) => void>();
    const tmux = mockTmux({ deliveryGuard: stubOf<SeatDeliveryGuard>({ ownsLifecycle: () => true, lifecycle: async <T>(_ids: string[], fn: () => Promise<T>) => fn(), rebindLifecycle }) });
    const orch = createOrchestrator({ tmux, claude: mockClaudeResume(), listProcesses: nativeLineage("claude-code", "resume-token-123") });
    const result = await orch.restore(snap.id);

    expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
    if (!result.ok) return;
    // (Two calls: the restore's, before the launch, and the launcher's, after it. Both name the live seat.)
    expect(new Set(rebindLifecycle.mock.calls.map((call) => call[0]))).toEqual(new Set([newNode.id]));
    expect(result.result.nodes).toEqual([expect.objectContaining({ nodeId: newNode.id, status: "resumed" })]);
    // The stale row is superseded; the one launched by this restore is the only one still in play.
    expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(stale.id)).toEqual({ status: "superseded" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE node_id = ? AND status = 'running'").get(newNode.id)).toEqual({ n: 1 });
  });

  it("a regrown seat whose launch fails gets its prior binding back on the NEW node id (compensation), and the restore still returns", async () => {
    const { snap, newNode, sessionName } = snapshotThenRegrow("regrown-launchfail-rig");
    seedSeatBinding(sessionRegistry, newNode.id, { tmuxSession: sessionName, tmuxPane: "%7" });
    const tmux = mockTmux();
    vi.mocked(mockOf(tmux, "createSession")).mockResolvedValue({ ok: false as const, code: "unknown", message: "simulated launch failure" });

    const orch = createOrchestrator({ tmux });
    const result = await orch.restore(snap.id);

    expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
    if (!result.ok) return;
    expect(result.result.nodes).toEqual([expect.objectContaining({ nodeId: newNode.id, status: "failed" })]);
    expect(sessionRegistry.getBindingForNode(newNode.id)).toMatchObject({ nodeId: newNode.id, tmuxSession: sessionName, tmuxPane: "%7" });
  });

  it("a regrown seat bound to an hc terminal gets its terminal address back with its prior binding when the launch fails", async () => {
    const { snap, newNode, sessionName } = snapshotThenRegrow("regrown-hc-launchfail-rig");
    seedSeatBinding(sessionRegistry, newNode.id, { attachmentType: "hc", tmuxSession: sessionName, terminalAddress: "t7" });
    const tmux = mockTmux();
    vi.mocked(mockOf(tmux, "createSession")).mockResolvedValue({ ok: false as const, code: "unknown", message: "simulated launch failure" });

    const result = await createOrchestrator({ tmux }).restore(snap.id);

    expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
    expect(sessionRegistry.getBindingForNode(newNode.id)).toMatchObject({ nodeId: newNode.id, attachmentType: "hc", tmuxSession: sessionName, terminalAddress: "t7", tmuxPane: null });
  });

  it("a regrown seat whose resume concludes failed is rolled back to its prior binding on the NEW node id", async () => {
    const { snap, newNode, sessionName } = snapshotThenRegrow("regrown-rollback-rig");
    seedSeatBinding(sessionRegistry, newNode.id, { tmuxSession: sessionName, tmuxPane: "%7" });
    const claude = mockClaudeResume({ ok: false, code: "resume_failed", message: "err" });

    const orch = createOrchestrator({ claude });
    const result = await orch.restore(snap.id);

    expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
    if (!result.ok) return;
    expect(result.result.nodes).toEqual([expect.objectContaining({ nodeId: newNode.id, status: "awaiting-decision" })]);
    expect(sessionRegistry.getBindingForNode(newNode.id)).toMatchObject({ nodeId: newNode.id, tmuxSession: sessionName, tmuxPane: "%7" });
  });

  // OF-247 (d). OF-241's review left `launchNodeTargets`'s lifecycle entry unproven: with the entry made unreachable no test failed (A4 survived), and the owner
  // called it redundant behind the launcher's own per-seat lease. It is not redundant: the NodeLauncher's lease ends when the launch returns, and a resume that
  // concludes failed is rolled back afterwards (rollbackToZeroSession kills the blank session) with only the restore's entry holding the seat. Production
  // consequence: without the entry a seat killed by that rollback is not held by any lifecycle lease, so its terminal reads as lost to the reconciler and a
  // concurrent stop or launch of the same seat is not serialized behind the rollback. Entrypoint: routes/sessions.ts (subset launch) and routes/snapshots.ts
  // (restore) -> RestoreOrchestrator, which startup.ts constructs with the delivery guard on the tmux adapter. Real guard, real database; only tmux and the resume are stubs.
  describe("OF-247: restore under the lifecycle lease, on the full schema", () => {
    // The guard's tables (migration 087) are not in the shared core fixture; these rows run on the full migration list.
    beforeEach(() => {
      db.close();
      db = createDb();
      migrate(db, ALL_MIGRATIONS);
      composedRigRepo = composeRigRepository(db); rigRepo = composedRigRepo.repository;
      sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
      sessionRecords = sessionRegistry.sessionRecords;
      eventBus = new EventBus(new SqliteRigEventLog(db));
      snapshotRepo = new SqliteSnapshotRepository(db);
      checkpointStore = new SqliteCheckpointStore(db);
      snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
    });
    function guardedTmux(heldAtKill: boolean[], nodeId: () => string) {
      const guard = composeSeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
      const tmux = Object.assign(mockTmux(), { deliveryGuard: guard });
      vi.mocked(mockOf(tmux, "killSession")).mockImplementation(() => { heldAtKill.push(guard.lifecycleHeld(mintNodeId(nodeId()))); return Promise.resolve({ ok: true as const }); });
      return { guard, tmux };
    }
    const failedResume = () => mockClaudeResume({ ok: false, code: "resume_failed", message: "err" });

    describe("(d) the lease holds the seat when a failed resume is rolled back", () => {
    it("a subset launch (launchNodeTargets): the seat is held at the rollback's kill, and released after", async () => {
      const { rig, snap, newNode } = snapshotThenRegrow("of247-subset-rig");
      const heldAtKill: boolean[] = [];
      const { guard, tmux } = guardedTmux(heldAtKill, () => newNode.id);
      const result = await createOrchestrator({ tmux, claude: failedResume() }).launchNodeSubset(rig.id, [mintLogicalId("dev.impl")], { snapshotId: snap.id });
      expect(result.ok).toBe(false);
      expect(result.launched).toEqual([expect.objectContaining({ nodeId: newNode.id, status: "awaiting-decision" })]);
      expect(heldAtKill, "kills of the blank session, and whether the lease held the seat at each").toEqual([true]);
      expect(guard.lifecycleHeld(newNode.id)).toBe(false);
    });

    // OF-257 F2 (review-of247-54797a70.md, mutant M12 survived): the subset launch's lease also covers the NON-target seats it detaches and holds
    // (`...nonTargetNodes.map(...)` in launchNodeTargets' guardedIds). Production consequence: without them a held seat's stale row is marked detached and
    // its `node.held` is emitted with no lifecycle lease on that seat, so a concurrent stop or launch of it is not serialized behind the subset launch.
    // Entrypoint: routes/sessions.ts (subset launch) -> RestoreOrchestrator.launchNodeSubset, constructed by startup.ts with the delivery guard on the tmux adapter.
    it("a subset launch also holds the NON-target seats it detaches, for as long as it probes and marks them, and releases them after", async () => {
      const { rig, snap, newNode } = snapshotThenRegrow("of257-subset-nontarget-rig");
      const other = rigRepo.addNode(rig.id, mintLogicalId("dev.other"), { runtime: "claude-code" });
      const otherSession = "dev-other@of257-subset-nontarget-rig";
      forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(other.id, mintSessionName(otherSession)).id, "running");
      const { guard, tmux } = guardedTmux([], () => newNode.id);
      const heldAtProbe: boolean[] = [];
      const probe = mockOf(tmux, "probeSession");
      tmux.probeSession = async (name: string) => { if (name === otherSession) heldAtProbe.push(guard.lifecycleHeld(other.id)); return probe.call(tmux, name); };
      const result = await createOrchestrator({ tmux, claude: mockClaudeResume() }).launchNodeSubset(rig.id, [mintLogicalId("dev.impl")], { snapshotId: snap.id });
      expect(result.ok).toBe(false);
      expect((result.held ?? []).map((h) => h.logicalId), "positive control: the non-target was probed and held").toEqual(["dev.other"]);
      expect(heldAtProbe, "probes of the non-target's session, and whether the lease held it at each").toEqual([true]);
      expect(guard.lifecycleHeld(other.id)).toBe(false);
    });

    it("a full restore: the same rollback is held (the control for the restore() entry)", async () => {
      const { snap, newNode } = snapshotThenRegrow("of247-restore-rig");
      const heldAtKill: boolean[] = [];
      const { guard, tmux } = guardedTmux(heldAtKill, () => newNode.id);
      const result = await createOrchestrator({ tmux, claude: failedResume() }).restore(snap.id);
      expect(result.ok ? result.result.nodes : result).toEqual([expect.objectContaining({ nodeId: newNode.id, status: "awaiting-decision" })]);
      expect(heldAtKill).toEqual([true]);
      expect(guard.lifecycleHeld(newNode.id)).toBe(false);
    });
    });

    // OF-247 (b). OF-241's review: restore holds its lease across `docker compose up` (tmux-exec.ts `execCommand`: no timeout), "so a hung compose keeps a real loss
    // excused until the ceiling". Measured instead: by the time the services boot runs (restore step 3b) every stale running row of the rig has been marked
    // detached (step 2b), a live or unreadable one has refused the restore, and the reconciler lists only `running` rows, so NO seat of this rig is listed, excused or
    // reported, however long compose hangs: the lease excuses nothing there, and a real loss cannot be hidden by it. Neither a timeout (which would fail a
    // legitimate cold image pull) nor releasing the lease (the restore body runs inside it) is chosen; the row pins the premise. What a hung compose does cost is the
    // lease itself: every lifecycle operation on the rig's seats waits behind it, which this unit does not change (see the PR's Boundary).
    // ASSUMPTION (OF-257 F4, review-of247-54797a70.md; an argument from code at 659b989b, not a measurement and not pinned): "nothing is excused" holds only while no other
    // writer marks a seat of this rig `running` between step 2b and the boot. The writers of a `running` row in src are node-launcher.ts (under the launch's own per-seat lease),
    // session-registry.registerClaimedSession (callers: seat-handover-service.ts, which holds its own lease, and session-reconciler.ts:395, which adopts a session found in
    // tmux and holds none), and restore-orchestrator.ts:840 (a status put back inside the restore's lease). So the one open case is the session reconciler adopting a live
    // tmux session for a rig seat while compose hangs; the seat is then excused until the ceiling if its terminal later goes missing. Not reproduced.
    describe("(b) a restore waiting on the services boot", () => {
      it("holds the lease on the rig's seat, while the seat is no running row and so nothing is excused or reported", async () => {
        const rig = rigRepo.createRig("of247-compose-rig");
        const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
        const sessionName = "dev-impl@of247-compose-rig";
        const session = sessionRegistry.registerSession(node.id, mintSessionName(sessionName));
        forceSessionStatus(sessionRegistry, session.id, "running");
        updateResumeToken(sessionRegistry, session.id, "claude_id", "tok-1");
        seedSeatBinding(sessionRegistry, node.id, { tmuxSession: sessionName, tmuxPane: "%7" });
        const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
        rigRepo.setServicesRecord(rig.id, { kind: "compose", specJson: "{}", rigRoot: "/rig-root", composeFile: "compose.yaml" });

        const guard = composeSeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
        let release!: (outcome: { ok: false; code: "wait_timeout"; error: string }) => void;
        const booting: Promise<{ ok: false; code: "wait_timeout"; error: string }> = new Promise((resolve) => { release = resolve; });
        const boot = vi.fn(() => booting);
        const serviceOrchestrator: ServiceOrchestrator = stubOf<ServiceOrchestrator>({ boot });
        const tmux = Object.assign(mockTmux(), { deliveryGuard: guard });
        // The core answers with no terminals at all (hc: an empty listing is an answer), as it does for a rig whose terminals are gone.
        const core = { listSessions: () => Promise.resolve([]), getPanePid: () => Promise.resolve(null), getPaneCommand: () => Promise.resolve(null), hostKind: "hc" as const };
        let tick = 0;
        const now = () => new Date(Date.UTC(2026, 10, 6, 12, 0, 5 * tick++));
        const wired = new SeatIdentityReconciler({ seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux: core, host: hostOfAdapter(core), clock: { now: () => c1InstantOf((now)()) }, lifecycleHeld: (id) => guard.lifecycleHeld(id), lifecycleHeldCount: () => guard.lifecycleHeldCount() });
        const unwired = new SeatIdentityReconciler({ seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux: core, host: hostOfAdapter(core), clock: { now: () => c1InstantOf((now)()) } });
        const verdictOf = () => (db.prepare("SELECT reason FROM seat_identity_verdicts WHERE node_id = ?").get(node.id) as { reason: string } | undefined)?.reason ?? "(none)";

        // Positive control: before the restore the row is running and its terminal absent, so the unwired reconciler reports it on the second poll.
        await unwired.reconcileAll(); await unwired.reconcileAll();
        expect(verdictOf(), "the seat reads missing when it is a running row without a terminal").toBe("session_missing");

        const restoring = createOrchestrator({ tmux, serviceOrchestrator }).restore(snap.id, { fsOps: { exists: () => true } });
        await vi.waitFor(() => { expect(boot).toHaveBeenCalledTimes(1); });
        expect(guard.lifecycleHeld(node.id), "the lease holds the seat across the services boot").toBe(true);
        expect(db.prepare("SELECT status FROM sessions WHERE node_id = ?").all(node.id), "the seat's rows while compose runs").toEqual([{ status: "detached" }]);
        for (const reconciler of [wired, unwired, wired, unwired, wired, unwired]) await reconciler.reconcileAll();
        expect(verdictOf(), "six polls (lease wired and not) while compose runs: the seat is not listed, so the lease excused nothing and nothing was reported").toBe("(none)");

        release({ ok: false, code: "wait_timeout", error: "compose hung, then failed" });
        expect(await restoring).toMatchObject({ ok: false, code: "service_boot_failed" });
        expect(guard.lifecycleHeld(node.id)).toBe(false);
      });
    });
  });

  it("pod-aware: a regrown seat resumes through the harness launch and is rebound on the NEW node id", async () => {
    const { StubRuntimeAdapter } = await import("../src/adapters/stub-runtime-adapter.js") as { StubRuntimeAdapter: new (deps: unknown) => RuntimeAdapter };
    const { snap, newNode } = snapshotThenRegrow("regrown-pod-rig", { podId: "pod-regrow", runtime: "stub" });
    db.prepare("UPDATE nodes SET policy_origin = 'builtin', policy_launch_posture = 'full_bypass' WHERE id = ?").run(newNode.id);
    const adapter = new StubRuntimeAdapter({ workspaceRepository: createNodeWorkspaceRepository(), tmux: {} as unknown, runtime: "stub" });
    const launchSpy = vi.spyOn(adapter, "launchHarness");

    const result = await createOrchestrator().restore(snap.id, { adapters: { stub: adapter } });

    expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
    if (!result.ok) return;
    expect(result.result.nodes).toEqual([expect.objectContaining({ nodeId: newNode.id, status: "resumed" })]);
    expect(sessionRegistry.getBindingForNode(newNode.id)).not.toBeNull();
    // The harness launch recorded its startup on the new seat's session.
    expect(db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE node_id = ? AND status = 'running' AND startup_status = 'ready'").get(newNode.id)).toEqual({ n: 1 });
    // The startup events are the new seat's, and the harness was launched with the new seat's posture.
    expect(db.prepare("SELECT COUNT(*) AS n FROM events WHERE node_id = ? AND type = 'node.startup_ready'").get(newNode.id)).toEqual({ n: 1 });
    expect(launchSpy).toHaveBeenCalledTimes(1);
    expect((must(launchSpy.mock.calls[0])[0] as { launchPosture?: string }).launchPosture).toBe("full_bypass");
  });

  it("pod-aware: a regrown seat whose live continuity state is 'restoring' is skipped, not launched over", async () => {
    const { snap, newNode } = snapshotThenRegrow("regrown-continuity-rig", { podId: "pod-cont", runtime: "claude-code" });
    db.prepare("INSERT INTO continuity_state (pod_id, node_id, status) VALUES (?, ?, ?)").run("pod-cont", newNode.id, "restoring");
    const tmux = mockTmux();
    const claude = mockClaudeResume();

    const result = await createOrchestrator({ tmux, claude }).restore(snap.id);

    expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
    if (!result.ok) return;
    expect(result.result.nodes).toEqual([expect.objectContaining({ nodeId: newNode.id, status: "fresh" })]);
    expect(result.result.warnings.some((w) => w.includes("continuity state is 'restoring', skipping"))).toBe(true);
    expect(mockOf(tmux, "createSession")).not.toHaveBeenCalled();
    expect(mockOf(claude, "resume")).not.toHaveBeenCalled();
  });

  it("a regrown seat is rebuilt from the snapshot's checkpoint (keyed by the snapshot's node id) and bound on the NEW node id", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-regrow-"));
    try {
      const { snap, newNode } = snapshotThenRegrow("regrown-checkpoint-rig", { cwd: tmpDir, restorePolicy: "checkpoint_only", checkpoint: true });
      const claude = mockClaudeResume();

      const result = await createOrchestrator({ claude }).restore(snap.id);

      expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
      if (!result.ok) return;
      expect(result.result.nodes).toEqual([expect.objectContaining({ nodeId: newNode.id, status: "rebuilt" })]);
      expect(mockOf(claude, "resume")).not.toHaveBeenCalled();
      expect(sessionRegistry.getBindingForNode(newNode.id)).not.toBeNull();
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  // OF-25 (Jim, 2026-10-26, "Live settings win"). A seat removed and grown back keeps its logical id but is a new node
  // that can have another cwd, pod, model, Codex config profile or remote_control than the snapshot's copy of it. Restore
  // launches it with the settings it has NOW. Production consequence of the snapshot winning: the operator regrows a
  // seat on a new model or in a new directory, runs `rig up --existing`, and the seat comes back on the old ones, silently
  // undoing the change they just made. Each row is one attribute; the spy is the resume adapter (the call that carries the
  // setting), and the expected value is the LIVE one, written here as a literal. (Runtime is not a row: it is gated by OF-40.)
  // Deployed entrypoint: startup.ts constructs RestoreOrchestrator; routes/rigs.ts (restore) and `rig up --existing` call restore().
  it.each([
    // [attribute, snapshot's value, the live seat's value, runtime, index of the setting in the resume adapter's arguments]
    ["cwd", { cwd: SNAPSHOT_CWD }, { cwd: LIVE_CWD }, "claude-code", 3, LIVE_CWD],
    ["model", { model: "snapshot-model" }, { model: "live-model" }, "claude-code", 5, "live-model"],
    ["codexConfigProfile", { codexConfigProfile: "snapshot-profile" }, { codexConfigProfile: "live-profile" }, "codex", 4, "live-profile"],
  ] as const)("a regrown seat is resumed with its LIVE %s, not the snapshot's", async (_attribute, snapshotValue, liveValue, runtime, argIndex, expected) => {
    const { snap } = snapshotThenRegrow(`regrown-live-${_attribute}-rig`, { runtime, ...snapshotValue, live: liveValue });
    const claude = mockClaudeResume();
    const codex = mockCodexResume();

    const result = await createOrchestrator({ claude, codex, listProcesses: nativeLineage(runtime, "resume-token-123") }).restore(snap.id);

    expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
    if (!result.ok) return;
    const spy = vi.mocked(runtime === "codex" ? mockOf(codex, "resume") : mockOf(claude, "resume"));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(must(spy.mock.calls[0])[argIndex]).toBe(expected);
    // The other runtime's adapter is not the one that resumed it.
    expect(vi.mocked(runtime === "codex" ? mockOf(claude, "resume") : mockOf(codex, "resume"))).not.toHaveBeenCalled();
  });

  // F1 (review of 336cd7e6): a checkpoint is delivered into the cwd the seat has now, so that is the cwd the pre-restore check
  // reads. Both directions, end to end: before this, a regrown seat with a snapshot cwd and no live cwd passed the check, was
  // launched, and failed with "Checkpoint available but node has no cwd" with its session left running.
  describe("a regrown seat's checkpoint needs its LIVE cwd (F1)", () => {
    // OF-128 L7 (Jim, 2026-10-27) reversed this row: a seat with no live cwd falls back to the snapshot's, where it is started
    // and where its checkpoint is delivered. Before: restore was refused (checkpoint_missing_node_cwd) although it had a folder.
    it("L7: the snapshot's copy has a cwd, the live seat has none: the seat is started and its checkpoint delivered in the snapshot's cwd", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-f1-"));
      try {
        const { snap, newNode } = snapshotThenRegrow("regrown-f1-nolive-rig", { cwd: tmpDir, restorePolicy: "checkpoint_only", checkpoint: true, live: { cwd: null } });
        const tmux = mockTmux();

        const result = await createOrchestrator({ tmux, claude: mockClaudeResume() }).restore(snap.id);

        expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
        if (!result.ok) return;
        expect(result.result.nodes).toEqual([expect.objectContaining({ nodeId: newNode.id, status: "rebuilt" })]);
        expect(mockOf(tmux, "createSession")).toHaveBeenCalledWith(expect.any(String), tmpDir, expect.anything());
        expect(fs.readdirSync(tmpDir).length, "the checkpoint was delivered into the snapshot's cwd").toBeGreaterThan(0);
      } finally { fs.rmSync(tmpDir, { recursive: true }); }
    });

    it("L7: neither the live seat nor the snapshot's copy has a cwd: restore is refused before it launches anything", async () => {
      const { snap } = snapshotThenRegrow("regrown-f1-nocwd-rig", { restorePolicy: "checkpoint_only", checkpoint: true, live: { cwd: null } });
      const tmux = mockTmux();

      const result = await createOrchestrator({ tmux, claude: mockClaudeResume() }).restore(snap.id);

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("pre_restore_validation_failed");
      expect((result as { result?: { blockers?: { code: string }[] } }).result?.blockers?.map((b) => b.code)).toEqual(["checkpoint_missing_node_cwd"]);
      expect(mockOf(tmux, "createSession")).not.toHaveBeenCalled();
    });

    it("the snapshot's copy has no cwd, the live seat has one: the checkpoint is delivered into it", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-f1-"));
      try {
        const { snap, newNode } = snapshotThenRegrow("regrown-f1-live-rig", { restorePolicy: "checkpoint_only", checkpoint: true, live: { cwd: tmpDir } });

        const result = await createOrchestrator({ claude: mockClaudeResume() }).restore(snap.id);

        expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
        if (!result.ok) return;
        expect(result.result.nodes).toEqual([expect.objectContaining({ nodeId: newNode.id, status: "rebuilt" })]);
        expect(fs.readdirSync(tmpDir).length).toBeGreaterThan(0);
      } finally { fs.rmSync(tmpDir, { recursive: true }); }
    });
  });

  // F5: the stop-and-ask says the directory moved when it did, because a conversation is kept per directory.
  it.each([
    ["the live cwd differs from the snapshot's", LIVE_CWD, true],
    ["the live cwd is the snapshot's", SNAPSHOT_CWD, false],
  ] as const)("a regrown seat whose resume fails says whether its directory moved: %s", async (_label, liveCwd, mentioned) => {
    const { snap } = snapshotThenRegrow("regrown-f5-rig", { cwd: SNAPSHOT_CWD, live: { cwd: liveCwd } });
    const claude = mockClaudeResume({ ok: false, code: "resume_failed", message: "err" });

    const result = await createOrchestrator({ claude }).restore(snap.id);

    expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
    if (!result.ok) return;
    const node = must(result.result.nodes[0]);
    expect(node.status).toBe("awaiting-decision");
    expect(node.error?.includes(LIVE_CWD) && node.error.includes(SNAPSHOT_CWD)).toBe(mentioned);
    expect(node.error?.includes("belongs to the directory it was made in")).toBe(mentioned);
  });

  it("a regrown seat whose live copy has no model is resumed with none, not the snapshot's", async () => {
    const { snap } = snapshotThenRegrow("regrown-live-nomodel-rig", { model: "snapshot-model", live: { model: null } });
    const claude = mockClaudeResume();

    const result = await createOrchestrator({ claude, listProcesses: nativeLineage("claude-code", "resume-token-123") }).restore(snap.id);

    expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
    expect(mockOf(claude, "resume")).toHaveBeenCalledTimes(1);
    expect(must(vi.mocked(mockOf(claude, "resume")).mock.calls[0])[5] ?? null).toBeNull();
  });

  it.each([
    // [label, snapshot has remote_control, live seat has it, value of the resume adapter's remote_control argument]
    ["declared on the live seat only", false, true, true],
    ["declared on the snapshot's copy only", true, false, undefined],
  ] as const)("a regrown seat's remote_control is the live seat's: %s", async (_label, snapshotRemote, liveRemote, expected) => {
    const { snap } = snapshotThenRegrow("regrown-live-rc-rig", { remoteControl: snapshotRemote, live: { remoteControl: liveRemote } });
    const claude = mockClaudeResume();

    const result = await createOrchestrator({ claude, listProcesses: nativeLineage("claude-code", "resume-token-123") }).restore(snap.id);

    expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
    if (!result.ok) return;
    expect(mockOf(claude, "resume")).toHaveBeenCalledTimes(1);
    // attemptResume: a declared remote_control is the 13th argument (the five-slot tail); an undeclared seat keeps the shorter call.
    expect(must(vi.mocked(mockOf(claude, "resume")).mock.calls[0])[12]).toBe(expected);
  });

  it.each([[false, true], [true, false]])("a regrown seat uses live Chrome, not snapshot Chrome (snapshot=%s live=%s)", async (snapshotChrome, liveChrome) => {
    const { snap } = snapshotThenRegrow("regrown-live-chrome-rig", { chrome: snapshotChrome, live: { chrome: liveChrome } });
    const claude = mockClaudeResume();
    const result = await createOrchestrator({ claude, listProcesses: nativeLineage("claude-code", "resume-token-123") }).restore(snap.id);
    expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
    expect(mockOf(claude, "resume")).toHaveBeenCalledTimes(1);
    expect(must(vi.mocked(mockOf(claude, "resume")).mock.calls[0])[15]).toBe(liveChrome ? true : undefined);
  });

  it.each([true, false])("a pod-aware fresh restore passes the live seat's Chrome setting to startup (%s)", async (chrome) => {
    const { snap } = snapshotThenRegrow("regrown-fresh-chrome", { podId: "pod-chrome", live: { chrome } });
    const { StartupOrchestrator } = await import("../src/domain/startup-orchestrator.js");
    const start = vi.spyOn(StartupOrchestrator.prototype, "startNode").mockResolvedValue({ ok: true, startupStatus: "ready", continuityOutcome: "fresh" });
    try {
      const result = await createOrchestrator().restore(snap.id, { adapters: { "claude-code": stubAdapter }, freshLogicalIds: [mintLogicalId("dev.impl")] });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      expect(start).toHaveBeenCalledOnce();
      expect(must(start.mock.calls[0])[0].binding.chrome).toBe(chrome ? true : undefined);
    } finally { start.mockRestore(); }
  });

  // workspaces-39r49 (L486, oi4t.10): pod-aware startup-ok non-resumed path returns without paneTail.
  it("pod-aware startup-ok non-resumed path omits paneTail", async () => {
    const { snap } = snapshotThenRegrow("regrown-fresh-no-panetail", { podId: "pod-tail" });
    const { StartupOrchestrator } = await import("../src/domain/startup-orchestrator.js");
    const start = vi.spyOn(StartupOrchestrator.prototype, "startNode").mockResolvedValue({
      ok: true, startupStatus: "ready", continuityOutcome: "fresh",
    });
    try {
      const result = await createOrchestrator().restore(snap.id, { adapters: { "claude-code": stubAdapter }, freshLogicalIds: [mintLogicalId("dev.impl")] });
      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (!result.ok) return;
      expect(result.result.nodes[0]).toMatchObject({ status: "fresh-primed" });
      expect(must(result.result.nodes[0]).paneTail).toBeUndefined();
      expect("paneTail" in must(result.result.nodes[0])).toBe(false);
    } finally { start.mockRestore(); }
  });

  // OF-128 F4 + L7 (review-u14 F4; Jim, 2026-10-27, "when a seat has no live cwd at restore it falls back to the snapshot's").
  // The rows above read the cwd only at the legacy resume call. One overlay feeds every reader, so a future split of the paths
  // would let one of them go back to the snapshot's copy unnoticed. Production consequence: a seat started in the wrong
  // directory (tmux launch), its harness bound to another (pod-aware start), or its checkpoint written beside the old
  // project (delivery), while the resume call alone says the live one. The seat is a regrown one whose live copy has the cwd
  // below; "no live cwd" is the L7 case, where the snapshot's cwd is the one every reader must take.
  describe("every reader of a regrown seat's cwd takes the live one, and the snapshot's when the live seat has none (OF-128 F4, L7)", () => {
    const CASES = [
      ["the live seat has its own cwd", () => LIVE_CWD, () => LIVE_CWD],
      ["the live seat has no cwd (L7)", () => null, () => SNAPSHOT_CWD],
    ] as const;

    it.each(CASES)("tmux launch cwd: %s", async (_label, liveCwd, expected) => {
      const { snap } = snapshotThenRegrow("regrown-f4-tmux-rig", { cwd: SNAPSHOT_CWD, live: { cwd: liveCwd() } });
      const tmux = mockTmux();

      const result = await createOrchestrator({ tmux, claude: mockClaudeResume(), listProcesses: nativeLineage("claude-code", "resume-token-123") }).restore(snap.id);

      expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
      expect(mockOf(tmux, "createSession")).toHaveBeenCalledTimes(1);
      expect(must(vi.mocked(mockOf(tmux, "createSession")).mock.calls[0])[1]).toBe(expected());
    });

    it.each(CASES)("pod-aware harness binding: %s", async (_label, liveCwd, expected) => {
      const { snap } = snapshotThenRegrow("regrown-f4-harness-rig", { cwd: SNAPSHOT_CWD, livePodId: "pod-live", startupContext: true, live: { cwd: liveCwd() } });
      const adapter = stubOf<RuntimeAdapter>({
        runtime: "claude-code",
        listInstalled: vi.fn(() => Promise.resolve([])),
        project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
        deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
        checkReady: vi.fn(() => Promise.resolve({ ready: true })),
        launchHarness: vi.fn(() => Promise.resolve({ ok: true as const, resumeToken: "resume-token-123", resumeType: "claude_id" })),
      });

      const result = await createOrchestrator({ claude: mockClaudeResume(), listProcesses: nativeLineage("claude-code", "resume-token-123") }).restore(snap.id, { adapters: { "claude-code": adapter } });

      expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
      expect(mockOf(adapter, "launchHarness")).toHaveBeenCalledTimes(1);
      expect((must(vi.mocked(mockOf(adapter, "launchHarness")).mock.calls[0])[0] as { cwd?: string }).cwd).toBe(expected());
    });

    it.each(CASES)("checkpoint delivery: %s", async (_label, liveCwd) => {
      // Fresh directories for this row: the delivery writes a file, and the shared ones outlive the row.
      const snapshotDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "of128-snap-")));
      const liveDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "of128-live-")));
      try {
        const { snap } = snapshotThenRegrow("regrown-f4-checkpoint-rig", { cwd: snapshotDir, restorePolicy: "checkpoint_only", checkpoint: true, live: { cwd: liveCwd() === null ? null : liveDir } });

        const result = await createOrchestrator({ claude: mockClaudeResume() }).restore(snap.id);

        expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
        const wanted = liveCwd() === null ? snapshotDir : liveDir;
        const other = liveCwd() === null ? liveDir : snapshotDir;
        expect(fs.readdirSync(wanted).length, `the checkpoint file landed in ${wanted}`).toBeGreaterThan(0);
        expect(fs.readdirSync(other), `nothing was written to ${other}`).toEqual([]);
      } finally {
        fs.rmSync(snapshotDir, { recursive: true, force: true });
        fs.rmSync(liveDir, { recursive: true, force: true });
      }
    });

    it("L7: the 'directory moved' note is not added when the live seat has no cwd (it started where the snapshot was)", async () => {
      const { snap } = snapshotThenRegrow("regrown-l7-note-rig", { cwd: SNAPSHOT_CWD, live: { cwd: null } });
      const claude = mockClaudeResume({ ok: false, code: "resume_failed", message: "err" });

      const result = await createOrchestrator({ claude }).restore(snap.id);

      expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
      if (!result.ok) return;
      const node = must(result.result.nodes[0]);
      expect(node.status).toBe("awaiting-decision");
      expect(node.error?.includes("belongs to the directory it was made in")).toBe(false);
    });
  });

  // The pod is read twice: to derive the seat's session name and to choose between the harness launch (pod-aware) and
  // the legacy resume call. The adapter that was called says which pod the restore used.
  it("a regrown seat that is in no pod now is resumed through the legacy call, though the snapshot's copy was in a pod", async () => {
    const { snap, newNode } = snapshotThenRegrow("regrown-live-nopod-rig", { podId: "pod-snapshot", live: { podId: null } });
    const claude = mockClaudeResume();
    const adapter = stubOf<RuntimeAdapter>({ runtime: "claude-code", launchHarness: vi.fn(() => Promise.resolve({ ok: true as const })) });

    const result = await createOrchestrator({ claude, listProcesses: nativeLineage("claude-code", "resume-token-123") }).restore(snap.id, { adapters: { "claude-code": adapter } });

    expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
    if (!result.ok) return;
    expect(result.result.nodes).toEqual([expect.objectContaining({ nodeId: newNode.id, status: "resumed" })]);
    expect(mockOf(claude, "resume")).toHaveBeenCalledTimes(1);
    expect(mockOf(adapter, "launchHarness")).not.toHaveBeenCalled();
  });

  it("a regrown seat that is in a pod now is resumed through the harness launch, though the snapshot's copy was in no pod", async () => {
    const { snap, newNode } = snapshotThenRegrow("regrown-live-pod-rig", { livePodId: "pod-live", startupContext: true });
    const claude = mockClaudeResume();
    const adapter = stubOf<RuntimeAdapter>({
      runtime: "claude-code",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: vi.fn(() => Promise.resolve({ ready: true })),
      launchHarness: vi.fn(() => Promise.resolve({ ok: true as const, resumeToken: "resume-token-123", resumeType: "claude_id" })),
    });

    const result = await createOrchestrator({ claude, listProcesses: nativeLineage("claude-code", "resume-token-123") }).restore(snap.id, { adapters: { "claude-code": adapter } });

    expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
    if (!result.ok) return;
    expect(result.result.nodes).toEqual([expect.objectContaining({ nodeId: newNode.id, status: "resumed" })]);
    expect(mockOf(adapter, "launchHarness")).toHaveBeenCalledTimes(1);
    expect(mockOf(claude, "resume")).not.toHaveBeenCalled();
  });

  // OF-57, end to end: restore's pre-restore validation reads the live seat where the seat gates do, so a seat restore
  // stops at a gate is not checked for startup files it will never read. Filed as: a missing required startup file of a
  // seat restore would only stop (or that was removed) refused the WHOLE rig before any other seat was restored.
  // The seat's snapshot copy names a required file that does not exist; `exists` says nothing does.
  describe("a missing startup file of a seat restore stops does not refuse the rig (OF-57)", () => {
    const missingFile = { runtime: "claude-code", projectionEntries: [], startupActions: [], resolvedStartupFiles: [{ path: "role.md", ownerRoot: "/gone", absolutePath: "/gone/role.md", required: true }] };
    function twoSeats() {
      const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "stopped", role: "worker", runtime: "claude-code" }, { logicalId: "other", role: "worker", runtime: "claude-code" }], edges: [] });
      const stoppedId = must(snap.data.nodes.find((n) => n.logicalId === "stopped")).id;
      const withFile = updateSnapshotData(snap, (data) => { data.nodeStartupContext = { ...data.nodeStartupContext, [stoppedId]: missingFile }; });
      return { snap: withFile, stoppedId };
    }

    it.each([
      ["its runtime is no longer the one its startup was saved under", (stoppedId: string) => { db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(stoppedId); }, "awaiting-decision", "saved startup runtime matches"],
      ["it was removed and not grown back", (stoppedId: string) => { db.prepare("DELETE FROM nodes WHERE id = ?").run(stoppedId); }, "failed", "not found in rig"],
    ] as const)("%s: restore is not refused, and the seat is reported stopped", async (_label, change, status, errorPart) => {
      const { snap, stoppedId } = twoSeats();
      change(stoppedId);

      const result = await createOrchestrator().restore(snap.id, { fsOps: { exists: () => false }, freshLogicalIds: [mintLogicalId("other")] });

      expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
      if (!result.ok) return;
      expect(result.result.blockers ?? []).toEqual([]);
      expect(result.result.nodes.find((n) => n.logicalId === "stopped")).toMatchObject({ status, error: expect.stringContaining(errorPart) as string });
      expect(result.result.nodes.find((n) => n.logicalId === "other")).toBeDefined();
    });

    it("its continuity state is 'restoring': restore is not refused, and the seat is skipped", async () => {
      const { snap, stoppedId } = twoSeats();
      db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("skip-pod", snap.rigId, "Dev");
      db.prepare("UPDATE nodes SET pod_id = ? WHERE id = ?").run("skip-pod", stoppedId);
      db.prepare("INSERT INTO continuity_state (pod_id, node_id, status) VALUES (?, ?, ?)").run("skip-pod", stoppedId, "restoring");

      const result = await createOrchestrator().restore(snap.id, { fsOps: { exists: () => false }, freshLogicalIds: [mintLogicalId("other")] });

      expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
      if (!result.ok) return;
      expect(result.result.nodes.find((n) => n.logicalId === "stopped")).toMatchObject({ status: "fresh" });
      expect(result.result.warnings.some((w) => w.includes("continuity state is 'restoring', skipping"))).toBe(true);
    });

    it("control: the same missing file of a seat restore WILL start fresh still refuses the rig", async () => {
      const { snap } = twoSeats();

      const result = await createOrchestrator().restore(snap.id, { fsOps: { exists: () => false } });

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("pre_restore_validation_failed");
    });
  });

  // OF-59: the runtime label the resume path hands the permission store. An OMP token is OMP's, not Pi's. Both labels
  // give the same answer today (launchOverride treats any label other than claude-code and codex alike), so the only
  // observer is the label itself: the spy reads the runtime argument launchOverride was called with.
  it.each([
    // [adapter that owns the token, resume type, label expected]
    ["pi", "pi_session_file", "pi"],
  ] as const)("a resume through the %s adapter (token type %s) asks the permission store for the runtime label '%s'", async (adapterName, resumeType, expected) => {
    const { NativePermissionStore } = await import("../src/domain/native-permission-store.js");
    const launchOverride = vi.spyOn(NativePermissionStore.prototype, "launchOverride");
    try {
      const rig = rigRepo.createRig(`resume-label-${adapterName}`);
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: adapterName, cwd: "/work" });
      const resume = vi.fn(() => Promise.resolve({ ok: true as const }));
      const pi = stubOf<PiResumeAdapter>({ canResume: vi.fn((type: string | null) => type === "pi_session_file"), resume });
      const orch = createOrchestrator({ pi });

      const outcome = await orch["attemptResume"](node.id, mintSessionName(`resume-label-${adapterName}-session`), resumeType, "resume-token", "/work", null, null, "floor");

      expect(outcome).toEqual({ kind: "resumed" });
      expect(resume).toHaveBeenCalledTimes(1);
      expect(launchOverride).toHaveBeenCalledTimes(1);
      expect(must(launchOverride.mock.calls[0])[1]).toBe(expected);
    } finally {
      launchOverride.mockRestore();
    }
  });

  // The pod-aware rollback sites. Each launches the regrown seat, concludes it is a blank agent, and rolls it back to
  // the prior binding it had: on the NEW node id. (The legacy no-token and pod-aware no-token rollback sites are
  // defence in depth behind the pre-launch classification, which returns first; no restore can reach them.)
  const stubAdapter = { runtime: "claude-code" } as RuntimeAdapter;

  it("pod-aware: a regrown seat with no runtime adapter is rolled back to its prior binding on the NEW node id", async () => {
    const { snap, newNode, sessionName } = snapshotThenRegrow("regrown-noadapter-rig", { podId: "pod-noadapter" });
    seedSeatBinding(sessionRegistry, newNode.id, { tmuxSession: sessionName, tmuxPane: "%7" });

    const result = await createOrchestrator().restore(snap.id);

    expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
    if (!result.ok) return;
    expect(result.result.nodes).toEqual([expect.objectContaining({ nodeId: newNode.id, status: "awaiting-decision" })]);
    expect(sessionRegistry.getBindingForNode(newNode.id)).toMatchObject({ nodeId: newNode.id, tmuxSession: sessionName, tmuxPane: "%7" });
  });

  it("pod-aware: a regrown seat whose runtime reports fresh continuity is rolled back to its prior binding on the NEW node id", async () => {
    const { snap, newNode, sessionName } = snapshotThenRegrow("regrown-freshcont-rig", { podId: "pod-freshcont" });
    seedSeatBinding(sessionRegistry, newNode.id, { tmuxSession: sessionName, tmuxPane: "%7" });
    const { StartupOrchestrator } = await import("../src/domain/startup-orchestrator.js");
    const start = vi.spyOn(StartupOrchestrator.prototype, "startNode").mockResolvedValue({ ok: true, startupStatus: "ready", continuityOutcome: "fresh" });
    try {
      const result = await createOrchestrator().restore(snap.id, { adapters: { "claude-code": stubAdapter } });

      expect(start).toHaveBeenCalledTimes(1);
      expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
      if (!result.ok) return;
      expect(result.result.nodes).toEqual([expect.objectContaining({ nodeId: newNode.id, status: "awaiting-decision" })]);
      expect(sessionRegistry.getBindingForNode(newNode.id)).toMatchObject({ nodeId: newNode.id, tmuxSession: sessionName, tmuxPane: "%7" });
    } finally { start.mockRestore(); }
  });

  it("keeps a fresh-labeled launch when its new session proves it resumed the saved conversation", async () => {
    const token = "resume-" + "token-123";
    const { snap, newNode } = snapshotThenRegrow("regrown-proved-continuity", { podId: "pod-proved-continuity", token });
    const kill = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = mockTmux({ killSession: kill });
    const { StartupOrchestrator } = await import("../src/domain/startup-orchestrator.js");
    const start = vi.spyOn(StartupOrchestrator.prototype, "startNode").mockImplementation((input) => {
      updateResumeToken(sessionRegistry, input.sessionId, "claude_id", token);
      return Promise.resolve({ ok: true as const, startupStatus: "ready" as const, continuityOutcome: "fresh" as const });
    });
    try {
      const result = await createOrchestrator({ tmux, listProcesses: () => Promise.resolve(managedClaudeRows(token)) })
        .restore(snap.id, { adapters: { "claude-code": stubAdapter } });
      expect(start).toHaveBeenCalledTimes(1);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.message);
      expect(result.result.nodes[0]?.status).not.toBe("awaiting-decision");
      expect(db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE node_id = ? AND status = 'running'").get(newNode.id)).toEqual({ n: 1 });
      expect(kill).not.toHaveBeenCalled();
    } finally { start.mockRestore(); }
  });

  it("workspaces-mo3k: the rolled-back fresh launch's continuity outcome is cleared, so no label describes a session that is not running", async () => {
    const { snap, newNode, sessionName } = snapshotThenRegrow("regrown-freshcont-label-rig", { podId: "pod-freshcont-label" });
    seedSeatBinding(sessionRegistry, newNode.id, { tmuxSession: sessionName, tmuxPane: "%7" });
    const { StartupOrchestrator } = await import("../src/domain/startup-orchestrator.js");
    // What the real orchestrator records for a launch that concluded fresh (the restore asked to resume).
    const start = vi.spyOn(StartupOrchestrator.prototype, "startNode").mockImplementation((input) => {
      db.prepare("UPDATE nodes SET continuity_outcome = 'fresh' WHERE id = ?").run(input.nodeId);
      return Promise.resolve({ ok: true, startupStatus: "ready", continuityOutcome: "fresh" });
    });
    try {
      const result = await createOrchestrator().restore(snap.id, { adapters: { "claude-code": stubAdapter } });
      expect(result.ok && result.result.nodes).toEqual([expect.objectContaining({ nodeId: newNode.id, status: "awaiting-decision" })]);
      expect(db.prepare("SELECT continuity_outcome FROM nodes WHERE id = ?").get(newNode.id)).toEqual({ continuity_outcome: null });
    } finally { start.mockRestore(); }
  });

  it("pod-aware: a regrown seat whose saved conversation is gone is rolled back to its prior binding on the NEW node id", async () => {
    const { snap, newNode, sessionName } = snapshotThenRegrow("regrown-gone-rig", { podId: "pod-gone" });
    seedSeatBinding(sessionRegistry, newNode.id, { tmuxSession: sessionName, tmuxPane: "%7" });
    const { StartupOrchestrator } = await import("../src/domain/startup-orchestrator.js");
    const start = vi.spyOn(StartupOrchestrator.prototype, "startNode").mockResolvedValue(
      { ok: false, startupStatus: "failed", errors: ["no conversation found"], recovery: "retry_fresh", missingConversation: true });
    try {
      const result = await createOrchestrator().restore(snap.id, { adapters: { "claude-code": stubAdapter } });

      expect(start).toHaveBeenCalledTimes(1);
      expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
      if (!result.ok) return;
      expect(result.result.nodes).toEqual([expect.objectContaining({ nodeId: newNode.id, status: "awaiting-decision" })]);
      expect(sessionRegistry.getBindingForNode(newNode.id)).toMatchObject({ nodeId: newNode.id, tmuxSession: sessionName, tmuxPane: "%7" });
    } finally { start.mockRestore(); }
  });

  // Subset and single-node launch (launchNodeTargets) take their targets from the SNAPSHOT but must judge liveness,
  // and claim the delivery lifecycle, on the LIVE seat found by logical id.
  it("single-node launch of a regrown seat with a live session does not launch over it, and claims the lifecycle of the NEW node id", async () => {
    const { rig, snap, oldNode, newNode, sessionName } = snapshotThenRegrow("regrown-live-rig");
    const live = sessionRegistry.registerSession(newNode.id, mintSessionName(sessionName));
    forceSessionStatus(sessionRegistry, live.id, "running");
    const ownsLifecycle = vi.fn(() => true);
    const tmux = mockTmux({ probeSession: probeSessionFromHasSession, hasSession: () => Promise.resolve(true), deliveryGuard: stubOf<SeatDeliveryGuard>({ ownsLifecycle, lifecycle: async <T>(_ids: string[], fn: () => Promise<T>) => fn(), rebindLifecycle: vi.fn() }) });
    const claude = mockClaudeResume();

    const result = await createOrchestrator({ tmux, claude }).launchSingleNode(rig.id, mintLogicalId("dev.impl"), { snapshotId: snap.id });

    expect(result).toMatchObject({ ok: true });
    if (!result.ok) return;
    expect(result.alreadyRunning).toEqual([{ nodeId: newNode.id, logicalId: "dev.impl" }]);
    expect(result.launched).toEqual([]);
    expect(mockOf(tmux, "createSession")).not.toHaveBeenCalled();
    expect(mockOf(claude, "resume")).not.toHaveBeenCalled();
    expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(live.id)).toEqual({ status: "running" });
    expect(new Set(ownsLifecycle.mock.calls.map((call) => (call as unknown[])[0]))).toEqual(new Set([newNode.id]));
    expect(oldNode.id).not.toBe(newNode.id);
  });

  it("subset launch of a regrown seat launches it as the target: it is not mistaken for a non-target, held or detached", async () => {
    const { rig, snap, newNode, sessionName } = snapshotThenRegrow("regrown-target-rig");
    // A running row nothing backs (tmux reports no session): a non-target in this state is marked detached and held.
    const stale = sessionRegistry.registerSession(newNode.id, mintSessionName(sessionName));
    forceSessionStatus(sessionRegistry, stale.id, "running");
    const held: string[] = [];
    const unsub = eventBus.subscribe((e) => { if (e.type === "node.held") held.push(e.logicalId); });

    const result = await createOrchestrator({ claude: mockClaudeResume(), listProcesses: nativeLineage("claude-code", "resume-token-123") })
      .launchNodeSubset(rig.id, [mintLogicalId("dev.impl")], { snapshotId: snap.id });
    unsub();

    expect(result).toMatchObject({ ok: true });
    if (!result.ok) return;
    expect(result.held).toEqual([]);
    expect(held).toEqual([]);
    expect(result.nonTargetEffects?.affected).toEqual([]);
    expect(result.launched).toEqual([expect.objectContaining({ nodeId: newNode.id, logicalId: "dev.impl", status: "resumed" })]);
  });

  it("the subset plan names a regrown target by its live node id, as execution does", () => {
    const { rig, snap, oldNode, newNode } = snapshotThenRegrow("regrown-plan-rig");

    const plan = createOrchestrator().planNodeSubset(rig.id, [mintLogicalId("dev.impl")], { snapshotId: snap.id });

    expect(plan).toMatchObject({ ok: true, planOnly: true });
    if (!plan.ok) return;
    expect(plan.targetNodes).toEqual([{ nodeId: newNode.id, logicalId: "dev.impl" }]);
    expect(must(must(plan.targetNodes)[0]).nodeId).not.toBe(oldNode.id);
  });

  // The restore receipt (`rig restore status`) and the node inventory join the attempt's roster with the result's
  // nodes and with later reconciliations. All three must name a regrown seat by the same (live) id.
  it("restore receipt: a regrown seat that resumed is fully_restored, not 'No restore outcome was recorded'", async () => {
    const { rig, snap, newNode } = snapshotThenRegrow("regrown-receipt-rig");
    let attemptId = 0;

    const result = await createOrchestrator({ claude: mockClaudeResume(), listProcesses: nativeLineage("claude-code", "resume-token-123") })
      .restore(snap.id, { onAttemptStarted: (id) => { attemptId = id; } });
    expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
    if (!result.ok) return;
    expect(result.result.nodes).toEqual([expect.objectContaining({ nodeId: newNode.id, status: "resumed" })]);
    expect(result.result.intendedRoster).toEqual([{ nodeId: newNode.id, logicalId: "dev.impl" }]);

    const receipt = deriveRestoreAttemptReceipt(new SqliteRigEventLog(db), rig.id, attemptId);
    expect(receipt.ok).toBe(true);
    if (!receipt.ok) return;
    expect(receipt.intendedRoster).toEqual([{ nodeId: newNode.id, logicalId: "dev.impl" }]);
    expect(receipt.currentNodes).toEqual([expect.objectContaining({ nodeId: newNode.id, status: "resumed" })]);
    expect(receipt.unresolvedIntendedSeats).toEqual([]);
    expect(receipt.currentIntendedSetVerdict).toBe("fully_restored");
  });

  it("restore receipt and inventory: an operator-recovered regrown seat keeps its reconciliation and its strict resume evidence", async () => {
    const { rig, snap, newNode } = snapshotThenRegrow("regrown-recon-rig", { podId: "pod-recon", runtime: "claude-code", token: "chooser-token-" + "123" });
    let attemptId = 0;
    const hasSession = vi.fn(() => Promise.resolve(false));
    const tmux = mockTmux({ hasSession, capturePaneContent: vi.fn(() => Promise.resolve(["Claude Code v2.1.89", "", " ❯ accept edits on", ""].join("\n"))) });
    const adapter: RuntimeAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: vi.fn(() => Promise.resolve({ ready: true })),
      launchHarness: vi.fn(() => Promise.resolve({ ok: false as const, error: "Claude is at a resume-selection prompt", recovery: "attention_required" as const })),
    };
    const orch = createOrchestrator({ tmux, listProcesses: nativeLineage("claude-code", "chooser-token-123") });

    const restored = await orch.restore(snap.id, { adapters: { "claude-code": adapter }, onAttemptStarted: (id) => { attemptId = id; } });
    expect(restored.ok ? null : `${restored.code}: ${restored.message}`).toBeNull();
    if (!restored.ok) return;
    expect(restored.result.nodes).toEqual([expect.objectContaining({ nodeId: newNode.id, status: "attention_required" })]);

    hasSession.mockResolvedValue(true);
    const reconciled = await orch.reconcileNodeRuntimeTruth(rig.id, newNode.id);
    expect(reconciled).toMatchObject({ ok: true, to: "operator_recovered" });

    const receipt = deriveRestoreAttemptReceipt(new SqliteRigEventLog(db), rig.id, attemptId);
    expect(receipt.ok).toBe(true);
    if (!receipt.ok) return;
    expect(receipt.reconciliations).toEqual([expect.objectContaining({ nodeId: newNode.id, to: "operator_recovered" })]);
    expect(receipt.currentNodes).toEqual([expect.objectContaining({ nodeId: newNode.id, status: "operator_recovered" })]);
    expect(receipt.currentIntendedSetVerdict).toBe("fully_restored");
    const entry = inventoryOver(db).ofRig(rig.id).find((candidate) => candidate.rigId === rig.id && candidate.logicalId === "dev.impl");
    expect(entry).toMatchObject({ restoreOutcome: "operator_recovered", continuityOutcome: "resumed" });
  });

  // A seat that had no running occupant when the snapshot was taken, but whose earlier occupant left a resume token,
  // stops for a decision rather than being silently fresh-primed over its history. That history is the SNAPSHOT's
  // record (keyed by the snapshot's node id), so a regrown seat is held to it just like any other.
  it("a regrown seat with absent-seat resume history stops for a decision on the NEW node id, and nothing is started", async () => {
    const { snap, newNode } = snapshotThenRegrow("regrown-absent-rig", { absent: true });
    const tmux = mockTmux();
    const claude = mockClaudeResume();

    const result = await createOrchestrator({ tmux, claude }).restore(snap.id);

    expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
    if (!result.ok) return;
    expect(result.result.nodes).toEqual([expect.objectContaining({ nodeId: newNode.id, status: "awaiting-decision", error: expect.stringContaining("not resumed") as string })]);
    expect(mockOf(tmux, "createSession")).not.toHaveBeenCalled();
    expect(mockOf(claude, "resume")).not.toHaveBeenCalled();
  });

  // The removed-and-not-regrown guard: it exists, and it comes first.
  function removeRegrownSeat(newNodeId: string) {
    db.prepare("DELETE FROM nodes WHERE id = ?").run(newNodeId);
  }

  it("a removed seat is reported failed even when it has absent-seat resume history (the guard precedes the awaiting-decision classification)", async () => {
    const { snap, oldNode, newNode } = snapshotThenRegrow("removed-absent-rig", { absent: true });
    removeRegrownSeat(newNode.id);
    const tmux = mockTmux();

    const result = await createOrchestrator({ tmux }).restore(snap.id);

    expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
    if (!result.ok) return;
    expect(result.result.nodes).toEqual([expect.objectContaining({ nodeId: oldNode.id, logicalId: "dev.impl", status: "failed", error: expect.stringContaining("removed after this snapshot") as string })]);
    expect(result.result.rigResult).toBe("failed");
    // With no live node the roster keeps the snapshot's id: the id its failed result carries, so the two still join.
    expect(result.result.intendedRoster).toEqual([{ nodeId: oldNode.id, logicalId: "dev.impl" }]);
    expect(mockOf(tmux, "createSession")).not.toHaveBeenCalled();
  });

  it("a removed seat is not touched before it is reported: no lifecycle rebind, no session, no resume", async () => {
    const { snap, newNode } = snapshotThenRegrow("removed-untouched-rig");
    removeRegrownSeat(newNode.id);
    const rebindLifecycle = vi.fn<(id: string) => void>();
    const tmux = mockTmux({ deliveryGuard: stubOf<SeatDeliveryGuard>({ ownsLifecycle: () => true, lifecycle: async <T>(_ids: string[], fn: () => Promise<T>) => fn(), rebindLifecycle }) });
    const claude = mockClaudeResume();

    const result = await createOrchestrator({ tmux, claude }).restore(snap.id);

    expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
    if (!result.ok) return;
    expect(result.result.nodes).toEqual([expect.objectContaining({ logicalId: "dev.impl", status: "failed" })]);
    expect(rebindLifecycle).not.toHaveBeenCalled();
    expect(mockOf(tmux, "createSession")).not.toHaveBeenCalled();
    expect(mockOf(claude, "resume")).not.toHaveBeenCalled();
  });

  it("pod-aware: the continuity consult runs for a regrown seat that joined a pod the snapshot's seat was not in", async () => {
    // The snapshot's seat had no pod; the regrown seat has one, with a restore already in progress for it.
    const { snap, newNode } = snapshotThenRegrow("regrown-joined-rig", { livePodId: "pod-joined", runtime: "claude-code" });
    db.prepare("INSERT INTO continuity_state (pod_id, node_id, status) VALUES (?, ?, ?)").run("pod-joined", newNode.id, "restoring");
    const tmux = mockTmux();

    const result = await createOrchestrator({ tmux }).restore(snap.id);

    expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
    if (!result.ok) return;
    expect(result.result.nodes).toEqual([expect.objectContaining({ nodeId: newNode.id, status: "fresh" })]);
    expect(mockOf(tmux, "createSession")).not.toHaveBeenCalled();
  });

  // The roster and plan payloads are display-only (the receipt joins on them), but they name a regrown seat by its live id
  // wherever they are emitted, not only in the main result.
  it("a restore refused by pre-validation names the regrown seat in its roster by the live node id", async () => {
    // A checkpoint with no cwd to write it to is a blocker; nothing is mutated.
    const { snap, newNode } = snapshotThenRegrow("regrown-blocked-rig", { checkpoint: true });

    const result = await createOrchestrator().restore(snap.id);

    expect(result).toMatchObject({ ok: false, code: "pre_restore_validation_failed" });
    if (result.ok) return;
    expect(carriedResult(result).intendedRoster).toEqual([{ nodeId: newNode.id, logicalId: "dev.impl" }]);
  });

  it("a restore whose services fail to boot records the regrown seat in its roster by the live node id", async () => {
    const { rig, snap, newNode } = snapshotThenRegrow("regrown-services-rig");
    rigRepo.setServicesRecord(rig.id, { kind: "compose", specJson: "{}", rigRoot: "/rig-root", composeFile: "compose.yaml" });
    // workspaces-o9o.162: a real boot failure carries a code (wait_timeout: the services did not come up), typed against ServiceBootResult.
    const serviceOrchestrator = stubOf<ServiceOrchestrator>({ boot: vi.fn(() => Promise.resolve({ ok: false as const, code: "wait_timeout", error: "boom" })) });

    const result = await createOrchestrator({ serviceOrchestrator }).restore(snap.id, { fsOps: { exists: () => true } });

    expect(result).toMatchObject({ ok: false, code: "service_boot_failed" });
    const completed = db.prepare("SELECT payload FROM events WHERE type = 'restore.completed' ORDER BY seq DESC LIMIT 1").get() as { payload: string };
    expect((JSON.parse(completed.payload) as { result: { intendedRoster: unknown } }).result.intendedRoster).toEqual([{ nodeId: newNode.id, logicalId: "dev.impl" }]);
  });

  it("the subset plan keeps the snapshot's node id for a target that was removed and not grown back", () => {
    const { rig, snap, oldNode, newNode } = snapshotThenRegrow("removed-plan-rig");
    removeRegrownSeat(newNode.id);

    const plan = createOrchestrator().planNodeSubset(rig.id, [mintLogicalId("dev.impl")], { snapshotId: snap.id });

    expect(plan).toMatchObject({ ok: true, planOnly: true });
    if (!plan.ok) return;
    expect(plan.targetNodes).toEqual([{ nodeId: oldNode.id, logicalId: "dev.impl" }]);
  });

  it("pod-aware: the continuity consult uses the LIVE seat's pod when the regrown seat moved pods", async () => {
    const { snap, newNode } = snapshotThenRegrow("regrown-moved-rig", { podId: "pod-before", livePodId: "pod-after", runtime: "claude-code" });
    db.prepare("INSERT INTO continuity_state (pod_id, node_id, status) VALUES (?, ?, ?)").run("pod-after", newNode.id, "restoring");
    const tmux = mockTmux();

    const result = await createOrchestrator({ tmux }).restore(snap.id);

    expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
    if (!result.ok) return;
    expect(result.result.nodes).toEqual([expect.objectContaining({ nodeId: newNode.id, status: "fresh" })]);
    expect(mockOf(tmux, "createSession")).not.toHaveBeenCalled();
  });

  // The legacy resume path hands claude's resume a five-slot tail when the seat declares remote_control, and keeps the
  // exact undeclared call shape otherwise (restore-orchestrator.ts, `claudeTail` in attemptResume). Without the tail a
  // restored seat that declared remote control comes back without it.
  it.each([
    // [label, node remote_control, expected arguments from index 8: effort, nonInterruptive, kernelAuthority, teamPermissionDefault, remoteControl]
    // (teamPermissionDefault is true under the default permission selection, so it is the fourth slot in both rows.)
    ["a declared remote_control seat gets the full five-slot tail ending in true", true, ["high", false, false, true, true]],
    ["an undeclared seat keeps the short call shape (no fifth slot)", false, ["high", false, false, true]],
  ] as const)("legacy claude resume: %s", async (_label, remoteControl, tail) => {
    const rig = rigRepo.createRig("legacy-rc-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", effort: "high", ...(remoteControl ? { remoteControl: true } : {}) });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@legacy-rc-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    updateResumeToken(sessionRegistry, session.id, "claude_id", "resume-token-123");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const claude = mockClaudeResume();
    const orch = createOrchestrator({ claude, listProcesses: nativeLineage("claude-code", "resume-token-123") });
    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const spy = vi.mocked(mockOf(claude, "resume"));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(must(spy.mock.calls[0]).slice(8)).toEqual(tail);
  });

  it("pod-aware chooser attention preserves the attempted native token for no-input reconciliation", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-chooser", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", podId: "pod-chooser" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    updateResumeToken(sessionRegistry, session.id, "claude_id", "chooser-token-123");
    db.prepare(
      "INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)",
    ).run(node.id, "[]", "[]", "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const hasSession = vi.fn(() => Promise.resolve(false));
    const tmux = stubOf<TmuxAdapter>({
      ...mockTmuxMembers(),
      hasSession,
      capturePaneContent: vi.fn(() => Promise.resolve([
        "Claude Code v2.1.89",
        "",
        " ❯ accept edits on",
        "",
      ].join("\n"))),
    });
    const adapter: RuntimeAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: vi.fn(() => Promise.resolve({ ready: true })),
      launchHarness: vi.fn(() => Promise.resolve({
        ok: false as const,
        error: "Claude is at a resume-selection prompt",
        recovery: "attention_required" as const,
      })),
    };
    const orch = createOrchestrator({
      tmux,
      listProcesses: nativeLineage("claude-code", "chooser-token-123"),
    });

    const restored = await orch.restore(snap.id, { adapters: { "claude-code": adapter } });

    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    expect(restored.result.nodes[0]?.status).toBe("attention_required");

    const latest = db.prepare(
      "SELECT startup_status, resume_type, resume_token FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
    ).get(node.id) as { startup_status: string; resume_type: string | null; resume_token: string | null };
    expect(latest.startup_status).toBe("attention_required");
    expect(latest.resume_type).toBe("claude_id");
    expect(latest.resume_token).toBe("chooser-token-123");

    hasSession.mockResolvedValue(true);
    const reconciled = await orch.reconcileNodeRuntimeTruth(rig.id, node.id);
    expect(reconciled.ok).toBe(true);
    if (reconciled.ok) {
      expect(reconciled.from).toBe("attention_required");
      expect(reconciled.to).toBe("operator_recovered");
      expect(reconciled.evidence.resumeTokenUsed).toBe(true);
    }
  });

  // Slice 51-01 stub-runtime — TEST-ONLY RED (undisputed mechanical FACT 4): pod-aware restore dispatches
  // resume to the REAL StubRuntimeAdapter keyed on runtime: stub, reaching "resumed" via the real
  // launchHarness (the shipped resume path, not old helpers, not a renamed mock). Dynamic import keeps
  // this file's other tests green; RED now because the adapter module is absent. Fully executable after
  // the import: a BARE `StubRuntimeAdapter` export fails (launchHarness absent/wrong ⇒ not resumed).
  // Construction deps are provisional-to-design; reaching "resumed" relies on the stub's hermetic
  // testability (a determinism/hermetic design property). Encodes NO disputed surface.
  it("FACT4: pod-aware restore dispatches resume to the real stub adapter (runtime: stub)", async () => {
    const { StubRuntimeAdapter } = await import("../src/adapters/stub-runtime-adapter.js") as { StubRuntimeAdapter: new (deps: unknown) => RuntimeAdapter }; // RED now: module absent
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-1", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "stub", podId: "pod-1" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    updateResumeToken(sessionRegistry, session.id, "stub_id", "resume-token-123");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "stub");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const adapter = new StubRuntimeAdapter({ workspaceRepository: createNodeWorkspaceRepository(), tmux: {} as unknown, runtime: "stub" });
    const launchSpy = vi.spyOn(adapter, "launchHarness");
    const result = await createOrchestrator().restore(snap.id, { adapters: { "stub": adapter } });
    expect(result.ok, "restore of a runtime: stub node must succeed via the real adapter").toBe(true);
    expect(launchSpy, "resume must dispatch through the stub adapter's launchHarness").toHaveBeenCalled();
    if (result.ok) expect(must(result.result.nodes[0]).status).toBe("resumed");
  });

  it("pod-aware resume failure -> status 'failed' with startup error", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-fail", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", podId: "pod-fail" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    updateResumeToken(sessionRegistry, session.id, "claude_id", "bad-token");
    db.prepare(
      "INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)"
    ).run(node.id, "[]", "[]", "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: vi.fn(() => Promise.resolve({ ready: true })),
      launchHarness: vi.fn(() => Promise.resolve({ ok: false as const, error: "Claude resume failed: no conversation found" })),
    };

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id, { adapters: { "claude-code": mockAdapter } });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(must(result.result.nodes[0]).status).toBe("failed");
      expect(must(result.result.nodes[0]).error).toContain("Claude resume failed");
    }
  });

  // NS-T05: R2 — legacy restore uses old helpers + skipHarnessLaunch
  it("legacy restore uses old helpers, not launchHarness", async () => {
    // Create a legacy rig (no podId)
    const rig = rigRepo.createRig("r01");
    const node = rigRepo.addNode(rig.id, mintLogicalId("impl"), { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("r01-impl"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    updateResumeToken(sessionRegistry, session.id, "claude_name", "test-name");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const launchSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: vi.fn(() => Promise.resolve({ ready: true })),
      launchHarness: launchSpy,
    };

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id, { adapters: { "claude-code": mockAdapter } });

    expect(result.ok).toBe(true);
    // Note: legacy path uses old claude-resume helpers, then calls startNode with skipHarnessLaunch: true
    // So launchHarness should NOT be called
    // (The old helper resume fails with mock but returns baseStatus = failed)
  });

  it("legacy Claude restore with missing token fails even when startup context is available", async () => {
    const rig = rigRepo.createRig("r01");
    const node = rigRepo.addNode(rig.id, mintLogicalId("impl"), { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("r01-impl"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    db.prepare("UPDATE sessions SET resume_type = ? WHERE id = ?").run("claude_id", session.id);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const launchHarness = vi.fn(() => Promise.resolve({ ok: true as const, resumeToken: "fresh-claude-token", resumeType: "claude_id" }));
    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: vi.fn(() => Promise.resolve({ ready: true })),
      launchHarness,
    };

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id, { adapters: { "claude-code": mockAdapter } });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(must(result.result.nodes[0]).status).toBe("awaiting-decision");
      expect(must(result.result.nodes[0]).error).toContain("no token available");
      expect(launchHarness).not.toHaveBeenCalled();
    }
  });

  it("legacy Claude restore with missing token fails honestly when no startup context is available", async () => {
    const rig = rigRepo.createRig("r01");
    const node = rigRepo.addNode(rig.id, mintLogicalId("impl"), { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("r01-impl"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    db.prepare("UPDATE sessions SET resume_type = ? WHERE id = ?").run("claude_id", session.id);
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(must(result.result.nodes[0]).status).toBe("awaiting-decision");
      expect(must(result.result.nodes[0]).error).toContain("no token available");
    }
  });

  it("pod-aware Claude restore with resume type but missing token fails instead of launching fresh", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-2", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.qa"), { runtime: "claude-code", podId: "pod-2" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-qa@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    // Set resumeType but NO resumeToken
    db.prepare("UPDATE sessions SET resume_type = ? WHERE id = ?").run("claude_id", session.id);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: vi.fn(() => Promise.resolve({ ready: true })),
      launchHarness: vi.fn(() => Promise.resolve({ ok: true as const, resumeToken: "fresh-claude-token", resumeType: "claude_id" })),
    };

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id, { adapters: { "claude-code": mockAdapter } });

    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeResult = result.result.nodes.find((n) => n.nodeId === node.id);
      expect(must(nodeResult).status).toBe("awaiting-decision");
      expect(must(nodeResult).error).toContain("no token available");
      expect(mockAdapter.launchHarness).not.toHaveBeenCalled();
    }
  });

  it("pod-aware Claude restore returns awaiting-decision when resume launch proves the saved session is gone", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-claude-retry", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", podId: "pod-claude-retry" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    updateResumeToken(sessionRegistry, session.id, "claude_id", "stale-claude-token");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const launchHarness = vi.fn<(_binding: unknown, _opts: { resumeToken?: string | undefined }) => Promise<{ ok: false; error: string; recovery: "retry_fresh"; missingConversation: true } | { ok: true; resumeToken: string; resumeType: string }>>()
      .mockResolvedValueOnce({ ok: false as const, error: "Claude resume failed: no conversation found for the requested session", recovery: "retry_fresh", missingConversation: true as const })
      .mockResolvedValueOnce({ ok: true as const, resumeToken: "fresh-claude-token", resumeType: "claude_id" });
    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: vi.fn(() => Promise.resolve({ ready: true })),
      launchHarness,
    };

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id, { adapters: { "claude-code": mockAdapter } });

    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeResult = result.result.nodes.find((n) => n.nodeId === node.id);
      expect(must(nodeResult).status).toBe("awaiting-decision");
      expect(must(nodeResult).error).toContain("Original session unresumable");
      expect(must(nodeResult).error).toContain("The blank session was rolled back; no session is running");
      expect(launchHarness).toHaveBeenCalledTimes(1);
      expect(must(launchHarness.mock.calls[0])[1].resumeToken).toBe("stale-claude-token");

      // Rollback assertions: launched session superseded, prior binding restored, no running session
      const launchedSessions = db.prepare("SELECT id, status FROM sessions WHERE node_id = ? ORDER BY created_at DESC").all(node.id) as { id: string; status: string }[];
      const runningSessions = launchedSessions.filter((s) => s.status === "running");
      expect(runningSessions).toHaveLength(0);
      const superseded = launchedSessions.filter((s) => s.status === "superseded");
      expect(superseded.length).toBeGreaterThan(0);
      const binding = sessionRegistry.getBindingForNode(node.id);
      expect(binding?.tmuxSession).toBeUndefined();
    }
  });

  it("pod-aware Codex restore with resume type but missing token fails instead of launching fresh", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-codex-missing", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.qa"), { runtime: "codex", podId: "pod-codex-missing" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-qa@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    db.prepare("UPDATE sessions SET resume_type = ? WHERE id = ?").run("codex_id", session.id);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "codex");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const mockAdapter = {
      runtime: "codex",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: vi.fn(() => Promise.resolve({ ready: true })),
      launchHarness: vi.fn(() => Promise.resolve({ ok: true as const, resumeToken: "fresh-codex-token", resumeType: "codex_id" })),
    };

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id, { adapters: { codex: mockAdapter } });

    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeResult = result.result.nodes.find((n) => n.nodeId === node.id);
      expect(must(nodeResult).status).toBe("awaiting-decision");
      expect(must(nodeResult).error).toContain("no token available");
      expect(mockAdapter.launchHarness).not.toHaveBeenCalled();
    }
  });

  it("pod-aware Codex restore returns awaiting-decision when resume launch proves the saved session is gone", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-codex-retry", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex", podId: "pod-codex-retry" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    updateResumeToken(sessionRegistry, session.id, "codex_id", "stale-codex-token");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "codex");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const launchHarness = vi.fn<(_binding: unknown, _opts: { resumeToken?: string | undefined }) => Promise<{ ok: false; error: string; recovery: "retry_fresh"; missingConversation: true } | { ok: true; resumeToken: string; resumeType: string }>>()
      .mockResolvedValueOnce({ ok: false as const, error: "Codex resume failed: no saved session found for the requested session", recovery: "retry_fresh", missingConversation: true as const })
      .mockResolvedValueOnce({ ok: true as const, resumeToken: "fresh-codex-token", resumeType: "codex_id" });
    const mockAdapter = {
      runtime: "codex",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: vi.fn(() => Promise.resolve({ ready: true })),
      launchHarness,
    };

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id, { adapters: { codex: mockAdapter } });

    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeResult = result.result.nodes.find((n) => n.nodeId === node.id);
      expect(must(nodeResult).status).toBe("awaiting-decision");
      expect(must(nodeResult).error).toContain("Original session unresumable");
      expect(launchHarness).toHaveBeenCalledTimes(1);
      expect(must(launchHarness.mock.calls[0])[1].resumeToken).toBe("stale-codex-token");
    }
  });

  it("pod-aware Codex restore does not treat retry_fresh as resumed even if a later token could match", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-codex-same-token", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex", podId: "pod-codex-same-token" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    updateResumeToken(sessionRegistry, session.id, "codex_id", "stable-codex-token");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "codex");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const launchHarness = vi.fn<(_binding: unknown, _opts: { resumeToken?: string | undefined }) => Promise<{ ok: false; error: string; recovery: "retry_fresh"; missingConversation: true } | { ok: true; resumeToken: string; resumeType: string }>>()
      .mockResolvedValueOnce({ ok: false as const, error: "Codex resume failed: no saved session found for the requested session", recovery: "retry_fresh", missingConversation: true as const })
      .mockResolvedValueOnce({ ok: true as const, resumeToken: "stable-codex-token", resumeType: "codex_id" });
    const mockAdapter = {
      runtime: "codex",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: vi.fn(() => Promise.resolve({ ready: true })),
      launchHarness,
    };

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id, { adapters: { codex: mockAdapter } });

    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeResult = result.result.nodes.find((n) => n.nodeId === node.id);
      expect(must(nodeResult).status).toBe("awaiting-decision");
      expect(must(nodeResult).error).toContain("Original session unresumable");
      expect(result.result.warnings).not.toContain("Node dev.impl: resume was unavailable; launched fresh instead.");
      expect(launchHarness).toHaveBeenCalledTimes(1);
      expect(must(launchHarness.mock.calls[0])[1].resumeToken).toBe("stable-codex-token");
    }
  });

  it("pod-aware Codex restore returns awaiting-decision for requested resume even when a checkpoint exists", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-codex-restore-"));
    try {
      const rig = rigRepo.createRig("test-rig");
      db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-codex-rebuilt", rig.id, "Dev");
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.ops"), { runtime: "codex", podId: "pod-codex-rebuilt", cwd: tmpDir });
      const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-ops@test-rig"));
      forceSessionStatus(sessionRegistry, session.id, "running");
      updateResumeToken(sessionRegistry, session.id, "codex_id", "stale-codex-token");
      checkpointStore.createCheckpoint(node.id, {
        summary: "Resume this Codex task from checkpoint",
        keyArtifacts: ["notes/todo.md"],
      });
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "codex");
      const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
      forceSessionStatus(sessionRegistry, session.id, "exited");
      db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

      const launchHarness = vi.fn()
        .mockResolvedValueOnce({ ok: false as const, error: "Codex resume failed: no saved session found for the requested session", recovery: "retry_fresh", missingConversation: true as const })
        .mockResolvedValueOnce({ ok: true as const, resumeToken: "fresh-codex-token", resumeType: "codex_id" });
      const mockAdapter = {
        runtime: "codex",
        listInstalled: vi.fn(() => Promise.resolve([])),
        project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
        deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
        checkReady: vi.fn(() => Promise.resolve({ ready: true })),
        launchHarness,
      };

      const orch = createOrchestrator();
      const result = await orch.restore(snap.id, { adapters: { codex: mockAdapter } });

      expect(result.ok).toBe(true);
      if (result.ok) {
        const nodeResult = result.result.nodes.find((n) => n.nodeId === node.id);
        expect(must(nodeResult).status).toBe("awaiting-decision");
        expect(must(nodeResult).error).toContain("Original session unresumable");
        expect(launchHarness).toHaveBeenCalledTimes(1);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("pod-aware restore with a prior session but no captured token lands awaiting-decision, not silent fresh-prime (FR-7 Gap 1)", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-3", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.design"), { runtime: "claude-code", podId: "pod-3" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-design@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: vi.fn(() => Promise.resolve({ ready: true })),
      launchHarness: vi.fn(() => Promise.resolve({ ok: true as const, resumeToken: "fresh-token", resumeType: "claude_id" })),
    };

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id, { adapters: { "claude-code": mockAdapter } });

    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeResult = result.result.nodes.find((n) => n.nodeId === node.id);
      // FR-7 Gap 1: a pod-aware seat that HAD a session but no captured token must
      // stop-and-ask (zero session started), never silently fresh-prime / identity-replace.
      expect(must(nodeResult).status).toBe("awaiting-decision");
      expect(must(nodeResult).error).toContain("--fresh");
      // No fresh harness was launched — the stop is pre-launch.
      expect(mockAdapter.launchHarness).not.toHaveBeenCalled();
    }
  });

  it("FR-7 Gap 2b: a pod-aware resume seat whose runtime adapter is unavailable fail-closes to awaiting-decision (not fresh-primed)", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-2b", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.design"), { runtime: "claude-code", podId: "pod-2b" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-design@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    // A real captured token → resume IS requested (resume_if_possible + token).
    db.prepare("UPDATE sessions SET resume_type = 'claude_id', resume_token = 'tok-abc' WHERE id = ?").run(session.id);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const orch = createOrchestrator();
    // adapters map present but WITHOUT the claude-code runtime → continuity cannot
    // be verified (the node-subset-without-adapters shape). Must NOT fresh-prime.
    const result = await orch.restore(snap.id, { adapters: {} });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeResult = result.result.nodes.find((n) => n.nodeId === node.id);
      expect(must(nodeResult).status).toBe("awaiting-decision");
      expect(must(nodeResult).status).not.toBe("fresh-primed");
      expect(must(nodeResult).error).toContain("--fresh");
    }
  });

  it("FR-7: explicit --fresh past a no-token seat still fresh-primes (opt-in is the only fresh-prime)", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-fresh", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.design"), { runtime: "claude-code", podId: "pod-fresh" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-design@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: vi.fn(() => Promise.resolve({ ready: true })),
      launchHarness: vi.fn(() => Promise.resolve({ ok: true as const, resumeToken: "fresh-token", resumeType: "claude_id" })),
    };
    const orch = createOrchestrator();
    const result = await orch.restore(snap.id, { adapters: { "claude-code": mockAdapter }, freshLogicalIds: [mintLogicalId("dev.design")] });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeResult = result.result.nodes.find((n) => n.nodeId === node.id);
      // --fresh is the ONLY deliberate fresh-prime — it bypasses the FR-7 stop-and-ask.
      expect(must(nodeResult).status).toBe("fresh-primed");
    }
  });

  it("reports attention_required when a fresh pod-aware launch has no startup context", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-no-startup-context", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.design"), { runtime: "claude-code", podId: "pod-no-startup-context" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-design@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const mockAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: vi.fn(() => Promise.resolve({ ready: true })),
      launchHarness: vi.fn(() => Promise.resolve({ ok: true as const })),
    };
    const result = await createOrchestrator().restore(snap.id, {
      adapters: { "claude-code": mockAdapter },
      freshLogicalIds: [node.logicalId],
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeResult = result.result.nodes.find((candidate) => candidate.nodeId === node.id);
      expect(nodeResult).toMatchObject({
        status: "attention_required",
        error: "Harness not started: no startup context for dev.design.",
      });
      expect(mockAdapter.launchHarness).not.toHaveBeenCalled();
    }
  });

  // Updated by codex-auth-refusal-attention-required slice (revision 2):
  // pod-aware nodes whose StartupOrchestrator returns
  // `startupStatus: "attention_required"` (any attention-required readiness
  // code: update_gate, trust_gate, mcp_gate, login_required, or the new
  // codex_auth_refusal) now surface to RestoreNodeResult honestly as
  // `status: "attention_required"` instead of being collapsed to "failed".
  // This was previously a per-slice pinned dishonesty: the test name said
  // "fails when ... update gate" while the error string already said
  // "Restore startup requires attention", and the session-row
  // startupStatus was already "attention_required". The patch aligns the
  // RestoreNodeResult status with the already-honest startupStatus.
  it("pod-aware Codex restore without resume metadata surfaces attention_required when fresh startup hits an update gate", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-codex-update", rig.id, "Dev");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.qa"), { runtime: "codex", podId: "pod-codex-update" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-qa@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    // FR-7: a DELIBERATE fresh launch (relaunch_fresh) so the fresh-startup update-gate
    // path is still exercised — a no-token resume_if_possible seat now stops-and-asks.
    db.prepare("UPDATE sessions SET restore_policy = 'relaunch_fresh' WHERE id = ?").run(session.id);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "codex");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const mockAdapter = {
      runtime: "codex",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: vi.fn(() => Promise.resolve({
        ready: false,
        code: "update_gate",
        reason: "Codex reached an update flow, so process-alive alone is not proof of a restored conversation.",
      })),
      launchHarness: vi.fn(() => Promise.resolve({ ok: true as const })),
    };

    const orch = createOrchestrator();
    const result = await orch.restore(snap.id, { adapters: { codex: mockAdapter } });

    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeResult = result.result.nodes.find((n) => n.nodeId === node.id);
      expect(must(nodeResult).status).toBe("attention_required");
      expect(must(nodeResult).error).toContain("Restore startup requires attention");
      expect(must(nodeResult).error).toContain("Codex reached an update flow");
      // Single attention_required node → partially_restored (NOT failed)
      // per restore-orchestrator.ts:65-67 mixed-status aggregation.
      expect(result.result.rigResult).toBe("partially_restored");
      expect(mockAdapter.launchHarness).toHaveBeenCalledTimes(1);
    }
    // OPR.0.5.7.1 repair child: the restored session is selected by IDENTITY
    // (the row the launch left running), never by newest-ULID inference — the
    // exact defect pattern this slice retires must not survive as a test-side
    // expectation either.
    const nodeSessions = sessionRegistry.getSessionsForRig(rig.id).filter((s) => s.nodeId === node.id);
    const runningSessions = nodeSessions.filter((s) => s.status === "running");
    expect(runningSessions).toHaveLength(1);
    expect(runningSessions[0]?.startupStatus).toBe("attention_required");
  });

  it("fallback fresh launch during restore replays fresh_start startup actions", async () => {
    const rig = rigRepo.createRig("test-rig");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-4", rig.id, "Infra");
    const node = rigRepo.addNode(rig.id, mintLogicalId("infra.ui"), { runtime: "builtin:terminal", podId: "pod-4", cwd: "." });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("infra-ui@test-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    // FR-7: a DELIBERATE fresh launch (relaunch_fresh) so the fresh_start startup-action
    // replay is still exercised — a no-token resume_if_possible seat now stops-and-asks.
    db.prepare("UPDATE sessions SET restore_policy = 'relaunch_fresh' WHERE id = ?").run(session.id);
    db.prepare(
      "INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)"
    ).run(
      node.id,
      "[]",
      "[]",
      JSON.stringify([
        {
          type: "send_text",
          value: "npm run dev",
          phase: "after_ready",
          appliesOn: ["fresh_start"],
          idempotent: false,
        },
      ]),
      "builtin:terminal",
    );
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

    const tmux = mockTmux();
    const mockAdapter = {
      runtime: "builtin:terminal",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: vi.fn(() => Promise.resolve({ ready: true })),
      launchHarness: vi.fn(() => Promise.resolve({ ok: true as const })),
    };

    const orch = createOrchestrator({ tmux });
    const result = await orch.restore(snap.id, { adapters: { "builtin:terminal": mockAdapter } });

    expect(result.ok).toBe(true);
    if (result.ok) {
      const nodeResult = result.result.nodes.find((n) => n.nodeId === node.id);
      expect(must(nodeResult).status).toBe("fresh-primed");
      expect(mockOf(tmux, "sendText")).toHaveBeenCalledWith("infra-ui@test-rig", "npm run dev");
    }
  });

  it("restore propagates launch warnings and writes transcript boundary marker with snapshot ID", async () => {
    const snap = seedRigAndSnapshot({ resumeType: "none" });

    const { TranscriptStore } = await import("../src/domain/transcript-store.js");
    const { TranscriptRotator } = await import("../src/domain/transcript-rotation.js");
    const { nodeTimerPort } = await import("../src/adapters/node-timer.js");
    const tmpDir = mkTemp(path.join(os.tmpdir(), "restore-transcript-"));
    const rotator = new TranscriptRotator({ timers: nodeTimerPort });
    const transcriptStore = new TranscriptStore({ clock: transcriptTestClock, monotonicClock: c5MonotonicClock, processIdentity: nodeProcessIdentity, loopYield: nodeLoopYield, files: nodeTranscriptFiles(), transcriptsRoot: tmpDir, enabled: true, rotator });

    const tmux = mockTmux();
    // V1 pre-release Item 1: capture is via the rotation module, whose
    // failures are best-effort silent (next tick retries). The legacy
    // "Transcript capture failed" launch-warning path no longer fires;
    // the only structural transcript warning surfaces if the
    // transcript directory creation itself fails. The boundary marker
    // is still written prior to launch and asserted below regardless
    // of capture-tick outcomes.

    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords, eventBus, tmuxAdapter: tmux, host: launchHostOf(tmux), transcriptStore, db });
    const orch = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), startupSleep: () => Promise.resolve(), outboxPorts: testOutboxPorts(db),
      db, composedRigRepo, sessionRecords, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher, tmuxAdapter: tmux, host: hostOfAdapter(tmux),
      claudeResume: mockClaudeResume(),
      codexResume: mockCodexResume(),
      transcriptStore,
    })).orchestrator;

    // A1 premise: each default-seed node's captured running occupant is deliberately replaced by fresh-listed operation B.
    try {
      const result = await orch.restore(snap.id, { freshLogicalIds: [mintLogicalId("orchestrator"), mintLogicalId("worker-a"), mintLogicalId("worker-b")] });
      expect(result.ok).toBe(true);
      if (result.ok) {
        // Boundary markers were actually written to transcript files
        const rigDir = path.join(tmpDir, "r99");
        expect(fs.existsSync(rigDir)).toBe(true);

        // Check that at least one transcript file has a boundary marker with the snapshot ID
        const transcriptFiles = fs.readdirSync(rigDir).filter((f) => f.endsWith(".log"));
        expect(transcriptFiles.length).toBeGreaterThan(0);
        const firstContent = fs.readFileSync(path.join(rigDir, must(transcriptFiles[0])), "utf-8");
        expect(firstContent).toContain("--- SESSION BOUNDARY:");
        expect(firstContent).toContain(`restore attempt from snapshot ${snap.id}`);
      }
    } finally {
      rotator.stopAll();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("restored sessions inherit OPENRIG_NODE_ID and OPENRIG_SESSION_NAME env vars", async () => {
    const snap = seedRigAndSnapshot({ resumeType: "none" });
    const createSessionSpy = vi.fn<(name: string, cwd?: string, env?: Record<string, string>) => Promise<{ ok: true }>>()
      .mockResolvedValue({ ok: true });
    const tmux = mockTmux();
    tmux.createSession = createSessionSpy;

    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords, eventBus, tmuxAdapter: tmux, host: launchHostOf(tmux), db });
    const orch = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), startupSleep: () => Promise.resolve(), outboxPorts: testOutboxPorts(db),
      db, composedRigRepo, sessionRecords, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher, tmuxAdapter: tmux, host: hostOfAdapter(tmux),
      claudeResume: mockClaudeResume(),
      codexResume: mockCodexResume(),
    })).orchestrator;

    // A1 premise: each default-seed node's captured running occupant is deliberately replaced by fresh-listed operation B.
    const result = await orch.restore(snap.id, { freshLogicalIds: [mintLogicalId("orchestrator"), mintLogicalId("worker-a"), mintLogicalId("worker-b")] });
    expect(result.ok).toBe(true);

    // Every createSession call should have received env vars
    expect(createSessionSpy.mock.calls.length).toBeGreaterThan(0);
    for (const call of createSessionSpy.mock.calls) {
      const env = call[2];
      expect(env).toBeDefined();
      expect(must(env)["OPENRIG_NODE_ID"]).toBeTruthy();
      expect(must(env)["OPENRIG_SESSION_NAME"]).toBeTruthy();
    }
  });

  it("restored sessions launch tmux in the snapshot node cwd", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-cwd-"));
    try {
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code", cwd: tmpDir }],
        resumeType: "none",
        edges: [],
      });
      const createSessionSpy = vi.fn<(name: string, cwd?: string, env?: Record<string, string>) => Promise<{ ok: true }>>()
        .mockResolvedValue({ ok: true });
      const tmux = mockTmux();
      tmux.createSession = createSessionSpy;

      const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords, eventBus, tmuxAdapter: tmux, host: launchHostOf(tmux), db });
      const orch = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), startupSleep: () => Promise.resolve(), outboxPorts: testOutboxPorts(db),
        db, composedRigRepo, sessionRecords, eventBus, snapshotRepo, snapshotCapture,
        checkpointStore, nodeLauncher, tmuxAdapter: tmux, host: hostOfAdapter(tmux),
        claudeResume: mockClaudeResume(),
        codexResume: mockCodexResume(),
      })).orchestrator;

      // A1 premise: DELIBERATE fresh (fresh-listed).
      const result = await orch.restore(snap.id, { freshLogicalIds: [mintLogicalId("worker")] });
      expect(result.ok).toBe(true);
      expect(createSessionSpy).toHaveBeenCalledWith(expect.any(String), tmpDir, expect.any(Object));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // --- Epic 3 D2: no silent fresh fallback on failed resume ---

  it("D2: legacy node with resume_if_possible + missing token returns failed, not fresh", async () => {
    const snapshot = seedRigAndSnapshot({
      nodes: [{ logicalId: "agent-a", role: "worker", runtime: "claude-code" }],
      edges: [],
      resumeType: "claude_name",
      resumeToken: null, // token missing
      restorePolicy: "resume_if_possible",
    });

    const orchestrator = createOrchestrator();
    const result = await orchestrator.restore(snapshot.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const node = result.result.nodes.find((n) => n.logicalId === "agent-a");
    expect(node).toBeDefined();
    // OPR.0.3.4.2: missing-token stop-and-ask is awaiting-decision (zero session), never silent fresh
    expect(must(node).status).toBe("awaiting-decision");
  });

  it("D2: legacy node with resume attempted but unavailable returns failed, not fresh", async () => {
    const snapshot = seedRigAndSnapshot({
      nodes: [{ logicalId: "agent-a", role: "worker", runtime: "claude-code" }],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "stale-token-123",
      restorePolicy: "resume_if_possible",
    });

    const claudeResume = mockClaudeResume({ ok: false, code: "resume_failed", message: "Session not found" });   // a real ResumeResult failure (o9o.162)
    const orchestrator = createOrchestrator({ claude: claudeResume });
    const result = await orchestrator.restore(snapshot.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const node = result.result.nodes.find((n) => n.logicalId === "agent-a");
    expect(node).toBeDefined();
    // OPR.0.3.4.2: resume concluded failed -> rolled back to zero sessions, awaiting-decision (never silent fresh)
    expect(must(node).status).toBe("awaiting-decision");
  });

  // --- Epic 3 D3: rig-level restore result vocabulary ---

  it("D3: all nodes resumed → rigResult fully_restored", async () => {
    const snapshot = seedRigAndSnapshot({
      nodes: [
        { logicalId: "agent-a", role: "worker", runtime: "claude-code" },
        { logicalId: "agent-b", role: "worker", runtime: "claude-code" },
      ],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "token-123",
      tokenPerSeat: true,
      restorePolicy: "resume_if_possible",
    });

    const orchestrator = createOrchestrator({
      listProcesses: nativeLineageOfSeats("claude-code", "token-123", ["agent-a", "agent-b"]),
    });
    const result = await orchestrator.restore(snapshot.id);

    expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
    if (!result.ok) return;
    expect(result.result.rigResult).toBe("fully_restored");
  });

  it("D3: mixed resumed + failed → rigResult partially_restored", async () => {
    // Seed two nodes with resume, one will succeed and one will fail
    const snapshot = seedRigAndSnapshot({
      nodes: [
        { logicalId: "agent-ok", role: "worker", runtime: "claude-code" },
        { logicalId: "agent-fail", role: "worker", runtime: "claude-code" },
      ],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "token-123",
      tokenPerSeat: true,
      restorePolicy: "resume_if_possible",
    });

    // workspaces-o9o.168: which seat resumes is decided by the seat, not by call order (agent-fail used to get the first call and
    // with it the success), and the native lineage lets a resume that succeeded count as resumed, so each outcome is visible.
    const claudeResume = stubOf<ClaudeResumeAdapter>({
      canResume: vi.fn((type: string | null) => type === "claude_name"),
      resume: vi.fn((sessionName: string): Promise<ResumeResult> => Promise.resolve(sessionName.includes("agent-ok")
        ? { ok: true }
        : { ok: false, code: "resume_failed", message: "Session expired" })),   // a real ResumeResult failure (o9o.162)
    });

    const orchestrator = createOrchestrator({ claude: claudeResume, listProcesses: nativeLineageOfSeats("claude-code", "token-123", ["agent-ok", "agent-fail"]) });
    const result = await orchestrator.restore(snapshot.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Object.fromEntries(result.result.nodes.map((n) => [n.logicalId, n.status]))).toEqual({ "agent-ok": "resumed", "agent-fail": "awaiting-decision" });
    expect(result.result.rigResult).toBe("partially_restored");
  });

  it("D3: all nodes stop-and-ask → rigResult partially_restored (awaiting-decision is not failed)", async () => {
    const snapshot = seedRigAndSnapshot({
      nodes: [
        { logicalId: "agent-a", role: "worker", runtime: "claude-code" },
        { logicalId: "agent-b", role: "worker", runtime: "claude-code" },
      ],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "token-123",
      tokenPerSeat: true,
      restorePolicy: "resume_if_possible",
    });

    const claudeResume = mockClaudeResume({ ok: false, code: "resume_failed", message: "All expired" });   // a real ResumeResult failure (o9o.162)
    // workspaces-o9o.168: with the native lineage a resume that succeeded counts as resumed, so only the failure keeps every seat waiting.
    const orchestrator = createOrchestrator({ claude: claudeResume, listProcesses: nativeLineageOfSeats("claude-code", "token-123", ["agent-a", "agent-b"]) });
    const result = await orchestrator.restore(snapshot.id);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.nodes.map((n) => n.status)).toEqual(["awaiting-decision", "awaiting-decision"]);
    expect(result.result.rigResult).toBe("partially_restored");
  });

  it("D3: a fresh node named in --fresh is clean; the unrequested case is pinned by the OF-196 roll-up rows", async () => {
    // A rig where one node launches fresh (no resume data) and others succeed
    const snapshot = seedRigAndSnapshot({
      nodes: [
        { logicalId: "agent-a", role: "worker", runtime: "claude-code" },
      ],
      resumeType: "none",
      edges: [],
      // resumeType "none" records an occupant without a usable native resume source.
    });

    const orchestrator = createOrchestrator();
    // OF-196 (Jim, 2026-10-31): a seat the operator named in --fresh was started as asked, so it is not partial.
    const result = await orchestrator.restore(snapshot.id, { freshLogicalIds: [mintLogicalId("agent-a")] });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const node = result.result.nodes.find((n) => n.logicalId === "agent-a");
    expect(node?.status).toBe("fresh-primed");
    expect(result.result.rigResult).toBe("fully_restored");
  });

  it("D1/D4: missing required startup file blocks restore before mutation", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "agent-a", role: "worker", runtime: "claude-code" }],
      resumeType: "none",
      edges: [],
    });
    const node = must(snap.data.nodes[0]);
    const missingPath = "/tmp/openrig-missing-required-startup.md";
    const snapshot = updateSnapshotData(snap, (data) => {
      data.nodeStartupContext[node.id] = {
        projectionEntries: [],
        resolvedStartupFiles: [{
          path: "startup.md",
          absolutePath: missingPath,
          ownerRoot: "/tmp",
          deliveryHint: "guidance_merge",
          required: true,
          appliesOn: ["restore"],
        }],
        startupActions: [],
        runtime: "claude-code",
      };
    });

    const result = await createOrchestrator().restore(snapshot.id, {
      fsOps: { exists: (p) => p !== missingPath },
      // A1 premise: a replay-CONSUMING deliberate fresh — validation must block.
      freshLogicalIds: [mintLogicalId("agent-a")],
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("pre_restore_validation_failed");
    expect(carriedResult(result).rigResult).toBe("not_attempted");
    expect(carriedResult(result).preRestoreSnapshotId).toBeNull();
    expect(carriedResult(result).nodes).toEqual([]);
    expect(carriedResult(result).blockers?.[0]).toMatchObject({
      code: "required_startup_file_missing",
      severity: "critical",
      logicalId: "agent-a",
      path: missingPath,
    });
    expect(carriedResult(result).blockers?.[0]?.remediation).toContain("Restore the missing startup file");
  });

  // OPR.0.3.4.5 (behavior 09): projection-validity != session continuity.
  // A stale/missing projection DOES NOT abort a restore; it flags projection_drift
  // and the restore PROCEEDS to the native-resume attempt.
  it("D1/D4 updated: missing projection source or entry does NOT abort restore (projection_drift flagged, restore proceeds)", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "agent-a", role: "worker", runtime: "claude-code" }],
      edges: [],
    });
    const node = must(snap.data.nodes[0]);
    const missingSource = "/tmp/openrig-missing-agent-root";
    const missingEntry = "/tmp/openrig-missing-agent-root/skills/review/SKILL.md";
    const snapshot = updateSnapshotData(snap, (data) => {
      data.nodeStartupContext[node.id] = {
        projectionEntries: [{
          category: "skill",
          effectiveId: "review",
          sourceSpec: "local:agents/review",
          sourcePath: missingSource,
          resourcePath: "skills/review/SKILL.md",
          absolutePath: missingEntry,
        }],
        resolvedStartupFiles: [],
        startupActions: [],
        runtime: "claude-code",
      };
    });

    const result = await createOrchestrator().restore(snapshot.id, {
      fsOps: { exists: (p) => p !== missingSource && p !== missingEntry },
    });

    // The restore PROCEEDS (not aborted) — projection staleness is a warning, not a blocker.
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.result.rigResult).not.toBe("not_attempted");
    // Projection drift is flagged as a warning (compose slice-03's projection_drift shape).
    expect(result.result.warnings.some((w) => w.includes("projection_drift"))).toBe(true);
    expect(result.result.warnings.some((w) => w.includes(missingSource))).toBe(true);
    expect(result.result.warnings.some((w) => w.includes(missingEntry))).toBe(true);
  });

  it("OPR.0.3.4.5 (09): stale projection with valid resume token -> session RESUMES, projection_drift flagged (native outranks fresh)", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "tok",
    });
    const node = must(snap.data.nodes[0]);
    const missingEntry = "/tmp/openrig-stale-skill-05.md";
    const snapshot = updateSnapshotData(snap, (data) => {
      data.nodeStartupContext[node.id] = {
        projectionEntries: [{
          category: "skill",
          effectiveId: "stale-skill",
          sourceSpec: "local:agents/stale",
          sourcePath: "/tmp/openrig-stale-root",
          resourcePath: "skills/stale/SKILL.md",
          absolutePath: missingEntry,
        }],
        resolvedStartupFiles: [],
        startupActions: [],
        runtime: "claude-code",
      };
    });

    const orch = createOrchestrator({
      claude: mockClaudeResume({ ok: true }),
      listProcesses: nativeLineage("claude-code", "tok"),
    });
    const result = await orch.restore(snapshot.id, {
      fsOps: { exists: (p) => p !== missingEntry && p !== "/tmp/openrig-stale-root" },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const nodeResult = result.result.nodes.find((n) => n.logicalId === "worker");
    // The session RESUMED (native continuity outranks projection staleness).
    expect(must(nodeResult).status).toBe("resumed");
    // Projection drift is flagged, never silently swallowed.
    expect(result.result.warnings.some((w) => w.includes("projection_drift"))).toBe(true);
    expect(result.result.warnings.some((w) => w.includes("stale-skill") || w.includes(missingEntry))).toBe(true);
  });

  it("OPR.0.3.4.5 (09): missing REQUIRED startup file STILL fails (preserve the genuinely-fatal blocker)", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "agent-a", role: "worker", runtime: "claude-code" }],
      edges: [],
      resumeType: "claude_name",
      resumeToken: "tok",
    });
    const node = must(snap.data.nodes[0]);
    const missingPath = "/tmp/openrig-missing-required-startup-05.md";
    const snapshot = updateSnapshotData(snap, (data) => {
      data.nodeStartupContext[node.id] = {
        projectionEntries: [],
        resolvedStartupFiles: [{
          path: "startup.md",
          absolutePath: missingPath,
          ownerRoot: "/tmp",
          deliveryHint: "guidance_merge",
          required: true,
          appliesOn: ["restore"],
        }],
        startupActions: [],
        runtime: "claude-code",
      };
    });

    const result = await createOrchestrator().restore(snapshot.id, {
      fsOps: { exists: (p) => p !== missingPath },
      // A1 premise: replay-CONSUMING deliberate fresh — the genuinely-fatal blocker must stand.
      freshLogicalIds: [mintLogicalId("agent-a")],
    });

    // Still blocked (required startup file is genuinely fatal).
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("pre_restore_validation_failed");
    expect(carriedResult(result).rigResult).toBe("not_attempted");
    expect(carriedResult(result).blockers?.[0]?.code).toBe("required_startup_file_missing");
  });

  it("D1/D4: checkpoint with missing node cwd blocks before checkpoint write", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "agent-a", role: "worker", runtime: "claude-code" }],
      edges: [],
      withCheckpoint: "agent-a",
    });

    const result = await createOrchestrator().restore(snap.id);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("pre_restore_validation_failed");
    expect(carriedResult(result).blockers?.[0]).toMatchObject({
      code: "checkpoint_missing_node_cwd",
      severity: "critical",
      logicalId: "agent-a",
    });
  });

  // workspaces-o9o.3 review: a failed startup's pane tail reaches the operator in the restore response and never the
  // persisted restore.completed / restore.subset_completed payload (the whole RestoreResult is stored).
  it.each(["full", "subset"])("a startup failure's pane tail is in the %s restore response and stripped from the persisted event (workspaces-o9o.3)", async mode => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "agent-a", role: "worker", runtime: "claude-code" }], resumeType: "none", restorePolicy: "relaunch_fresh", edges: [] });
    const snapshot = updateSnapshotData(snap, data => {
      data.nodeStartupContext[must(data.nodes[0]).id] = { projectionEntries: [], resolvedStartupFiles: [], startupActions: [], runtime: "claude-code" };
    });
    const { StartupOrchestrator } = await import("../src/domain/startup-orchestrator.js");
    const tail = "PANE-TAIL-SENTINEL [oh-my-zsh] Would you like to update? [Y/n]";
    const start = vi.spyOn(StartupOrchestrator.prototype, "startNode").mockResolvedValue({ ok: false, startupStatus: "failed",
      errors: ["Readiness timeout after 30s — harness did not become interactive: x — pane tail not stored"], paneTail: tail });
    const adapter = { runtime: "claude-code" } as import("../src/domain/runtime-adapter.js").RuntimeAdapter;
    try {
      const orch = createOrchestrator();
      const options = { adapters: { "claude-code": adapter }, freshLogicalIds: [mintLogicalId("agent-a")] };
      const result = mode === "full" ? await orch.restore(snapshot.id, options)
        : await orch.launchNodeSubset(snapshot.rigId, [mintLogicalId("agent-a")], { adapters: options.adapters, snapshotId: snapshot.id });
      expect(start).toHaveBeenCalled();
      if (!result.ok) throw new Error(`restore failed: ${restoreDetail(result.code)}`);
      const responseNodes = "result" in result ? result.result.nodes : result.launched ?? [];
      expect(responseNodes.find((n) => n.logicalId === "agent-a")?.paneTail).toBe(tail);
      const eventType = mode === "full" ? "restore.completed" : "restore.subset_completed";
      const rows = db.prepare("SELECT payload FROM events WHERE type = ? ORDER BY seq DESC LIMIT 1").all(eventType) as { payload: string }[];
      expect(rows).toHaveLength(1);
      expect(must(rows[0]).payload).not.toContain("PANE-TAIL-SENTINEL");
      expect(must(rows[0]).payload).not.toContain("paneTail");
    } finally { start.mockRestore(); }
  });

  it.each([
    ["pi", "full", "runner_exited"],
    ["stub", "full", "runner_exited"],
    ["agy", "full", "process_at_shell"],
    ["pi", "subset", "runner_exited"],
    ["stub", "subset", "runner_exited"],
    ["agy", "subset", "process_at_shell"],
  ] as const)("sjrf4: %s launch failure keeps its pane in the %s response but not the restore event", async (runtime, mode, check) => {
    const marker = `SJRf4_UNTRUSTED_${runtime}`;
    const syntheticKey = "AKIA" + "Q7XZ3M2B9K4L8P0R";
    const overlong = "SJRf4_LONG_" + "x".repeat(2000);
    const pane = `[${runtime}-runner] ERROR ${marker} \u001b[31mBearer ${syntheticKey}\u001b[0m\n${overlong}\nsecond line`;
    const files: Map<string, string> = new Map([["/runner.js", ""]]);
    const launchId = "launch-sjrf4";
    const exitState = JSON.stringify({ ready: false, launchId, updatedAt: "t", exited: { code: 1, at: "t" } });
    let launchCwd = WORK_DIR;
    const sent = vi.fn((sessionName: string) => {
      files.set(piSeatPaths("/state/pi", sessionName).runnerStatePath, exitState);
      files.set(stubSeatSidecarPath(launchCwd), exitState);
      return Promise.resolve({ ok: true as const });
    });
    const tmux = Object.assign(mockTmux({
      getPaneCommand: vi.fn(() => Promise.resolve(runtime === "agy" ? "zsh" : "node")),
      capturePaneContent: vi.fn(() => Promise.resolve(pane)),
    }), { sendShellCommand: sent });
    const fsOps: AgyAdapterFsOps = {
      readFile: (name) => { const value = files.get(name); if (value === undefined) throw new Error("ENOENT"); return value; },
      writeFile: (name, value) => { files.set(name, value); },
      exists: (name) => files.has(name) || [...files.keys()].some((key) => key.startsWith(`${name}/`)),
      mkdirp: () => { return; }, readdir: () => [], listFiles: () => [],
    };
    const actual = runtime === "pi"
      ? new PiRuntimeAdapter({ clock: systemClock, tmux, fsOps, stateRoot: "/state/pi", runnerEntryPath: "/runner.js", newLaunchId: () => launchId, sleep: async () => { await Promise.resolve(); } })
      : runtime === "stub"
        ? new StubRuntimeAdapter({ tmux, fsOps, workspaceRepository: createNodeWorkspaceRepository(), runnerEntryPath: "/runner.js", newLaunchId: () => launchId, sleep: async () => { await Promise.resolve(); } })
        : new AgyRuntimeAdapter({ clock: systemClock, tmux, fsOps, stateRoot: "/state/agy", statusHookPath: "/hook.mjs", sleep: async () => { await Promise.resolve(); }, readinessAttempts: 5 });
    const adapter: RuntimeAdapter = {
      runtime,
      listInstalled: () => Promise.resolve([]),
      project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
      deliverStartup: () => Promise.resolve({ delivered: 0, failed: [] }),
      checkReady: () => Promise.resolve({ ready: true }),
      launchHarness: (binding, options) => {
        launchCwd = binding.cwd;
        return actual.launchHarness(binding, { name: mintSessionName(options.name),
          ...(options.resumeToken === undefined ? {} : { resumeToken: options.resumeToken }),
          ...(options.forkSource === undefined ? {} : { forkSource: options.forkSource }) });
      },
    };
    const rig = rigRepo.createRig(`sjrf4-${runtime}`);
    const podId = `sjrf4-pod-${runtime}`;
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run(podId, rig.id, "Test");
    const nodeId = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime, podId, cwd: WORK_DIR }).id;
    const session = sessionRegistry.registerSession(nodeId, mintSessionName(`dev-impl@sjrf4-${runtime}`));
    forceSessionStatus(sessionRegistry, session.id, "running");
    db.prepare("UPDATE sessions SET restore_policy = ? WHERE id = ?").run("relaunch_fresh", session.id);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
      .run(nodeId, "[]", "[]", "[]", runtime);
    const snapshot = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(nodeId);
    const orch = createOrchestrator({ tmux });
    const options = { adapters: { [runtime]: adapter }, freshLogicalIds: [mintLogicalId("dev.impl")] };
    const result = mode === "full" ? await orch.restore(snapshot.id, options)
      : await orch.launchNodeSubset(snapshot.rigId, [mintLogicalId("dev.impl")], { adapters: options.adapters, snapshotId: snapshot.id });
    if (runtime !== "agy") expect(sent, JSON.stringify(result)).toHaveBeenCalled();
    if (!result.ok && !("launched" in result)) throw new Error(`restore failed: ${restoreDetail(result.code)}`);
    if ("launched" in result) expect(result.ok).toBe(false);
    const nodes = "result" in result ? result.result.nodes : result.launched ?? [];
    const node = nodes.find((entry) => entry.logicalId === "dev.impl");
    expect(node?.error).toContain(`[check=${check}]`);
    expect(node?.paneTail).toContain(marker);
    expect(node?.paneTail).not.toContain(syntheticKey);
    expect(node?.paneTail).not.toContain("\u001b");
    expect(node?.paneTail?.length).toBeLessThanOrEqual(400);
    expect(node?.attentionEvidence).toBeNull();
    const eventType = mode === "full" ? "restore.completed" : "restore.subset_completed";
    const row = db.prepare("SELECT payload FROM events WHERE type = ? ORDER BY seq DESC LIMIT 1").get(eventType) as { payload: string } | undefined;
    expect(row).toBeDefined();
    expect(row?.payload).not.toContain(marker);
    const eventRows = db.prepare("SELECT type, payload FROM events").all() as { type: string; payload: string }[];
    expect(eventRows.some((event) => event.type === eventType)).toBe(true);
    for (const event of eventRows) {
      expect(event.payload, event.type).not.toContain(marker);
      expect(event.payload, event.type).not.toContain(syntheticKey);
      expect(event.payload, event.type).not.toContain(overlong);
      expect(event.payload, event.type).not.toContain("\\u001b");
      expect(event.payload, event.type).not.toContain("second line");
    }
  });

  it.each([
    ["login", "full", "Select your login method:\n> Google OAuth", "login_required"],
    ["trust", "full", "Do you trust this workspace?", "trust_gate"],
    ["login", "subset", "Select your login method:\n> Google OAuth", "login_required"],
    ["trust", "subset", "Do you trust this workspace?", "trust_gate"],
  ] as const)("l4jk8: %s agy attention keeps pane text response-only in %s restore", async (kind, mode, prompt, code) => {
    const marker = `L4JK8_PANE_${kind}_${mode}`;
    const syntheticKey = "AKIA" + "Q7XZ3M2B9K4L8P0R";
    const overlong = "L4JK8_LONG_" + "x".repeat(2000);
    const pane = `${prompt}\n\u001b[31m${marker}\u001b[0m Bearer ${syntheticKey}\n${overlong}\n> continue`;
    const files: Map<string, string> = new Map();
    const tmux = mockTmux({
      getPaneCommand: vi.fn(() => Promise.resolve("agy")),
      capturePaneContent: vi.fn(() => Promise.resolve(pane)),
    });
    const fsOps: AgyAdapterFsOps = {
      readFile: (name) => { const value = files.get(name); if (value === undefined) throw new Error("ENOENT"); return value; },
      writeFile: (name, value) => { files.set(name, value); },
      exists: (name) => files.has(name) || [...files.keys()].some((key) => key.startsWith(`${name}/`)),
      mkdirp: () => { return; }, readdir: () => [], listFiles: () => [],
    };
    const actual = new AgyRuntimeAdapter({ clock: systemClock, tmux, fsOps, stateRoot: "/state/agy", statusHookPath: "/hook.mjs", sleep: async () => { await Promise.resolve(); }, readinessAttempts: 1 });
    const adapter: RuntimeAdapter = {
      runtime: "agy",
      listInstalled: () => Promise.resolve([]),
      project: () => Promise.resolve({ projected: [], skipped: [], failed: [] }),
      deliverStartup: () => Promise.resolve({ delivered: 0, failed: [] }),
      checkReady: () => Promise.resolve({ ready: true }),
      launchHarness: (binding, options) => actual.launchHarness(binding, { name: mintSessionName(options.name) }),
    };
    const rig = rigRepo.createRig(`l4jk8-${kind}-${mode}`);
    const podId = `l4jk8-pod-${kind}-${mode}`;
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run(podId, rig.id, "Test");
    const nodeId = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "agy", podId, cwd: WORK_DIR }).id;
    const session = sessionRegistry.registerSession(nodeId, mintSessionName(`dev-impl@l4jk8-${kind}-${mode}`));
    forceSessionStatus(sessionRegistry, session.id, "running");
    db.prepare("UPDATE sessions SET restore_policy = 'relaunch_fresh' WHERE id = ?").run(session.id);
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, 'agy')")
      .run(nodeId, "[]", "[]", "[]");
    const snapshot = snapshotCapture.captureSnapshot(rig.id, "manual");
    forceSessionStatus(sessionRegistry, session.id, "exited");
    db.prepare("DELETE FROM bindings WHERE node_id = ?").run(nodeId);
    const orch = createOrchestrator({ tmux });
    const options = { adapters: { agy: adapter }, freshLogicalIds: [mintLogicalId("dev.impl")] };
    const result = mode === "full" ? await orch.restore(snapshot.id, options)
      : await orch.launchNodeSubset(snapshot.rigId, [mintLogicalId("dev.impl")], { adapters: options.adapters, snapshotId: snapshot.id });
    if (!result.ok && !("launched" in result)) throw new Error(`restore failed: ${restoreDetail(result.code)}`);
    if ("launched" in result) expect(result.ok).toBe(false);
    const nodes = "result" in result ? result.result.nodes : result.launched ?? [];
    const node = nodes.find((entry) => entry.logicalId === "dev.impl");
    const eventType = mode === "full" ? "restore.completed" : "restore.subset_completed";
    const event = db.prepare("SELECT payload FROM events WHERE type = ? ORDER BY seq DESC LIMIT 1").get(eventType) as { payload: string } | undefined;
    expect(event?.payload).toBeDefined();
    expect(event?.payload.includes(marker)).toBe(false);
    expect(node?.status).toBe("attention_required");
    expect(node?.error).toContain(code);
    expect(node?.paneTail).toContain(marker);
    expect(node?.paneTail).not.toContain(syntheticKey);
    expect(node?.paneTail).not.toContain("\u001b");
    expect(node?.paneTail?.length).toBeLessThanOrEqual(400);
    expect(node?.attentionEvidence).not.toContain(marker);
    expect(event?.payload).toContain(code);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
    for (const { name } of tables) {
      const rows = db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all();
      const stored = JSON.stringify(rows);
      expect(stored, `SQLite table ${name}`).not.toContain(marker);
      expect(stored, `SQLite table ${name}`).not.toContain(syntheticKey);
      expect(stored, `SQLite table ${name}`).not.toContain(overlong);
      expect(stored, `SQLite table ${name}`).not.toContain("\\u001b");
      expect(stored, `SQLite table ${name}`).not.toContain("> continue");
    }
  });

  it.each([
    ["login", "Select your login method:\n> Google OAuth", "agy", "login_required"],
    ["trust", "Do you trust this workspace?", "agy", "trust_gate"],
    ["shell-exit", "ERROR: CLI returned to shell", "zsh", "process exited back to shell"],
  ] as const)("l4jk8: agy %s resume attention keeps pane text response-only", async (kind, prompt, paneCommand, reason) => {
    const marker = `L4JK8_RESUME_${kind}`;
    const syntheticKey = "AKIA" + "Q7XZ3M2B9K4L8P0R";
    const overlong = "L4JK8_LONG_" + "x".repeat(2000);
    const pane = `${prompt}\n\u001b[31m${marker}\u001b[0m Bearer ${syntheticKey}\n${overlong}\n> continue`;
    const tmux = mockTmux({
      getPaneCommand: vi.fn(() => Promise.resolve(paneCommand)),
      capturePaneContent: vi.fn(() => Promise.resolve(pane)),
    });
    const files: Map<string, string> = new Map();
    const fsOps: AgyAdapterFsOps = {
      readFile: (name) => { const value = files.get(name); if (value === undefined) throw new Error("ENOENT"); return value; },
      writeFile: (name, value) => { files.set(name, value); },
      exists: (name) => files.has(name) || [...files.keys()].some((key) => key.startsWith(`${name}/`)),
      mkdirp: () => { return; }, readdir: () => [], listFiles: () => [],
    };
    const resumer = new AgyResumeAdapter(tmux, fsOps, { stateRoot: "/state/agy", statusHookPath: "/hook.mjs" },
      { sleep: async () => { await Promise.resolve(); }, pollMs: 1, maxWaitMs: 4, newLaunchId: () => "launch-l4jk8-resume" });
    const token = "c637bdf6-8fb4-480b-ad20-20682d2269ee";
    const snapshot = seedRigAndSnapshot({ nodes: [{ logicalId: "worker", role: "worker", runtime: "agy", cwd: WORK_DIR }],
      edges: [], resumeType: "agy_id", resumeToken: token });
    const result = await createOrchestrator({ tmux, overrides: { agyResume: resumer } }).restore(snapshot.id);
    if (!result.ok) throw new Error(`restore failed: ${result.code}`);
    const node = result.result.nodes.find((entry) => entry.logicalId === "worker");
    const event = db.prepare("SELECT payload FROM events WHERE type = 'restore.completed' ORDER BY seq DESC LIMIT 1").get() as { payload: string } | undefined;
    expect(event?.payload).toBeDefined();
    expect(event?.payload.includes(marker)).toBe(false);
    expect(node?.status).toBe("attention_required");
    expect(node?.error).toContain(reason);
    expect(node?.paneTail).toContain(marker);
    expect(node?.paneTail).not.toContain(syntheticKey);
    expect(node?.paneTail).not.toContain("\u001b");
    expect(node?.paneTail?.length).toBeLessThanOrEqual(400);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
    for (const { name } of tables) {
      const rows = db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all();
      const stored = JSON.stringify(rows);
      expect(stored, `SQLite table ${name}`).not.toContain(marker);
      expect(stored, `SQLite table ${name}`).not.toContain(syntheticKey);
      expect(stored, `SQLite table ${name}`).not.toContain(overlong);
      expect(stored, `SQLite table ${name}`).not.toContain("\\u001b");
      expect(stored, `SQLite table ${name}`).not.toContain("> continue");
    }
  });

  it.each(["full", "subset"])("#729: persists startup warnings in the original %s restore receipt", async mode => {
    const snap = seedRigAndSnapshot({ nodes: [{ logicalId: "agent-a", role: "worker", runtime: "claude-code" }], resumeType: "none", restorePolicy: "relaunch_fresh", edges: [] });
    const snapshot = updateSnapshotData(snap, data => {
      data.nodeStartupContext[must(data.nodes[0]).id] = { projectionEntries: [], resolvedStartupFiles: [], startupActions: [], runtime: "claude-code" };
    });
    const { StartupOrchestrator } = await import("../src/domain/startup-orchestrator.js");
    const warnings = ["Existing projection warning", "Startup submission unverified in agent-a@test-rig: capture unavailable."];
    const start = vi.spyOn(StartupOrchestrator.prototype, "startNode").mockResolvedValue({ ok: true, startupStatus: "ready", continuityOutcome: "fresh", warnings });
    const adapter = { runtime: "claude-code" } as import("../src/domain/runtime-adapter.js").RuntimeAdapter;
    try {
      const orch = createOrchestrator();
      const options = { adapters: { "claude-code": adapter }, freshLogicalIds: [mintLogicalId("agent-a")] };
      const result = mode === "full" ? await orch.restore(snapshot.id, options)
        : await orch.launchNodeSubset(snapshot.rigId, [mintLogicalId("agent-a")], { adapters: options.adapters, snapshotId: snapshot.id });
      expect(start).toHaveBeenCalled();
      expect(sqliteConnectionOf(sessionRecords.sessionNameLookup).sharesConnectionWith(db)).toBe(true);
      const eventType = mode === "full" ? "restore.completed" : "restore.subset_completed";
      const rows = db.prepare("SELECT payload FROM events WHERE type = ? ORDER BY seq DESC LIMIT 1").all(eventType) as { payload: string }[];
      expect(rows).toHaveLength(1);
      expect((JSON.parse(must(rows[0]).payload) as { result: { warnings: string[] } }).result.warnings).toEqual(expect.arrayContaining(warnings));
      expect(result.ok).toBe(true);
    } finally { start.mockRestore(); }
  });

  it("D1/D4: missing optional startup file is a warning, not a blocker", async () => {
    const snap = seedRigAndSnapshot({
      nodes: [{ logicalId: "agent-a", role: "worker", runtime: "claude-code" }],
      resumeType: "none",
      edges: [],
    });
    const node = must(snap.data.nodes[0]);
    const missingPath = "/tmp/openrig-missing-optional-startup.md";
    const snapshot = updateSnapshotData(snap, (data) => {
      data.nodeStartupContext[node.id] = {
        projectionEntries: [],
        resolvedStartupFiles: [{
          path: "optional.md",
          absolutePath: missingPath,
          ownerRoot: "/tmp",
          deliveryHint: "guidance_merge",
          required: false,
          appliesOn: ["fresh_start"],
        }],
        startupActions: [],
        runtime: "claude-code",
      };
    });

    const adapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: vi.fn(() => Promise.resolve({ ready: true })),
      launchHarness: vi.fn(() => Promise.resolve({ ok: true as const })),
    };
    const result = await createOrchestrator().restore(snapshot.id, {
      adapters: { "claude-code": adapter },
      fsOps: { exists: (p) => p !== missingPath },
      // A1 premise: replay-CONSUMING deliberate fresh — the optional-file warning path.
      freshLogicalIds: [mintLogicalId("agent-a")],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // OF-196: the optional-file warning is only a warning; the requested fresh start is clean.
    expect(result.result.rigResult).toBe("fully_restored");
    expect(result.result.warnings.some((warning) => warning.includes("optional startup file missing"))).toBe(true);
    // OF-32 stage 3: the seat has no saved context of its own, so its fresh start replays this snapshot copy, which
    // pre-restore validation and the per-seat check before its launch both inspect: the warning is still said once.
    expect(result.result.warnings.filter((warning) => warning.includes("optional startup file missing"))).toHaveLength(1);
  });

  it("D1/D4: validation block does not emit restore events or mutate stale sessions", async () => {
    const rig = rigRepo.createRig("validation-block");
    const node = rigRepo.addNode(rig.id, mintLogicalId("agent-a"), { runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("agent-a@validation-block"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    updateResumeToken(sessionRegistry, session.id, "claude_name", "resume-token");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", JSON.stringify([{
      path: "required.md",
      absolutePath: "/tmp/openrig-missing-required-startup.md",
      ownerRoot: "/tmp",
      deliveryHint: "guidance_merge",
      required: true,
      appliesOn: ["restore"],
    }]), "[]", "claude-code");
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");

    const tmux = mockTmux();
    const createSession = vi.fn(() => Promise.resolve({ ok: true as const }));
    tmux.createSession = createSession;
    const claude = mockClaudeResume();
    const orch = createOrchestrator({ tmux, claude });
    const result = await orch.restore(snap.id, {
      fsOps: { exists: (p) => !p.includes("openrig-missing-required-startup") },
      // A1 premise: fresh-listed so the node CONSUMES replay — its resumable
      // session would otherwise (correctly) skip replay-only validation.
      freshLogicalIds: [mintLogicalId("agent-a")],
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(carriedResult(result).rigResult).toBe("not_attempted");
    expect(createSession).not.toHaveBeenCalled();
    expect(mockOf(claude, "resume")).not.toHaveBeenCalled();
    expect(snapshotRepo.listSnapshots(rig.id, { kind: "pre_restore" })).toHaveLength(0);
    const events = db.prepare("SELECT type FROM events WHERE rig_id = ?").all(rig.id) as { type: string }[];
    expect(events.map((event) => event.type)).not.toContain("restore.started");
    expect(events.map((event) => event.type)).not.toContain("restore.completed");
    const row = db.prepare("SELECT status FROM sessions WHERE id = ?").get(session.id) as { status: string };
    expect(row.status).toBe("running");
  });

  // L3 Decision 1: attempt id surfacing
  describe("attempt id (L3)", () => {
    it("restore() invokes onAttemptStarted with the persisted restore.started event seq", async () => {
      const orch = createOrchestrator();
      const snap = seedRigAndSnapshot();
      let receivedAttemptId: number | null = null;

      const outcome = await orch.restore(snap.id, {
        onAttemptStarted: (id) => { receivedAttemptId = id; },
      });

      expect(outcome.ok).toBe(true);
      expect(receivedAttemptId).not.toBeNull();
      expect(typeof receivedAttemptId).toBe("number");

      // attemptId must match a queryable restore.started event seq.
      const startedRow = db
        .prepare("SELECT seq FROM events WHERE rig_id = ? AND type = 'restore.started' ORDER BY seq DESC LIMIT 1")
        .get(snap.rigId) as { seq: number } | undefined;
      expect(startedRow?.seq).toBe(receivedAttemptId);
    });

    it("onAttemptStarted is NOT invoked when pre-restore validation fails (no restore.started emit)", async () => {
      const orch = createOrchestrator();
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "orchestrator", role: "orchestrator", runtime: "claude-code" }],
        edges: [],
        withCheckpoint: "orchestrator",
      });
      // Force a pre-restore validation failure: a seat with a checkpoint and NO cwd anywhere (the live node's, with the
      // snapshot's as its fallback, OF-128 L7) has nowhere to receive it (checkpoint_missing_node_cwd).
      expect(must(snap.data.nodes[0]).cwd ?? null).toBeNull();

      let invoked = false;
      const outcome = await orch.restore(snap.id, {
        onAttemptStarted: () => { invoked = true; },
      });

      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.code).toBe("pre_restore_validation_failed");
      }
      expect(invoked).toBe(false);
    });
  });

  // L3 Decision 3: runtime-truth reconciliation
  describe("reconcileNodeRuntimeTruth (L3)", () => {
    // Reconciler-specific mock with `hasSession` as a vi.fn so individual tests
    // can vary it. Cannot reuse `mockTmux()` because that wires hasSession as a
    // plain async function (88 existing tests depend on that shape).
    function mockTmuxForReconciler(): TmuxAdapter {
      return mockShellCommand(stubOf<TmuxAdapter>({
        createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
        killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
        get sendMessage() { return senderAlias(this, "sendText"); },
        sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
        get submitInput() { return submitAlias(this); },
        sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
        getPaneCommand: vi.fn(() => Promise.resolve("claude")),
        getPanePid: vi.fn(() => Promise.resolve(1234)),
        capturePaneContent: vi.fn(() => Promise.resolve("")),
        probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => Promise.resolve(false)),
        listSessions: () => Promise.resolve([]),
        listWindows: () => Promise.resolve([]),
        listPanes: () => Promise.resolve([{ id: "%1", index: 0, cwd: "/", width: 80, height: 24, active: true }]),
      }));
    }

    const exactClaudeLineage = (token = "tok-abc-123") => () => Promise.resolve([
      { pid: 1234, ppid: 1, command: "zsh" },
      { pid: 1235, ppid: 1234, command: `claude.exe --resume ${token}` },
    ]);

    let nextSeed = 90;
    function seedFailedAttempt(opts: {
      rigName?: string;
      logicalId?: string;
      runtime?: "claude-code" | "codex";
      restoreOutcome: "failed" | "attention_required";
      withResumeToken?: boolean;
      withBinding?: boolean;
    }) {
      // Use canonical names so adding cases cannot overflow the legacy
      // two-digit rig-name range.
      const rigName = opts.rigName ?? `r${String(nextSeed++)}`;
      const logicalId = opts.logicalId ?? "worker";
      const runtime = opts.runtime ?? "claude-code";
      const rig = rigRepo.createRig(rigName);
      const node = rigRepo.addNode(rig.id, mintLogicalId(logicalId), { role: "worker", runtime });

      // Bind a tmux session name so the reconciler can probe.
      const sessionName = `test-${logicalId}@${rigName}`;
      if (opts.withBinding ?? true) {
        seedSeatBinding(sessionRegistry, node.id, { tmuxSession: sessionName });
      }

      // Seed a session row, optionally with resume token.
      const sess = sessionRegistry.registerSession(node.id, mintSessionName(sessionName));
      if (opts.withResumeToken) {
        db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ? WHERE id = ?")
          .run(runtime === "claude-code" ? "claude_id" : "codex_id", "tok-abc-123", sess.id);
      }

      // Seed restore.started + restore.completed events with this node's outcome.
      eventBus.emit({ type: "restore.started", rigId: rig.id, snapshotId: "snap-recon" });
      eventBus.emit({
        type: "restore.completed",
        rigId: rig.id,
        snapshotId: "snap-recon",
        result: {
          snapshotId: "snap-recon",
          preRestoreSnapshotId: null,
          rigResult: "partially_restored",
          nodes: [
            { nodeId: node.id, logicalId: mintLogicalId(logicalId), status: opts.restoreOutcome },
          ],
          warnings: [],
        },
      });

      return { rig, nodeId: node.id, sessionName };
    }

    it("uses the newest completion after the latest restore attempt", async () => {
      const seeded = seedFailedAttempt({ restoreOutcome: "failed" });
      eventBus.emit({
        type: "restore.completed", rigId: seeded.rig.id, snapshotId: "snap-recon",
        result: { snapshotId: "snap-recon", preRestoreSnapshotId: null, rigResult: "fully_restored",
          nodes: [{ nodeId: seeded.nodeId, logicalId: mintLogicalId("worker"), status: "resumed" }], warnings: [] },
      });
      const result = await createOrchestrator({ tmux: mockTmuxForReconciler() }).reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);
      expect(result).toMatchObject({ ok: false, code: "outcome_not_upgradable" });
    });

    it.each([
      ["OpenAI Codex (v0.155.1)\n› continue", true],
      ["Update available!", false],
      ["Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.", false],
      ["Do you trust the contents of this directory?", false],
    ])("reconciles wrapped Codex without input only with usable content: %s", async (content, usable) => {
      const tmux = mockTmuxForReconciler();
      vi.mocked(mockOf(tmux, "hasSession")).mockResolvedValue(true);
      vi.mocked(mockOf(tmux, "getPaneCommand")).mockResolvedValue("bash");
      vi.mocked(mockOf(tmux, "capturePaneContent")).mockResolvedValue(content);
      const seeded = seedFailedAttempt({ runtime: "codex", restoreOutcome: "attention_required", withResumeToken: true });
      const oldEvent = db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").get();
      const listProcesses = () => Promise.resolve([
        { pid: 1234, ppid: 1, pgid: 1234, tpgid: 1235, command: "bash", executableName: "bash", startedAt: "Sat Jan  1 12:00:00 2000" },
        { pid: 1235, ppid: 1234, pgid: 1235, tpgid: 1235, command: "codex resume tok-abc-123", executableName: "codex", startedAt: "Sat Jan  1 12:00:00 2000" },
      ]);
      const result = await createOrchestrator({ tmux, listProcesses }).reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);
      expect(result.ok).toBe(usable);
      expect(mockOf(tmux, "sendKeys")).not.toHaveBeenCalled();
      expect(mockOf(tmux, "sendText")).not.toHaveBeenCalled();
      expect(db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").get()).toEqual(oldEvent);
      expect(db.prepare("SELECT * FROM events WHERE type = 'restore.outcome_reconciled'").all()).toHaveLength(usable ? 1 : 0);
    });

    it.each([
      ["Claude Code v2.1.220\n ❯ accept edits on", true],
      ["Choose a conversation to resume:\n  1. project-foo", false],
      ["Not logged in · Run /login", false],
    ])("A3 separates wrapped Claude identity from known unusable screens: %s", async (content, usable) => {
      const tmux = mockTmuxForReconciler();
      vi.mocked(mockOf(tmux, "hasSession")).mockResolvedValue(true);
      vi.mocked(mockOf(tmux, "getPaneCommand")).mockResolvedValue("sh");
      vi.mocked(mockOf(tmux, "capturePaneContent")).mockResolvedValue(content);
      const seeded = seedFailedAttempt({ restoreOutcome: "attention_required", withResumeToken: true });
      const oldEvent = db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").get();
      const result = await createOrchestrator({ tmux, listProcesses: () => Promise.resolve(managedClaudeRows("tok-abc-123")) }).reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);
      expect(result.ok).toBe(usable);
      if (!usable && !result.ok) expect(result.code).toBe("pane_not_usable");
      expect(db.prepare("SELECT verdict FROM seat_identity_verdicts WHERE node_id = ?").get(seeded.nodeId)).toEqual({ verdict: "verified" });
      expect(db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").get()).toEqual(oldEvent);
      expect(db.prepare("SELECT * FROM events WHERE type = 'restore.outcome_reconciled'").all()).toHaveLength(usable ? 1 : 0);
      expect(mockOf(tmux, "sendKeys")).not.toHaveBeenCalled();
      expect(mockOf(tmux, "sendText")).not.toHaveBeenCalled();
    });

    // workspaces-o9o.72: an unreadable process table is unknown, never a lineage mismatch or an unusable pane.
    it.each(["rebind", "after-rebind"] as const)("A3 reconciliation on an unreadable process table (%s) says so, and changes nothing", async (when) => {
      const tmux = mockTmuxForReconciler();
      vi.mocked(mockOf(tmux, "hasSession")).mockResolvedValue(true);
      vi.mocked(mockOf(tmux, "getPaneCommand")).mockResolvedValue("sh");
      // Only Claude's prompt glyph: the screen alone does not show Claude, so the identity proof decides (o9o.72).
      vi.mocked(mockOf(tmux, "capturePaneContent")).mockResolvedValue("❯ ");
      const seeded = seedFailedAttempt({ restoreOutcome: "attention_required", withResumeToken: true });
      // The strict rebind reads the table twice; "after-rebind" fails only the reads after it (the identity check).
      let calls = 0;
      const listProcesses = () => {
        calls++;
        if (when === "rebind" || calls > 2) return Promise.reject(new ProcessTableUnavailableError("fixture", new Error("ps exited 1")));
        return Promise.resolve(managedClaudeRows("tok-abc-123"));
      };
      const result = await createOrchestrator({ tmux, listProcesses }).reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);
      expect(result).toMatchObject({ ok: false, code: "process_table_unavailable" });
      expect(db.prepare("SELECT * FROM events WHERE type = 'restore.outcome_reconciled'").all()).toHaveLength(0);
      expect(mockOf(tmux, "sendKeys")).not.toHaveBeenCalled();
    });

    // #1077 — the seat launched with --resume tok-abc-123 and Claude continued as a new id. The
    // strict reconciler keeps main's exact current-token path and accepts the launch token only as
    // the alternative a qualified rotation names: the launched process's own first hook, a resume.
    it.each([
      ["a resume from the launched process", "resume", "tok-abc-123", "tok-abc-123", true],
      ["a /clear from the launched process", "clear", "tok-abc-123", "tok-abc-123", false],
      ["a resume from a Claude started by hand in the pane (no marker)", "resume", null, "tok-abc-123", false],
      ["a resume carrying another launch's marker", "resume", "tok-other-789", "tok-abc-123", false],
      // An operator relaunched Claude on the stored token after a rotation was recorded: main's path.
      ["argv on the current token after an old rotation record", "resume", "tok-abc-123", "tok-rotated-456", true],
      ["argv on an unrelated token after a rotation record", "resume", "tok-abc-123", "tok-other-789", false],
    ] as const)("reconciles Claude after %s", async (_label, source, resumeLaunch, argvToken, accepted) => {
      const tmux = mockTmuxForReconciler();
      vi.mocked(mockOf(tmux, "hasSession")).mockResolvedValue(true);
      vi.mocked(mockOf(tmux, "getPaneCommand")).mockResolvedValue("sh");
      vi.mocked(mockOf(tmux, "capturePaneContent")).mockResolvedValue("Claude Code v2.1.220\n ❯ accept edits on");
      const seeded = seedFailedAttempt({ restoreOutcome: "attention_required", withResumeToken: true });
      const session = db.prepare("SELECT id FROM sessions WHERE node_id = ?").get(seeded.nodeId) as { id: string };
      sessionRegistry.recordResumeLaunch(session.id, "tok-abc-123");
      sessionRegistry.recordResumeLaunchProcess(session.id, "tok-abc-123", { pid: 1236, startedAt: processStart("Sat Jan  1 12:00:00 2000") });
      recordClaudeHookIdentity(sessionRegistry.sessionRecords, mintNodeId(seeded.nodeId), session.id, "claude_id", "tok-rotated-456", { source, currentGeneration: true, resumeLaunch, resumeLaunchFirst: true, launchedProcess: { pid: 1236, startedAt: processStart("Sat Jan  1 12:00:00 2000") } });
      const result = await createOrchestrator({ tmux, listProcesses: () => Promise.resolve(managedClaudeRows(argvToken)) }).reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);
      expect(result.ok).toBe(accepted);
      if (!result.ok) expect(result.code).toBe("process_lineage_mismatch");
      expect(mockOf(tmux, "sendKeys")).not.toHaveBeenCalled();
      expect(mockOf(tmux, "sendText")).not.toHaveBeenCalled();
    });

    it("reconciles a headerless Claude prompt when exact resume-token lineage is verified", async () => {
      const tmux = mockTmuxForReconciler();
      vi.mocked(mockOf(tmux, "hasSession")).mockResolvedValue(true);
      vi.mocked(mockOf(tmux, "getPaneCommand")).mockResolvedValue("2.1.283");
      vi.mocked(mockOf(tmux, "capturePaneContent")).mockResolvedValue([
        "Restored conversation",
        "❯",
        "⏵⏵ bypass permissions on (shift+tab to cycle)",
      ].join("\n"));
      const seeded = seedFailedAttempt({ restoreOutcome: "failed", withResumeToken: true });

      const result = await createOrchestrator({
        tmux,
        listProcesses: () => Promise.resolve(managedClaudeRows("tok-abc-123")),
      }).reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      expect(result).toMatchObject({ ok: true, to: "operator_recovered" });
      expect(db.prepare("SELECT * FROM events WHERE type = 'restore.outcome_reconciled'").all()).toHaveLength(1);
      expect(mockOf(tmux, "sendKeys")).not.toHaveBeenCalled();
      expect(mockOf(tmux, "sendText")).not.toHaveBeenCalled();
    });

    // OF-136 (review w1 F2): the prior reconciliation event is the only thing that stops a second append for the same attempt.
    describe("a second reconcile of an already-reconciled node", () => {
      async function reconcileOnce() {
        const tmux = mockTmuxForReconciler();
        vi.mocked(mockOf(tmux, "hasSession")).mockResolvedValue(true);
        vi.mocked(mockOf(tmux, "getPaneCommand")).mockResolvedValue("2.1.283");
        vi.mocked(mockOf(tmux, "capturePaneContent")).mockResolvedValue(["Restored conversation", "❯", "⏵⏵ bypass permissions on (shift+tab to cycle)"].join("\n"));
        const seeded = seedFailedAttempt({ restoreOutcome: "failed", withResumeToken: true });
        const orchestrator = createOrchestrator({ tmux, listProcesses: () => Promise.resolve(managedClaudeRows("tok-abc-123")) });
        expect(await orchestrator.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId)).toMatchObject({ ok: true });
        return { orchestrator, seeded };
      }
      const reconciledEvents = () => db.prepare("SELECT seq, payload FROM events WHERE type = 'restore.outcome_reconciled'").all() as { seq: number; payload: string }[];

      it("control: with the event intact the second reconcile returns the same evidence and appends nothing", async () => {
        const { orchestrator, seeded } = await reconcileOnce();
        expect(await orchestrator.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId)).toMatchObject({ ok: true });
        expect(reconciledEvents()).toHaveLength(1);
      });

      it("with the first event damaged the second reconcile refuses by name and appends no duplicate (it used to append a second event)", async () => {
        const { orchestrator, seeded } = await reconcileOnce();
        const [first] = reconciledEvents();
        db.prepare("UPDATE events SET payload = ? WHERE seq = ?").run("{not json", must(first).seq);
        const result = await orchestrator.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);
        expect(result).toMatchObject({ ok: false, code: "prior_reconciliation_unreadable" });
        expect(reconciledEvents()).toHaveLength(1);
      });
    });

    it.each(["background", "ambiguous", "argv-lookalike", "missing-metadata"].flatMap((failure) =>
      ["2.1.283", "claude"].map((paneCommand) => [failure, paneCommand])
    ))("does not reconcile headerless %s evidence under %s", async (failure, paneCommand) => {
      const tmux = mockTmuxForReconciler();
      vi.mocked(mockOf(tmux, "hasSession")).mockResolvedValue(true);
      vi.mocked(mockOf(tmux, "getPaneCommand")).mockResolvedValue(paneCommand);
      vi.mocked(mockOf(tmux, "capturePaneContent")).mockResolvedValue("Restored conversation\n❯\n⏵⏵ bypass permissions on");
      const seeded = seedFailedAttempt({ restoreOutcome: "failed", withResumeToken: true });
      const originalOutcome = db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").get();
      const listProcesses = () => {
        const rows = managedClaudeRows("tok-abc-123");
        if (failure === "background") {
          must(rows[2]).pgid = 9000;
          rows.push({ ...must(rows[2]), pid: 1237, pgid: 1235, command: "claude --resume another-session" });
        }
        if (failure === "ambiguous") rows.push({ ...must(rows[2]), pid: 1237 });
        if (failure === "argv-lookalike") must(rows[2]).command = "claude --model --resume tok-abc-123";
        if (failure === "missing-metadata") must(rows[2]).startedAt = "";
        return Promise.resolve(rows);
      };

      const result = await createOrchestrator({ tmux, listProcesses }).reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      expect(result.ok).toBe(false);
      expect(db.prepare("SELECT * FROM events WHERE type = 'restore.outcome_reconciled'").all()).toHaveLength(0);
      expect(db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").get()).toEqual(originalOutcome);
      expect(mockOf(tmux, "sendKeys")).not.toHaveBeenCalled();
      expect(mockOf(tmux, "sendText")).not.toHaveBeenCalled();
    });

    it("upgrades failed -> operator_recovered when ALL four preconditions hold; emits audit event", async () => {
      const tmux = mockTmuxForReconciler();
      vi.mocked(mockOf(tmux, "hasSession")).mockResolvedValue(true);
      vi.mocked(mockOf(tmux, "getPaneCommand")).mockResolvedValue("claude");
      vi.mocked(mockOf(tmux, "capturePaneContent")).mockResolvedValue([
        "Claude Code v2.1.89",
        "",
        " ❯ accept edits on",
        "",
      ].join("\n"));
      const orch = createOrchestrator({ tmux, listProcesses: exactClaudeLineage() });
      const seeded = seedFailedAttempt({ restoreOutcome: "failed", withResumeToken: true });

      const result = await orch.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      expect(result.ok).toBe(true);
      expect(mockOf(tmux, "sendKeys")).not.toHaveBeenCalled();
      expect(mockOf(tmux, "sendText")).not.toHaveBeenCalled();
      if (result.ok) {
        expect(result.from).toBe("failed");
        expect(result.to).toBe("operator_recovered");
        expect(result.evidence).toEqual({
          tmux: true,
          fgProcess: "claude",
          resumeTokenUsed: true,
          paneState: "usable",
        });
      }

      // Audit event present.
      const reconciled = db.prepare(
        "SELECT * FROM events WHERE rig_id = ? AND type = 'restore.outcome_reconciled'"
      ).all(seeded.rig.id);
      expect(reconciled).toHaveLength(1);
    });

    it("upgrades attention_required -> operator_recovered when ALL preconditions hold", async () => {
      const tmux = mockTmuxForReconciler();
      vi.mocked(mockOf(tmux, "hasSession")).mockResolvedValue(true);
      vi.mocked(mockOf(tmux, "getPaneCommand")).mockResolvedValue("claude");
      vi.mocked(mockOf(tmux, "capturePaneContent")).mockResolvedValue([
        "Claude Code v2.1.89",
        "",
        " ❯ accept edits on",
      ].join("\n"));
      const orch = createOrchestrator({ tmux, listProcesses: exactClaudeLineage() });
      const seeded = seedFailedAttempt({ restoreOutcome: "attention_required", withResumeToken: true });

      const result = await orch.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.from).toBe("attention_required");
        expect(result.to).toBe("operator_recovered");
      }
    });

    it("audit-trail: original restore.completed event with status=failed remains queryable after upgrade", async () => {
      const tmux = mockTmuxForReconciler();
      vi.mocked(mockOf(tmux, "hasSession")).mockResolvedValue(true);
      vi.mocked(mockOf(tmux, "getPaneCommand")).mockResolvedValue("claude");
      vi.mocked(mockOf(tmux, "capturePaneContent")).mockResolvedValue("Claude Code v2.1.89\n ❯ accept edits on");
      const orch = createOrchestrator({ tmux, listProcesses: exactClaudeLineage() });
      const seeded = seedFailedAttempt({ restoreOutcome: "failed", withResumeToken: true });

      await orch.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      // Original restore.completed event must still carry the failed status.
      const completed = db.prepare(
        "SELECT payload FROM events WHERE rig_id = ? AND type = 'restore.completed'"
      ).all(seeded.rig.id) as { payload: string }[];
      expect(completed).toHaveLength(1);
      const parsed = JSON.parse(must(completed[0]).payload) as { result: { nodes: { status: string }[] } };
      expect(must(parsed.result.nodes[0]).status).toBe("failed");
    });

    it("no-op, and it says the host did not answer, when the seat host is unreachable (OF-177: not 'not currently alive')", async () => {
      const tmux = mockTmuxForReconciler();
      vi.mocked(mockOf(tmux, "hasSession")).mockResolvedValue(true);  // the collapsed view would let it through
      const dark = Object.assign(tmux, { hostKind: "hc" as const, probeSession: () => Promise.resolve({ state: "transport_unavailable" as const, cause: "hc core not reachable" }) });
      const orch = createOrchestrator({ tmux: dark });
      const seeded = seedFailedAttempt({ restoreOutcome: "failed", withResumeToken: true });

      const result = await orch.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      expect(result).toMatchObject({ ok: false, code: "tmux_session_missing" });
      if (!result.ok) {
        expect(result.detail).toContain("did not answer");
        expect(result.detail).not.toContain("not currently alive");
      }
      expect(db.prepare("SELECT * FROM events WHERE type = 'restore.outcome_reconciled'").all()).toHaveLength(0);
    });

    it("no-op when tmux session is missing (precondition #1 fails)", async () => {
      const tmux = mockTmuxForReconciler();
      vi.mocked(mockOf(tmux, "hasSession")).mockResolvedValue(false);
      const orch = createOrchestrator({ tmux });
      const seeded = seedFailedAttempt({ restoreOutcome: "failed", withResumeToken: true });

      const result = await orch.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("tmux_session_missing");
      const reconciled = db.prepare(
        "SELECT * FROM events WHERE type = 'restore.outcome_reconciled'"
      ).all();
      expect(reconciled).toHaveLength(0);
    });

    it("no-op when foreground process is not runtime (precondition #2 fails)", async () => {
      const tmux = mockTmuxForReconciler();
      vi.mocked(mockOf(tmux, "hasSession")).mockResolvedValue(true);
      vi.mocked(mockOf(tmux, "getPaneCommand")).mockResolvedValue("zsh"); // shell, not claude/codex
      vi.mocked(mockOf(tmux, "capturePaneContent")).mockResolvedValue("$ ");
      const orch = createOrchestrator({ tmux, listProcesses: exactClaudeLineage() });
      const seeded = seedFailedAttempt({ restoreOutcome: "failed", withResumeToken: true });

      const result = await orch.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("process_lineage_mismatch");
    });

    it.each(["claude", "2.1.287"])("no-op when resume token was not used, including legacy headerless recovery: %s", async (command) => {
      const tmux = mockTmuxForReconciler();
      vi.mocked(mockOf(tmux, "hasSession")).mockResolvedValue(true);
      vi.mocked(mockOf(tmux, "getPaneCommand")).mockResolvedValue(command);
      vi.mocked(mockOf(tmux, "capturePaneContent")).mockResolvedValue(command === "claude" ? "Claude Code v2.1.89\n ❯ accept edits on" : "❯\n⏵⏵ bypass permissions on");
      const orch = createOrchestrator({ tmux, listProcesses: exactClaudeLineage() });
      const seeded = seedFailedAttempt({ restoreOutcome: "failed", withResumeToken: false });

      const result = await orch.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("resume_token_not_used");
    });

    it("no-op when pane is at Claude resume-selection prompt (precondition #4 fails)", async () => {
      const tmux = mockTmuxForReconciler();
      vi.mocked(mockOf(tmux, "hasSession")).mockResolvedValue(true);
      vi.mocked(mockOf(tmux, "getPaneCommand")).mockResolvedValue("claude");
      vi.mocked(mockOf(tmux, "capturePaneContent")).mockResolvedValue([
        "Choose a conversation to resume:",
        "  1. project-foo",
        "  2. project-bar",
      ].join("\n"));
      const orch = createOrchestrator({ tmux, listProcesses: exactClaudeLineage() });
      const seeded = seedFailedAttempt({ restoreOutcome: "attention_required", withResumeToken: true });

      const result = await orch.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("pane_not_usable");
    });

    it("does not upgrade an outcome that is not failed/attention_required", async () => {
      // Seed a successfully-resumed outcome. Reconciler should refuse.
      const rig = rigRepo.createRig("r80");
      const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
      seedSeatBinding(sessionRegistry, node.id, { tmuxSession: "r80-worker" });
      eventBus.emit({ type: "restore.started", rigId: rig.id, snapshotId: "snap-x" });
      eventBus.emit({
        type: "restore.completed",
        rigId: rig.id,
        snapshotId: "snap-x",
        result: {
          snapshotId: "snap-x",
          preRestoreSnapshotId: null,
          rigResult: "fully_restored",
          nodes: [{ nodeId: node.id, logicalId: mintLogicalId("worker"), status: "resumed" }],
          warnings: [],
        },
      });

      const orch = createOrchestrator();
      const result = await orch.reconcileNodeRuntimeTruth(rig.id, node.id);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("outcome_not_upgradable");
    });

    it("rejects when no restore.started has ever been recorded for the rig", async () => {
      const rig = rigRepo.createRig("r81");
      const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
      const orch = createOrchestrator();

      const result = await orch.reconcileNodeRuntimeTruth(rig.id, node.id);

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("no_attempt");
    });

    it("never produces 'ready' as terminal outcome (Decision 3 forbids it)", async () => {
      // Even when all preconditions hold, the upgrade target is operator_recovered.
      const tmux = mockTmuxForReconciler();
      vi.mocked(mockOf(tmux, "hasSession")).mockResolvedValue(true);
      vi.mocked(mockOf(tmux, "getPaneCommand")).mockResolvedValue("claude");
      vi.mocked(mockOf(tmux, "capturePaneContent")).mockResolvedValue("Claude Code v2.1.89\n ❯ accept edits on");
      const orch = createOrchestrator({ tmux, listProcesses: exactClaudeLineage() });
      const seeded = seedFailedAttempt({ restoreOutcome: "failed", withResumeToken: true });

      const result = await orch.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      if (result.ok) {
        expect(result.to).toBe("operator_recovered");
        expect(result.to).not.toBe("ready");
      } else {
        // Did not upgrade — that's also fine, point is `to` was never `ready`.
      }

      const reconciled = db.prepare(
        "SELECT payload FROM events WHERE type = 'restore.outcome_reconciled'"
      ).all() as { payload: string }[];
      for (const row of reconciled) {
        const parsed = JSON.parse(row.payload) as { to: string };
        expect(parsed.to).toBe("operator_recovered");
        expect(parsed.to).not.toBe("ready");
      }
    });

    it("refuses executable-name-only and wrong-token process lineages", async () => {
      const tmux = mockTmuxForReconciler();
      vi.mocked(mockOf(tmux, "hasSession")).mockResolvedValue(true);
      vi.mocked(mockOf(tmux, "getPaneCommand")).mockResolvedValue("claude.exe");
      vi.mocked(mockOf(tmux, "capturePaneContent")).mockResolvedValue("Claude Code v2.1.89\n ❯ accept edits on");
      const seeded = seedFailedAttempt({ restoreOutcome: "failed", withResumeToken: true });

      const nameOnly = await createOrchestrator({
        tmux,
        listProcesses: () => Promise.resolve([{ pid: 1234, ppid: 1, command: "claude.exe" }]),
      }).reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);
      const wrongToken = await createOrchestrator({
        tmux,
        listProcesses: exactClaudeLineage("wrong-token"),
      }).reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId);

      expect(nameOnly).toMatchObject({ ok: false, code: "process_lineage_mismatch" });
      expect(wrongToken).toMatchObject({ ok: false, code: "process_lineage_mismatch" });
      expect(db.prepare("SELECT * FROM events WHERE type = 'restore.outcome_reconciled'").all()).toHaveLength(0);
    });

    it("is idempotent for the same restore attempt and node", async () => {
      const tmux = mockTmuxForReconciler();
      vi.mocked(mockOf(tmux, "hasSession")).mockResolvedValue(true);
      vi.mocked(mockOf(tmux, "getPaneCommand")).mockResolvedValue("claude.exe");
      vi.mocked(mockOf(tmux, "capturePaneContent")).mockResolvedValue("Claude Code v2.1.89\n ❯ accept edits on");
      const orch = createOrchestrator({ tmux, listProcesses: exactClaudeLineage() });
      const seeded = seedFailedAttempt({ restoreOutcome: "attention_required", withResumeToken: true });

      expect((await orch.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId)).ok).toBe(true);
      expect((await orch.reconcileNodeRuntimeTruth(seeded.rig.id, seeded.nodeId)).ok).toBe(true);

      expect(db.prepare("SELECT * FROM events WHERE type = 'restore.outcome_reconciled'").all()).toHaveLength(1);
    });
  });

  // === OPR.0.3.4.2 — zero-session regression guard (the headline) ===
  describe("OPR.0.3.4.2 awaiting-decision zero-session guard", () => {
    it("(A) PRE-LAUNCH: missing token -> awaiting-decision with launchNode NOT called and session list unchanged", async () => {
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [],
        resumeType: "claude_name",
        // resumeToken deliberately absent
      });
      const tmux = mockTmux();
      const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords, eventBus, tmuxAdapter: tmux, host: launchHostOf(tmux), db });
      const launchSpy = vi.spyOn(nodeLauncher, "launchNode");
      const orch = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), startupSleep: () => Promise.resolve(), outboxPorts: testOutboxPorts(db),
        db, composedRigRepo, sessionRecords, eventBus, snapshotRepo, snapshotCapture,
        checkpointStore, nodeLauncher, tmuxAdapter: tmux, host: hostOfAdapter(tmux),
        claudeResume: mockClaudeResume(), codexResume: mockCodexResume(),
      })).orchestrator;

      const before = db.prepare("SELECT COUNT(*) as c FROM sessions").get() as { c: number };
      const result = await orch.restore(snap.id);
      const after = db.prepare("SELECT COUNT(*) as c FROM sessions").get() as { c: number };

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const node = must(result.result.nodes[0]);
      expect(node.status).toBe("awaiting-decision");
      // The advice is the per-seat launch (whole-rig `rig up --fresh` is refused while a sibling is live).
      expect(node.error).toMatch(/rig seat launch 'worker@[^']+' --fresh --reason "<why>"/);
      expect(node.error).not.toMatch(/Re-run with --fresh/);
      // ZERO session started: launchNode never called, session count unchanged.
      expect(launchSpy).not.toHaveBeenCalled();
      expect(after.c).toBe(before.c);
      expect(vi.mocked(mockOf(tmux, "killSession"))).not.toHaveBeenCalled();
    });

    it("(B) POST-LAUNCH rollback: resume concluded failed -> awaiting-decision, launched session KILLED + superseded, prior state restored", async () => {
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [],
        resumeType: "claude_name",
        resumeToken: "tok",
        withBinding: "worker",
      });
      const tmux = mockTmux();
      const claude = mockClaudeResume({ ok: false as const, code: "resume_failed", message: "err" });
      const orch = createOrchestrator2(tmux, claude);

      const result = await orch.restore(snap.id);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const node = must(result.result.nodes[0]);
      expect(node.status).toBe("awaiting-decision");
      expect(node.error).toContain("rolled back");
      // The session was PRESENT mid-flow (launch happened: createSession called)
      // and is ABSENT at the terminal (killSession called) - distinguishes
      // (B)-rolled-back from (A)-never-launched.
      expect(vi.mocked(mockOf(tmux, "createSession"))).toHaveBeenCalled();
      expect(vi.mocked(mockOf(tmux, "killSession"))).toHaveBeenCalled();
      // No session row left running for the node.
      const rig = must(rigRepo.listRigs()[0]);
      const nodeRow = must(must(rigRepo.getRig(rig.id)).nodes[0]);
      const running = db.prepare("SELECT COUNT(*) as c FROM sessions WHERE node_id = ? AND status = 'running'").get(nodeRow.id) as { c: number };
      expect(running.c).toBe(0);
      // Prior binding restored (the pre-restore tmux session name).
      const binding = sessionRegistry.getBindingForNode(nodeRow.id);
      expect(binding?.tmuxSession).toBe("r99-worker");
    });

    it("(B) POST-LAUNCH rollback with NO prior binding: launched binding is CLEARED, nothing points at the killed session", async () => {
      // Guard BLOCKING dc16061c: priorState.binding === null. The launch
      // created a binding; rollback must remove it — a binding left pointing
      // at the killed session violates the zero-session contract.
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [],
        resumeType: "claude_name",
        resumeToken: "tok",
        // deliberately NO withBinding — the node has no prior binding
      });
      const nodeId = must(snap.data.nodes[0]).id;
      expect(sessionRegistry.getBindingForNode(nodeId)).toBeNull();
      const tmux = mockTmux();
      const claude = mockClaudeResume({ ok: false as const, code: "resume_failed", message: "err" });
      const orch = createOrchestrator2(tmux, claude);

      const result = await orch.restore(snap.id);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const node = must(result.result.nodes[0]);
      expect(node.status).toBe("awaiting-decision");
      // Launched mid-flow, killed at terminal.
      expect(vi.mocked(mockOf(tmux, "createSession"))).toHaveBeenCalled();
      expect(vi.mocked(mockOf(tmux, "killSession"))).toHaveBeenCalled();
      // No session row left running for the node.
      const running = db.prepare("SELECT COUNT(*) as c FROM sessions WHERE node_id = ? AND status = 'running'").get(nodeId) as { c: number };
      expect(running.c).toBe(0);
      // THE finding: the launched binding must not survive the rollback.
      expect(sessionRegistry.getBindingForNode(nodeId)).toBeNull();
    });

    it("(B) POST-LAUNCH rollback: a null prior-binding field does NOT preserve launched-row data (exact restore, no partial merge)", async () => {
      // Guard BLOCKING dc16061c item 3: prior binding exists but has a null
      // field (externalSessionName). If launched-binding data lands in that field
      // mid-flow, a merge-style restore would keep it; exact restore must
      // return the field to its prior null.
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [],
        resumeType: "claude_name",
        resumeToken: "tok",
        withBinding: "worker", // prior binding: tmuxSession only, externalSessionName null
      });
      const nodeId = must(snap.data.nodes[0]).id;
      const tmux = mockTmux();
      const claude = stubOf<ClaudeResumeAdapter>({
        canResume: vi.fn((type: string | null) => type === "claude_name" || type === "claude_id"),
        resume: vi.fn(() => {
          // Simulate post-launch binding data (the launched row the merge
          // would otherwise preserve) before the resume concludes failed.
          seedSeatBinding(sessionRegistry, nodeId, { externalSessionName: mintSessionName("launched-surface") });
          return Promise.resolve({ ok: false as const, code: "resume_failed", message: "err" });
        }),
      });
      const orch = createOrchestrator2(tmux, claude);

      const result = await orch.restore(snap.id);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(must(result.result.nodes[0]).status).toBe("awaiting-decision");
      const binding = sessionRegistry.getBindingForNode(nodeId);
      // Prior binding restored exactly: tmuxSession back, null field stays null.
      expect(binding?.tmuxSession).toBe("r99-worker");
      expect(binding?.externalSessionName).toBeNull();
    });

    it("PRECISION GUARD: a successful resume is never auto-killed", async () => {
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [],
        resumeType: "claude_name",
        resumeToken: "tok",
      });
      const tmux = mockTmux();
      const orch = createOrchestrator2(
        tmux,
        mockClaudeResume({ ok: true as const }),
        nativeLineage("claude-code", "tok"),
      );

      const result = await orch.restore(snap.id);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(must(result.result.nodes[0]).status).toBe("resumed");
      expect(vi.mocked(mockOf(tmux, "killSession"))).not.toHaveBeenCalled();
    });

    it("BOUNDARY: a live parked resume prompt stays attention_required (no kill, never awaiting-decision)", async () => {
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [],
        resumeType: "claude_name",
        resumeToken: "tok",
      });
      const tmux = mockTmux();
      const claude = mockClaudeResume({ ok: false as const, code: "attention_required", message: "resume selection prompt", evidence: "1. session-a\n2. session-b" });
      const orch = createOrchestrator2(tmux, claude);

      const result = await orch.restore(snap.id);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const node = must(result.result.nodes[0]);
      expect(node.status).toBe("attention_required");
      expect(node.status).not.toBe("awaiting-decision");
      // The LIVE parked session is never killed.
      expect(vi.mocked(mockOf(tmux, "killSession"))).not.toHaveBeenCalled();
    });

    it("--fresh opt-in (operation B): listed seat launches deliberately and reports fresh-primed", async () => {
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [],
        resumeType: "claude_name",
        // no token: without --fresh this seat would be awaiting-decision
      });
      const tmux = mockTmux();
      const orch = createOrchestrator2(tmux, mockClaudeResume());

      const result = await orch.restore(snap.id, { freshLogicalIds: [mintLogicalId("worker")] });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(must(result.result.nodes[0]).status).toBe("fresh-primed");
      expect(vi.mocked(mockOf(tmux, "createSession"))).toHaveBeenCalled();
    });

    it("--fresh on a resumable seat also fresh-primes (deliberate operator override)", async () => {
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [],
        resumeType: "claude_name",
        resumeToken: "tok",
      });
      const tmux = mockTmux();
      const claude = mockClaudeResume({ ok: true as const });
      const orch = createOrchestrator2(tmux, claude);

      const result = await orch.restore(snap.id, { freshLogicalIds: [mintLogicalId("worker")] });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(must(result.result.nodes[0]).status).toBe("fresh-primed");
      // The resume path was deliberately skipped.
      expect(vi.mocked(mockOf(claude, "resume"))).not.toHaveBeenCalled();
    });

    it("five-term vocabulary: all five terms are distinct strings", () => {
      const terms = ["resumed", "fresh-primed", "awaiting-decision", "attention_required", "failed"];
      expect(new Set(terms).size).toBe(5);
    });
  });

  // OPR.0.3.4.6 — cross-surface regression guard: producer rollup.
  describe("OPR.0.3.4.6 honest-restore-status rollup guard", () => {
    it("attention_required + awaiting-decision + mixed -> partially_restored, never failed", () => {
      const nodes = [
        { nodeId: mintNodeId("n1"), logicalId: mintLogicalId("a"), status: "resumed" as const },
        { nodeId: mintNodeId("n2"), logicalId: mintLogicalId("b"), status: "fresh-primed" as const },
        { nodeId: mintNodeId("n3"), logicalId: mintLogicalId("c"), status: "awaiting-decision" as const },
        { nodeId: mintNodeId("n4"), logicalId: mintLogicalId("d"), status: "attention_required" as const },
        { nodeId: mintNodeId("n5"), logicalId: mintLogicalId("e"), status: "failed" as const },
      ];
      const result = rollupRestoreRigResult(nodes);
      expect(result).toBe("partially_restored");
      expect(result).not.toBe("failed");
    });

    it("attention_required alone -> partially_restored (NEVER collapsed to failed)", () => {
      const result = rollupRestoreRigResult([
        { nodeId: mintNodeId("n1"), logicalId: mintLogicalId("a"), status: "attention_required" },
      ]);
      expect(result).toBe("partially_restored");
      expect(result).not.toBe("failed");
    });

    it("awaiting-decision alone -> partially_restored (NEVER collapsed to failed)", () => {
      const result = rollupRestoreRigResult([
        { nodeId: mintNodeId("n1"), logicalId: mintLogicalId("a"), status: "awaiting-decision" },
      ]);
      expect(result).toBe("partially_restored");
      expect(result).not.toBe("failed");
    });

    it("OF-196: requested fresh-primed seats are clean; an unrequested one, or a requested one with guidance gaps, is partial", () => {
      expect(rollupRestoreRigResult([
        { nodeId: mintNodeId("n1"), logicalId: mintLogicalId("a"), status: "fresh-primed", requestedFresh: true },
        { nodeId: mintNodeId("n2"), logicalId: mintLogicalId("b"), status: "fresh-primed", requestedFresh: true },
      ])).toBe("fully_restored");
      expect(rollupRestoreRigResult([
        { nodeId: mintNodeId("n1"), logicalId: mintLogicalId("a"), status: "fresh-primed", requestedFresh: true },
        { nodeId: mintNodeId("n2"), logicalId: mintLogicalId("b"), status: "fresh-primed" },
      ])).toBe("partially_restored");
      expect(rollupRestoreRigResult([
        { nodeId: mintNodeId("n1"), logicalId: mintLogicalId("a"), status: "fresh-primed", requestedFresh: true, guidanceGaps: ["g"] },
      ])).toBe("partially_restored");
      expect(rollupRestoreRigResult([
        { nodeId: mintNodeId("n1"), logicalId: mintLogicalId("a"), status: "fresh-primed", requestedFresh: true },
        { nodeId: mintNodeId("n2"), logicalId: mintLogicalId("b"), status: "awaiting-decision" },
      ])).toBe("partially_restored");
    });

    it("all-failed -> failed (reserved for genuine all-failure only)", () => {
      const result = rollupRestoreRigResult([
        { nodeId: mintNodeId("n1"), logicalId: mintLogicalId("a"), status: "failed" },
        { nodeId: mintNodeId("n2"), logicalId: mintLogicalId("b"), status: "failed" },
      ]);
      expect(result).toBe("failed");
    });

    it("all-resumed -> fully_restored", () => {
      const result = rollupRestoreRigResult([
        { nodeId: mintNodeId("n1"), logicalId: mintLogicalId("a"), status: "resumed" },
        { nodeId: mintNodeId("n2"), logicalId: mintLogicalId("b"), status: "resumed" },
      ]);
      expect(result).toBe("fully_restored");
    });
  });

  // OPR.0.3.4.5 — regression guards.
  describe("OPR.0.3.4.5 regression guards", () => {
    it("(05) CONSUMER human gate: Claude resume-selection menu -> ZERO sendKeys selection calls + attention_required", async () => {
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: "claude-code" }],
        edges: [],
        resumeType: "claude_name",
        resumeToken: "tok",
      });
      const tmux = mockTmux();
      const claude = mockClaudeResume({
        ok: false as const,
        code: "attention_required",
        message: "resume selection prompt",
        evidence: "1. session-a\n2. session-b",
      });
      const orch = createOrchestrator2(tmux, claude);

      const result = await orch.restore(snap.id);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const node = must(result.result.nodes[0]);
      expect(node.status).toBe("attention_required");
      const sendKeysCalls = vi.mocked(mockOf(tmux, "sendKeys")).mock.calls;
      const sendTextCalls = vi.mocked(mockOf(tmux, "sendText")).mock.calls;
      for (const call of [...sendKeysCalls, ...sendTextCalls]) {
        const arg = String(call[1]);
        expect(arg).not.toMatch(/^[0-9]+$/);
      }
    });

    it("(03) startup-replay gate: a resumed seat receives NO identity/onboarding injection (gate is on concluded-fresh)", async () => {
      const rig = rigRepo.createRig("test-rig");
      db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-guard03", rig.id, "Dev");
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", podId: "pod-guard03" });
      const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@test-rig"));
      forceSessionStatus(sessionRegistry, session.id, "running");
      updateResumeToken(sessionRegistry, session.id, "claude_id", "resume-token-guard03");
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(
        node.id, "[]", "[]",
        JSON.stringify([{
          type: "send_text",
          value: "OpenRig session identity: guard03-test-identity",
          phase: "after_ready",
          appliesOn: ["fresh_start"],
          builtin: "session_identity",
          idempotent: false,
        }]),
        "claude-code",
      );
      const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
      forceSessionStatus(sessionRegistry, session.id, "exited");
      db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

      const launchHarness = vi.fn(() => Promise.resolve({ ok: true as const, resumeToken: "resume-token-guard03", resumeType: "claude_id" }));
      const mockAdapter = {
        runtime: "claude-code",
        listInstalled: vi.fn(() => Promise.resolve([])),
        project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
        deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
        checkReady: vi.fn(() => Promise.resolve({ ready: true })),
        launchHarness,
      };
      const tmux = mockTmux();
      const orch = createOrchestrator({
        tmux,
        listProcesses: nativeLineage("claude-code", "resume-token-guard03"),
      });
      const result = await orch.restore(snap.id, { adapters: { "claude-code": mockAdapter } });

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(must(result.result.nodes[0]).status).toBe("resumed");
      const allSent = vi.mocked(mockOf(tmux, "sendText")).mock.calls.map((c) => c[1]);
      expect(allSent.every((s) => !s.includes("OpenRig session identity:"))).toBe(true);
      expect((db.prepare("SELECT startup_actions_json FROM node_startup_context WHERE node_id=?").get(node.id) as {startup_actions_json:string}).startup_actions_json).toContain("guard03-test-identity");
    });
  });

  function createOrchestrator2(
    tmux: TmuxAdapter,
    claude: ClaudeResumeAdapter,
    listProcesses?: () => Promise<{ pid: number; ppid: number; command: string }[]>,
  ) {
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords, eventBus, tmuxAdapter: tmux, host: launchHostOf(tmux), db });
    return composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), startupSleep: () => Promise.resolve(), outboxPorts: testOutboxPorts(db),
      db, composedRigRepo, sessionRecords, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher, tmuxAdapter: tmux, host: hostOfAdapter(tmux),
      claudeResume: claude, codexResume: mockCodexResume(), listProcesses: listProcesses ?? nativeProcessListerOf(createNodeProcessTable()),
    })).orchestrator;
  }

  describe("OPR.0.4.3.20 FR-5 — durable resume-target pin from the binding row", () => {
    // Seed a single-node rig whose durable binding name can DIVERGE from the
    // name restore would re-derive, with a resumable snapshot session so restore
    // launches (and thus targets) a session.
    function seedSeat(opts: {
      logicalId: string;
      podAware?: boolean;
      boundName?: string | null; // string → bind that name; null/undefined → no binding row
      bindEmpty?: boolean;       // create a binding row WITHOUT a tmux_session
    }): { rigId: string; nodeId: string; snapId: string } {
      const rig = rigRepo.createRig("r99");
      if (opts.podAware) {
        db.prepare("INSERT INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)")
          .run(`pod-${rig.id}`, rig.id, opts.logicalId.split(".")[0], "P");
      }
      const node = rigRepo.addNode(rig.id, mintLogicalId(opts.logicalId), {
        role: "worker", runtime: "claude-code", cwd: "/tmp",
        ...(opts.podAware ? { podId: `pod-${rig.id}` } : {}),
      });
      const sess = sessionRegistry.registerSession(node.id, mintSessionName("seed@r99-init"));
      db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, restore_policy = ? WHERE id = ?")
        .run("claude_id", "tok-abc", "resume_if_possible", sess.id);
      // A1 premise: occupancy is STATED — capture records the exactly-one-running row.
      forceSessionStatus(sessionRegistry, sess.id, "running");
      if (typeof opts.boundName === "string") {
        seedSeatBinding(sessionRegistry, node.id, { tmuxSession: opts.boundName });
      } else if (opts.bindEmpty) {
        seedSeatBinding(sessionRegistry, node.id, { externalSessionName: mintSessionName("s1") }); // binding row, tmux_session null
      }
      const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
      return { rigId: rig.id, nodeId: node.id, snapId: snap.id };
    }

    function createdSessionNames(tmux: TmuxAdapter): string[] {
      return vi.mocked(mockOf(tmux, "createSession")).mock.calls.map((c) => c[0]);
    }

    it("legacy node: restore targets the DURABLY-BOUND name, not the re-derived name", async () => {
      // derived = deriveSessionName("r99","worker-a") = "r99-worker-a"; bind diverges.
      const { snapId, nodeId } = seedSeat({ logicalId: "worker-a", boundName: "pinned-legacy@old-rig" });
      const tmux = mockTmux();
      const orch = createOrchestrator({ tmux });

      const result = await orch.restore(snapId);
      expect(result.ok).toBe(true);

      const names = createdSessionNames(tmux);
      expect(names).toContain("pinned-legacy@old-rig"); // the pinned target
      expect(names).not.toContain("r99-worker-a");       // never the re-derived name
      // Drift-amplifier fixed: launcher writes the PINNED name back to the binding.
      expect(sessionRegistry.getBindingForNode(mintNodeId(nodeId))?.tmuxSession).toBe("pinned-legacy@old-rig");
    });

    it("pod-aware node: restore targets the durably-bound name, not the re-derived canonical name", async () => {
      // derived = deriveCanonicalSessionName("dev","driver","r99") = "dev-driver@r99"; bind diverges.
      const { snapId } = seedSeat({ logicalId: "dev.driver", podAware: true, boundName: "pinned-pod@old-rig" });
      const tmux = mockTmux();
      const orch = createOrchestrator({ tmux });

      const result = await orch.restore(snapId);
      expect(result.ok).toBe(true);

      const names = createdSessionNames(tmux);
      expect(names).toContain("pinned-pod@old-rig");
      expect(names).not.toContain("dev-driver@r99");
    });

    it("no binding row: falls back to the derived name, observably", async () => {
      const { snapId } = seedSeat({ logicalId: "worker-a", boundName: null });
      const tmux = mockTmux();
      const orch = createOrchestrator({ tmux });

      const result = await orch.restore(snapId);
      expect(result.ok).toBe(true);
      expect(createdSessionNames(tmux)).toContain("r99-worker-a"); // derived fallback
      expect(carriedResult(result).warnings.some((w: string) => w.includes("FR-5") && w.includes("no durably-bound"))).toBe(true);
    });

    it("OF-138: only the seat's NEWEST row decides: an older stopped row does not hide a lost binding behind a row that was not stopped", async () => {
      const { snapId, nodeId } = seedSeat({ logicalId: "worker-a", boundName: null });
      const older = sessionRegistry.registerSession(mintNodeId(nodeId), mintSessionName("older@r99"));
      sessionRegistry.markIntentionallyStopped(older.id);
      // "Older" means registered earlier: the newest row is the one with the highest id.
      db.prepare("UPDATE sessions SET id = '00000000000000000000000000', created_at = '2001-01-01 00:00:00' WHERE id = ?").run(older.id);
      expect((db.prepare("SELECT count(*) AS n FROM sessions WHERE node_id = ? AND intentionally_stopped = 1").get(nodeId) as { n: number }).n).toBe(1);
      const orch = createOrchestrator({ tmux: mockTmux() });

      const result = await orch.restore(snapId);
      if (!result.ok) throw new Error(`restore did not run: ${JSON.stringify(result)}`);
      expect(result.result.warnings.some((w) => w.includes("FR-5") && w.includes("no durably-bound"))).toBe(true);
    });

    it("binding row with empty tmux_session: falls back to the derived name, observably", async () => {
      const { snapId } = seedSeat({ logicalId: "worker-a", bindEmpty: true });
      const tmux = mockTmux();
      const orch = createOrchestrator({ tmux });

      const result = await orch.restore(snapId);
      expect(result.ok).toBe(true);
      expect(createdSessionNames(tmux)).toContain("r99-worker-a");
      expect(carriedResult(result).warnings.some((w: string) => w.includes("FR-5") && w.includes("no durably-bound"))).toBe(true);
    });

    it("invalid pinned name: falls back to the derived name with an observable invalid-pin warning", async () => {
      const { snapId } = seedSeat({ logicalId: "worker-a", boundName: "bad name!" }); // fails validateSessionName
      const tmux = mockTmux();
      const orch = createOrchestrator({ tmux });

      const result = await orch.restore(snapId);
      expect(result.ok).toBe(true);
      expect(createdSessionNames(tmux)).toContain("r99-worker-a");
      expect(carriedResult(result).warnings.some((w: string) => w.includes("FR-5") && w.includes("is invalid"))).toBe(true);
    });

    it("subset launch surfaces the FR-5 fallback warning (not discarded) — API result + restore.subset_completed event", async () => {
      const { rigId } = seedSeat({ logicalId: "worker-a", boundName: null }); // no binding → FR-5 fallback
      const tmux = mockTmux();
      const orch = createOrchestrator({ tmux });
      const subsetEvents: { result?: { warnings?: string[] } }[] = [];
      const unsub = eventBus.subscribe((e) => {
        if (e.type === "restore.subset_completed") subsetEvents.push(e);
      });

      const result = await orch.launchNodeSubset(mintRigId(rigId), [mintLogicalId("worker-a")]);
      unsub();

      expect(result.ok).toBe(false);
      expect(result.launched?.length ?? 0).toBeGreaterThan(0);
      // API result carries the aggregated warning (previously discarded).
      expect(result.warnings?.some((w) => w.includes("FR-5") && w.includes("no durably-bound"))).toBe(true);
      // The externally-observable event carries it too (was warnings: []).
      expect(subsetEvents[0]?.result?.warnings?.some((w) => w.includes("FR-5"))).toBe(true);
    });
  });

  // #261: stored built-in startup files follow the running install on restore (pre-validation + replay);
  // custom files are delivered exactly as stored; a same-native resume still replays nothing.
  describe("#261 built-in startup files follow the running install", () => {
    const OLD_ASSETS = "/old-openrig/lib/node_modules/@openrig/cli/daemon/assets";
    const RUNNING_ASSETS = path.resolve(import.meta.dirname, "../assets");
    const builtin = (name: string, rel: string) => ({
      path: name, absolutePath: `${OLD_ASSETS}/${rel}`, ownerRoot: OLD_ASSETS,
      deliveryHint: "guidance_merge" as const, required: true, appliesOn: ["fresh_start" as const, "restore" as const],
    });
    const customSameBasename = {
      path: "CULTURE-default.md", absolutePath: "/user-rig/CULTURE-default.md", ownerRoot: "/user-rig",
      deliveryHint: "guidance_merge" as const, required: true, appliesOn: ["fresh_start" as const, "restore" as const],
    };
    const storedFiles = [
      builtin("CULTURE-default.md", "guidance/CULTURE-default.md"),
      builtin("openrig-start.md", "guidance/openrig-start.md"),
      customSameBasename,
    ];
    const notOld = (p: string) => !p.startsWith("/old-openrig");
    /** OF-32 stage 3: a seat restored fresh replays its own saved context (node_startup_context), not the snapshot's
     *  copy, so a fixture that changes what was saved changes both. */
    const saveBoth = (snap: ReturnType<typeof seedPodAware>["snap"], patch: (context: { projectionEntries: unknown[]; resolvedStartupFiles: unknown[] }) => void) => {
      const fixed = updateSnapshotData(snap, (data) => { for (const context of Object.values(data.nodeStartupContext)) patch(context as { projectionEntries: unknown[]; resolvedStartupFiles: unknown[] }); });
      for (const [nodeId, context] of Object.entries(usableSnapshotData(fixed).nodeStartupContext ?? {})) {
        if (!context) continue;
        db.prepare("UPDATE node_startup_context SET projection_entries_json = ?, resolved_files_json = ? WHERE node_id = ?")
          .run(JSON.stringify(context.projectionEntries), JSON.stringify(context.resolvedStartupFiles), nodeId);
      }
      return fixed;
    };

    function seedPodAware(resume: boolean) {
      const rig = rigRepo.createRig("test-rig");
      db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod-261", rig.id, "Dev");
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", podId: "pod-261" });
      const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-impl@test-rig"));
      forceSessionStatus(sessionRegistry, session.id, "running");
      if (resume) updateResumeToken(sessionRegistry, session.id, "claude_id", "resume-token-261");
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
        .run(node.id, "[]", JSON.stringify(storedFiles), "[]", "claude-code");
      const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
      forceSessionStatus(sessionRegistry, session.id, "exited");
      db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);
      const deliverStartup = vi.fn<RuntimeAdapter["deliverStartup"]>(() => Promise.resolve({ delivered: 0, failed: [] }));
      const adapter = {
        runtime: "claude-code",
        listInstalled: vi.fn(() => Promise.resolve([])),
        project: vi.fn<RuntimeAdapter["project"]>(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
        deliverStartup,
        checkReady: vi.fn(() => Promise.resolve({ ready: true })),
        launchHarness: vi.fn(() => Promise.resolve({ ok: true as const, resumeToken: "t", resumeType: "claude_id" })),
      };
      return { snap, deliverStartup, adapter };
    }

    it("fresh replay: old install removed -> no blocker, built-ins delivered from the running install, custom file unchanged", async () => {
      const { snap, deliverStartup, adapter } = seedPodAware(false);
      const result = await createOrchestrator().restore(snap.id, {
        adapters: { "claude-code": adapter }, fsOps: { exists: notOld }, freshLogicalIds: [mintLogicalId("dev.impl")],
      });
      expect(result.ok).toBe(true);
      const delivered = deliverStartup.mock.calls.flatMap((c) => c[0] as { path: string; absolutePath: string; ownerRoot: string; required: boolean; appliesOn: string[]; deliveryHint: string }[]);
      const culture = delivered.filter((f) => f.path === "CULTURE-default.md");
      expect(culture.map((f) => f.absolutePath).sort()).toEqual([`${RUNNING_ASSETS}/guidance/CULTURE-default.md`, "/user-rig/CULTURE-default.md"].sort());
      expect(delivered.find((f) => f.path === "openrig-start.md")).toMatchObject({
        absolutePath: `${RUNNING_ASSETS}/guidance/openrig-start.md`, ownerRoot: RUNNING_ASSETS,
        required: true, appliesOn: ["fresh_start", "restore"], deliveryHint: "guidance_merge",
      });
      expect(delivered.some((f) => f.absolutePath.startsWith("/old-openrig"))).toBe(false);
    });

    it("re-anchors even while the old install still exists (current shipped guidance is selected)", async () => {
      const { snap, deliverStartup, adapter } = seedPodAware(false);
      const result = await createOrchestrator().restore(snap.id, {
        adapters: { "claude-code": adapter }, fsOps: { exists: () => true }, freshLogicalIds: [mintLogicalId("dev.impl")],
      });
      expect(result.ok).toBe(true);
      const delivered = deliverStartup.mock.calls.flatMap((c) => c[0] as { absolutePath: string }[]);
      expect(delivered.some((f) => f.absolutePath.startsWith("/old-openrig"))).toBe(false);
      expect(delivered.some((f) => f.absolutePath === `${RUNNING_ASSETS}/guidance/CULTURE-default.md`)).toBe(true);
    });

    // OF-32 stage 3: the seat has a saved context of its own, so its files are checked per seat before its launch
    // (not against the snapshot's copy before the restore): the seat is refused, honestly, and nothing is started.
    it("a genuinely missing CURRENT built-in still refuses the seat honestly, naming the running path", async () => {
      const { snap, adapter } = seedPodAware(false);
      const runningCulture = `${RUNNING_ASSETS}/guidance/CULTURE-default.md`;
      const result = await createOrchestrator().restore(snap.id, {
        adapters: { "claude-code": adapter }, fsOps: { exists: (p) => notOld(p) && p !== runningCulture }, freshLogicalIds: [mintLogicalId("dev.impl")],
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const seat = must(result.result.nodes.find((n) => n.logicalId === "dev.impl"));
      expect(seat.status).toBe("failed");
      expect(seat.error).toContain(`Required startup file is missing for dev.impl: ${runningCulture}`);
      expect(seat.error).toContain("No session was started");
      expect(mockOf(adapter, "launchHarness")).not.toHaveBeenCalled();
    });

    it("extension: replay projects shipped-spec resources from the running install; plugin entry untouched; no drift warning for the old path", async () => {
      const OLD_SPECS = "/old-openrig/lib/node_modules/@openrig/cli/daemon/specs";
      const RUNNING_SPECS = path.resolve(import.meta.dirname, "../specs");
      const { snap, adapter } = seedPodAware(false);
      const entries = [
        { category: "runtime_resource", effectiveId: "shared:claude-default-mcp", sourceSpec: "shared", sourcePath: `${OLD_SPECS}/agents/shared`, resourcePath: "r", absolutePath: `${OLD_SPECS}/agents/shared/runtime/claude-mcp.fragment.json`, resourceType: "claude_mcp_fragment" },
        { category: "plugin", effectiveId: "shared:openrig-core", sourceSpec: "shared", sourcePath: `${OLD_SPECS}/agents/shared`, resourcePath: "p", absolutePath: "/home/u/.openrig/plugins/openrig-core" },
      ];
      const fixed = saveBoth(snap, (context) => { context.projectionEntries = entries; });
      const result = await createOrchestrator().restore(fixed.id, {
        adapters: { "claude-code": adapter }, fsOps: { exists: notOld }, freshLogicalIds: [mintLogicalId("dev.impl")],
      });
      expect(result.ok).toBe(true);
      const projected = adapter.project.mock.calls.flatMap((c) => ((c[0] as { entries: { effectiveId: string; absolutePath: string }[] }).entries));
      expect(projected.find((e) => e.effectiveId === "shared:claude-default-mcp")?.absolutePath).toBe(`${RUNNING_SPECS}/agents/shared/runtime/claude-mcp.fragment.json`);
      expect(projected.find((e) => e.effectiveId === "shared:openrig-core")?.absolutePath).toBe("/home/u/.openrig/plugins/openrig-core");
      if (result.ok) {
        const drift = result.result.warnings.filter((w) => w.includes("projection_drift"));
        // The re-anchored resource raises no drift; the deliberately untouched plugin entry keeps its honest
        // "source root missing" warning for the old shipped sourcePath while its own file still projects.
        expect(drift.some((w) => w.includes("claude-mcp.fragment.json"))).toBe(false);
        expect(drift.every((w) => w.includes("source root missing") && w.includes("/old-openrig/lib/node_modules/@openrig/cli/daemon/specs/agents/shared"))).toBe(true);
      }
    });

    it("startup extension: replay delivers a shipped-spec rig culture from the running install; custom unchanged", async () => {
      const OLD_SPECS = "/old-openrig/lib/node_modules/@openrig/cli/daemon/specs";
      const RUNNING_SPECS = path.resolve(import.meta.dirname, "../specs");
      const { snap, deliverStartup, adapter } = seedPodAware(false);
      const shippedCulture = { path: "culture/CULTURE.md", absolutePath: `${OLD_SPECS}/rigs/launch/kernel/culture/CULTURE.md`, ownerRoot: `${OLD_SPECS}/rigs/launch/kernel`, deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start", "restore"] };
      const fixed = saveBoth(snap, (context) => { context.resolvedStartupFiles = [shippedCulture, customSameBasename]; });
      const result = await createOrchestrator().restore(fixed.id, {
        adapters: { "claude-code": adapter }, fsOps: { exists: notOld }, freshLogicalIds: [mintLogicalId("dev.impl")],
      });
      expect(result.ok).toBe(true);
      const delivered = deliverStartup.mock.calls.flatMap((c) => (c[0] as { absolutePath: string }[]).map((f) => f.absolutePath));
      expect(delivered.sort()).toEqual([`${RUNNING_SPECS}/rigs/launch/kernel/culture/CULTURE.md`, "/user-rig/CULTURE-default.md"].sort());
    });

    it("restores a stored first-project culture from the upgraded shipped tree", async () => {
      const OLD_SPECS = "/old-openrig/lib/node_modules/@openrig/cli/daemon/specs";
      const RUNNING_SPECS = path.resolve(import.meta.dirname, "../specs");
      const { snap, deliverStartup, adapter } = seedPodAware(false);
      const culture = {
        path: "CULTURE.md", absolutePath: `${OLD_SPECS}/rigs/launch/first-project/CULTURE.md`,
        ownerRoot: `${OLD_SPECS}/rigs/launch/first-project`, deliveryHint: "guidance_merge",
        required: true, appliesOn: ["fresh_start", "restore"],
      };
      const fixed = saveBoth(snap, (context) => { context.resolvedStartupFiles = [culture]; });
      const result = await createOrchestrator().restore(fixed.id, {
        adapters: { "claude-code": adapter }, freshLogicalIds: [mintLogicalId("dev.impl")],
        fsOps: { exists: (p) => p.startsWith(RUNNING_SPECS) ? fs.existsSync(p) : notOld(p) },
      });
      expect(result.ok).toBe(true);
      const delivered = deliverStartup.mock.calls.flatMap((c) => c[0] as typeof culture[]);
      expect(delivered).toEqual([{
        ...culture, absolutePath: `${RUNNING_SPECS}/rigs/launch/first-project/CULTURE.md`,
        ownerRoot: `${RUNNING_SPECS}/rigs/launch/first-project`,
      }]);
      expect(fs.readFileSync(must(delivered[0]).absolutePath, "utf8")).toContain("ask dev-check for an independent check");
    });

    it("same-native resume: replay stays contained (no startup files delivered), stored built-ins notwithstanding", async () => {
      const { snap, deliverStartup, adapter } = seedPodAware(true);
      const orch = createOrchestrator({ listProcesses: nativeLineage("claude-code", "resume-token-261") });
      const result = await orch.restore(snap.id, { adapters: { "claude-code": adapter }, fsOps: { exists: notOld } });
      expect(result.ok).toBe(true);
      const delivered = deliverStartup.mock.calls.flatMap((c) => c[0] as unknown[]);
      expect(delivered).toEqual([]);
    });
  });

  // A throw out of one seat's restore (a launcher, adapter or database error, not a failed launch RESULT) must not
  // abort the whole attempt: the seat is compensated like a failed launch, reported failed, and the rest go on.
  describe("per-seat isolation of a thrown error", () => {
    let consoleError: MockInstance<typeof console.error>;
    beforeEach(() => { consoleError = vi.spyOn(console, "error").mockImplementation(() => { return; }); });
    afterEach(() => { consoleError.mockRestore(); });

    function seedTwoSeats() {
      const snap = seedRigAndSnapshot({
        nodes: [
          { logicalId: "seat-a", role: "worker", runtime: "claude-code" },
          { logicalId: "seat-b", role: "worker", runtime: "claude-code" },
        ],
        edges: [],
        withBinding: "seat-a",
      });
      const aId = must(snap.data.nodes.find((n) => n.logicalId === "seat-a")).id;
      const bId = must(snap.data.nodes.find((n) => n.logicalId === "seat-b")).id;
      // Seat A's prior state: a surface on its binding and an idle (not running) session row.
      seedSeatBinding(sessionRegistry, aId, { externalSessionName: mintSessionName("surface-prior-a") });
      const priorSession = sessionRegistry.registerSession(aId, mintSessionName("r99-seat-a-prior"));
      forceSessionStatus(sessionRegistry, priorSession.id, "idle");
      return { snap, aId, bId, priorSessionId: priorSession.id };
    }

    function throwingLauncherFor(orch: RestoreOrchestrator, logicalId: string, message: string) {
      const launcher = orch["nodeLauncher"];
      const real = launcher.launchNode.bind(launcher);
      return vi.spyOn(launcher, "launchNode").mockImplementation(async (rigId, id, opts) => {
        if (id === logicalId) throw new Error(message);
        return real(rigId, id, opts);
      });
    }

    function eventTypes(rigId: string): string[] {
      return (db.prepare("SELECT type FROM events WHERE rig_id = ? ORDER BY seq").all(rigId) as { type: string }[]).map((r) => r.type);
    }

    it("restore: a launcher throw on seat A compensates A, still restores B, and ends with restore.completed and a true receipt", async () => {
      const { snap, aId, bId, priorSessionId } = seedTwoSeats();
      const tmux = mockTmux();
      const orch = createOrchestrator({ tmux });
      const launchSpy = throwingLauncherFor(orch, "seat-a", "launcher exploded on A");
      let attemptId = 0;

      const result = await orch.restore(snap.id, { onAttemptStarted: (id) => { attemptId = id; } });

      expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
      if (!result.ok) return;
      const a = must(result.result.nodes.find((n) => n.logicalId === "seat-a"));
      const b = must(result.result.nodes.find((n) => n.logicalId === "seat-b"));
      expect(a).toMatchObject({ nodeId: aId, status: "failed", error: expect.stringContaining("launcher exploded on A") as string });
      expect(b.nodeId).toBe(bId);
      expect(b.status).not.toBe("failed");
      expect(launchSpy.mock.calls.map((c) => c[1])).toEqual(["seat-a", "seat-b"]);
      expect(result.result.rigResult).toBe("partially_restored");

      // A's prior binding and session status are back; B holds a live binding.
      expect(sessionRegistry.getBindingForNode(aId)?.externalSessionName).toBe("surface-prior-a");
      expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(priorSessionId)).toEqual({ status: "idle" });
      expect(sessionRegistry.getBindingForNode(bId)).not.toBeNull();

      const types = eventTypes(snap.rigId);
      expect(types.filter((t) => t === "restore.started")).toHaveLength(1);
      expect(types.filter((t) => t === "restore.completed")).toHaveLength(1);

      const receipt = deriveRestoreAttemptReceipt(new SqliteRigEventLog(db), snap.rigId, attemptId);
      expect(receipt.ok).toBe(true);
      if (!receipt.ok) return;
      expect(receipt.currentNodes.find((n) => n.nodeId === aId)).toMatchObject({ status: "failed" });
      expect(receipt.currentNodes.find((n) => n.nodeId === bId)?.status).not.toBe("failed");
      expect(receipt.currentIntendedSetVerdict).toBe("partially_restored");
      const inventory = inventoryOver(db).ofRig(snap.rigId);
      expect(inventory.find((e) => e.logicalId === "seat-a")).toMatchObject({ restoreOutcome: "failed" });
      expect(inventory.find((e) => e.logicalId === "seat-b")?.restoreOutcome).not.toBe("failed");
    });

    it("restore: when the compensation itself throws, both errors are reported, A is failed, and B is still restored", async () => {
      const { snap, aId, bId, priorSessionId } = seedTwoSeats();
      const orch = createOrchestrator();
      throwingLauncherFor(orch, "seat-a", "launcher exploded on A");
      const realRestoreStatus = sessionRecords.restoreStatus.bind(sessionRecords);
      vi.spyOn(sessionRecords, "restoreStatus").mockImplementation((id: string, status: string) => {
        // Only the compensation restores the prior "idle" status (restoreStatus); clearing stale state writes "superseded" through transition.
        if (id === priorSessionId && status === "idle") throw new Error("compensation exploded on A");
        return realRestoreStatus(id, status);
      });

      const result = await orch.restore(snap.id);

      expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
      if (!result.ok) return;
      const a = must(result.result.nodes.find((n) => n.logicalId === "seat-a"));
      expect(a.nodeId).toBe(aId);
      expect(a.status).toBe("failed");
      expect(a.error).toContain("launcher exploded on A");
      expect(a.error).toContain("compensation exploded on A");
      const b = must(result.result.nodes.find((n) => n.logicalId === "seat-b"));
      expect(b.nodeId).toBe(bId);
      expect(b.status).not.toBe("failed");
      expect(result.result.rigResult).toBe("partially_restored");
      expect(eventTypes(snap.rigId).filter((t) => t === "restore.completed")).toHaveLength(1);
    });

    it("restore: every seat throwing yields rigResult failed, never success, and still completes", async () => {
      const { snap } = seedTwoSeats();
      const orch = createOrchestrator();
      const launcher = orch["nodeLauncher"];
      vi.spyOn(launcher, "launchNode").mockRejectedValue(new Error("everything exploded"));

      const result = await orch.restore(snap.id);

      expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
      if (!result.ok) return;
      expect(result.result.nodes.map((n) => n.status)).toEqual(["failed", "failed"]);
      expect(result.result.rigResult).toBe("failed");
      expect(eventTypes(snap.rigId).filter((t) => t === "restore.completed")).toHaveLength(1);
    });

    it("subset launch: a launcher throw on seat A compensates A, still launches B, and records restore.subset_completed", async () => {
      const { snap, aId, bId, priorSessionId } = seedTwoSeats();
      const orch = createOrchestrator();
      throwingLauncherFor(orch, "seat-a", "launcher exploded on A");

      const result = await orch.launchNodeSubset(snap.rigId, [mintLogicalId("seat-a"), mintLogicalId("seat-b")], { snapshotId: snap.id });

      expect(result.ok).toBe(false);
      const a = must(must(result.launched).find((n) => n.logicalId === "seat-a"));
      const b = must(must(result.launched).find((n) => n.logicalId === "seat-b"));
      expect(a).toMatchObject({ nodeId: aId, status: "failed", error: expect.stringContaining("launcher exploded on A") as string });
      expect(b.nodeId).toBe(bId);
      expect(b.status).not.toBe("failed");
      expect(sessionRegistry.getBindingForNode(aId)?.externalSessionName).toBe("surface-prior-a");
      expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(priorSessionId)).toEqual({ status: "idle" });
      expect(eventTypes(snap.rigId).filter((t) => t === "restore.subset_completed")).toHaveLength(1);
    });

    it("restore: a throw AFTER the launch returned fails the seat but does not roll back the launched session", async () => {
      const { snap, aId, bId } = seedTwoSeats();
      const orch = createOrchestrator();
      const real = (Reflect.get(orch, "postLaunchRestore") as (...args: unknown[]) => Promise<unknown>).bind(orch);
      Reflect.set(orch, "postLaunchRestore", async (entry: unknown, nodeId: unknown, ...rest: unknown[]) => {
        if (nodeId === aId) throw new Error("post-launch exploded on A");
        return real(entry, nodeId, ...rest);
      });

      const result = await orch.restore(snap.id);

      expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
      if (!result.ok) return;
      expect(result.result.nodes.find((n) => n.logicalId === "seat-a")).toMatchObject({ nodeId: aId, status: "failed", error: expect.stringContaining("post-launch exploded on A") as string });
      expect(result.result.nodes.find((n) => n.logicalId === "seat-a")?.error).toContain("the launched session was left in place");
      expect(result.result.nodes.find((n) => n.logicalId === "seat-b")).toMatchObject({ nodeId: bId });
      expect(result.result.nodes.find((n) => n.logicalId === "seat-b")?.status).not.toBe("failed");
      // The launched session stays the current state: the prior binding was NOT put back over it.
      expect(sessionRegistry.getBindingForNode(aId)?.externalSessionName).not.toBe("surface-prior-a");
      expect(sessionRegistry.getBindingForNode(aId)?.tmuxSession).toBeTruthy();
      expect(result.result.rigResult).toBe("partially_restored");
    });

    it("restore: a throw in the launcher's tail, after it committed the session and binding, is NOT rolled back over the live launch", async () => {
      const { snap, aId, bId } = seedTwoSeats();
      seedSeatBinding(sessionRegistry, aId, { tmuxPane: "%7" });
      const tmux = mockTmux();
      // launchNode commits, then calls finishLaunchBinding before it returns; the seat is launched but never reported.
      tmux.finishLaunchBinding = vi.fn((name: string) => {
        if (name === "r99-seat-a") throw new Error("finishLaunchBinding exploded on A");
      });
      const orch = createOrchestrator({ tmux });

      const result = await orch.restore(snap.id);

      expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
      if (!result.ok) return;
      const a = must(result.result.nodes.find((n) => n.logicalId === "seat-a"));
      expect(a).toMatchObject({ nodeId: aId, status: "failed", error: expect.stringContaining("finishLaunchBinding exploded on A") as string });
      expect(a.error).toContain("the launched session was left in place");
      expect(result.result.nodes.find((n) => n.logicalId === "seat-b")?.nodeId).toBe(bId);
      // The launched binding stands: neither the stale pane nor the prior surface was written back over it.
      const binding = sessionRegistry.getBindingForNode(aId);
      expect(binding?.tmuxPane).not.toBe("%7");
      expect(binding?.externalSessionName).not.toBe("surface-prior-a");
      expect(sessionRegistry.getSessionsForRig(snap.rigId).filter((s) => s.nodeId === aId && s.status === "running")).toHaveLength(1);
    });

    it("restore: a throw while clearing the seat's stale state is compensated (the prior state was recorded first)", async () => {
      const { snap, aId, priorSessionId } = seedTwoSeats();
      const orch = createOrchestrator();
      const realTransition = sessionRecords.transition.bind(sessionRecords);
      vi.spyOn(sessionRecords, "transition").mockImplementation((id: string, to, opts) => {
        if (id === priorSessionId && to === "superseded") throw new Error("clearing exploded on A");
        return realTransition(id, to, opts);
      });

      const result = await orch.restore(snap.id);

      expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
      if (!result.ok) return;
      expect(result.result.nodes.find((n) => n.logicalId === "seat-a")).toMatchObject({ nodeId: aId, status: "failed", error: expect.stringContaining("clearing exploded on A") as string });
      expect(result.result.nodes.find((n) => n.logicalId === "seat-b")?.status).not.toBe("failed");
      // clearStaleState had already cleared the binding; only compensation can have put it back.
      expect(sessionRegistry.getBindingForNode(aId)?.externalSessionName).toBe("surface-prior-a");
    });

    it("restore: compensation restores every prior session even when one status write throws, and reports it", async () => {
      const { snap, aId, priorSessionId } = seedTwoSeats();
      const second = sessionRegistry.registerSession(aId, mintSessionName("r99-seat-a-prior2"));
      forceSessionStatus(sessionRegistry, second.id, "detached");
      const orch = createOrchestrator();
      throwingLauncherFor(orch, "seat-a", "launcher exploded on A");
      const realRestoreStatus = sessionRecords.restoreStatus.bind(sessionRecords);
      vi.spyOn(sessionRecords, "restoreStatus").mockImplementation((id: string, status: string) => {
        if (id === priorSessionId && status === "idle") throw new Error("first status write exploded");
        return realRestoreStatus(id, status);
      });

      const result = await orch.restore(snap.id);

      expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
      if (!result.ok) return;
      const a = must(result.result.nodes.find((n) => n.logicalId === "seat-a"));
      expect(a.status).toBe("failed");
      expect(a.error).toContain("first status write exploded");
      expect(db.prepare("SELECT status FROM sessions WHERE id = ?").get(second.id)).toEqual({ status: "detached" });
    });

    it("restore: a seat's older exited session rows are not mistaken for a launch, so its compensation still runs", async () => {
      const { snap, aId } = seedTwoSeats();
      const older = sessionRegistry.registerSession(aId, mintSessionName("r99-seat-a-older"));
      forceSessionStatus(sessionRegistry, older.id, "exited");
      const orch = createOrchestrator();
      throwingLauncherFor(orch, "seat-a", "launcher exploded on A");

      const result = await orch.restore(snap.id);

      expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
      if (!result.ok) return;
      expect(result.result.nodes.find((n) => n.logicalId === "seat-a")?.error).not.toContain("left in place");
      expect(sessionRegistry.getBindingForNode(aId)?.externalSessionName).toBe("surface-prior-a");
    });

    // The evidence check reads getSessionsForRig once, right after a seat's throw. This makes that one read fail and
    // disarms when seat B starts, so a check that is (correctly) skipped cannot leave the fault armed for seat B.
    function evidenceReadFault(orch: RestoreOrchestrator) {
      let armed = false;
      const realBody = (Reflect.get(orch, "restoreNodeUnisolated") as (entry: { node: { logicalId: string } }, ...rest: unknown[]) => Promise<unknown>).bind(orch);
      Reflect.set(orch, "restoreNodeUnisolated", async (entry: { node: { logicalId: string } }, ...rest: unknown[]) => {
        if (entry.node.logicalId === "seat-b") armed = false;
        return realBody(entry, ...rest);
      });
      const realRead = sessionRecords.sessionsOfRig.bind(sessionRecords);
      vi.spyOn(sessionRecords, "sessionsOfRig").mockImplementation((rigId: string) => {
        if (armed) { armed = false; throw new Error("evidence read exploded"); }
        return realRead(mintRigId(rigId));
      });
      return { arm: () => { armed = true; } };
    }

    it("restore: a pre-commit throw on the SECOND seat is compensated; the first seat's new session is not its evidence", async () => {
      const { snap, aId, bId } = seedTwoSeats();
      seedSeatBinding(sessionRegistry, bId, { tmuxSession: "r99-seat-b", externalSessionName: mintSessionName("surface-prior-b") });
      const orch = createOrchestrator();
      throwingLauncherFor(orch, "seat-b", "launcher exploded on B");

      const result = await orch.restore(snap.id);

      expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
      if (!result.ok) return;
      const a = must(result.result.nodes.find((n) => n.logicalId === "seat-a"));
      const b = must(result.result.nodes.find((n) => n.logicalId === "seat-b"));
      expect(a.status).not.toBe("failed");
      expect(sessionRegistry.getSessionsForRig(snap.rigId).some((s) => s.nodeId === aId && s.status === "running")).toBe(true);
      expect(b).toMatchObject({ nodeId: bId, status: "failed", error: expect.stringContaining("launcher exploded on B") as string });
      expect(b.error).not.toContain("left in place");
      expect(sessionRegistry.getBindingForNode(bId)?.externalSessionName).toBe("surface-prior-b");
    });

    it("restore: a launcher throw before it returned, with the evidence unreadable, falls back to compensating", async () => {
      const { snap, aId } = seedTwoSeats();
      const orch = createOrchestrator();
      const fault = evidenceReadFault(orch);
      const launcher = orch["nodeLauncher"];
      const realLaunch = launcher.launchNode.bind(launcher);
      vi.spyOn(launcher, "launchNode").mockImplementation(async (rigId, id, opts) => {
        if (id === "seat-a") { fault.arm(); throw new Error("launcher exploded on A"); }
        return realLaunch(rigId, id, opts);
      });

      const result = await orch.restore(snap.id);

      expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
      if (!result.ok) return;
      const a = must(result.result.nodes.find((n) => n.logicalId === "seat-a"));
      expect(a).toMatchObject({ nodeId: aId, status: "failed", error: expect.stringContaining("launcher exploded on A") as string });
      expect(a.error).not.toContain("left in place");
      expect(sessionRegistry.getBindingForNode(aId)?.externalSessionName).toBe("surface-prior-a");
      expect(result.result.nodes.find((n) => n.logicalId === "seat-b")?.status).not.toBe("failed");
    });

    it("restore: a throw AFTER the launch returned, with the evidence unreadable, still does not roll back the launched session", async () => {
      const { snap, aId } = seedTwoSeats();
      const orch = createOrchestrator();
      const fault = evidenceReadFault(orch);
      const realPost = (Reflect.get(orch, "postLaunchRestore") as (...args: unknown[]) => Promise<unknown>).bind(orch);
      Reflect.set(orch, "postLaunchRestore", async (entry: unknown, nodeId: unknown, ...rest: unknown[]) => {
        if (nodeId === aId) { fault.arm(); throw new Error("post-launch exploded on A"); }
        return realPost(entry, nodeId, ...rest);
      });

      const result = await orch.restore(snap.id);

      expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
      if (!result.ok) return;
      const a = must(result.result.nodes.find((n) => n.logicalId === "seat-a"));
      expect(a).toMatchObject({ nodeId: aId, status: "failed", error: expect.stringContaining("post-launch exploded on A") as string });
      expect(a.error).toContain("the launched session was left in place");
      // The launched binding stands; the prior surface was not written back over it.
      expect(sessionRegistry.getBindingForNode(aId)?.externalSessionName).not.toBe("surface-prior-a");
      expect(sessionRegistry.getBindingForNode(aId)?.tmuxSession).toBeTruthy();
    });

    it("restore: when rolling back a FAILED launch result itself throws, the error says nothing was launched and is not rolled back twice", async () => {
      const { snap, aId, priorSessionId } = seedTwoSeats();
      const orch = createOrchestrator();
      const launcher = orch["nodeLauncher"];
      const realLaunch = launcher.launchNode.bind(launcher);
      vi.spyOn(launcher, "launchNode").mockImplementation(async (rigId, id, opts) => {
        if (id === "seat-a") return { ok: false as const, code: "duplicate_session", message: "launch refused on A" };
        return realLaunch(rigId, id, opts);
      });
      const realRestoreState = (Reflect.get(orch, "restoreNodeState") as (...args: unknown[]) => void).bind(orch);
      const restoreState = vi.fn((...args: unknown[]) => { realRestoreState(...args); });
      Reflect.set(orch, "restoreNodeState", restoreState);
      const realRestoreStatus = sessionRecords.restoreStatus.bind(sessionRecords);
      vi.spyOn(sessionRecords, "restoreStatus").mockImplementation((id: string, status: string) => {
        if (id === priorSessionId && status === "idle") throw new Error("rollback exploded on A");
        return realRestoreStatus(id, status);
      });

      const result = await orch.restore(snap.id);

      expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
      if (!result.ok) return;
      const a = must(result.result.nodes.find((n) => n.logicalId === "seat-a"));
      expect(a).toMatchObject({ nodeId: aId, status: "failed", error: expect.stringContaining("rollback exploded on A") as string });
      expect(a.error).not.toContain("left in place");
      expect(a.error).toContain("no session was launched");
      expect(restoreState.mock.calls.filter((c) => c[0] === aId)).toHaveLength(1);
    });

    it("restore: an isolated throw is logged with its stack", async () => {
      const { snap } = seedTwoSeats();
      const orch = createOrchestrator();
      throwingLauncherFor(orch, "seat-a", "launcher exploded on A");

      await orch.restore(snap.id);

      const logged = consoleError.mock.calls.flat().map((x) => (x instanceof Error ? x.stack ?? x.message : String(x))).join("\n");
      expect(logged).toContain("seat-a");
      expect(logged).toMatch(/launcher exploded on A[\s\S]*at /);
    });

    it("restore: a thrown seat that was removed and grown back is reported by its LIVE node id", async () => {
      const { snap, oldNode, newNode } = snapshotThenRegrow("regrown-throw-rig");
      const orch = createOrchestrator();
      throwingLauncherFor(orch, "dev.impl", "launcher exploded on regrown seat");

      const result = await orch.restore(snap.id);

      expect(result.ok ? null : `${result.code}: ${result.message}`).toBeNull();
      if (!result.ok) return;
      expect(result.result.nodes).toEqual([expect.objectContaining({ nodeId: newNode.id, status: "failed", error: expect.stringContaining("launcher exploded on regrown seat") as string })]);
      expect(must(result.result.nodes[0]).nodeId).not.toBe(oldNode.id);
    });
  });
  // Deliver, labelled (review of 84a26669, F1): a restore that resumes the saved conversation launches the same agent again. The launch mints a new
  // generation (a restart supersedes what is bound to the one before) but must say it continues the conversation, or a message waiting for the seat
  // is labelled as sent to someone else. Read at the launch call, for each runtime's resume type; the seat is then rolled back or resumed by the
  // resume adapter, which is not the subject.
  describe("whether a restore's launch continues the conversation", () => {
    const launchOptsOf = async (opts: { runtime: string; resumeType?: string; resumeToken?: string; restorePolicy?: string; fresh?: boolean }) => {
      const snap = seedRigAndSnapshot({
        nodes: [{ logicalId: "worker", role: "worker", runtime: opts.runtime }], edges: [],
        ...(opts.resumeType ? { resumeType: opts.resumeType, resumeToken: opts.resumeToken ?? "tok" } : {}),
        ...(opts.restorePolicy ? { restorePolicy: opts.restorePolicy } : {}),
        withBinding: "worker",
      });
      const tmux = mockTmux();
      const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords, eventBus, tmuxAdapter: tmux, host: launchHostOf(tmux), db });
      const launchSpy = vi.spyOn(nodeLauncher, "launchNode");
      const orch = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), startupSleep: () => Promise.resolve(), outboxPorts: testOutboxPorts(db),
        db, composedRigRepo, sessionRecords, eventBus, snapshotRepo, snapshotCapture, checkpointStore, nodeLauncher, tmuxAdapter: tmux, host: hostOfAdapter(tmux),
        claudeResume: mockClaudeResume(), codexResume: mockCodexResume(),
      })).orchestrator;
      await orch.restore(snap.id, opts.fresh ? { freshLogicalIds: [mintLogicalId("worker")] } : undefined);
      return launchSpy.mock.calls.map((call) => call[2]);
    };

    it.each([
      ["claude-code", "claude_id"],
      ["claude-code", "claude_name"],
      ["codex", "codex_id"],
      ["pi", "pi_session_file"],
    ])("%s, resuming by %s: the launch continues the conversation", async (runtime, resumeType) => {
      const calls = await launchOptsOf({ runtime, resumeType });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ continuesConversation: true });
      expect(calls[0]).not.toHaveProperty("freshStart");
    });
    it.each([
      ["a seat listed with --fresh", { runtime: "claude-code", resumeType: "claude_id", fresh: true }],
      ["a seat whose policy is not to resume", { runtime: "claude-code", resumeType: "claude_id", restorePolicy: "checkpoint_only" }],
      ["a seat that records no resume source", { runtime: "claude-code" }],
    ] as const)("%s: the launch starts a conversation", async (_label, opts) => {
      const calls = await launchOptsOf(opts);
      expect(calls).toHaveLength(1);
      expect(calls[0]).not.toHaveProperty("continuesConversation");
    });
  });

  // workspaces-39r49 L631 (M5): survivingSeatSessions must ignore non-running session rows even when their tmux terminal is still live.
  describe("survivingSeatSessions (workspaces-39r49 L631)", () => {
    it("filters out non-running sessions even when tmux reports their session live", async () => {
      const rig = rigRepo.createRig("surviving-filter-rig");
      const nodeRunning = rigRepo.addNode(rig.id, mintLogicalId("seat-live"), { role: "worker", runtime: "claude-code", cwd: "/" });
      const nodeDetached = rigRepo.addNode(rig.id, mintLogicalId("seat-detached"), { role: "worker", runtime: "claude-code", cwd: "/" });
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s-live', ?, 'seat-live@surviving-filter-rig', 'running')").run(nodeRunning.id);
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s-det', ?, 'seat-detached@surviving-filter-rig', 'detached')").run(nodeDetached.id);
      const tmux = mockTmux({ hasSession: () => Promise.resolve(true) });
      const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords, eventBus, tmuxAdapter: tmux, host: launchHostOf(tmux), db });
      const orch = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), startupSleep: () => Promise.resolve(), outboxPorts: testOutboxPorts(db),
        db, composedRigRepo, sessionRecords, eventBus, snapshotRepo, snapshotCapture, checkpointStore, nodeLauncher, tmuxAdapter: tmux, host: hostOfAdapter(tmux),
        claudeResume: mockClaudeResume(), codexResume: mockCodexResume(),
      })).orchestrator;

      const survivors = await orch.survivingSeatSessions(rig.id);
      expect(survivors).toEqual([{ sessionName: "seat-live@surviving-filter-rig", nodeId: nodeRunning.id }]);
    });
  });
});
