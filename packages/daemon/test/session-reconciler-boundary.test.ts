import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
// U12b (workspaces-pocg.9): SessionReconciler persistence boundary pin.
// Proves domain/session-reconciler.ts holds zero transaction-seam identifiers, delegates atomic
// reconcile + event persistence behind SessionReconcilerStorage.commitReconciledSeat, keeps
// deliveryGuard.reconcileBinding wrapping and post-commit notifySubscribers discipline, and that
// an in-memory SessionReconcilerStorage fake and SqliteSessionReconcilerStorage accept/refuse
// the exact same commit matrix.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { composeRigRepository, type ComposedRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeSessionReconciler } from "../src/adapters/sqlite-session-reconciler-composition.js";
import { SqliteSessionReconcilerStorage } from "../src/adapters/sqlite-session-reconciler-storage.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { TmuxAdapter, type SessionProbe, type TmuxPane } from "../src/adapters/tmux.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { NodeDeliveryLeaseScope } from "../src/adapters/node-delivery-lease-scope.js";
import { SeatDeliveryGuard } from "../src/domain/seat-delivery-guard.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import {
  SessionReconciler,
  type ReconcileSeatCommitCollaborators,
  type ReconcileSeatCommitInput,
  type ReconcileSeatCommitResult,
  type SessionReconcilerNode,
  type SessionReconcilerStorage,
} from "../src/domain/session-reconciler.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { seatId, identityOfVerdict, type SeatId, type SeatIdentity } from "../src/domain/seat/seat.js";
import { paneObservationVerdict } from "../src/domain/terminal/pane-binding-observation.js";
import type { ReconcileClaimedSeatInput, SeatReconcileOutcome, SeatWriteOutcome, SeatWriter } from "../src/domain/seat/seat-writer.js";
import type { PersistedEvent, RigEvent } from "../src/domain/rig-event-types.js";
import { hostOfAdapter } from "./helpers/host-environment.js";
import { systemClock } from "../src/adapters/system-clock.js";

class HcHostStandIn extends TmuxAdapter {
  private readonly panes: () => string[] | Error;
  override readonly hostKind = "hc" as const;
  constructor(panes: () => string[] | Error) {
    super(
      () => Promise.reject(new Error("hc stand-in: no exec")),
      undefined,
      () => Promise.reject(new Error("hc stand-in: no exec")),
    );
    this.panes = panes;
  }
  override hasSession(): Promise<boolean> { return Promise.resolve(true); }
  override probeSession(): Promise<SessionProbe> { return Promise.resolve({ state: "present" }); }
  override listPanes(): Promise<TmuxPane[]> {
    const got = this.panes();
    if (got instanceof Error) return Promise.reject(got);
    return Promise.resolve(got.map((id, index) => ({ id, index, cwd: "/", width: 80, height: 24, active: index === 0 })));
  }
  override getPaneCommand(): Promise<string | null> { return Promise.resolve("zsh"); }
}

/**
 * Pure in-memory SessionReconcilerStorage fake implementing the exact commitReconciledSeat
 * contract (atomic rollback on verdict/event failure, same refusal semantics as SQLite).
 */
class InMemorySessionReconcilerStorage implements SessionReconcilerStorage {
  private readonly nodes: ReadonlyMap<string, SessionReconcilerNode>;
  readonly commits: ReconcileSeatCommitInput[] = [];
  readonly persistedEvents: PersistedEvent[] = [];
  readonly committedVerdicts: { seatKey: SeatId; identity: SeatIdentity }[] = [];
  readonly committedInputs: ReconcileClaimedSeatInput[] = [];
  failCommitWith: Error | null = null;
  failEventAppendWith: Error | null = null;
  private seq = 0;

  constructor(nodes: ReadonlyMap<string, SessionReconcilerNode> = new Map()) {
    this.nodes = nodes;
  }

  getNodeSummary(nodeId: string): SessionReconcilerNode | undefined {
    return this.nodes.get(nodeId);
  }

  commitReconciledSeat(
    commit: ReconcileSeatCommitInput,
    collaborators: ReconcileSeatCommitCollaborators,
  ): ReconcileSeatCommitResult {
    this.commits.push(commit);
    if (this.failCommitWith) throw this.failCommitWith;

    const launchedHome = collaborators.sessionRecords.launchedClaudeHomeOf(commit.nodeId, commit.sessionName);
    const launchedCodeMode = collaborators.sessionRecords.launchedCodeModeOf(commit.nodeId, commit.sessionName);
    const writeInput: ReconcileClaimedSeatInput = {
      sessionName: commit.sessionName,
      binding: commit.binding,
      launchedClaudeHome: launchedHome,
      launchedCodeMode,
    };
    const reconciled = collaborators.seatWriter.reconcileClaimedSeat(commit.seatKey, writeInput);
    if (reconciled.kind !== "reconciled") {
      throw new Error(reconciled.kind === "refused" ? reconciled.reason : `Seat ${commit.logicalId} no longer exists`);
    }
    const sessionId = reconciled.sessionId;
    const pendingVerdicts: { seatKey: SeatId; identity: SeatIdentity }[] = [];
    if (commit.buildIdentityVerdict) {
      const identity = commit.buildIdentityVerdict(sessionId);
      collaborators.seatWriter.recordIdentityVerdict(commit.seatKey, identity);
      pendingVerdicts.push({ seatKey: commit.seatKey, identity });
    }
    if (this.failEventAppendWith) throw this.failEventAppendWith;

    const event: RigEvent = {
      type: "node.reconciled",
      rigId: commit.rigId,
      nodeId: commit.nodeId,
      logicalId: commit.logicalId,
      sessionName: commit.sessionName,
    };
    const persistedEvent: PersistedEvent = {
      ...event,
      seq: ++this.seq,
      createdAt: new Date().toISOString(),
    };
    this.committedInputs.push(writeInput);
    this.committedVerdicts.push(...pendingVerdicts);
    this.persistedEvents.push(persistedEvent);
    return { sessionId, persistedEvent };
  }
}

class StubSeatWriter implements Pick<SeatWriter, "reconcileClaimedSeat" | "recordIdentityVerdict"> {
  nextOutcome: SeatReconcileOutcome = { kind: "reconciled", sessionId: ulid(), superseded: [], persistedEvent: null };
  failVerdictWith: Error | null = null;
  readonly receivedInputs: ReconcileClaimedSeatInput[] = [];
  readonly recordedVerdicts: { id: SeatId; identity: SeatIdentity }[] = [];

  reconcileClaimedSeat(_id: SeatId, input: ReconcileClaimedSeatInput): SeatReconcileOutcome {
    this.receivedInputs.push(input);
    return this.nextOutcome;
  }

  recordIdentityVerdict(id: SeatId, identity: SeatIdentity): SeatWriteOutcome {
    if (this.failVerdictWith) throw this.failVerdictWith;
    this.recordedVerdicts.push({ id, identity });
    return { kind: "done" };
  }
}

class ControlledSqliteSeatWriter extends SqliteSeatWriter {
  overrideOutcome: SeatReconcileOutcome | null = null;
  failVerdictWith: Error | null = null;
  readonly receivedInputs: ReconcileClaimedSeatInput[] = [];

  override reconcileClaimedSeat(id: SeatId, input: ReconcileClaimedSeatInput): SeatReconcileOutcome {
    this.receivedInputs.push(input);
    if (this.overrideOutcome) return this.overrideOutcome;
    return super.reconcileClaimedSeat(id, input);
  }

  override recordIdentityVerdict(id: SeatId, identity: SeatIdentity): SeatWriteOutcome {
    if (this.failVerdictWith) throw this.failVerdictWith;
    return super.recordIdentityVerdict(id, identity);
  }
}

function collectIdentifiers(relPath: string): Set<string> {
  const full = fileURLToPath(new URL(`../src/${relPath}`, import.meta.url));
  const text = readFileSync(full, "utf8");
  const sf = ts.createSourceFile(full, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const ids: Set<string> = new Set();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) ids.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return ids;
}

describe("U12b (workspaces-pocg.9): SessionReconciler persistence boundary", () => {
  let db: Database.Database;
  let composedRigRepo: ComposedRigRepository;
  let rigRepo: RigRepository;
  let registry: SessionRegistry;
  let eventBus: EventBus;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    composedRigRepo = composeRigRepository(db);
    rigRepo = composedRigRepo.repository;
    registry = new SessionRegistry(new SqliteSessionRecords(db));
    eventBus = new EventBus(new SqliteRigEventLog(db));
  });

  afterEach(() => {
    db.close();
  });

  function seedSeat(name = "dev-impl@u12b-rig") {
    const rig = rigRepo.createRig("u12b-rig");
    const logical = mintLogicalId("dev.impl");
    const node = rigRepo.addNode(rig.id, logical, { runtime: "terminal", cwd: "/tmp" });
    registry.registerSession(node.id, mintSessionName(name));
    return { rig, node, logical, sessionName: name, seatKey: seatId(rig.id, logical) };
  }

  it("AST boundary: domain/session-reconciler.ts holds zero persistWithinTransaction, runInTransaction, isConnectionSharedBy, or snake_case node-row DTO identifiers (RECON-INV-5)", () => {
    const ids = collectIdentifiers("domain/session-reconciler.ts");
    expect(ids.has("persistWithinTransaction")).toBe(false);
    expect(ids.has("runInTransaction")).toBe(false);
    expect(ids.has("isConnectionSharedBy")).toBe(false);
    expect(ids.has("SessionReconcilerNodeRow")).toBe(false);
    expect(ids.has("rig_id")).toBe(false);
    expect(ids.has("logical_id")).toBe(false);
    expect(ids.has("SessionReconcilerNode")).toBe(true);
    expect(ids.has("commitReconciledSeat")).toBe(true);
  });

  it("RECON-INV-5: SqliteSessionReconcilerStorage.getNodeSummary maps SQL columns into camelCase SessionReconcilerNode with zero snake_case keys and drives name-only reconcile", async () => {
    const { rig, node, logical, sessionName } = seedSeat();
    const sqliteStorage = new SqliteSessionReconcilerStorage(db);
    const summary = sqliteStorage.getNodeSummary(node.id);
    expect(summary).toEqual({
      id: node.id,
      rigId: rig.id,
      logicalId: logical,
      runtime: "terminal",
      cwd: "/tmp",
    });
    expect(summary && "rig_id" in summary).toBe(false);
    expect(summary && "logical_id" in summary).toBe(false);
    expect(sqliteStorage.getNodeSummary("nonexistent-node-id")).toBeUndefined();

    // Name-only reconcileSession (without explicit rigId/logicalId) resolves through storage.getNodeSummary.
    const host = new HcHostStandIn(() => ["t9"]);
    const reconciler = composeSessionReconciler(composedRigRepo, {
      storage: sqliteStorage,
      sessionNames: new SqliteSessionNameLookup(db),
      sessionRecords: registry.sessionRecords,
      eventBus,
      seatWriter: new SqliteSeatWriter(db, registry),
      tmuxAdapter: host,
      host: hostOfAdapter(host),
    });
    const outcome = await reconciler.reconcileSession({ sessionName });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.result.rigId).toBe(rig.id);
      expect(outcome.result.nodeId).toBe(node.id);
      expect(outcome.result.logicalId).toBe(logical);
    }
  });

  it("in-memory SessionReconcilerStorage: delegates commit through deliveryGuard.reconcileBinding, notifies post-commit, and emits 0 notifications when commit throws", async () => {
    const { rig, node, logical, sessionName } = seedSeat();
    const fakeStorage = new InMemorySessionReconcilerStorage(
      new Map([[node.id, { id: node.id, rigId: rig.id, logicalId: logical, runtime: "terminal", cwd: "/tmp" }]]),
    );
    const guardOrder: string[] = [];
    const notifySpy = vi.spyOn(eventBus, "notifySubscribers");
    const guard = new SeatDeliveryGuard(
      {
        recoverActivation: () => undefined,
        preference: (nodeId) => ({ nodeId, desired: false, effective: false, pending: false }),
        recordPreferenceChange: () => 1,
        activatePreferenceChange: () => undefined,
      },
      () => ({ nodeId: node.id, session: sessionName, occupant: null, pane: "t9" }),
      new NodeDeliveryLeaseScope(), c1SystemClock,
    );
    const origReconcileBinding = guard.reconcileBinding.bind(guard);
    vi.spyOn(guard, "reconcileBinding").mockImplementation((expected, commit) => {
      guardOrder.push("guard:before");
      const out = origReconcileBinding(expected, commit);
      guardOrder.push("guard:after");
      return out;
    });

    const host = new HcHostStandIn(() => ["t9"]);
    host.deliveryGuard = guard;

    const reconciler = new SessionReconciler({
      storage: fakeStorage,
      rigRepo,
      sessionRecords: registry.sessionRecords,
      sessionNames: new SqliteSessionNameLookup(db),
      eventBus,
      seatWriter: new SqliteSeatWriter(db, registry),
      tmuxAdapter: host,
      host: hostOfAdapter(host),
      clock: systemClock,
    });

    const ok = await reconciler.reconcileSession({ sessionName, rigId: rig.id, logicalId: logical });
    expect(ok.ok).toBe(true);
    expect(fakeStorage.commits).toHaveLength(1);
    expect(fakeStorage.commits[0]?.buildIdentityVerdict).toBeUndefined();
    expect(guardOrder).toEqual(["guard:before", "guard:after"]);
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(notifySpy.mock.calls[0]?.[0]?.type).toBe("node.reconciled");

    // When commitReconciledSeat throws, reconcileSession returns reconcile_error and notifies 0 subscribers.
    notifySpy.mockClear();
    fakeStorage.failCommitWith = new Error("injected commit boom");
    const err = await reconciler.reconcileSession({ sessionName, rigId: rig.id, logicalId: logical });
    expect(err).toEqual({ ok: false, code: "reconcile_error", message: "injected commit boom" });
    expect(notifySpy).not.toHaveBeenCalled();
  });

  it("SQLite atomicity: event insert failure rolls back reconcileClaimedSeat, recordIdentityVerdict, and events byte-identically with 0 subscriber notifications", async () => {
    const { rig, logical, sessionName } = seedSeat();
    const notified: PersistedEvent[] = [];
    eventBus.subscribe((ev) => { notified.push(ev); });

    db.exec(`
      CREATE TRIGGER fail_node_reconciled
      BEFORE INSERT ON events
      WHEN NEW.type = 'node.reconciled'
      BEGIN
        SELECT RAISE(ABORT, 'injected node.reconciled failure');
      END;
    `);

    const beforeBytes = Buffer.from(db.serialize());
    const host = new HcHostStandIn(() => new Error("pane unreadable for verdict path"));
    const reconciler = composeSessionReconciler(composedRigRepo, {
      storage: new SqliteSessionReconcilerStorage(db),
      sessionNames: new SqliteSessionNameLookup(db),
      sessionRecords: registry.sessionRecords,
      eventBus,
      seatWriter: new SqliteSeatWriter(db, registry),
      tmuxAdapter: host,
      host: hostOfAdapter(host),
    });

    const outcome = await reconciler.reconcileSession({ sessionName, rigId: rig.id, logicalId: logical });
    expect(outcome).toEqual({ ok: false, code: "reconcile_error", message: "injected node.reconciled failure" });
    expect(Buffer.from(db.serialize()).equals(beforeBytes)).toBe(true);
    expect(notified).toEqual([]);
  });

  it("parity: InMemorySessionReconcilerStorage and SqliteSessionReconcilerStorage accept and refuse the exact same commits", () => {
    const { rig, node, logical, sessionName, seatKey } = seedSeat();
    // Seed claude_config_dir + code_mode on the prior session row so both storages read them inside commit.
    db.prepare("UPDATE sessions SET claude_config_dir = ?, code_mode = ? WHERE node_id = ?")
      .run("/home/test/.claude-u12b", 1, node.id);

    const baseCommit: ReconcileSeatCommitInput = {
      rigId: rig.id,
      nodeId: node.id,
      logicalId: logical,
      seatKey,
      sessionName: mintSessionName(sessionName),
      binding: {
        attachmentKind: "hc",
        tmuxSession: sessionName,
        tmuxWindow: null,
        tmuxPane: null,
        terminalAddress: "t9",
      },
    };

    const sqliteStorage = new SqliteSessionReconcilerStorage(db);
    const inMemStorage = new InMemorySessionReconcilerStorage(
      new Map([[node.id, { id: node.id, rigId: rig.id, logicalId: logical, runtime: "terminal", cwd: "/tmp" }]]),
    );

    // 1. Accepted commit (resolved pane, no verdict): preserves launchedClaudeHome & launchedCodeMode, emits node.reconciled.
    const sqliteWriter1 = new ControlledSqliteSeatWriter(db, registry);
    const inMemWriter1 = new StubSeatWriter();
    const sqlOk1 = sqliteStorage.commitReconciledSeat(baseCommit, { sessionRecords: registry.sessionRecords, seatWriter: sqliteWriter1 });
    const memOk1 = inMemStorage.commitReconciledSeat(baseCommit, { sessionRecords: registry.sessionRecords, seatWriter: inMemWriter1 });
    expect(sqlOk1.persistedEvent.type).toBe("node.reconciled");
    expect(memOk1.persistedEvent.type).toBe("node.reconciled");
    expect(sqliteWriter1.receivedInputs[0]).toMatchObject({ launchedClaudeHome: "/home/test/.claude-u12b", launchedCodeMode: true });
    expect(inMemWriter1.receivedInputs[0]).toMatchObject({ launchedClaudeHome: "/home/test/.claude-u12b", launchedCodeMode: true });
    expect(db.prepare("SELECT COUNT(*) AS n FROM seat_identity_verdicts").get()).toEqual({ n: 0 });
    expect(inMemStorage.committedVerdicts).toHaveLength(0);

    // 2. Accepted commit (unresolved pane with buildIdentityVerdict): records 1 identity verdict keyed by seatKey & assigned sessionId.
    const withVerdict: ReconcileSeatCommitInput = {
      ...baseCommit,
      buildIdentityVerdict: (sid) => identityOfVerdict(paneObservationVerdict({
        nodeId: node.id,
        sessionId: sid,
        sessionName,
        observation: { ok: false, code: "tmux_unavailable", detail: "tmux unavailable" },
        clock: systemClock,
      })),
    };
    const sqlOk2 = sqliteStorage.commitReconciledSeat(withVerdict, { sessionRecords: registry.sessionRecords, seatWriter: sqliteWriter1 });
    const memOk2 = inMemStorage.commitReconciledSeat(withVerdict, { sessionRecords: registry.sessionRecords, seatWriter: inMemWriter1 });
    expect(sqlOk2.sessionId).toBeTruthy();
    expect(memOk2.sessionId).toBeTruthy();
    expect(db.prepare("SELECT verdict, reason, session_name FROM seat_identity_verdicts WHERE node_id = ?").get(node.id)).toEqual({
      verdict: "tmux_unavailable",
      reason: "tmux_unavailable",
      session_name: sessionName,
    });
    expect(inMemStorage.committedVerdicts).toHaveLength(1);
    expect(inMemStorage.committedVerdicts[0]?.identity).toMatchObject({
      verdict: "tmux_unavailable",
      reason: "tmux_unavailable",
      sessionName,
    });

    // 3. Refused commit: both throw exact reason and append 0 events.
    const sqlEventsBeforeRefused = (db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
    const memEventsBeforeRefused = inMemStorage.persistedEvents.length;
    sqliteWriter1.overrideOutcome = { kind: "refused", reason: "seat busy" };
    inMemWriter1.nextOutcome = { kind: "refused", reason: "seat busy" };
    expect(() => sqliteStorage.commitReconciledSeat(baseCommit, { sessionRecords: registry.sessionRecords, seatWriter: sqliteWriter1 })).toThrow("seat busy");
    expect(() => inMemStorage.commitReconciledSeat(baseCommit, { sessionRecords: registry.sessionRecords, seatWriter: inMemWriter1 })).toThrow("seat busy");
    expect((db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n).toBe(sqlEventsBeforeRefused);
    expect(inMemStorage.persistedEvents.length).toBe(memEventsBeforeRefused);

    // 4. Missing-seat commit: both throw exact missing-seat error and append 0 events.
    sqliteWriter1.overrideOutcome = { kind: "no-seat" };
    inMemWriter1.nextOutcome = { kind: "no-seat" };
    expect(() => sqliteStorage.commitReconciledSeat(baseCommit, { sessionRecords: registry.sessionRecords, seatWriter: sqliteWriter1 })).toThrow(`Seat ${logical} no longer exists`);
    expect(() => inMemStorage.commitReconciledSeat(baseCommit, { sessionRecords: registry.sessionRecords, seatWriter: inMemWriter1 })).toThrow(`Seat ${logical} no longer exists`);
    expect((db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n).toBe(sqlEventsBeforeRefused);
    expect(inMemStorage.persistedEvents.length).toBe(memEventsBeforeRefused);

    // 5. Verdict-write failure: both throw and append 0 events (SQLite rolls back reconcileClaimedSeat too).
    sqliteWriter1.overrideOutcome = null;
    inMemWriter1.nextOutcome = { kind: "reconciled", sessionId: ulid(), superseded: [], persistedEvent: null };
    sqliteWriter1.failVerdictWith = new Error("verdict store exploded");
    inMemWriter1.failVerdictWith = new Error("verdict store exploded");
    const sqlBytesBeforeVerdictFail = Buffer.from(db.serialize());
    expect(() => sqliteStorage.commitReconciledSeat(withVerdict, { sessionRecords: registry.sessionRecords, seatWriter: sqliteWriter1 })).toThrow("verdict store exploded");
    expect(() => inMemStorage.commitReconciledSeat(withVerdict, { sessionRecords: registry.sessionRecords, seatWriter: inMemWriter1 })).toThrow("verdict store exploded");
    expect(Buffer.from(db.serialize()).equals(sqlBytesBeforeVerdictFail)).toBe(true);
    expect(inMemStorage.persistedEvents.length).toBe(memEventsBeforeRefused);
  });
});
