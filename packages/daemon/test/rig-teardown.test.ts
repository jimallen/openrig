import { composeRigTeardownOrchestrator } from "../src/adapters/sqlite-lifecycle-b-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigTeardownOrchestrator, type RigTeardownFiles } from "../src/domain/rig-teardown.js";
import { SqliteRigTeardownStorage, nodeRigTeardownFiles } from "../src/adapters/sqlite-rig-teardown.js";
import type { SessionProbe, TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { SqliteSnapshotCaptureStore } from "../src/adapters/sqlite-snapshot-capture-store.js";
import { ResumeMetadataRefresher } from "../src/domain/resume-metadata-refresher.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { stubOf } from "./helpers/tmux-stub.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
import { usableSnapshotData } from "./helpers/usable-snapshot.js";
type RigTeardownOrchestratorDeps = ConstructorParameters<typeof RigTeardownOrchestrator>[0];


function spyOf<T extends object, K extends keyof T>(
  obj: T,
  key: K,
): ReturnType<typeof vi.fn<T[K] extends (...args: infer A) => infer R ? (...args: A) => R : never>> {
  return Reflect.get(obj, key) as ReturnType<typeof vi.fn<T[K] extends (...args: infer A) => infer R ? (...args: A) => R : never>>;
}

function mockTmux(killResult?: { ok: true } | { ok: false; code: string; message?: string; server?: "not_running" }): TmuxAdapter {
  const result: TmuxResult = killResult
    ? (killResult.ok ? { ok: true } : { ok: false, code: killResult.code, message: killResult.message ?? "", ...(killResult.server ? { server: killResult.server } : {}) })
    : { ok: true };
  return stubOf<TmuxAdapter>({
    killSession: vi.fn(() => Promise.resolve(result)),
    createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    listSessions: vi.fn(() => Promise.resolve([])),
    listWindows: vi.fn(() => Promise.resolve([])),
    listPanes: vi.fn(() => Promise.resolve([])),
    hasSession: vi.fn(() => Promise.resolve(false)),
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    getPanePid: vi.fn(() => Promise.resolve(null)),
    getPaneCommand: vi.fn(() => Promise.resolve(null)),
    capturePaneContent: vi.fn(() => Promise.resolve(null)),
  });
}

function mockSnapshotCapture(db: Database.Database): SnapshotCapture {
  return stubOf<SnapshotCapture>({
    captureSnapshot: vi.fn(() => stubOf<ReturnType<SnapshotCapture["captureSnapshot"]>>({ id: "snap-1", rigId: mintRigId("x"), kind: "manual", status: "complete", createdAt: timeTextOf(new Date().toISOString()) })),
    captureStore: new SqliteSnapshotCaptureStore(db),
  });
}

describe("RigTeardownOrchestrator", () => {
  let db: Database.Database;
  let composedRigRepo: ReturnType<typeof composeRigRepository>;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let tmpDir: string;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    composedRigRepo = composeRigRepository(db); rigRepo = composedRigRepo.repository;
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    eventBus = new EventBus(new SqliteRigEventLog(db));
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rig-teardown-"));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function seedRig(): { rigId: string; nodeId: string; sessionId: string } {
    const rig = rigRepo.createRig("test-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev"));
    const session = sessionRegistry.registerSession(node.id, mintSessionName("r01-dev"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    return { rigId: rig.id, nodeId: node.id, sessionId: session.id };
  }

  function seedRigWithNode(opts: { runtime: string; cwd: string; sessionStatus?: string }): { rigId: string; nodeId: string; sessionId: string } {
    const rig = rigRepo.createRig("test-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev"), { runtime: opts.runtime, cwd: opts.cwd });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("r01-dev"));
    forceSessionStatus(sessionRegistry, session.id, opts.sessionStatus ?? "running");
    return { rigId: rig.id, nodeId: node.id, sessionId: session.id };
  }

  function buildTeardown(tmux?: TmuxAdapter) {
    return new RigTeardownOrchestrator({ platform: process.platform, sessionRecords: new SqliteSessionRecords(db),
      storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles, rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo),
      tmuxAdapter: tmux ?? mockTmux(),
      snapshotCapture: mockSnapshotCapture(db),
      eventBus,
    });
  }

  it("refuses a rigRecords that writes on another connection, and accepts its own", () => {
    const other = createDb();
    try {
      migrate(other, ALL_MIGRATIONS);
      const foreign = new SqliteRigRecords(other, composeRigRepository(other));
      const own = new SqliteRigRecords(db, composedRigRepo);
      const build = (rigRecords: SqliteRigRecords) => () => composeRigTeardownOrchestrator(composedRigRepo, { platform: process.platform, sessionRecords: new SqliteSessionRecords(db), db, rigRecords, tmuxAdapter: mockTmux(), snapshotCapture: mockSnapshotCapture(db), eventBus });
      expect(build(foreign)).toThrow("RigTeardownOrchestrator: rigRecords must share the same db handle");
      expect(build(own)).not.toThrow();
    } finally { other.close(); }
  });

  it("teardown reads the exact repository paired with the checked connection", async () => {
    const { rigId } = seedRig();
    const otherOnSameDb = composeRigRepository(db);
    const pairedRead = vi.spyOn(rigRepo, "getRig");
    const otherRead = vi.spyOn(otherOnSameDb.repository, "getRig");
    const td = composeRigTeardownOrchestrator(composedRigRepo, { platform: process.platform,
      sessionRecords: new SqliteSessionRecords(db), db, rigRecords: new SqliteRigRecords(db, composedRigRepo),
      tmuxAdapter: mockTmux(), snapshotCapture: mockSnapshotCapture(db), eventBus,
    });
    await td.teardown(mintRigId(rigId));
    expect(pairedRead).toHaveBeenCalledWith(mintRigId(rigId));
    expect(otherRead).not.toHaveBeenCalled();
  });

  // T1: Kills tmux sessions
  it.each([true, false])("reports service project retention with live sessions=%s", async (live) => {
    const rigId = live ? seedRig().rigId : rigRepo.createRig("archived").id;
    const kept = "kept project shared: still used by rig successor (rig-2)";
    const td = new RigTeardownOrchestrator({ platform: process.platform, sessionRecords: new SqliteSessionRecords(db),
      storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles, rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo), tmuxAdapter: mockTmux(), snapshotCapture: mockSnapshotCapture(db), eventBus,
      serviceOrchestrator: stubOf<NonNullable<RigTeardownOrchestratorDeps["serviceOrchestrator"]>>({ teardown: () => Promise.resolve({ ok: true, kept }) }),
    });
    expect((await td.teardown(mintRigId(rigId))).errors).toContain(kept);
  });

  it("teardown kills tmux sessions", async () => {
    const { rigId } = seedRig();
    const tmux = mockTmux();
    const td = buildTeardown(tmux);

    await td.teardown(mintRigId(rigId));

    expect(spyOf(tmux, "killSession")).toHaveBeenCalledWith("r01-dev");
  });

  // T2: Bindings cleared
  it("bindings cleared after teardown", async () => {
    const { rigId, nodeId } = seedRig();
    seedSeatBinding(sessionRegistry, mintNodeId(nodeId), { tmuxSession: "r01-dev" });
    const td = buildTeardown();

    await td.teardown(mintRigId(rigId));

    expect(sessionRegistry.getBindingForNode(mintNodeId(nodeId))).toBeNull();
  });

  // T3: Sessions marked exited
  it("sessions marked exited", async () => {
    const { rigId, sessionId } = seedRig();
    const td = buildTeardown();

    await td.teardown(mintRigId(rigId));

    const sessions = sessionRegistry.getSessionsForRig(mintRigId(rigId));
    const latest = sessions.find((s) => s.id === sessionId);
    expect(latest?.status).toBe("exited");
  });

  it.each([true, false])("keeps the existing teardown result when additional intent bookkeeping throws (live=%s)", async live => {
    const { rigId, nodeId, sessionId } = seedRig();
    seedSeatBinding(sessionRegistry, mintNodeId(nodeId), { tmuxSession: "r01-dev" });
    if (!live) sessionRegistry.markDetached(sessionId);
    const tmux = mockTmux();
    tmux.probeSession = vi.fn((): Promise<SessionProbe> => Promise.resolve({ state: live ? "present" : "absent" }));
    const prepare = db.prepare.bind(db);
    const fault = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("s.intentionally_stopped = 0")) throw new Error("fixture eligibility query failed");
      return prepare(sql);
    });
    try {
      expect(await buildTeardown(tmux).teardown(mintRigId(rigId))).toEqual({
        rigId, sessionsKilled: live ? 1 : 0, snapshotId: live ? "snap-1" : null,
        deleted: false, deleteBlocked: false, alreadyStopped: !live, errors: [],
      });
      expect(sessionRegistry.getBindingForNode(mintNodeId(nodeId)) === null).toBe(live);
      expect(spyOf(tmux, "killSession")).toHaveBeenCalledTimes(live ? 1 : 0);
    } finally {
      fault.mockRestore();
    }
  });

  it("kills live sessions before probing already-detached seats", async () => {
    const { rigId } = seedRig();
    const detached = rigRepo.addNode(mintRigId(rigId), mintLogicalId("old"));
    const session = sessionRegistry.registerSession(detached.id, mintSessionName("r01-old"));
    sessionRegistry.markDetached(session.id);
    const calls: string[] = [];
    const tmux = mockTmux();
    tmux.probeSession = vi.fn((name: string): Promise<SessionProbe> => {
      calls.push(`probe ${name}`);
      return Promise.resolve({ state: name === "r01-dev" ? "present" : "absent" });
    });
    tmux.killSession = vi.fn((name: string): Promise<TmuxResult> => { calls.push(`kill ${name}`); return Promise.resolve({ ok: true }); });
    await buildTeardown(tmux).teardown(mintRigId(rigId));
    expect(calls).toEqual(["probe r01-dev", "kill r01-dev", "probe r01-old"]);
  });

  it("records stop intent only for a confirmed successful teardown", async () => {
    const { rigId, nodeId, sessionId } = seedRig();
    seedSeatBinding(sessionRegistry, mintNodeId(nodeId), { tmuxSession: "r01-dev" });
    await buildTeardown().teardown(mintRigId(rigId));
    expect(db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(sessionId))
      .toEqual({ status: "exited", intentionally_stopped: 1 });
    expect(sessionRegistry.getBindingForNode(mintNodeId(nodeId))).toBeNull();
    // Repeating down must not turn a deliberate stop into an ordinary exit.
    await buildTeardown().teardown(mintRigId(rigId));
    expect(db.prepare("SELECT intentionally_stopped FROM sessions WHERE id = ?").get(sessionId))
      .toEqual({ intentionally_stopped: 1 });
  });

  it.each(["detached", "exited"])("records explicit down of an unbound %s seat only after confirmed absence", async status => {
    const { rigId, sessionId } = seedRig();
    forceSessionStatus(sessionRegistry, sessionId, status);
    const tmux = mockTmux();
    tmux.probeSession = vi.fn((): Promise<SessionProbe> => Promise.resolve({ state: "absent" }));
    expect(db.prepare("SELECT intentionally_stopped FROM sessions WHERE id = ?").get(sessionId))
      .toEqual({ intentionally_stopped: 0 });
    expect(await buildTeardown(tmux).teardown(mintRigId(rigId))).toMatchObject({ alreadyStopped: true, sessionsKilled: 0 });
    expect(spyOf(tmux, "killSession")).not.toHaveBeenCalled();
    expect(db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(sessionId))
      .toEqual({ status: "exited", intentionally_stopped: 1 });
  });

  it("records down after reconciliation leaves a detached session's original binding", async () => {
    const { rigId, nodeId, sessionId } = seedRig();
    seedSeatBinding(sessionRegistry, mintNodeId(nodeId), { tmuxSession: "r01-dev", tmuxPane: "%1" });
    const tmux = mockTmux();
    tmux.probeSession = vi.fn((): Promise<SessionProbe> => Promise.resolve({ state: "absent" }));
    const { composeReconciler } = await import("../src/adapters/sqlite-reconciler-records.js");
    await composeReconciler(db, { sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux }).reconcile(mintRigId(rigId));
    expect(sessionRegistry.getBindingForNode(mintNodeId(nodeId))).not.toBeNull();
    await buildTeardown(tmux).teardown(mintRigId(rigId));
    expect(db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(sessionId))
      .toEqual({ status: "exited", intentionally_stopped: 1 });
    expect(sessionRegistry.getBindingForNode(mintNodeId(nodeId))).toBeNull();
    expect(spyOf(tmux, "killSession")).not.toHaveBeenCalled();
  });

  it("records explicit down of a detached seat bound to an hc terminal once its absence is confirmed, and clears the binding", async () => {
    const { rigId, nodeId, sessionId } = seedRig();
    forceSessionStatus(sessionRegistry, sessionId, "detached");
    seedSeatBinding(sessionRegistry, mintNodeId(nodeId), { attachmentType: "hc", tmuxSession: "r01-dev", terminalAddress: "t7" });
    const tmux = mockTmux();
    tmux.probeSession = vi.fn(() => Promise.resolve({ state: "absent" as const }));

    await buildTeardown(tmux).teardown(mintRigId(rigId));

    expect(spyOf(tmux, "probeSession")).toHaveBeenCalledWith("r01-dev");
    expect(db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(sessionId))
      .toEqual({ status: "exited", intentionally_stopped: 1 });
    expect(sessionRegistry.getBindingForNode(mintNodeId(nodeId))).toBeNull();
  });

  it("leaves a detached seat bound to an external CLI alone: no probe, no stop intent", async () => {
    const { rigId, nodeId, sessionId } = seedRig();
    forceSessionStatus(sessionRegistry, sessionId, "detached");
    seedSeatBinding(sessionRegistry, mintNodeId(nodeId), { attachmentType: "external_cli", tmuxSession: "r01-dev" });
    const tmux = mockTmux();
    tmux.probeSession = vi.fn(() => Promise.resolve({ state: "absent" as const }));

    await buildTeardown(tmux).teardown(mintRigId(rigId));

    expect(spyOf(tmux, "probeSession")).not.toHaveBeenCalledWith("r01-dev");
    expect(db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(sessionId))
      .toEqual({ status: "detached", intentionally_stopped: 0 });
  });

  it.each(["present", "transport_unavailable", "throw", "no-probe"])("keeps an unconfirmed detached seat unchanged: %s", async state => {
    const { rigId, sessionId } = seedRig();
    forceSessionStatus(sessionRegistry, sessionId, "detached");
    const tmux = mockTmux();
    if (state !== "no-probe") tmux.probeSession = vi.fn((): Promise<SessionProbe> => {
      if (state === "throw") return Promise.reject(new Error("fixture unavailable"));
      return Promise.resolve(state === "present" ? { state: "present" } : { state: "transport_unavailable", cause: "fixture unavailable" });
    });
    await buildTeardown(tmux).teardown(mintRigId(rigId));
    expect(spyOf(tmux, "killSession")).not.toHaveBeenCalled();
    expect(db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(sessionId))
      .toEqual({ status: "detached", intentionally_stopped: 0 });
  });

  it("preserves a detached node's binding, including a binding created while its absence probe awaited", async () => {
    const { rigId, nodeId, sessionId } = seedRig();
    forceSessionStatus(sessionRegistry, sessionId, "detached");
    const tmux = mockTmux();
    tmux.probeSession = vi.fn((): Promise<SessionProbe> => {
      seedSeatBinding(sessionRegistry, mintNodeId(nodeId), { tmuxSession: "new-owner", tmuxPane: "%new" });
      return Promise.resolve({ state: "absent" });
    });
    await buildTeardown(tmux).teardown(mintRigId(rigId));
    expect(sessionRegistry.getBindingForNode(mintNodeId(nodeId))).toMatchObject({ tmuxSession: "new-owner", tmuxPane: "%new" });
    expect(db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(sessionId))
      .toEqual({ status: "detached", intentionally_stopped: 0 });
    spyOf(tmux, "probeSession").mockClear();
    await buildTeardown(tmux).teardown(mintRigId(rigId));
    expect(spyOf(tmux, "probeSession")).not.toHaveBeenCalled();
  });

  it("does not mark an older detached session after a new session appears during the probe", async () => {
    const { rigId, nodeId, sessionId } = seedRig();
    forceSessionStatus(sessionRegistry, sessionId, "detached");
    db.prepare("UPDATE sessions SET created_at = '2000-01-01' WHERE id = ?").run(sessionId);
    const tmux = mockTmux();
    tmux.probeSession = vi.fn((): Promise<SessionProbe> => {
      const newer = sessionRegistry.registerSession(mintNodeId(nodeId), mintSessionName("r01-new"));
      forceSessionStatus(sessionRegistry, newer.id, "running");
      return Promise.resolve({ state: "absent" });
    });
    await buildTeardown(tmux).teardown(mintRigId(rigId));
    expect(db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(sessionId))
      .toEqual({ status: "detached", intentionally_stopped: 0 });
    expect(sessionRegistry.getSessionsForRig(mintRigId(rigId)).find(s => s.sessionName === "r01-new")?.status).toBe("running");
    expect(spyOf(tmux, "killSession")).not.toHaveBeenCalled();
  });

  // T4: Rig preserved
  it("rig record preserved without --delete", async () => {
    const { rigId } = seedRig();
    const td = buildTeardown();

    const result = await td.teardown(mintRigId(rigId));

    expect(result.deleted).toBe(false);
    expect(rigRepo.getRig(mintRigId(rigId))).toBeTruthy();
  });

  // T5: --delete removes rig
  it("--delete removes rig after stop", async () => {
    const { rigId } = seedRig();
    const td = buildTeardown();

    const result = await td.teardown(mintRigId(rigId), { delete: true });

    expect(result.deleted).toBe(true);
    expect(rigRepo.getRig(mintRigId(rigId))).toBeNull();
  });

  // T6: --snapshot
  it("--snapshot captures before teardown", async () => {
    const { rigId } = seedRig();
    const td = buildTeardown();

    const result = await td.teardown(mintRigId(rigId), { snapshot: true });

    expect(result.snapshotId).toBe("snap-1");
  });

  it("refreshes resume metadata before snapshot capture", async () => {
    const { rigId } = seedRig();
    const refresh = vi.fn<ResumeMetadataRefresher["refresh"]>(() => Promise.resolve());
    const td = new RigTeardownOrchestrator({ platform: process.platform, sessionRecords: new SqliteSessionRecords(db),
      storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles, rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo),
      tmuxAdapter: mockTmux(),
      snapshotCapture: mockSnapshotCapture(db),
      eventBus,
      resumeMetadataRefresher: stubOf<ResumeMetadataRefresher>({ refresh }),
    });

    await td.teardown(mintRigId(rigId));

    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("captures durable recovery state before stopping when live metadata discovery fails", async () => {
    const { rigId, nodeId, sessionId } = seedRigWithNode({ runtime: "codex", cwd: tmpDir });
    updateResumeToken(sessionRegistry, sessionId, "codex_id", "saved-thread", "operator");
    const missingTokenNode = rigRepo.addNode(mintRigId(rigId), mintLogicalId("new-seat"), { runtime: "codex", cwd: tmpDir });
    const missingTokenSession = sessionRegistry.registerSession(missingTokenNode.id, mintSessionName("new-seat@test-rig"));
    forceSessionStatus(sessionRegistry, missingTokenSession.id, "running");
    const checkpointStore = new SqliteCheckpointStore(db);
    checkpointStore.createCheckpoint(mintNodeId(nodeId), { summary: "latest work", nextStep: "finish review" });
    const snapshotRepo = new SqliteSnapshotRepository(db);
    const snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
    const tmux = mockTmux();
    tmux.getPanePid = vi.fn(() => Promise.resolve(100));
    const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), claudeConfigDir: undefined, host: fixedHostEnvironment(), sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux,
      listProcesses: () => Promise.reject(new Error("process discovery timed out")), clock: systemClock, monotonicClock: nodeMonotonicClock });
    tmux.killSession = vi.fn((): Promise<TmuxResult> => {
      const captured = usableSnapshotData(snapshotRepo.findLatestAutoPreDown(mintRigId(rigId)));
      expect(captured.sessions.find(s => s.id === sessionId)).toMatchObject({ status: "running", resumeToken: "saved-thread" });
      expect(captured.checkpoints[nodeId]).toMatchObject({ summary: "latest work", nextStep: "finish review" });
      return Promise.resolve({ ok: true });
    });
    const td = new RigTeardownOrchestrator({ platform: process.platform, sessionRecords: new SqliteSessionRecords(db), storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles, rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo), eventBus,
      tmuxAdapter: tmux, snapshotCapture, resumeMetadataRefresher: refresher });

    const result = await td.teardown(mintRigId(rigId));

    expect(result.snapshotId).toBe(snapshotRepo.findLatestAutoPreDown(mintRigId(rigId))?.id);
    expect(result.snapshotId).not.toBeNull();
    expect(result.sessionsKilled).toBe(2);
    expect(result.errors).toContain("Resume metadata refresh failed: process discovery timed out");
    expect(result.errors.some(error => error.startsWith("Snapshot failed:"))).toBe(false);
    expect(sessionRegistry.getSessionsForRig(mintRigId(rigId)).find(s => s.id === sessionId)?.status).toBe("exited");
  });

  it("reports refresh and capture failures separately and still stops the rig", async () => {
    const { rigId } = seedRig();
    const snapshotCapture = mockSnapshotCapture(db);
    spyOf(snapshotCapture, "captureSnapshot").mockImplementation(() => { throw new Error("snapshot storage unavailable"); });
    const tmux = mockTmux();
    const td = new RigTeardownOrchestrator({ platform: process.platform, sessionRecords: new SqliteSessionRecords(db), storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles, rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo), eventBus, tmuxAdapter: tmux, snapshotCapture,
      resumeMetadataRefresher: stubOf<ResumeMetadataRefresher>({ refresh: () => Promise.reject(new Error("discovery unavailable")) }) });

    const result = await td.teardown(mintRigId(rigId));

    // OF-36 Q1: rig down captures through the skipping capture (a seat whose context is not JSON gets no copy).
    expect(spyOf(snapshotCapture, "captureSnapshot")).toHaveBeenCalledWith(rigId, "auto-pre-down", expect.objectContaining({ onUnreadableStartupContext: expect.any(Function) as unknown }));
    expect(result).toMatchObject({ snapshotId: null, sessionsKilled: 1 });
    expect(result.errors).toEqual(["Resume metadata refresh failed: discovery unavailable", "Snapshot failed: snapshot storage unavailable"]);
  });

  // T7: --force (same as default in v1)
  it("--force kills sessions", async () => {
    const { rigId } = seedRig();
    const tmux = mockTmux();
    const td = buildTeardown(tmux);

    await td.teardown(mintRigId(rigId), { force: true });

    expect(spyOf(tmux, "killSession")).toHaveBeenCalled();
  });

  // T8: Nonexistent rig
  it("nonexistent rig throws", async () => {
    const td = buildTeardown();

    await expect(td.teardown(mintRigId("nonexistent"))).rejects.toThrow(/not found/);
  });

  // T9: Already stopped
  it("already-stopped rig returns alreadyStopped=true", async () => {
    const { rigId, sessionId } = seedRig();
    forceSessionStatus(sessionRegistry, sessionId, "exited"); // already stopped
    const td = buildTeardown();

    const result = await td.teardown(mintRigId(rigId));

    expect(result.alreadyStopped).toBe(true);
    expect(result.sessionsKilled).toBe(0);
  });

  // T10: rig.stopped event
  it("rig.stopped event emitted", async () => {
    const { rigId } = seedRig();
    const td = buildTeardown();

    await td.teardown(mintRigId(rigId));

    const events = db.prepare("SELECT type FROM events WHERE type = 'rig.stopped'").all() as { type: string }[];
    expect(events.length).toBeGreaterThanOrEqual(1);
  });

  // T11: Multi-session node — only newest killed
  it("multiple session rows — only newest live session acted on", async () => {
    const rig = rigRepo.createRig("r11");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev"));
    // Old session (exited) - earlier timestamp + earlier id
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, 'exited', ?)")
      .run("sess-aaa", node.id, "r11-old", "2026-03-26 09:00:00");
    // New session (running) - later timestamp + later id
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, 'running', ?)")
      .run("sess-zzz", node.id, "r11-new", "2026-03-26 12:00:00");

    const tmux = mockTmux();
    const td = buildTeardown(tmux);

    await td.teardown(rig.id);

    // Only the new session should be killed
    expect(spyOf(tmux, "killSession")).toHaveBeenCalledWith("r11-new");
    expect(spyOf(tmux, "killSession")).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["claude-code", "CLAUDE.md"], ["claude-code", "CLAUDE.local.md"], ["codex", "AGENTS.md"],
  ])("preserves %s guidance when a sibling sharing %s cannot stop", async (runtime, fileName) => {
    const { rigId, nodeId, sessionId } = seedRigWithNode({ runtime, cwd: tmpDir });
    if (fileName === "CLAUDE.local.md") rigRepo.setRigClaudeManagedBlockFile(mintRigId(rigId), fileName);
    const sibling = rigRepo.addNode(mintRigId(rigId), mintLogicalId("survivor"), { runtime, cwd: tmpDir });
    const survivingSession = sessionRegistry.registerSession(sibling.id, mintSessionName("survivor@test-rig"));
    forceSessionStatus(sessionRegistry, survivingSession.id, "running");
    const guidance = path.join(tmpDir, fileName);
    const content = "Operator notes\n<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nworking guidance\n<!-- END OpenRig MANAGED BLOCK: role -->\n";
    fs.writeFileSync(guidance, content);
    const tmux = mockTmux();
    tmux.killSession = vi.fn((target: string): Promise<TmuxResult> => Promise.resolve(target === "survivor@test-rig"
      ? { ok: false, code: "kill_failed", message: "tmux error" } : { ok: true }));

    const result = await buildTeardown(tmux).teardown(mintRigId(rigId), { delete: true });

    expect(result).toMatchObject({ sessionsKilled: 1, deleted: false, deleteBlocked: true });
    expect(sessionRegistry.getSessionsForRig(mintRigId(rigId)).find(s => s.id === sessionId)?.status).toBe("exited");
    expect(sessionRegistry.getSessionsForRig(mintRigId(rigId)).find(s => s.id === survivingSession.id)?.status).toBe("running");
    expect(db.prepare("SELECT intentionally_stopped FROM sessions WHERE id = ?").get(sessionId)).toEqual({ intentionally_stopped: 1 });
    expect(db.prepare("SELECT intentionally_stopped FROM sessions WHERE id = ?").get(survivingSession.id)).toEqual({ intentionally_stopped: 0 });
    expect(fs.readFileSync(guidance, "utf-8")).toBe(content);
    expect(sessionRegistry.getBindingForNode(mintNodeId(nodeId))).toBeNull();

    // A later successful shutdown releases the file for ordinary cleanup.
    tmux.killSession = vi.fn((): Promise<TmuxResult> => Promise.resolve({ ok: true }));
    await buildTeardown(tmux).teardown(mintRigId(rigId));
    expect(fs.readFileSync(guidance, "utf-8")).toBe("Operator notes\n");
  });

  it.each(["kill_failed", "transport_unavailable"] as const)("keeps guidance when termination is unconfirmed: %s", async failure => {
    const { rigId, sessionId } = seedRigWithNode({ runtime: "codex", cwd: tmpDir });
    const guidance = path.join(tmpDir, "AGENTS.md");
    const content = "<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nworking guidance\n<!-- END OpenRig MANAGED BLOCK: role -->\n";
    fs.writeFileSync(guidance, content);
    const tmux = mockTmux({ ok: false, code: "kill_failed", message: "tmux error" });
    if (failure === "transport_unavailable") tmux.probeSession = vi.fn((): Promise<SessionProbe> => Promise.resolve({ state: "transport_unavailable", cause: "socket unavailable" }));
    await buildTeardown(tmux).teardown(mintRigId(rigId));
    expect(sessionRegistry.getSessionsForRig(mintRigId(rigId)).find(s => s.id === sessionId)?.status).toBe("running");
    expect(db.prepare("SELECT intentionally_stopped FROM sessions WHERE id = ?").get(sessionId)).toEqual({ intentionally_stopped: 0 });
    expect(fs.readFileSync(guidance, "utf-8")).toBe(content);
  });

  it("preserves another rig's shared guidance during ordinary teardown", async () => {
    const { rigId } = seedRigWithNode({ runtime: "codex", cwd: tmpDir });
    const other = rigRepo.createRig("other-rig");
    const otherNode = rigRepo.addNode(other.id, mintLogicalId("dev"), { runtime: "codex", cwd: tmpDir });
    const session = sessionRegistry.registerSession(otherNode.id, mintSessionName("dev@other-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    const guidance = path.join(tmpDir, "AGENTS.md");
    const content = "<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nshared guidance\n<!-- END OpenRig MANAGED BLOCK: role -->\n";
    fs.writeFileSync(guidance, content);
    await buildTeardown().teardown(mintRigId(rigId));
    expect(fs.readFileSync(guidance, "utf-8")).toBe(content);
  });

  // T12: Kill failure + --delete -> blocked
  it("kill failure blocks --delete", async () => {
    const { rigId } = seedRig();
    const tmux = mockTmux({ ok: false, code: "kill_failed", message: "tmux error" });
    const td = buildTeardown(tmux);

    const result = await td.teardown(mintRigId(rigId), { delete: true });

    expect(result.deleted).toBe(false);
    expect(result.errors.some((e) => e.includes("blocked"))).toBe(true);
    expect(rigRepo.getRig(mintRigId(rigId))).toBeTruthy();
    // Node should NOT be marked exited
    const sessions = sessionRegistry.getSessionsForRig(mintRigId(rigId));
    expect(sessions.some((s) => s.status === "running")).toBe(true);
  });

  // T13: Stale session (tmux gone) -> benign
  it("stale session (tmux already gone) treated as success", async () => {
    const { rigId } = seedRig();
    const tmux = mockTmux({ ok: false, code: "session_not_found" });
    const td = buildTeardown(tmux);

    const result = await td.teardown(mintRigId(rigId), { delete: true });

    expect(result.sessionsKilled).toBe(0);
    expect(result.deleted).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it("deletes a failed launch whose recorded session is absent without asking the guard to kill it", async () => {
    const { rigId, nodeId } = seedRig();
    seedSeatBinding(sessionRegistry, mintNodeId(nodeId), { tmuxSession: "r01-dev" });
    const tmux = mockTmux({ ok: false, code: "guard_target_unknown", message: "ambiguous target" });
    tmux.probeSession = vi.fn((): Promise<SessionProbe> => Promise.resolve({ state: "absent" }));

    const result = await buildTeardown(tmux).teardown(mintRigId(rigId), { delete: true });

    expect(result.deleted).toBe(true);
    expect(result.deleteBlocked).toBe(false);
    expect(spyOf(tmux, "killSession")).not.toHaveBeenCalled();
    expect(rigRepo.getRig(mintRigId(rigId))).toBeNull();
  });

  it("deletes an archived duplicate without killing the live rig's same-name session", async () => {
    const stale = seedRig();
    seedSeatBinding(sessionRegistry, mintNodeId(stale.nodeId), { tmuxSession: "r01-dev" });
    rigRepo.archiveRig(mintRigId(stale.rigId));
    const liveRig = rigRepo.createRig("test-rig");
    const liveNode = rigRepo.addNode(liveRig.id, mintLogicalId("dev"));
    const liveSession = sessionRegistry.registerSession(liveNode.id, mintSessionName("r01-dev"));
    forceSessionStatus(sessionRegistry, liveSession.id, "running");
    seedSeatBinding(sessionRegistry, liveNode.id, { tmuxSession: "r01-dev" });
    db.prepare("UPDATE nodes SET runtime = 'claude-code', cwd = ? WHERE id IN (?, ?)")
      .run(tmpDir, stale.nodeId, liveNode.id);
    const guidance = path.join(tmpDir, "CLAUDE.md");
    fs.writeFileSync(guidance, "<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nlive guidance\n<!-- END OpenRig MANAGED BLOCK: role -->\n");
    const tmux = mockTmux({ ok: false, code: "guard_target_unknown", message: "owned by live rig" });
    tmux.probeSession = vi.fn((): Promise<SessionProbe> => Promise.resolve({ state: "present" }));

    const result = await buildTeardown(tmux).teardown(mintRigId(stale.rigId), { delete: true });

    expect(result.deleted).toBe(true);
    expect(spyOf(tmux, "killSession")).not.toHaveBeenCalled();
    expect(rigRepo.getRig(liveRig.id)).not.toBeNull();
    expect(sessionRegistry.getSessionsForRig(liveRig.id)[0]?.status).toBe("running");
    expect(sessionRegistry.getBindingForNode(liveNode.id)?.tmuxSession).toBe("r01-dev");
    expect(fs.readFileSync(guidance, "utf-8")).toContain("live guidance");
  });

  it("keeps the rig when tmux cannot confirm whether a session is absent", async () => {
    const { rigId } = seedRig();
    const tmux = mockTmux();
    tmux.probeSession = vi.fn((): Promise<SessionProbe> => Promise.resolve({ state: "transport_unavailable", cause: "permission denied" }));

    const result = await buildTeardown(tmux).teardown(mintRigId(rigId), { delete: true });

    expect(result.deleteBlocked).toBe(true);
    expect(spyOf(tmux, "killSession")).not.toHaveBeenCalled();
    expect(rigRepo.getRig(mintRigId(rigId))).not.toBeNull();
  });

  it("retains the binding when the tmux server is unreachable", async () => {
    const { rigId, nodeId, sessionId } = seedRig();
    seedSeatBinding(sessionRegistry, mintNodeId(nodeId), { tmuxSession: "r01-dev" });
    const tmux = mockTmux();
    tmux.probeSession = vi.fn((): Promise<SessionProbe> => Promise.resolve({ state: "transport_unavailable", cause: "no server running on /tmp/tmux-501/default" }));

    const result = await buildTeardown(tmux).teardown(mintRigId(rigId), { delete: true });

    expect(result).toMatchObject({ deleted: false, deleteBlocked: true, sessionsKilled: 0 });
    expect(spyOf(tmux, "killSession")).not.toHaveBeenCalled();
    expect(rigRepo.getRig(mintRigId(rigId))).not.toBeNull();
    expect(sessionRegistry.getBindingForNode(mintNodeId(nodeId))?.tmuxSession).toBe("r01-dev");
    expect(sessionRegistry.getSessionsForRig(mintRigId(rigId)).find((session) => session.id === sessionId)?.status).toBe("running");
  });

  it("retains the binding if the tmux server vanishes between probe and kill", async () => {
    const { rigId, nodeId, sessionId } = seedRig();
    seedSeatBinding(sessionRegistry, mintNodeId(nodeId), { tmuxSession: "r01-dev" });
    const tmux = mockTmux({ ok: false, code: "session_not_found", message: "no server running on /tmp/tmux-501/default", server: "not_running" });
    tmux.probeSession = vi.fn((): Promise<SessionProbe> => Promise.resolve({ state: "present" }));

    const result = await buildTeardown(tmux).teardown(mintRigId(rigId), { delete: true });

    expect(result).toMatchObject({ deleted: false, deleteBlocked: true, sessionsKilled: 0 });
    expect(rigRepo.getRig(mintRigId(rigId))).not.toBeNull();
    expect(sessionRegistry.getBindingForNode(mintNodeId(nodeId))?.tmuxSession).toBe("r01-dev");
    expect(sessionRegistry.getSessionsForRig(mintRigId(rigId)).find((session) => session.id === sessionId)?.status).toBe("running");
  });

  // workspaces-91qk: a stopped terminal server is the kill result's typed `server` answer, not tmux's wording.
  it("retains the binding when the kill reports the terminal server not running, whatever its wording", async () => {
    const { rigId, nodeId } = seedRig();
    seedSeatBinding(sessionRegistry, mintNodeId(nodeId), { tmuxSession: "r01-dev" });
    const tmux = mockTmux({ ok: false, code: "session_not_found", message: "the terminal server is down", server: "not_running" });
    tmux.probeSession = vi.fn((): Promise<SessionProbe> => Promise.resolve({ state: "present" }));

    const result = await buildTeardown(tmux).teardown(mintRigId(rigId), { delete: true });

    expect(result).toMatchObject({ deleted: false, deleteBlocked: true, sessionsKilled: 0 });
    expect(sessionRegistry.getBindingForNode(mintNodeId(nodeId))?.tmuxSession).toBe("r01-dev");
  });

  it("a missing session whose message merely mentions no server running is still a missing session", async () => {
    const { rigId } = seedRig();
    const tmux = mockTmux({ ok: false, code: "session_not_found", message: "no server running on /tmp/tmux-501/default" });
    tmux.probeSession = vi.fn((): Promise<SessionProbe> => Promise.resolve({ state: "present" }));

    const result = await buildTeardown(tmux).teardown(mintRigId(rigId), { delete: true });

    expect(result).toMatchObject({ deleted: true, errors: [] });
  });

  // workspaces-kjrp: a case-insensitive volume that reports no inode numbers (ino 0), as Windows volumes can. Paths
  // under tmpDir are case-folded before they reach the disk; the identity echoes the caller's spelling. Which of two
  // differently cased paths name one live guidance file is then decided by the injected platform, not the host's.
  it.each([
    ["win32", "Operator notes\n<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nlive guidance\n<!-- END OpenRig MANAGED BLOCK: role -->\n"],
    ["linux", "Operator notes\n"],
  ] as const)("on a case-insensitive volume without inode numbers, platform %s decides whether differently cased paths are one live guidance file", async (platform, expected) => {
    const fold = (p: string): string => (p.startsWith(tmpDir) ? tmpDir + p.slice(tmpDir.length).toLowerCase() : p);
    const volume: RigTeardownFiles = {
      exists: (p) => nodeRigTeardownFiles.exists(fold(p)),
      readFile: (p) => nodeRigTeardownFiles.readFile(fold(p)),
      writeFile: (p, content) => { nodeRigTeardownFiles.writeFile(fold(p), content); },
      deleteFile: (p) => { nodeRigTeardownFiles.deleteFile(fold(p)); },
      fileIdentity: (p) => (nodeRigTeardownFiles.exists(fold(p)) ? { realPath: p, dev: 0, ino: 0 } : null),
    };
    fs.mkdirSync(path.join(tmpDir, "proj"));
    const stale = seedRigWithNode({ runtime: "claude-code", cwd: path.join(tmpDir, "Proj"), sessionStatus: "exited" });
    rigRepo.archiveRig(mintRigId(stale.rigId));
    const live = rigRepo.createRig("live-name");
    rigRepo.addNode(live.id, mintLogicalId("dev"), { runtime: "claude-code", cwd: path.join(tmpDir, "PROJ") });
    const guidance = path.join(tmpDir, "proj", "claude.md"); // the volume's folded spelling of <cwd>/CLAUDE.md
    fs.writeFileSync(guidance, "Operator notes\n<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nlive guidance\n<!-- END OpenRig MANAGED BLOCK: role -->\n");

    const result = await new RigTeardownOrchestrator({ sessionRecords: new SqliteSessionRecords(db),
      storage: new SqliteRigTeardownStorage(db), files: volume, rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo),
      tmuxAdapter: mockTmux(), snapshotCapture: mockSnapshotCapture(db), eventBus, platform,
    }).teardown(mintRigId(stale.rigId), { delete: true });

    expect(result.deleted).toBe(true);
    expect(fs.readFileSync(guidance, "utf-8")).toBe(expected);
  });

  it("preserves guidance shared with a live rig under a different name", async () => {
    const stale = seedRig();
    forceSessionStatus(sessionRegistry, stale.sessionId, "exited");
    rigRepo.archiveRig(mintRigId(stale.rigId));
    const live = rigRepo.createRig("other-name");
    const liveNode = rigRepo.addNode(live.id, mintLogicalId("dev"));
    db.prepare("UPDATE nodes SET runtime = 'claude-code', cwd = ? WHERE id IN (?, ?)")
      .run(tmpDir, stale.nodeId, liveNode.id);
    const guidance = path.join(tmpDir, "CLAUDE.md");
    fs.writeFileSync(guidance, "<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nlive guidance\n<!-- END OpenRig MANAGED BLOCK: role -->\n");

    const result = await buildTeardown().teardown(mintRigId(stale.rigId), { delete: true });

    expect(result.deleted).toBe(true);
    expect(fs.readFileSync(guidance, "utf-8")).toContain("live guidance");
  });

  it.each([
    ["claude-code", "CLAUDE.md"],
    ["claude-code", "CLAUDE.local.md"],
    ["codex", "AGENTS.md"],
  ])("preserves %s guidance shared through a symlinked working directory (%s)", async (runtime, fileName) => {
    const realCwd = path.join(tmpDir, "real-workspace");
    const aliasCwd = path.join(tmpDir, "alias-workspace");
    fs.mkdirSync(realCwd);
    fs.symlinkSync(realCwd, aliasCwd, process.platform === "win32" ? "junction" : "dir");
    const stale = seedRigWithNode({ runtime, cwd: aliasCwd, sessionStatus: "exited" });
    rigRepo.archiveRig(mintRigId(stale.rigId));
    const live = rigRepo.createRig("live-name");
    rigRepo.addNode(live.id, mintLogicalId("dev"), { runtime, cwd: realCwd });
    if (fileName === "CLAUDE.local.md") {
      rigRepo.setRigClaudeManagedBlockFile(mintRigId(stale.rigId), fileName);
      rigRepo.setRigClaudeManagedBlockFile(live.id, fileName);
    }
    const guidance = path.join(realCwd, fileName);
    fs.writeFileSync(guidance, "<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nlive guidance\n<!-- END OpenRig MANAGED BLOCK: role -->\n");

    const result = await buildTeardown().teardown(mintRigId(stale.rigId), { delete: true });

    expect(result.deleted).toBe(true);
    expect(fs.readFileSync(guidance, "utf-8")).toContain("live guidance");
  });

  it.each([
    ["claude-code", "CLAUDE.md"],
    ["claude-code", "CLAUDE.local.md"],
    ["codex", "AGENTS.md"],
  ])("preserves %s guidance created while teardown probes tmux (%s)", async (runtime, fileName) => {
    const stale = seedRigWithNode({ runtime, cwd: tmpDir });
    rigRepo.archiveRig(mintRigId(stale.rigId));
    const live = rigRepo.createRig("live-name");
    rigRepo.addNode(live.id, mintLogicalId("dev"), { runtime, cwd: tmpDir });
    if (fileName === "CLAUDE.local.md") {
      rigRepo.setRigClaudeManagedBlockFile(mintRigId(stale.rigId), fileName);
      rigRepo.setRigClaudeManagedBlockFile(live.id, fileName);
    }
    const guidance = path.join(tmpDir, fileName);
    expect(fs.existsSync(guidance)).toBe(false);
    let probeEntered!: () => void;
    let resumeProbe!: () => void;
    const entered: Promise<void> = new Promise((resolve) => { probeEntered = resolve; });
    const resume: Promise<void> = new Promise((resolve) => { resumeProbe = resolve; });
    const tmux = mockTmux();
    tmux.probeSession = vi.fn(async () => {
      probeEntered();
      await resume;
      return { state: "absent" } as const;
    });

    const teardown = buildTeardown(tmux).teardown(mintRigId(stale.rigId), { delete: true });
    await entered;
    fs.writeFileSync(guidance, "<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nlive guidance\n<!-- END OpenRig MANAGED BLOCK: role -->\n");
    resumeProbe();
    const result = await teardown;

    expect(result.deleted).toBe(true);
    expect(spyOf(tmux, "killSession")).not.toHaveBeenCalled();
    expect(fs.readFileSync(guidance, "utf-8")).toContain("live guidance");
  });

  it("preserves guidance shared through a case alias on a case-insensitive volume", async () => {
    const realCwd = path.join(tmpDir, "Workspace");
    const caseAlias = path.join(tmpDir, "workspace");
    fs.mkdirSync(realCwd);
    // This alias exists only on a case-insensitive test volume.
    if (!fs.existsSync(caseAlias)) return;
    const stale = seedRigWithNode({ runtime: "codex", cwd: caseAlias, sessionStatus: "exited" });
    rigRepo.archiveRig(mintRigId(stale.rigId));
    const live = rigRepo.createRig("live-name");
    rigRepo.addNode(live.id, mintLogicalId("dev"), { runtime: "codex", cwd: realCwd });
    const guidance = path.join(realCwd, "AGENTS.md");
    fs.writeFileSync(guidance, "<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nlive guidance\n<!-- END OpenRig MANAGED BLOCK: role -->\n");

    const result = await buildTeardown().teardown(mintRigId(stale.rigId), { delete: true });

    expect(result.deleted).toBe(true);
    expect(fs.readFileSync(guidance, "utf-8")).toContain("live guidance");
  });

  it("removes stale guidance when a same-name rig uses a different path", async () => {
    const stale = seedRig();
    forceSessionStatus(sessionRegistry, stale.sessionId, "exited");
    rigRepo.archiveRig(mintRigId(stale.rigId));
    const live = rigRepo.createRig("test-rig");
    const liveNode = rigRepo.addNode(live.id, mintLogicalId("dev"));
    db.prepare("UPDATE nodes SET runtime = 'claude-code', cwd = ? WHERE id = ?")
      .run(tmpDir, stale.nodeId);
    db.prepare("UPDATE nodes SET runtime = 'claude-code', cwd = ? WHERE id = ?")
      .run(path.join(tmpDir, "other"), liveNode.id);
    const guidance = path.join(tmpDir, "CLAUDE.md");
    fs.writeFileSync(guidance, "<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nstale guidance\n<!-- END OpenRig MANAGED BLOCK: role -->\n");

    const result = await buildTeardown().teardown(mintRigId(stale.rigId), { delete: true });

    expect(result.deleted).toBe(true);
    expect(fs.existsSync(guidance)).toBe(false);
  });

  it("removes only OpenRig-managed blocks and preserves user + third-party content", async () => {
    const cwd = path.join(tmpDir, "claude-project");
    fs.mkdirSync(cwd, { recursive: true });
    const claudeMd = path.join(cwd, "CLAUDE.md");
    fs.writeFileSync(claudeMd, [
      "# User intro",
      "<!-- BEGIN OpenRig MANAGED BLOCK: role -->",
      "managed role",
      "<!-- END OpenRig MANAGED BLOCK: role -->",
      "<!-- BEGIN THIRD PARTY BLOCK -->",
      "third party",
      "<!-- END THIRD PARTY BLOCK -->",
      "tail",
    ].join("\n\n"));
    const { rigId } = seedRigWithNode({ runtime: "claude-code", cwd });
    const td = buildTeardown();

    await td.teardown(mintRigId(rigId));

    const content = fs.readFileSync(claudeMd, "utf-8");
    expect(content).toContain("# User intro");
    expect(content).toContain("third party");
    expect(content).toContain("tail");
    expect(content).not.toContain("BEGIN OpenRig MANAGED BLOCK");
  });

  it("deletes guidance file if only OpenRig-managed content remains after teardown", async () => {
    const cwd = path.join(tmpDir, "codex-project");
    fs.mkdirSync(cwd, { recursive: true });
    const agentsMd = path.join(cwd, "AGENTS.md");
    fs.writeFileSync(agentsMd, [
      "<!-- BEGIN OpenRig MANAGED BLOCK: role -->",
      "managed role",
      "<!-- END OpenRig MANAGED BLOCK: role -->",
    ].join("\n"));
    const { rigId } = seedRigWithNode({ runtime: "codex", cwd, sessionStatus: "exited" });
    const td = buildTeardown();

    const result = await td.teardown(mintRigId(rigId));

    expect(result.alreadyStopped).toBe(true);
    expect(fs.existsSync(agentsMd)).toBe(false);
  });

  // T14: Per-node cleanup is atomic (status + binding together)
  it("per-node cleanup updates status and clears binding atomically", async () => {
    const { rigId, nodeId, sessionId } = seedRig();
    seedSeatBinding(sessionRegistry, mintNodeId(nodeId), { tmuxSession: "r01-dev" });
    const td = buildTeardown();

    await td.teardown(mintRigId(rigId));

    // Both should be updated (transaction succeeded)
    const sessions = sessionRegistry.getSessionsForRig(mintRigId(rigId));
    expect(sessions.find((s) => s.id === sessionId)?.status).toBe("exited");
    expect(sessionRegistry.getBindingForNode(mintNodeId(nodeId))).toBeNull();
  });

  // T15: --delete event sabotage -> rig not deleted
  it("rig.deleted event failure prevents rig deletion", async () => {
    const { rigId } = seedRig();
    const td = buildTeardown();

    // Sabotage event persistence: the rig.deleted row cannot be stored (the RigRecords adapter writes it on this connection)
    db.exec("CREATE TRIGGER refuse_rig_deleted_event BEFORE INSERT ON events WHEN NEW.type = 'rig.deleted' BEGIN SELECT RAISE(ABORT, 'event persist failed'); END");

    // Teardown + delete should fail on the event
    const result = await td.teardown(mintRigId(rigId), { delete: true });

    // Sessions killed but rig NOT deleted (atomic delete + event rolled back)
    expect(result.sessionsKilled).toBe(1);
    expect(result.deleted).toBe(false);
    expect(rigRepo.getRig(mintRigId(rigId))).toBeTruthy();
    expect(result.errors.some((e) => e.includes("event persist failed") || e.includes("deletion"))).toBe(true);

    db.exec("DROP TRIGGER refuse_rig_deleted_event");
  });

  // OF-54 — rig down acted only on each seat's NEWEST row; an older still-live row survived and restore kept
  // refusing rig_not_stopped, with no rig command able to end it.
  describe("older live rows (OF-54)", () => {
    const OLD = "r01-old";
    const NEW = "r01-new";

    /** One seat: an older running row (created long before) and a newer row of the given status. */
    function olderLiveSeat(newerStatus: "exited" | "running") {
      const rig = rigRepo.createRig("test-rig");
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev"), { runtime: "claude-code", cwd: tmpDir });
      const older = sessionRegistry.registerSession(node.id, mintSessionName(OLD));
      forceSessionStatus(sessionRegistry, older.id, "running");
      const newer = sessionRegistry.registerSession(node.id, mintSessionName(NEW));
      forceSessionStatus(sessionRegistry, newer.id, newerStatus);
      db.prepare("UPDATE sessions SET created_at = '2020-01-01 00:00:00' WHERE id = ?").run(older.id);
      db.prepare("UPDATE sessions SET created_at = '2021-01-01 00:00:00' WHERE id = ?").run(newer.id);
      return { rigId: rig.id, nodeId: node.id, olderId: older.id, newerId: newer.id };
    }
    function tmuxWith(present: string[], killFails: Record<string, string> = {}) {
      const tmux = mockTmux();
      tmux.probeSession = vi.fn((name: string): Promise<SessionProbe> => Promise.resolve({ state: present.includes(name) ? "present" : "absent" }));
      tmux.killSession = vi.fn((name: string): Promise<TmuxResult> => Promise.resolve(killFails[name]
        ? { ok: false, code: "kill_failed", message: killFails[name] }
        : { ok: true }));
      return tmux;
    }
    const row = (id: string) => db.prepare("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(id);
    const runningRows = (rigId: string) => (db.prepare(
      "SELECT COUNT(*) AS c FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE n.rig_id = ? AND s.status = 'running'",
    ).get(rigId) as { c: number }).c;

    it("Q3: ends an older live row when the newest row already exited", async () => {
      const { rigId, olderId, newerId } = olderLiveSeat("exited");
      const tmux = tmuxWith([OLD]);

      const result = await buildTeardown(tmux).teardown(rigId);

      expect(spyOf(tmux, "killSession")).toHaveBeenCalledWith(OLD);
      expect(result).toMatchObject({ alreadyStopped: false, sessionsKilled: 1 });
      expect(row(olderId)).toEqual({ status: "exited", intentionally_stopped: 1 });
      expect(row(newerId)).toMatchObject({ status: "exited" });
      // The consequence: restore's rig_not_stopped gate no longer sees a running row.
      expect(runningRows(rigId)).toBe(0);
    });

    it("T6: ends the older live row when the newest running row is dead, killing only what is live", async () => {
      const { rigId, olderId, newerId } = olderLiveSeat("running");
      const tmux = tmuxWith([OLD]);

      const result = await buildTeardown(tmux).teardown(rigId);

      expect(spyOf(tmux, "killSession").mock.calls.map(c => c[0])).toEqual([OLD]);
      expect(result.sessionsKilled).toBe(1);
      expect(row(olderId)).toEqual({ status: "exited", intentionally_stopped: 1 });
      expect(row(newerId)).toEqual({ status: "exited", intentionally_stopped: 1 });
      expect(runningRows(rigId)).toBe(0);
    });

    it("never kills a tmux session another node owns: the older row is ended, the session left alone", async () => {
      const { rigId, olderId } = olderLiveSeat("exited");
      const other = rigRepo.createRig("other-rig");
      const otherNode = rigRepo.addNode(other.id, mintLogicalId("dev"));
      const otherSession = sessionRegistry.registerSession(otherNode.id, mintSessionName(OLD));
      forceSessionStatus(sessionRegistry, otherSession.id, "running");
      const tmux = tmuxWith([OLD]);

      const result = await buildTeardown(tmux).teardown(rigId);

      expect(spyOf(tmux, "killSession")).not.toHaveBeenCalled();
      expect(result.sessionsKilled).toBe(0);
      expect(row(olderId)).toEqual({ status: "exited", intentionally_stopped: 1 });
      expect(row(otherSession.id)).toMatchObject({ status: "running" });
    });

    it("OF-54 N3 oracle: two seats of one rig whose older rows share a tmux name defer to each other: down kills nothing, ends both rows, the session survives", async () => {
      // The restore-check advice for a same-rig holder is checked against this: it may promise that the rows end (restore can
      // run) but not that the shared session is stopped.
      const { rigId, nodeId, olderId } = olderLiveSeat("exited");
      seedSeatBinding(sessionRegistry, nodeId, { tmuxSession: OLD });
      const peer = rigRepo.addNode(rigId, mintLogicalId("peer"), { runtime: "claude-code", cwd: tmpDir });
      const peerOlder = sessionRegistry.registerSession(peer.id, mintSessionName(OLD));
      forceSessionStatus(sessionRegistry, peerOlder.id, "running");
      const peerNewer = sessionRegistry.registerSession(peer.id, mintSessionName("r01-peer-new"));
      forceSessionStatus(sessionRegistry, peerNewer.id, "exited");
      db.prepare("UPDATE sessions SET created_at = '2020-01-01 00:00:00' WHERE id = ?").run(peerOlder.id);
      db.prepare("UPDATE sessions SET created_at = '2021-01-01 00:00:00' WHERE id = ?").run(peerNewer.id);
      const tmux = tmuxWith([OLD]);

      const result = await buildTeardown(tmux).teardown(rigId);

      expect(spyOf(tmux, "killSession")).not.toHaveBeenCalled();
      expect(result).toMatchObject({ sessionsKilled: 0, errors: [] });
      expect(row(olderId)).toEqual({ status: "exited", intentionally_stopped: 1 });
      expect(row(peerOlder.id)).toEqual({ status: "exited", intentionally_stopped: 1 });
      expect(runningRows(rigId)).toBe(0);
    });

    it("a failed kill leaves the older row running, blocks delete, and keeps its managed guidance", async () => {
      const { rigId, olderId } = olderLiveSeat("exited");
      const guidance = path.join(tmpDir, "CLAUDE.md");
      fs.writeFileSync(guidance, "<!-- BEGIN OpenRig MANAGED BLOCK: role -->\nlive guidance\n<!-- END OpenRig MANAGED BLOCK: role -->\n");
      const tmux = tmuxWith([OLD], { [OLD]: "boom" });

      const result = await buildTeardown(tmux).teardown(rigId, { delete: true });

      expect(result.errors.some(e => e.includes(`Kill failed for session '${OLD}'`) && e.includes("boom"))).toBe(true);
      expect(result.deleteBlocked).toBe(true);
      expect(row(olderId)).toMatchObject({ status: "running" });
      expect(fs.readFileSync(guidance, "utf-8")).toContain("live guidance");
    });

    it("an older row's success does not clear the binding of a newest row whose kill failed", async () => {
      const { rigId, nodeId, olderId, newerId } = olderLiveSeat("running");
      seedSeatBinding(sessionRegistry, nodeId, { tmuxSession: NEW });
      const tmux = tmuxWith([OLD, NEW], { [NEW]: "boom" });

      await buildTeardown(tmux).teardown(rigId);

      expect(row(olderId)).toMatchObject({ status: "exited" });
      expect(row(newerId)).toMatchObject({ status: "running" });
      expect(sessionRegistry.getBindingForNode(nodeId)?.tmuxSession).toBe(NEW);
    });

    // OF-68 F6: `rig seat stop` refuses an adopted (origin=claimed) session as "not launched by OpenRig"; down used to kill an
    // older claimed row the seat had moved past. Production consequence: a person's own adopted tmux session ended by `rig down`.
    describe("an older claimed row (OF-68 F6)", () => {
      it("ends the ROW, records no stop intent, leaves the adopted tmux session running, and says so", async () => {
        const { rigId, olderId, newerId } = olderLiveSeat("exited");
        db.prepare("UPDATE sessions SET origin = 'claimed' WHERE id = ?").run(olderId);
        const tmux = tmuxWith([OLD]);

        const result = await buildTeardown(tmux).teardown(rigId);

        expect(spyOf(tmux, "killSession")).not.toHaveBeenCalled();
        expect(result).toMatchObject({ sessionsKilled: 0, errors: [] });
        expect(result.warnings?.join(" ")).toContain(`Session '${OLD}'`);
        expect(result.warnings?.join(" ")).not.toContain("rig unclaim");
        expect(result.warnings?.join(" ")).toContain("its tmux session was left running");
        expect(row(olderId)).toEqual({ status: "detached", intentionally_stopped: 0 });
        expect(row(newerId)).toMatchObject({ status: "exited" });
        // The consequence for restore: no DB-running row is left to refuse rig_not_stopped.
        expect(runningRows(rigId)).toBe(0);
      });

      it("the ended adopted row still holds its name, so another seat's older row of that name is not killed (N4)", async () => {
        const { rigId, olderId } = olderLiveSeat("exited");
        db.prepare("UPDATE sessions SET origin = 'claimed' WHERE id = ?").run(olderId);
        await buildTeardown(tmuxWith([OLD])).teardown(rigId);

        const other = rigRepo.createRig("other-rig");
        const node = rigRepo.addNode(other.id, mintLogicalId("dev"));
        const older = sessionRegistry.registerSession(node.id, mintSessionName(OLD));
        forceSessionStatus(sessionRegistry, older.id, "running");
        const newer = sessionRegistry.registerSession(node.id, mintSessionName("r01-other-new"));
        forceSessionStatus(sessionRegistry, newer.id, "exited");
        db.prepare("UPDATE sessions SET created_at = '2020-01-01 00:00:00' WHERE id = ?").run(older.id);
        db.prepare("UPDATE sessions SET created_at = '2021-01-01 00:00:00' WHERE id = ?").run(newer.id);
        const tmux = tmuxWith([OLD]);

        await buildTeardown(tmux).teardown(other.id);

        expect(spyOf(tmux, "killSession")).not.toHaveBeenCalled();
      });

      it("control: the same row launched by OpenRig is killed", async () => {
        const { rigId, olderId } = olderLiveSeat("exited");
        const tmux = tmuxWith([OLD]);

        const result = await buildTeardown(tmux).teardown(rigId);

        expect(spyOf(tmux, "killSession")).toHaveBeenCalledWith(OLD);
        expect(result.warnings).toBeUndefined();
        expect(row(olderId)).toEqual({ status: "exited", intentionally_stopped: 1 });
      });

      it("a claimed older row beside a launched newest row: the newest is still killed, only the claimed older one is spared", async () => {
        const { rigId, olderId, newerId } = olderLiveSeat("running");
        db.prepare("UPDATE sessions SET origin = 'claimed' WHERE id = ?").run(olderId);
        const tmux = tmuxWith([OLD, NEW]);

        const result = await buildTeardown(tmux).teardown(rigId);

        expect(spyOf(tmux, "killSession").mock.calls.map(c => c[0])).toEqual([NEW]);
        expect(result.sessionsKilled).toBe(1);
        expect(row(newerId)).toEqual({ status: "exited", intentionally_stopped: 1 });
        expect(row(olderId)).toEqual({ status: "detached", intentionally_stopped: 0 });
      });
    });

    // OF-68 F8: the newest and an older row share a tmux name. The older row's pass used to probe, find the name present after
    // a transient first failure, kill it a second time, and leave `errors` naming a kill that the second pass had made stale.
    describe("rows that share a tmux name (OF-68 F8)", () => {
      /** One seat whose older running row carries the NEWEST row's name. */
      function sharedNameSeat() {
        const seat = olderLiveSeat("running");
        db.prepare("UPDATE sessions SET session_name = ? WHERE id = ?").run(NEW, seat.olderId);
        return seat;
      }

      it("kills the name once and ends both rows", async () => {
        const { rigId, olderId, newerId } = sharedNameSeat();
        const tmux = tmuxWith([NEW]);

        const result = await buildTeardown(tmux).teardown(rigId);

        expect(spyOf(tmux, "killSession")).toHaveBeenCalledTimes(1);
        expect(result).toMatchObject({ sessionsKilled: 1, errors: [] });
        expect(row(newerId)).toEqual({ status: "exited", intentionally_stopped: 1 });
        expect(row(olderId)).toEqual({ status: "exited", intentionally_stopped: 1 });
      });

      it("a failed first kill is attempted once, reported once, and leaves BOTH rows running and delete blocked", async () => {
        const { rigId, olderId, newerId } = sharedNameSeat();
        const tmux = tmuxWith([NEW], { [NEW]: "transient" });

        const result = await buildTeardown(tmux).teardown(rigId, { delete: true });

        expect(spyOf(tmux, "killSession")).toHaveBeenCalledTimes(1);
        expect(result.errors.filter(e => e.includes("Kill failed"))).toHaveLength(1);
        expect(result.deleteBlocked).toBe(true);
        expect(row(newerId)).toMatchObject({ status: "running" });
        expect(row(olderId)).toMatchObject({ status: "running" });
      });

      it("an inconclusive first probe is reported once and the name is not probed or killed again", async () => {
        const { rigId, olderId } = sharedNameSeat();
        const tmux = tmuxWith([NEW]);
        tmux.probeSession = vi.fn((): Promise<SessionProbe> => Promise.resolve({ state: "transport_unavailable", cause: "socket gone" }));

        const result = await buildTeardown(tmux).teardown(rigId, { delete: true });

        expect(spyOf(tmux, "probeSession")).toHaveBeenCalledTimes(1);
        expect(spyOf(tmux, "killSession")).not.toHaveBeenCalled();
        expect(result.errors.filter(e => e.includes("Could not confirm"))).toHaveLength(1);
        expect(result.deleteBlocked).toBe(true);
        expect(row(olderId)).toMatchObject({ status: "running" });
      });
    });

    // OF-68 F9: `rig unclaim` marks a released session `detached` and clears its binding while its tmux session lives on as the
    // person's own. A seat's older row that shares that name used to be killed, ending the released session.
    describe("a released (detached claimed) session holds its name (OF-68 F9)", () => {
      function holder(status: string, origin: "claimed" | "launched", archived = false) {
        const other = rigRepo.createRig("other-rig");
        const node = rigRepo.addNode(other.id, mintLogicalId("human"));
        const held = sessionRegistry.registerSession(node.id, mintSessionName(OLD));
        db.prepare("UPDATE sessions SET status = ?, origin = ? WHERE id = ?").run(status, origin, held.id);
        if (archived) db.prepare("UPDATE rigs SET archived_at = ? WHERE id = ?").run(new Date().toISOString(), other.id);
      }

      it("is not killed: the older row is ended, the session is left alone", async () => {
        const { rigId, olderId } = olderLiveSeat("exited");
        holder("detached", "claimed");
        const tmux = tmuxWith([OLD]);

        const result = await buildTeardown(tmux).teardown(rigId);

        expect(spyOf(tmux, "killSession")).not.toHaveBeenCalled();
        expect(result).toMatchObject({ sessionsKilled: 0, errors: [] });
        expect(row(olderId)).toEqual({ status: "exited", intentionally_stopped: 1 });
      });

      it.each([
        ["a detached session OpenRig launched is only a lost session", "detached", "launched", false],
        ["an exited claimed row owns nothing", "exited", "claimed", false],
        ["a released session in an ARCHIVED rig does not hold it (the #174 rule is unchanged)", "detached", "claimed", true],
      ] as const)("control: %s, so the older row's session is killed", async (_name, status, origin, archived) => {
        const { rigId } = olderLiveSeat("exited");
        holder(status, origin, archived);
        const tmux = tmuxWith([OLD]);

        const result = await buildTeardown(tmux).teardown(rigId);

        expect(spyOf(tmux, "killSession")).toHaveBeenCalledWith(OLD);
        expect(result.sessionsKilled).toBe(1);
      });
    });

    // OF-116 F7 (Jim, 2026-10-27): rig down ends a seat's older duplicate live sessions BEFORE the auto-pre-down snapshot.
    // Production consequence: the snapshot recorded BOTH running rows of such a seat, so `rig up --existing` after `rig down`
    // failed the seat as "Active-occupant ambiguity: 2 candidate session rows". The rows below read the DB and the tmux calls AT
    // THE MOMENT the snapshot is taken (a snapshot taken after the kills would pass for the wrong reason).
    describe("a seat's older duplicate live rows end before the auto-pre-down snapshot (OF-116 F7)", () => {
      interface AtCapture { rows: { name: string; status: string }[]; killed: string[] }
      function teardownTakingNote(tmux: TmuxAdapter, rigId: string) {
        const seen: AtCapture[] = [];
        const capture = stubOf<SnapshotCapture>({
          captureSnapshot: vi.fn(() => {
            seen.push({
              rows: (db.prepare("SELECT s.session_name AS name, s.status FROM sessions s JOIN nodes n ON n.id = s.node_id WHERE n.rig_id = ? ORDER BY s.created_at, s.id").all(rigId) as AtCapture["rows"]),
              killed: (tmux.killSession as ReturnType<typeof vi.fn>).mock.calls.map(c => c[0] as string),
            });
            return stubOf<ReturnType<SnapshotCapture["captureSnapshot"]>>({ id: "snap-1", rigId: mintRigId(rigId), kind: "auto-pre-down", status: "complete", createdAt: timeTextOf(new Date().toISOString()) });
          }),
          captureStore: new SqliteSnapshotCaptureStore(db),
        });
        return { seen, td: new RigTeardownOrchestrator({ platform: process.platform, sessionRecords: new SqliteSessionRecords(db), storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles, rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo), tmuxAdapter: tmux, snapshotCapture: capture, eventBus }) };
      }

      it("the older live row is killed and ended first: the snapshot sees ONE running row, the seat's newer one", async () => {
        const { rigId } = olderLiveSeat("running");
        const tmux = tmuxWith([OLD, NEW]);
        const { td, seen } = teardownTakingNote(tmux, rigId);

        const result = await td.teardown(rigId);

        expect(seen).toHaveLength(1);
        expect(must(seen[0]).rows).toEqual([{ name: OLD, status: "exited" }, { name: NEW, status: "running" }]);
        expect(must(seen[0]).killed, "the older session was killed before the snapshot, the newer one only after").toEqual([OLD]);
        expect(spyOf(tmux, "killSession").mock.calls.map(c => c[0])).toEqual([OLD, NEW]);
        expect(result).toMatchObject({ sessionsKilled: 2, errors: [] });
        expect(runningRows(rigId)).toBe(0);
      });

      it("control: an older row that is the seat's ONLY live row is still running when the snapshot is taken (it is the occupant)", async () => {
        const { rigId } = olderLiveSeat("exited");
        const tmux = tmuxWith([OLD]);
        const { td, seen } = teardownTakingNote(tmux, rigId);

        await td.teardown(rigId);

        expect(must(seen[0]).rows).toEqual([{ name: OLD, status: "running" }, { name: NEW, status: "exited" }]);
        expect(must(seen[0]).killed).toEqual([]);
      });

      it("an older ADOPTED duplicate is detached before the snapshot and its tmux session is left running", async () => {
        const { rigId, olderId } = olderLiveSeat("running");
        db.prepare("UPDATE sessions SET origin = 'claimed' WHERE id = ?").run(olderId);
        const tmux = tmuxWith([OLD, NEW]);
        const { td, seen } = teardownTakingNote(tmux, rigId);

        const result = await td.teardown(rigId);

        expect(must(seen[0]).rows).toEqual([{ name: OLD, status: "detached" }, { name: NEW, status: "running" }]);
        expect(must(seen[0]).killed).toEqual([]);
        expect(spyOf(tmux, "killSession").mock.calls.map(c => c[0])).toEqual([NEW]);
        expect(result.warnings?.join(" ")).toContain(`Session '${OLD}'`);
      });

      it("a duplicate that carries the kept row's tmux name ends as a ROW before the snapshot; the session is killed once, after it", async () => {
        const { rigId, olderId, newerId } = olderLiveSeat("running");
        db.prepare("UPDATE sessions SET session_name = ? WHERE id = ?").run(NEW, olderId);
        const tmux = tmuxWith([NEW]);
        const { td, seen } = teardownTakingNote(tmux, rigId);

        const result = await td.teardown(rigId);

        expect(must(seen[0]).rows).toEqual([{ name: NEW, status: "exited" }, { name: NEW, status: "running" }]);
        expect(must(seen[0]).killed, "no tmux session was killed before the snapshot: it is the kept row's").toEqual([]);
        expect(spyOf(tmux, "killSession")).toHaveBeenCalledTimes(1);
        expect(result).toMatchObject({ sessionsKilled: 1, errors: [] });
        expect(row(olderId)).toEqual({ status: "exited", intentionally_stopped: 1 });
        expect(row(newerId)).toEqual({ status: "exited", intentionally_stopped: 1 });
      });

      it("a duplicate whose kill fails stays running, is reported once, and blocks delete", async () => {
        const { rigId, olderId, newerId } = olderLiveSeat("running");
        const tmux = tmuxWith([OLD, NEW], { [OLD]: "stuck" });
        const { td, seen } = teardownTakingNote(tmux, rigId);

        const result = await td.teardown(rigId, { delete: true });

        expect(must(seen[0]).rows).toEqual([{ name: OLD, status: "running" }, { name: NEW, status: "running" }]);
        expect(result.errors.filter(e => e.includes(`Kill failed for session '${OLD}'`))).toHaveLength(1);
        expect(result.deleteBlocked).toBe(true);
        expect((tmux.killSession as ReturnType<typeof vi.fn>).mock.calls.filter(c => c[0] === OLD)).toHaveLength(1);
        expect(row(olderId)).toMatchObject({ status: "running" });
        expect(row(newerId)).toEqual({ status: "exited", intentionally_stopped: 1 });
      });
    });

    // OF-116 N3: an older LAUNCHED row that shares its name with a live ADOPTED row of the same seat is not a second session.
    // Production consequence: `rig down` killed the person's adopted tmux session through the launched row's name.
    describe("an older launched row that shares an adopted row's name leaves that session running (OF-116 N3)", () => {
      /** One seat, newest row exited, two older live rows named X: the first created is `first`, the other `second`. */
      function pairSeat(first: "launched" | "claimed") {
        const rig = rigRepo.createRig("test-rig");
        const node = rigRepo.addNode(rig.id, mintLogicalId("dev"), { runtime: "claude-code", cwd: tmpDir });
        const make = (origin: string, created: string, status: string, name: string) => {
          const s = sessionRegistry.registerSession(node.id, mintSessionName(name));
          db.prepare("UPDATE sessions SET status = ?, origin = ?, created_at = ? WHERE id = ?").run(status, origin, created, s.id);
          return s.id;
        };
        const a = make(first, "2019-01-01 00:00:00", "running", "r01-shared");
        const b = make(first === "launched" ? "claimed" : "launched", "2020-01-01 00:00:00", "running", "r01-shared");
        make("launched", "2021-01-01 00:00:00", "exited", NEW);
        return { rigId: rig.id, a, b };
      }

      it.each(["launched", "claimed"] as const)("the %s row is the earlier one: nothing is killed, both rows end", async (first) => {
        const { rigId, a, b } = pairSeat(first);
        const tmux = tmuxWith(["r01-shared"]);

        const result = await buildTeardown(tmux).teardown(rigId);

        expect(spyOf(tmux, "killSession")).not.toHaveBeenCalled();
        expect(result).toMatchObject({ sessionsKilled: 0, errors: [] });
        expect(runningRows(rigId)).toBe(0);
        const claimedRow = first === "claimed" ? a : b;
        expect(row(claimedRow)).toEqual({ status: "detached", intentionally_stopped: 0 });
        expect(result.warnings?.join(" ")).toContain("r01-shared");
      });
    });

      // OF-116 V8 (review-u07 R4): an ARCHIVED rig's pre-down resume-metadata refresh skips a session some other seat holds, so a
      // namesake cannot stand in for the archived row's own token. A released session holds the name too (it is the person's).
      it.each([
        ["a released (detached claimed) session holds the name: the archived row is not a refresh target", "detached", "claimed", []],
        ["control: a detached session OpenRig launched holds nothing: the archived row is a refresh target", "detached", "launched", [NEW]],
      ] as const)("an archived rig's refresh: %s", async (_name, status, origin, refreshed) => {
        const { rigId } = olderLiveSeat("running");
        db.prepare("UPDATE rigs SET archived_at = ? WHERE id = ?").run(new Date().toISOString(), rigId);
        const other = rigRepo.createRig("other-rig");
        const held = sessionRegistry.registerSession(rigRepo.addNode(other.id, mintLogicalId("human")).id, mintSessionName(NEW));
        db.prepare("UPDATE sessions SET status = ?, origin = ? WHERE id = ?").run(status, origin, held.id);
        const refresh = vi.fn<ResumeMetadataRefresher["refresh"]>(() => Promise.resolve());
        const td = new RigTeardownOrchestrator({ platform: process.platform, sessionRecords: new SqliteSessionRecords(db),
          storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles, rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo), tmuxAdapter: tmuxWith([OLD, NEW]), snapshotCapture: mockSnapshotCapture(db), eventBus,
          resumeMetadataRefresher: stubOf<ResumeMetadataRefresher>({ refresh }),
        });

        await td.teardown(rigId);

        const targets = must(refresh.mock.calls[0])[0];
        expect(targets.map(s => s.sessionName)).toEqual(refreshed);
      });

    it("does not treat the older row as a pre-down snapshot refresh target", async () => {
      const { rigId } = olderLiveSeat("running");
      const refresh = vi.fn<ResumeMetadataRefresher["refresh"]>(() => Promise.resolve());
      const td = new RigTeardownOrchestrator({ platform: process.platform, sessionRecords: new SqliteSessionRecords(db),
        storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles, rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo), tmuxAdapter: tmuxWith([OLD]), snapshotCapture: mockSnapshotCapture(db), eventBus,
        resumeMetadataRefresher: stubOf<ResumeMetadataRefresher>({ refresh }),
      });
      await td.teardown(rigId);
      const refreshed = must(refresh.mock.calls[0])[0];
      expect(refreshed.map(s => s.sessionName)).toEqual([NEW]);
    });
  });
});
