// workspaces-pocg.10.9 (Unit 3, F019-C2): pins that NodeLauncher guards on SEAT-INV-1 (Seat live occupant
// and binding) and writes bindings through SeatWriter (SEAT-INV-2), and that RestoreOrchestrator routes
// clearStaleState (supersede variant 4), exact-replace rollback, stale detach, and startup attention writes
// through planFreshLaunch and SeatWriter (SEAT-INV-2, SEAT-INV-3, SEAT-INV-4, SEAT-INV-5).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { composeRigRepository, type ComposedRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { composeRestoreOrchestrator } from "../src/adapters/sqlite-restore-composition.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { EventBus } from "../src/domain/event-bus.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import type { RigRepository } from "../src/domain/rig-repository.js";
import { planFreshLaunch, seatId, seatViolations, type SeatBindingExact, type SeatId } from "../src/domain/seat/seat.js";
import type { ClaudeSeatResume, CodexSeatResume } from "../src/domain/seat-resume-ports.js";
import { deriveSessionName, sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const DAEMON_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");

class RecordingSeatWriter extends SqliteSeatWriter {
  readonly boundSeats: SeatId[] = [];
  readonly supersededSeats: { id: SeatId; clearBinding?: boolean | undefined }[] = [];
  readonly replacedBindings: { id: SeatId; binding: SeatBindingExact | null; rollbackOfSessionId?: string }[] = [];
  /** workspaces-bfhvm: the next replaceBinding throws, as a daemon dying or a store fault would. */
  throwOnNextReplaceBinding = false;
  /** workspaces-bfhvm: restoreSessionRow refuses, as the root does for a row it will not put back. */
  refuseRestoreSessionRow: string | null = null;
  /** workspaces-bfhvm: the next replaceBinding is refused, as SEAT-INV-2 refuses an inconsistent prior binding. */
  refuseNextReplaceBinding: string | null = null;

  override restoreSessionRow(...args: Parameters<SqliteSeatWriter["restoreSessionRow"]>): ReturnType<SqliteSeatWriter["restoreSessionRow"]> {
    if (this.refuseRestoreSessionRow !== null) return { kind: "refused", reason: this.refuseRestoreSessionRow };
    return super.restoreSessionRow(...args);
  }
  readonly supersededCurrentSeats: SeatId[] = [];
  readonly detachedSeats: SeatId[] = [];
  refuseNextBind: string | null = null;

  override bindTo(
    id: SeatId,
    binding: Parameters<SqliteSeatWriter["bindTo"]>[1],
  ): ReturnType<SqliteSeatWriter["bindTo"]> {
    this.boundSeats.push(id);
    if (this.refuseNextBind !== null) {
      const reason = this.refuseNextBind;
      this.refuseNextBind = null;
      return { kind: "refused", reason };
    }
    return super.bindTo(id, binding);
  }

  override supersedeForFreshLaunch(
    id: SeatId,
    opts?: Parameters<SqliteSeatWriter["supersedeForFreshLaunch"]>[1],
  ): ReturnType<SqliteSeatWriter["supersedeForFreshLaunch"]> {
    this.supersededSeats.push({ id, clearBinding: opts?.clearBinding });
    return super.supersedeForFreshLaunch(id, opts);
  }

  override replaceBinding(...args: Parameters<SqliteSeatWriter["replaceBinding"]>): ReturnType<SqliteSeatWriter["replaceBinding"]> {
    const rollbackOfSessionId = args[2]?.rollbackOfSessionId;
    this.replacedBindings.push({ id: args[0], binding: args[1], ...(rollbackOfSessionId !== undefined ? { rollbackOfSessionId } : {}) });
    if (this.refuseNextReplaceBinding !== null) {
      const reason = this.refuseNextReplaceBinding;
      this.refuseNextReplaceBinding = null;
      return { kind: "refused", reason };
    }
    if (this.throwOnNextReplaceBinding) {
      this.throwOnNextReplaceBinding = false;
      throw new Error("injected replaceBinding fault");
    }
    return super.replaceBinding(...args);
  }

  override supersedeCurrent(id: SeatId): ReturnType<SqliteSeatWriter["supersedeCurrent"]> {
    this.supersededCurrentSeats.push(id);
    return super.supersedeCurrent(id);
  }

  override recordDetached(
    id: SeatId,
    opts?: Parameters<SqliteSeatWriter["recordDetached"]>[1],
  ): ReturnType<SqliteSeatWriter["recordDetached"]> {
    this.detachedSeats.push(id);
    return super.recordDetached(id, opts);
  }
}

function scanBannedSessionRecordCalls(fileName: string, source: string, banned: ReadonlySet<string>): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const hits: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const receiver = node.expression.expression.getText(sf);
      if (banned.has(method) && receiver.endsWith("sessionRecords")) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        hits.push(`${fileName}:${String(line)} ${receiver}.${method}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

describe("NodeLauncher guards on SEAT-INV-1 and writes bindings through SeatWriter; RestoreOrchestrator clearStaleState and rollback route through planFreshLaunch and SeatWriter", () => {
  let db: Database.Database;
  let composedRigRepo: ComposedRigRepository;
  let rigRepo: RigRepository;
  let sessionRecords: SqliteSessionRecords;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let reader: SqliteSeatReader;
  let seatWriter: RecordingSeatWriter;

  beforeEach(() => {
    db = createFullTestDb();
    composedRigRepo = composeRigRepository(db);
    rigRepo = composedRigRepo.repository;
    sessionRecords = new SqliteSessionRecords(db);
    sessionRegistry = new SessionRegistry(sessionRecords);
    eventBus = new EventBus(new SqliteRigEventLog(db));
    reader = new SqliteSeatReader(db);
    seatWriter = new RecordingSeatWriter(db, sessionRegistry);
  });

  afterEach(() => {
    db.close();
  });

  function makeSnapshotCapture(snapshotRepo: SqliteSnapshotRepository, checkpointStore: SqliteCheckpointStore) {
    return new SqliteSnapshotCapture({
      db,
      composedRigRepo,
      sessionRegistry,
      sessionRecords,
      eventBus,
      snapshotRepo,
      checkpointStore,
      continuityStates: new SqliteContinuityStates(db),
      podRepo: new SqlitePodRepository(db),
    });
  }

  function makeTmux(opts?: { hostKind?: "tmux" | "hc"; present?: ReadonlySet<string>; killed?: string[] }) {
    const created: string[] = [];
    const killed = opts?.killed ?? [];
    const present = opts?.present ?? new Set<string>();
    const adapter = stubOf<TmuxAdapter>({
      ...(opts?.hostKind ? { hostKind: opts.hostKind } : {}),
      hasSession: (name: string) => Promise.resolve(present.has(name)),
      probeSession: (name: string) => Promise.resolve(present.has(name) ? { state: "present" as const } : { state: "absent" as const }),
      createSession: (name: string) => {
        created.push(name);
        return Promise.resolve({ ok: true as const });
      },
      killSession: (name: string) => {
        killed.push(name);
        return Promise.resolve({ ok: true as const });
      },
      listPanes: () => Promise.resolve([
        { id: opts?.hostKind === "hc" ? "t9" : "%9", index: 0, cwd: "/tmp", width: 80, height: 24, active: true },
      ]),
      getPaneCommand: () => Promise.resolve("claude"),
    });
    return { adapter, created, killed };
  }

  it("SEAT-INV-1: NodeLauncher refuses to launch when a seat already has a live session even with no binding row, and allows launch once closed", async () => {
    const rig = rigRepo.createRig("inv1-rig");
    const logical = mintLogicalId("worker");
    const node = rigRepo.addNode(rig.id, logical, { runtime: "claude-code", cwd: "/tmp" });

    // Seed a LIVE (running) session row with NO binding row at all.
    const live = sessionRegistry.registerSession(node.id, mintSessionName("worker@inv1-rig"));
    forceSessionStatus(sessionRegistry, live.id, "running");
    expect(sessionRegistry.getBindingForNode(node.id)).toBeNull();

    const tmux = makeTmux();
    const launcher = composeNodeLauncher(composedRigRepo, {
      db,
      sessionRegistry,
      sessionRecords,
      seatWriter,
      launchGenerations: testLaunchGenerations(db),
      eventBus,
      tmuxAdapter: tmux.adapter,
      host: fixedHostEnvironment(),
      credentialFiles: TMP_CREDENTIAL_FILES,
    });

    const refused = await launcher.launchNode(rig.id, logical);
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.code).toBe("already_bound");
    }
    expect(tmux.created).toEqual([]);
    expect(seatViolations(must(reader.seat(seatId(rig.id, logical))))).toEqual([]);

    // Once the occupant is closed (exited), launchNode succeeds and binds via SeatWriter.
    forceSessionStatus(sessionRegistry, live.id, "exited");
    const launched = await launcher.launchNode(rig.id, logical);
    expect(launched.ok).toBe(true);
    expect(seatWriter.boundSeats).toEqual([seatId(rig.id, logical)]);
    expect(seatViolations(must(reader.seat(seatId(rig.id, logical))))).toEqual([]);
  });

  it("SEAT-INV-2: NodeLauncher writes tmux and hc bindings through SeatWriter and rolls back atomically when bindTo refuses", async () => {
    const rig = rigRepo.createRig("inv2-rig");
    const tmuxLogical = mintLogicalId("dev.tmux");
    const hcLogical = mintLogicalId("dev.hc");
    const failLogical = mintLogicalId("dev.fail");
    rigRepo.addNode(rig.id, tmuxLogical, { runtime: "claude-code", cwd: "/tmp" });
    rigRepo.addNode(rig.id, hcLogical, { runtime: "claude-code", cwd: "/tmp" });
    const failNode = rigRepo.addNode(rig.id, failLogical, { runtime: "claude-code", cwd: "/tmp" });

    const tmux = makeTmux({ hostKind: "tmux" });
    const tmuxLauncher = composeNodeLauncher(composedRigRepo, {
      db,
      sessionRegistry,
      sessionRecords,
      seatWriter,
      launchGenerations: testLaunchGenerations(db),
      eventBus,
      tmuxAdapter: tmux.adapter,
      host: fixedHostEnvironment({ hostKind: "tmux" }),
      credentialFiles: TMP_CREDENTIAL_FILES,
    });
    const tmuxRes = await tmuxLauncher.launchNode(rig.id, tmuxLogical);
    expect(tmuxRes.ok).toBe(true);
    expect(reader.seat(seatId(rig.id, tmuxLogical))?.binding).toMatchObject({
      attachmentKind: "tmux",
      tmuxPane: "%9",
      terminalAddress: null,
    });

    const hc = makeTmux({ hostKind: "hc" });
    const hcLauncher = composeNodeLauncher(composedRigRepo, {
      db,
      sessionRegistry,
      sessionRecords,
      seatWriter,
      launchGenerations: testLaunchGenerations(db),
      eventBus,
      tmuxAdapter: hc.adapter,
      host: fixedHostEnvironment({ hostKind: "hc" }),
      credentialFiles: TMP_CREDENTIAL_FILES,
    });
    const hcRes = await hcLauncher.launchNode(rig.id, hcLogical);
    expect(hcRes.ok).toBe(true);
    expect(reader.seat(seatId(rig.id, hcLogical))?.binding).toMatchObject({
      attachmentKind: "hc",
      tmuxPane: null,
      terminalAddress: "t9",
    });

    // Refusal from SeatWriter.bindTo aborts the transaction, kills the terminal session, and leaves zero rows.
    seatWriter.refuseNextBind = "injected SEAT-INV-2 refusal";
    const failRes = await tmuxLauncher.launchNode(rig.id, failLogical);
    expect(failRes.ok).toBe(false);
    if (!failRes.ok) {
      expect(failRes.code).toBe("db_error");
      expect(failRes.message).toContain("injected SEAT-INV-2 refusal");
    }
    expect(tmux.killed).toContain(deriveSessionName("inv2-rig", failLogical));
    expect(sessionRecords.sessionsOfRig(rig.id).filter((s) => s.nodeId === failNode.id)).toEqual([]);
    expect(sessionRecords.bindingOf(failNode.id)).toBeNull();
  });

  it("SEAT-INV-3 & SEAT-INV-4: RestoreOrchestrator detaches stale rows via SeatWriter.recordDetached and clearStaleState supersedes via planFreshLaunch + SeatWriter.supersedeForFreshLaunch", async () => {
    const rig = rigRepo.createRig("inv3-rig");
    const logical = mintLogicalId("seat-a");
    const node = rigRepo.addNode(rig.id, logical, { runtime: "claude-code", cwd: "/tmp" });

    // Seed: closed exited row (must stay exited), parked detached row, and stale running row + prior binding.
    const exitedRow = sessionRegistry.registerSession(node.id, mintSessionName("seat-a@inv3-rig"));
    forceSessionStatus(sessionRegistry, exitedRow.id, "exited");
    const detachedRow = sessionRegistry.registerSession(node.id, mintSessionName("seat-a@inv3-rig"));
    forceSessionStatus(sessionRegistry, detachedRow.id, "detached");
    const runningRow = sessionRegistry.registerSession(node.id, mintSessionName("seat-a@inv3-rig"));
    forceSessionStatus(sessionRegistry, runningRow.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: mintSessionName("seat-a@inv3-rig"), tmuxPane: "%4" });

    const beforeSeat = must(reader.seat(seatId(rig.id, logical)));
    const plannedSupersede = planFreshLaunch(beforeSeat).supersede;
    expect(plannedSupersede).toEqual([detachedRow.id, runningRow.id]);

    const snapshotRepo = new SqliteSnapshotRepository(db);
    const checkpointStore = new SqliteCheckpointStore(db);
    const snapshotCapture = makeSnapshotCapture(snapshotRepo, checkpointStore);
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");

    const tmux = makeTmux();
    const nodeLauncher = composeNodeLauncher(composedRigRepo, {
      db,
      sessionRegistry,
      sessionRecords,
      seatWriter,
      launchGenerations: testLaunchGenerations(db),
      eventBus,
      tmuxAdapter: tmux.adapter,
      host: fixedHostEnvironment(),
      credentialFiles: TMP_CREDENTIAL_FILES,
    });
    const composed = composeRestoreOrchestrator(withSeatEffortReads({
      db,
      composedRigRepo,
      nodeLauncher,
      seatHistory: testSeatHistory(db),
      seatInventoryFacts: testSeatInventoryFacts(db),
      launchObservations: new SqliteAppliedLaunchObservations(db),
      nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
      ...testSeatStartupPorts(db),
      seatWriter,
      outboxPorts: testOutboxPorts(db),
      host: fixedHostEnvironment(),
      sessionRecords,
      eventBus,
      snapshotRepo,
      snapshotCapture,
      checkpointStore,
      tmuxAdapter: tmux.adapter,
      claudeResume: stubOf<ClaudeSeatResume>({ canResume: () => false }),
      codexResume: stubOf<CodexSeatResume>({ canResume: () => false }),
    }));

    const res = await composed.orchestrator.restore(snap.id, { freshLogicalIds: [logical] });
    expect(res.ok).toBe(true);
    expect(seatWriter.detachedSeats).toContainEqual(seatId(rig.id, logical));
    expect(seatWriter.supersededSeats).toContainEqual({ id: seatId(rig.id, logical), clearBinding: true });

    const after = must(reader.seat(seatId(rig.id, logical)));
    const statusOf = (id: string) => after.sessions.find((s) => s.sessionId === id)?.status;
    expect(statusOf(exitedRow.id)).toBe("exited");
    expect(statusOf(detachedRow.id)).toBe("superseded");
    expect(statusOf(runningRow.id)).toBe("superseded");
    expect(seatViolations(after)).toEqual([]);
  });

  it("SEAT-INV-2: RestoreOrchestrator exact-replace rollback routes through SeatWriter.replaceBinding (preserving prior binding on launch failure)", async () => {
    const rig = rigRepo.createRig("inv2-rb-rig");
    const logical = mintLogicalId("seat-a");
    const node = rigRepo.addNode(rig.id, logical, { runtime: "claude-code", cwd: "/tmp" });

    const priorSession = sessionRegistry.registerSession(node.id, mintSessionName("seat-a@inv2-rb-rig"));
    forceSessionStatus(sessionRegistry, priorSession.id, "idle");
    seedSeatBinding(sessionRegistry, node.id, {
      tmuxSession: mintSessionName("seat-a@inv2-rb-rig"),
      tmuxPane: "%7",
      externalSessionName: mintSessionName("surface-prior-a"),
    });

    const snapshotRepo = new SqliteSnapshotRepository(db);
    const checkpointStore = new SqliteCheckpointStore(db);
    const snapshotCapture = makeSnapshotCapture(snapshotRepo, checkpointStore);
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");

    const tmux = makeTmux();
    const nodeLauncher = composeNodeLauncher(composedRigRepo, {
      db,
      sessionRegistry,
      sessionRecords,
      seatWriter,
      launchGenerations: testLaunchGenerations(db),
      eventBus,
      tmuxAdapter: tmux.adapter,
      host: fixedHostEnvironment(),
      credentialFiles: TMP_CREDENTIAL_FILES,
    });
    vi.spyOn(nodeLauncher, "launchNode").mockResolvedValue({
      ok: false,
      code: "duplicate_session",
      message: "injected launch failure",
    });

    const composed = composeRestoreOrchestrator(withSeatEffortReads({
      db,
      composedRigRepo,
      nodeLauncher,
      seatHistory: testSeatHistory(db),
      seatInventoryFacts: testSeatInventoryFacts(db),
      launchObservations: new SqliteAppliedLaunchObservations(db),
      nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
      ...testSeatStartupPorts(db),
      seatWriter,
      outboxPorts: testOutboxPorts(db),
      host: fixedHostEnvironment(),
      sessionRecords,
      eventBus,
      snapshotRepo,
      snapshotCapture,
      checkpointStore,
      tmuxAdapter: tmux.adapter,
      claudeResume: stubOf<ClaudeSeatResume>({ canResume: () => false }),
      codexResume: stubOf<CodexSeatResume>({ canResume: () => false }),
    }));

    const res = await composed.orchestrator.restore(snap.id, { freshLogicalIds: [logical] });
    expect(res.ok).toBe(true);
    expect(seatWriter.replacedBindings).toHaveLength(1);
    expect(seatWriter.replacedBindings[0]).toEqual({
      id: seatId(rig.id, logical),
      binding: {
        attachmentKind: "tmux",
        tmuxSession: "seat-a@inv2-rb-rig",
        tmuxWindow: null,
        tmuxPane: "%7",
        terminalAddress: null,
        externalSessionName: "surface-prior-a",
      },
    });

    const after = must(reader.seat(seatId(rig.id, logical)));
    expect(after.sessions.find((s) => s.sessionId === priorSession.id)?.status).toBe("idle");
    expect(after.binding?.externalSessionName).toBe("surface-prior-a");
    expect(after.binding?.tmuxPane).toBe("%7");
    expect(seatViolations(after)).toEqual([]);
  });

  it("SEAT-INV-2 & SEAT-INV-3: rollbackToZeroSession supersedes the launched occupant via SeatWriter.supersedeCurrent and restores a regrown seat's prior binding via replaceBinding(rollbackOfSessionId)", async () => {
    const rig = rigRepo.createRig("inv2-regrown-rig");
    const logical = mintLogicalId("seat-r");
    const node = rigRepo.addNode(rig.id, logical, { runtime: "claude-code", cwd: "/tmp" });
    const derived = deriveSessionName("inv2-regrown-rig", logical);

    // Seed a resumable snapshot with a Claude token first, then simulate a regrown seat
    // (0 prior session rows, prior binding carrying the derived session name).
    const snapSession = sessionRegistry.registerSession(node.id, derived);
    forceSessionStatus(sessionRegistry, snapSession.id, "running");
    updateResumeToken(sessionRegistry, snapSession.id, "claude_id", "tok-rollback-1", "hook");

    const snapshotRepo = new SqliteSnapshotRepository(db);
    const checkpointStore = new SqliteCheckpointStore(db);
    const snapshotCapture = makeSnapshotCapture(snapshotRepo, checkpointStore);
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");

    // Simulate regrown seat state: wipe session rows, leave a prior binding.
    db.prepare("DELETE FROM sessions WHERE node_id = ?").run(node.id);
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: derived, tmuxPane: "%5" });

    const tmux = makeTmux();
    const nodeLauncher = composeNodeLauncher(composedRigRepo, {
      db,
      sessionRegistry,
      sessionRecords,
      seatWriter,
      launchGenerations: testLaunchGenerations(db),
      eventBus,
      tmuxAdapter: tmux.adapter,
      host: fixedHostEnvironment(),
      credentialFiles: TMP_CREDENTIAL_FILES,
    });
    const composed = composeRestoreOrchestrator(withSeatEffortReads({
      db,
      composedRigRepo,
      nodeLauncher,
      seatHistory: testSeatHistory(db),
      seatInventoryFacts: testSeatInventoryFacts(db),
      launchObservations: new SqliteAppliedLaunchObservations(db),
      nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
      ...testSeatStartupPorts(db),
      seatWriter,
      outboxPorts: testOutboxPorts(db),
      host: fixedHostEnvironment(),
      sessionRecords,
      eventBus,
      snapshotRepo,
      snapshotCapture,
      checkpointStore,
      tmuxAdapter: tmux.adapter,
      claudeResume: stubOf<ClaudeSeatResume>({
        canResume: () => true,
        resume: () => Promise.resolve({ ok: false, code: "resume_failed", message: "conversation not found" }),
      }),
      codexResume: stubOf<CodexSeatResume>({ canResume: () => false }),
    }));

    // Launch succeeds, then resume concludes failed -> rollbackToZeroSession.
    const res = await composed.orchestrator.restore(snap.id);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.result.nodes[0]?.status).toBe("awaiting-decision");

    const seat = must(reader.seat(seatId(rig.id, logical)));
    expect(seat.sessions).toHaveLength(1);
    const launchedId = must(seat.sessions[0]).sessionId;
    expect(must(seat.sessions[0]).status).toBe("superseded");
    expect(seatWriter.supersededCurrentSeats).toContainEqual(seatId(rig.id, logical));
    expect(seatWriter.replacedBindings).toContainEqual({
      id: seatId(rig.id, logical),
      rollbackOfSessionId: launchedId,
      binding: {
        attachmentKind: "tmux",
        tmuxSession: derived,
        tmuxWindow: null,
        tmuxPane: "%5",
        terminalAddress: null,
        externalSessionName: null,
      },
    });
    expect(seat.binding?.tmuxPane).toBe("%5");
    expect(seat.binding?.tmuxSession).toBe(derived);
  });

  it("workspaces-bfhvm: a fault restoring the binding after the supersede leaves the seat sound, never bound to a superseded session (one atomic rollback)", async () => {
    const rig = rigRepo.createRig("inv2-regrown-rig");
    const logical = mintLogicalId("seat-r");
    const node = rigRepo.addNode(rig.id, logical, { runtime: "claude-code", cwd: "/tmp" });
    const derived = deriveSessionName("inv2-regrown-rig", logical);

    // Seed a resumable snapshot with a Claude token first, then simulate a regrown seat
    // (0 prior session rows, prior binding carrying the derived session name).
    const snapSession = sessionRegistry.registerSession(node.id, derived);
    forceSessionStatus(sessionRegistry, snapSession.id, "running");
    updateResumeToken(sessionRegistry, snapSession.id, "claude_id", "tok-rollback-1", "hook");

    const snapshotRepo = new SqliteSnapshotRepository(db);
    const checkpointStore = new SqliteCheckpointStore(db);
    const snapshotCapture = makeSnapshotCapture(snapshotRepo, checkpointStore);
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");

    // Simulate regrown seat state: wipe session rows, leave a prior binding.
    db.prepare("DELETE FROM sessions WHERE node_id = ?").run(node.id);
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: derived, tmuxPane: "%5" });

    const tmux = makeTmux();
    const nodeLauncher = composeNodeLauncher(composedRigRepo, {
      db,
      sessionRegistry,
      sessionRecords,
      seatWriter,
      launchGenerations: testLaunchGenerations(db),
      eventBus,
      tmuxAdapter: tmux.adapter,
      host: fixedHostEnvironment(),
      credentialFiles: TMP_CREDENTIAL_FILES,
    });
    const composed = composeRestoreOrchestrator(withSeatEffortReads({
      db,
      composedRigRepo,
      nodeLauncher,
      seatHistory: testSeatHistory(db),
      seatInventoryFacts: testSeatInventoryFacts(db),
      launchObservations: new SqliteAppliedLaunchObservations(db),
      nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
      ...testSeatStartupPorts(db),
      seatWriter,
      outboxPorts: testOutboxPorts(db),
      host: fixedHostEnvironment(),
      sessionRecords,
      eventBus,
      snapshotRepo,
      snapshotCapture,
      checkpointStore,
      tmuxAdapter: tmux.adapter,
      claudeResume: stubOf<ClaudeSeatResume>({
        canResume: () => true,
        resume: () => Promise.resolve({ ok: false, code: "resume_failed", message: "conversation not found" }),
      }),
      codexResume: stubOf<CodexSeatResume>({ canResume: () => false }),
    }));

    // Launch succeeds, then resume concludes failed -> rollbackToZeroSession, whose binding write faults after the supersede.
    seatWriter.throwOnNextReplaceBinding = true;
    await composed.orchestrator.restore(snap.id).catch(() => undefined);
    expect(seatWriter.replacedBindings.length, "the injected fault was reached").toBeGreaterThan(0);
    const seat = must(reader.seat(seatId(rig.id, logical)));
    // SEAT-INV-2: the binding never names a closed session. Two separate writes left it on the superseded launch.
    expect(seatViolations(seat)).toEqual([]);
  });

  it("workspaces-bfhvm: a prior row the rollback cannot put back fails the rollback loudly, naming it", async () => {
    const rig = rigRepo.createRig("inv2-regrown-rig");
    const logical = mintLogicalId("seat-r");
    const node = rigRepo.addNode(rig.id, logical, { runtime: "claude-code", cwd: "/tmp" });
    const derived = deriveSessionName("inv2-regrown-rig", logical);

    // Seed a resumable snapshot with a Claude token first, then simulate a regrown seat
    // (0 prior session rows, prior binding carrying the derived session name).
    const snapSession = sessionRegistry.registerSession(node.id, derived);
    forceSessionStatus(sessionRegistry, snapSession.id, "running");
    updateResumeToken(sessionRegistry, snapSession.id, "claude_id", "tok-rollback-1", "hook");

    const snapshotRepo = new SqliteSnapshotRepository(db);
    const checkpointStore = new SqliteCheckpointStore(db);
    const snapshotCapture = makeSnapshotCapture(snapshotRepo, checkpointStore);
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");

    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: derived, tmuxPane: "%5" });

    const tmux = makeTmux();
    const nodeLauncher = composeNodeLauncher(composedRigRepo, {
      db,
      sessionRegistry,
      sessionRecords,
      seatWriter,
      launchGenerations: testLaunchGenerations(db),
      eventBus,
      tmuxAdapter: tmux.adapter,
      host: fixedHostEnvironment(),
      credentialFiles: TMP_CREDENTIAL_FILES,
    });
    const composed = composeRestoreOrchestrator(withSeatEffortReads({
      db,
      composedRigRepo,
      nodeLauncher,
      seatHistory: testSeatHistory(db),
      seatInventoryFacts: testSeatInventoryFacts(db),
      launchObservations: new SqliteAppliedLaunchObservations(db),
      nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
      ...testSeatStartupPorts(db),
      seatWriter,
      outboxPorts: testOutboxPorts(db),
      host: fixedHostEnvironment(),
      sessionRecords,
      eventBus,
      snapshotRepo,
      snapshotCapture,
      checkpointStore,
      tmuxAdapter: tmux.adapter,
      claudeResume: stubOf<ClaudeSeatResume>({
        canResume: () => true,
        resume: () => Promise.resolve({ ok: false, code: "resume_failed", message: "conversation not found" }),
      }),
      codexResume: stubOf<CodexSeatResume>({ canResume: () => false }),
    }));

    // Launch succeeds, then resume concludes failed -> rollbackToZeroSession, whose binding write faults after the supersede.
    seatWriter.refuseRestoreSessionRow = "injected restore refusal";
    const outcome = await composed.orchestrator.restore(snap.id);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const node0 = must(outcome.result.nodes[0]);
    expect(node0.status).toBe("failed");
    expect(node0.error).toContain("could not restore prior session status (session ");
    expect(node0.error).toContain("injected restore refusal");
    // The rest of the rollback still landed in its one write: the seat is sound.
    expect(seatViolations(must(reader.seat(seatId(rig.id, logical))))).toEqual([]);
  });

  it("workspaces-bfhvm: a prior binding SEAT-INV-2 refuses is cleared in the same write and fails the rollback loudly, as before", async () => {
    const rig = rigRepo.createRig("inv2-regrown-rig");
    const logical = mintLogicalId("seat-r");
    const node = rigRepo.addNode(rig.id, logical, { runtime: "claude-code", cwd: "/tmp" });
    const derived = deriveSessionName("inv2-regrown-rig", logical);

    // Seed a resumable snapshot with a Claude token first, then simulate a regrown seat
    // (0 prior session rows, prior binding carrying the derived session name).
    const snapSession = sessionRegistry.registerSession(node.id, derived);
    forceSessionStatus(sessionRegistry, snapSession.id, "running");
    updateResumeToken(sessionRegistry, snapSession.id, "claude_id", "tok-rollback-1", "hook");

    const snapshotRepo = new SqliteSnapshotRepository(db);
    const checkpointStore = new SqliteCheckpointStore(db);
    const snapshotCapture = makeSnapshotCapture(snapshotRepo, checkpointStore);
    const snap = snapshotCapture.captureSnapshot(rig.id, "manual");

    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: derived, tmuxPane: "%5" });

    const tmux = makeTmux();
    const nodeLauncher = composeNodeLauncher(composedRigRepo, {
      db,
      sessionRegistry,
      sessionRecords,
      seatWriter,
      launchGenerations: testLaunchGenerations(db),
      eventBus,
      tmuxAdapter: tmux.adapter,
      host: fixedHostEnvironment(),
      credentialFiles: TMP_CREDENTIAL_FILES,
    });
    const composed = composeRestoreOrchestrator(withSeatEffortReads({
      db,
      composedRigRepo,
      nodeLauncher,
      seatHistory: testSeatHistory(db),
      seatInventoryFacts: testSeatInventoryFacts(db),
      launchObservations: new SqliteAppliedLaunchObservations(db),
      nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
      ...testSeatStartupPorts(db),
      seatWriter,
      outboxPorts: testOutboxPorts(db),
      host: fixedHostEnvironment(),
      sessionRecords,
      eventBus,
      snapshotRepo,
      snapshotCapture,
      checkpointStore,
      tmuxAdapter: tmux.adapter,
      claudeResume: stubOf<ClaudeSeatResume>({
        canResume: () => true,
        resume: () => Promise.resolve({ ok: false, code: "resume_failed", message: "conversation not found" }),
      }),
      codexResume: stubOf<CodexSeatResume>({ canResume: () => false }),
    }));

    // Launch succeeds, then resume concludes failed -> rollbackToZeroSession, whose binding write faults after the supersede.
    seatWriter.refuseNextReplaceBinding = "injected binding refusal";
    const outcome = await composed.orchestrator.restore(snap.id);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const node0 = must(outcome.result.nodes[0]);
    expect(node0.status).toBe("failed");
    expect(node0.error).toContain("could not restore prior binding for ");
    expect(node0.error).toContain("injected binding refusal");
    expect(must(reader.seat(seatId(rig.id, logical))).binding).toBeNull();
    // The rest of the rollback still landed in its one write: the seat is sound.
    expect(seatViolations(must(reader.seat(seatId(rig.id, logical))))).toEqual([]);
  });

  it("composeRestoreOrchestrator refuses a SeatWriter bound to a different database connection", () => {
    const otherDb = createFullTestDb();
    try {
      const otherRegistry = new SessionRegistry(new SqliteSessionRecords(otherDb));
      const wrongSeatWriter = new SqliteSeatWriter(otherDb, otherRegistry);
      const tmux = makeTmux();
      const nodeLauncher = composeNodeLauncher(composedRigRepo, {
        db,
        sessionRegistry,
        sessionRecords,
        seatWriter,
        launchGenerations: testLaunchGenerations(db),
        eventBus,
        tmuxAdapter: tmux.adapter,
        host: fixedHostEnvironment(),
        credentialFiles: TMP_CREDENTIAL_FILES,
      });
      const snapshotRepo = new SqliteSnapshotRepository(db);
      const checkpointStore = new SqliteCheckpointStore(db);
      expect(() =>
        composeRestoreOrchestrator(withSeatEffortReads({
          db,
          composedRigRepo,
          nodeLauncher,
          seatHistory: testSeatHistory(db),
          seatInventoryFacts: testSeatInventoryFacts(db),
          launchObservations: new SqliteAppliedLaunchObservations(db),
          nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
          ...testSeatStartupPorts(db),
          seatWriter: wrongSeatWriter,
          outboxPorts: testOutboxPorts(db),
          host: fixedHostEnvironment(),
          sessionRecords,
          eventBus,
          snapshotRepo,
          snapshotCapture: makeSnapshotCapture(snapshotRepo, checkpointStore),
          checkpointStore,
          tmuxAdapter: tmux.adapter,
          claudeResume: stubOf<ClaudeSeatResume>({ canResume: () => false }),
          codexResume: stubOf<CodexSeatResume>({ canResume: () => false }),
        })),
      ).toThrow(/seatWriter must share the same db handle/);
    } finally {
      otherDb.close();
    }
  });

  it("AST bypass census (with positive control): zero direct sessionRecords bind/clearBinding/markSuperseded/markDetached/transitionStartup writes in NodeLauncherStorage and RestoreOrchestrator", () => {
    const bannedLauncher = new Set(["bind", "clearBinding", "markSuperseded"]);
    const bannedRestore = new Set(["bind", "clearBinding", "markSuperseded", "markDetached", "transitionStartup"]);

    // Positive control: synthetic bypasses are detected.
    expect(scanBannedSessionRecordCalls("synthetic.ts", "this.deps.sessionRecords.bind(id, b); this.sessionRecords.markSuperseded(s);", bannedRestore)).toEqual([
      "synthetic.ts:1 this.deps.sessionRecords.bind",
      "synthetic.ts:1 this.sessionRecords.markSuperseded",
    ]);

    const launcherStorageSrc = readFileSync(path.join(DAEMON_SRC, "adapters/sqlite-node-launcher-storage.ts"), "utf8");
    const restoreSrc = readFileSync(path.join(DAEMON_SRC, "domain/restore-orchestrator.ts"), "utf8");

    expect(scanBannedSessionRecordCalls("adapters/sqlite-node-launcher-storage.ts", launcherStorageSrc, bannedLauncher)).toEqual([]);
    expect(scanBannedSessionRecordCalls("domain/restore-orchestrator.ts", restoreSrc, bannedRestore)).toEqual([]);
  });
});
