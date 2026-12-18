import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// workspaces-pocg.9.56 (S13, U12d Slice 2): AST/source census pinning ZERO raw-transaction or
// persistWithinTransaction seams in domain/rig-lifecycle-service.ts, pure in-memory
// RigLifecycleService.unclaimSession contract (bound, unbound, sharedLiveName, post-commit notify,
// commit-failure silence), SqliteRigLifecycleStorage.commitSessionDetach real-SQLite atomicity & rollback pins,
// composeRigLifecycleService guard-order preservation, and createSqliteInPlaceRestartStore(db).persistEvent
// notify-envelope registration pin (uz3u R8).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { createSqliteInPlaceRestartStore } from "../src/adapters/node-in-place-restart-io.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { composeRigLifecycleService, SqliteRigLifecycleStorage } from "../src/adapters/sqlite-lifecycle-b-composition.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigDirectory } from "../src/adapters/sqlite-rig-directory.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { EventBus } from "../src/domain/event-bus.js";
import { NodeDeliveryLeaseScope } from "../src/adapters/node-delivery-lease-scope.js";
import { SeatDeliveryGuard } from "../src/domain/seat-delivery-guard.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import type { RigEventLog, StoredEvent } from "../src/domain/rig-event-log.js";
import { storedTimeOf } from "../src/domain/time-values.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import {
  RigLifecycleService,
  type RigLifecycleStorage,
  type SessionDetachCommit,
} from "../src/domain/rig-lifecycle-service.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { UNAVAILABLE_SESSION_RECORDS, type ClaimedSession, type SessionRecords } from "../src/domain/session-records.js";
import type { PersistedEvent } from "../src/domain/rig-event-types.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { mockTmuxAdapter } from "./helpers/test-app.js";
import { must } from "./helpers/must.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(HERE, "../src");
const RIG_LIFECYCLE_FILE = path.join(SRC_DIR, "domain/rig-lifecycle-service.ts");

const FORBIDDEN_DOMAIN_U12D_IDENTIFIERS = new Set([
  "sharesConnectionWith",
  "isConnectionSharedBy",
  "runTransaction",
  "runInTransaction",
  "persistWithinTransaction",
]);

function scanIdentifiers(rel: string, src: string, forbidden: ReadonlySet<string>): string[] {
  const hits: string[] = [];
  const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && forbidden.has(node.text)) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      hits.push(`${rel}:${String(line)}:${node.text}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

const openDbs: Database.Database[] = [];
afterEach(() => {
  for (const db of openDbs.splice(0)) {
    if (db.open) db.close();
  }
});

function createLifecycleDb(): Database.Database {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  openDbs.push(db);
  return db;
}

function makeInMemoryEventLog(): {
  log: RigEventLog;
  record(ev: PersistedEvent): void;
} {
  const rows: StoredEvent[] = [];
  const unavailable = (): never => {
    throw new Error("In-memory RigEventLog should not be queried in pure unclaimSession tests");
  };
  const log: RigEventLog = {
    isInTransaction: () => false,
    isOpen: () => true,
    append: unavailable,
    eventsAfter: (seq: number) => rows.filter((r) => r.seq > seq),
    eventsForRigAfter: (rigId, seq) => rows.filter((r) => r.rigId === rigId && r.seq > seq),
    latestSeq: () => rows.reduce((max, r) => Math.max(max, r.seq), 0),
    hasAgentBoundarySince: unavailable,
    hasAgentActivityOfKindsSince: unavailable,
    recentAgentActivityPayloads: unavailable,
    latestSeatSkillsDriftObservation: unavailable,
    freshLaunchEvents: unavailable,
    restoreStartedEvent: unavailable,
    nextRestoreStartedSeq: unavailable,
    firstRestoreCompletedBetween: unavailable,
    restoreReconciliationsOfAttempt: unavailable,
    damagedRestoreReconciliationSeqs: unavailable,
    nodeEventsNewestFirst: unavailable,
    rigEventsNewestFirst: unavailable,
    eventsNewestFirst: unavailable,
    eventsOfTypesByNode: unavailable,
    latestRestoreCompletedAfter: unavailable,
    latestNodeReconciliationOfAttempt: unavailable,
    latestDamagedNodeReconciliationSeqAfter: unavailable,
  };
  return {
    log,
    record(ev: PersistedEvent): void {
      rows.push({
        seq: ev.seq,
        rigId: "rigId" in ev ? (ev.rigId ?? null) : null,
        nodeId: "nodeId" in ev ? ev.nodeId : null,
        type: ev.type,
        payload: JSON.stringify(ev),
        createdAt: storedTimeOf(ev.createdAt),
      });
    },
  };
}

function readRowField(row: unknown, field: string): unknown {
  if (typeof row !== "object" || row === null) {
    throw new Error(`Expected object row when reading ${field}`);
  }
  return Reflect.get(row, field);
}

describe("workspaces-pocg.9.56 (S13, U12d Slice 2): AST/source census", () => {
  it("domain/rig-lifecycle-service.ts holds ZERO connection-sharing, runInTransaction, or persistWithinTransaction identifiers", () => {
    const src = fs.readFileSync(RIG_LIFECYCLE_FILE, "utf8");
    expect(scanIdentifiers("domain/rig-lifecycle-service.ts", src, FORBIDDEN_DOMAIN_U12D_IDENTIFIERS)).toEqual([]);
  });

  it("positive controls: the scanner catches synthetic runInTransaction and persistWithinTransaction regressions", () => {
    expect(
      scanIdentifiers("domain/rig-lifecycle-service.ts", "this.storage.runInTransaction(() => {});", FORBIDDEN_DOMAIN_U12D_IDENTIFIERS),
    ).toEqual(["domain/rig-lifecycle-service.ts:1:runInTransaction"]);
    expect(
      scanIdentifiers("domain/rig-lifecycle-service.ts", "this.eventBus.persistWithinTransaction(event);", FORBIDDEN_DOMAIN_U12D_IDENTIFIERS),
    ).toEqual(["domain/rig-lifecycle-service.ts:1:persistWithinTransaction"]);
  });
});

describe("workspaces-pocg.9.56 (S13): RigLifecycleService.unclaimSession over pure in-memory ports", () => {
  function buildPureService(opts: {
    claimed: ClaimedSession;
    latestSessionId: string | null;
    sharedLiveName: boolean;
    commitImpl?: (input: SessionDetachCommit) => PersistedEvent | null;
    guard?: SeatDeliveryGuard;
    latest?: () => string | null;
    setOption?: () => Promise<void>;
  }) {
    // Unused collaborators are constructed on a DB that is immediately closed before unclaimSession runs,
    // mechanically proving unclaimSession touches zero SQLite state when driven through in-memory fakes.
    const closedDb = createLifecycleDb();
    const composedRigRepo = composeRigRepository(closedDb);
    const closedEventBus = new EventBus(new SqliteRigEventLog(closedDb));
    const queueRepo = composeQueueRepository(closedDb, closedEventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    const rigRecords = new SqliteRigRecords(closedDb, composedRigRepo);
    const rigDirectory = new SqliteRigDirectory(closedDb);
    closedDb.close();

    const callOrder: string[] = [];
    const commits: SessionDetachCommit[] = [];
    const notified: PersistedEvent[] = [];
    const clearedSeatMarks: string[] = [];

    const memoryLog = makeInMemoryEventLog();
    const eventBus = new EventBus(memoryLog.log);
    const notify = vi.spyOn(eventBus, "notifySubscribers");
    eventBus.subscribe((ev) => {
      callOrder.push(`notify:${ev.type}:${String(ev.seq)}`);
      notified.push(ev);
    });

    const storage: RigLifecycleStorage = {
      commitSessionDetach(input: SessionDetachCommit): PersistedEvent | null {
        callOrder.push(`commit:${input.sessionId}`);
        commits.push(input);
        const persisted: PersistedEvent | null = opts.commitImpl
          ? opts.commitImpl(input)
          : {
              type: "session.detached",
              rigId: input.rigId,
              nodeId: input.nodeId,
              sessionName: input.sessionName,
              seq: 42,
              createdAt: "2026-12-07 04:00:00",
            };
        if (persisted !== null) memoryLog.record(persisted);
        return persisted;
      },
      openMessageIdsFor: () => [],
      heldMessageIdsFor: () => [],
    };

    const sessionRecords: SessionRecords = Object.assign({}, UNAVAILABLE_SESSION_RECORDS, {
      claimedSessions: (ref: string) => (ref === opts.claimed.sessionId ? { exact: true, matches: [opts.claimed] } : { exact: false, matches: [] }),
      latestSessionIdByCreation: () => opts.latest?.() ?? opts.latestSessionId,
      hasOtherLiveSessionNamed: () => opts.sharedLiveName,
    });

    const tmuxAdapter = Object.assign(mockTmuxAdapter(), {
      clearSeatIdentity: (session: string): Promise<void> => {
        clearedSeatMarks.push(session);
        return opts.setOption?.() ?? Promise.resolve();
      },
      deliveryGuard: opts.guard,
    });

    const service = new RigLifecycleService({
      storage,
      rigRepo: composedRigRepo.repository,
      sessionRecords,
      eventBus,
      rigRecords,
      queueRepo,
      rigDirectory,
      tmuxAdapter,
      host: fixedHostEnvironment(),
    });

    return { service, callOrder, commits, notified, clearedSeatMarks, notify };
  }

  const baseClaimed: ClaimedSession = {
    sessionId: "sess-1",
    nodeId: mintNodeId("node-1"),
    rigId: mintRigId("rig-1"),
    logicalId: mintLogicalId("worker-1"),
    sessionName: mintSessionName("worker-1@rig-1"),
    tmuxSession: mintSessionName("worker-1@rig-1"),
  };

  it("serializes unclaim with a replacement lifecycle so a newer binding survives", async () => {
    const guard = new SeatDeliveryGuard({
      recoverActivation: () => undefined,
      preference: (nodeId) => ({ nodeId, desired: false, effective: false, pending: false }),
      recordPreferenceChange: () => 1,
      activatePreferenceChange: () => undefined,
    }, () => ({ nodeId: baseClaimed.nodeId, session: baseClaimed.sessionName, occupant: null, pane: "pane-1" }), new NodeDeliveryLeaseScope(), c1SystemClock);
    let unblock!: () => void;
    let entered!: () => void;
    const blocked: Promise<void> = new Promise((resolve) => { unblock = resolve; });
    const started: Promise<void> = new Promise((resolve) => { entered = resolve; });
    let latest = "sess-1";
    let binding: string | null = "sess-1";
    let first = true;
    const { service } = buildPureService({
      claimed: baseClaimed,
      latestSessionId: "sess-1",
      latest: () => latest,
      sharedLiveName: false,
      guard,
      setOption: async () => { if (first) { first = false; entered(); await blocked; } },
      commitImpl: (input) => {
        if (input.clearBindingAndNodeClaim) binding = null;
        return { type: "session.detached", rigId: input.rigId, nodeId: input.nodeId, sessionName: input.sessionName, seq: 42, createdAt: "2026-12-07 04:00:00" };
      },
    });
    const unclaim = service.unclaimSession("sess-1");
    await started;
    const replacement = guard.lifecycle([baseClaimed.nodeId], () => { latest = "sess-newer"; binding = "sess-newer"; return Promise.resolve(); });
    // Let a competing operation enter if unclaim failed to hold the lease.
    await new Promise<void>((resolve) => setImmediate(resolve));
    unblock();
    await Promise.all([unclaim, replacement]);
    expect(binding).toBe("sess-newer");
  });

  it("rechecks the latest row after waiting for a lifecycle lease", async () => {
    const guard = new SeatDeliveryGuard({
      recoverActivation: () => undefined,
      preference: (nodeId) => ({ nodeId, desired: false, effective: false, pending: false }),
      recordPreferenceChange: () => 1,
      activatePreferenceChange: () => undefined,
    }, () => ({ nodeId: baseClaimed.nodeId, session: baseClaimed.sessionName, occupant: null, pane: "pane-1" }), new NodeDeliveryLeaseScope(), c1SystemClock);
    let unblock!: () => void;
    let entered!: () => void;
    const blocked: Promise<void> = new Promise((resolve) => { unblock = resolve; });
    const started: Promise<void> = new Promise((resolve) => { entered = resolve; });
    let latest = "sess-1";
    const replacement = guard.lifecycle([baseClaimed.nodeId], async () => {
      entered();
      await blocked;
      latest = "sess-newer";
    });
    await started;
    const { service, commits, clearedSeatMarks } = buildPureService({
      claimed: baseClaimed,
      latestSessionId: "sess-1",
      latest: () => latest,
      sharedLiveName: false,
      guard,
    });
    const unclaim = service.unclaimSession("sess-1");
    await new Promise<void>((resolve) => setImmediate(resolve));
    unblock();
    await Promise.all([replacement, unclaim]);
    expect(clearedSeatMarks).toEqual([]);
    expect(commits[0]?.clearBindingAndNodeClaim).toBe(false);
  });

  it("bound session: clears the seat marks, commits clearBindingAndNodeClaim=true, and notifies subscribers post-commit", async () => {
    const { service, callOrder, commits, notified, clearedSeatMarks } = buildPureService({
      claimed: baseClaimed,
      latestSessionId: "sess-1",
      sharedLiveName: false,
    });

    const result = await service.unclaimSession("sess-1");
    expect(result).toEqual({
      ok: true,
      rigId: baseClaimed.rigId,
      nodeId: baseClaimed.nodeId,
      logicalId: baseClaimed.logicalId,
      sessionId: "sess-1",
      sessionName: baseClaimed.sessionName,
    });
    // Which tmux options carry the marks is the adapter's (hc-adapter.test.ts pins TmuxAdapter.clearSeatIdentity).
    expect(clearedSeatMarks).toEqual([baseClaimed.tmuxSession]);
    expect(commits).toEqual([
      {
        rigId: baseClaimed.rigId,
        nodeId: baseClaimed.nodeId,
        sessionId: "sess-1",
        sessionName: baseClaimed.sessionName,
        clearBindingAndNodeClaim: true,
        releaseSessionClaim: false,
      },
    ]);
    expect(callOrder).toEqual(["commit:sess-1", "notify:session.detached:42"]);
    expect(notified).toEqual([
      {
        type: "session.detached",
        rigId: baseClaimed.rigId,
        nodeId: baseClaimed.nodeId,
        sessionName: baseClaimed.sessionName,
        seq: 42,
        createdAt: "2026-12-07 04:00:00",
      },
    ]);
  });

  it("unbound older row without shared live name: skips tmux clearing and commits releaseSessionClaim=true", async () => {
    const { service, callOrder, commits, clearedSeatMarks } = buildPureService({
      claimed: baseClaimed,
      latestSessionId: "sess-newer",
      sharedLiveName: false,
    });

    const result = await service.unclaimSession("sess-1");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.warnings).toBeUndefined();
    expect(clearedSeatMarks).toEqual([]);
    expect(commits).toEqual([
      {
        rigId: baseClaimed.rigId,
        nodeId: baseClaimed.nodeId,
        sessionId: "sess-1",
        sessionName: baseClaimed.sessionName,
        clearBindingAndNodeClaim: false,
        releaseSessionClaim: true,
      },
    ]);
    expect(callOrder).toEqual(["commit:sess-1", "notify:session.detached:42"]);
  });

  it("unbound older row WITH shared live name: preserves discovery claim (releaseSessionClaim=false) and returns warning", async () => {
    const { service, commits, notified } = buildPureService({
      claimed: baseClaimed,
      latestSessionId: "sess-newer",
      sharedLiveName: true,
    });

    const result = await service.unclaimSession("sess-1");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.warnings).toEqual([
        `Session '${baseClaimed.sessionName}' is also held by a live row of this seat, so its discovery record was left claimed for that row; release that row to free it.`,
      ]);
    }
    expect(commits).toEqual([
      {
        rigId: baseClaimed.rigId,
        nodeId: baseClaimed.nodeId,
        sessionId: "sess-1",
        sessionName: baseClaimed.sessionName,
        clearBindingAndNodeClaim: false,
        releaseSessionClaim: false,
      },
    ]);
    expect(notified).toHaveLength(1);
  });

  it("commit failure: propagates the error and never notifies subscribers", async () => {
    const { service, notified } = buildPureService({
      claimed: baseClaimed,
      latestSessionId: "sess-1",
      sharedLiveName: false,
      commitImpl: () => {
        throw new Error("simulated commit failure");
      },
    });

    await expect(service.unclaimSession("sess-1")).rejects.toThrow("simulated commit failure");
    expect(notified).toEqual([]);
  });

  it("a cleanup without a detach event succeeds without notifying subscribers", async () => {
    const { service, notified, commits, notify } = buildPureService({
      claimed: baseClaimed, latestSessionId: "sess-1", sharedLiveName: false, commitImpl: () => null,
    });
    expect(await service.unclaimSession("sess-1")).toMatchObject({ ok: true });
    expect(commits).toHaveLength(1);
    expect(notified).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
  });
});

describe("workspaces-pocg.9.56 (S13): SqliteRigLifecycleStorage.commitSessionDetach real-SQLite contract", () => {
  function seedDetachFixture() {
    const db = createLifecycleDb();
    const composedRigRepo = composeRigRepository(db);
    const rigRepo = composedRigRepo.repository;
    const sessionRecords = new SqliteSessionRecords(db);
    const discoveryRepo = new SqliteDiscoveryRepository(db);

    const rig = rigRepo.createRig("s13-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { runtime: "claude-code" });
    const olderName = mintSessionName("worker-older@s13-rig");
    const boundName = mintSessionName("worker@s13-rig");

    const older = sessionRecords.registerClaimedSession(node.id, olderName);
    const latest = sessionRecords.registerClaimedSession(node.id, boundName);
    db.prepare("UPDATE sessions SET created_at = '2020-01-01 00:00:00' WHERE id = ?").run(older.id);
    sessionRecords.bind(node.id, { tmuxSession: boundName });

    const olderDisc = discoveryRepo.upsertDiscoveredSession({
      tmuxSession: olderName,
      tmuxPane: "%1",
      tmuxWindow: "0",
      runtimeHint: "claude-code",
      confidence: "high",
      cwd: "/tmp/s13-rig",
    });
    discoveryRepo.markClaimed(olderDisc.id, node.id);

    const boundDisc = discoveryRepo.upsertDiscoveredSession({
      tmuxSession: boundName,
      tmuxPane: "%2",
      tmuxWindow: "0",
      runtimeHint: "claude-code",
      confidence: "high",
      cwd: "/tmp/s13-rig",
    });
    discoveryRepo.markClaimed(boundDisc.id, node.id);

    const storage = new SqliteRigLifecycleStorage(db, sessionRecords, discoveryRepo);
    return { db, composedRigRepo, sessionRecords, discoveryRepo, storage, rig, node, older, latest, olderName, boundName, olderDisc, boundDisc };
  }

  it("does not append a detach event for a session row that was not written", () => {
    const { db, storage, rig, node, boundName, boundDisc } = seedDetachFixture();
    try {
      expect(storage.commitSessionDetach({ rigId: rig.id, nodeId: node.id, sessionId: "missing-session", sessionName: boundName, clearBindingAndNodeClaim: true, releaseSessionClaim: false })).toBeNull();
      expect(new SqliteSessionRecords(db).bindingOf(node.id)).toBeNull();
      expect(db.prepare("SELECT status, claimed_node_id FROM discovered_sessions WHERE id = ?").get(boundDisc.id)).toEqual({ status: "active", claimed_node_id: null });
      expect(db.prepare("SELECT type FROM events WHERE node_id = ? AND type = 'session.detached'").all(node.id)).toEqual([]);
    } finally { db.close(); }
  });

  it("bound commit atomically detaches session, clears binding, releases all node claims, and appends session.detached", () => {
    const { db, storage, sessionRecords, rig, node, latest, boundName, olderDisc, boundDisc } = seedDetachFixture();

    const persisted = storage.commitSessionDetach({
      rigId: rig.id,
      nodeId: node.id,
      sessionId: latest.id,
      sessionName: boundName,
      clearBindingAndNodeClaim: true,
      releaseSessionClaim: false,
    });

    expect(persisted).toMatchObject({
      type: "session.detached",
      rigId: rig.id,
      nodeId: node.id,
      sessionName: boundName,
    });
    if (persisted === null) throw new Error("Expected a persisted detach event");
    expect(persisted.seq).toBeGreaterThan(0);
    expect(persisted.createdAt).toBeTruthy();

    const sessionRow = db.prepare("SELECT status FROM sessions WHERE id = ?").get(latest.id);
    expect(readRowField(sessionRow, "status")).toBe("detached");
    expect(sessionRecords.bindingOf(node.id)).toBeNull();

    const olderDiscRow = db.prepare("SELECT status, claimed_node_id FROM discovered_sessions WHERE id = ?").get(olderDisc.id);
    const boundDiscRow = db.prepare("SELECT status, claimed_node_id FROM discovered_sessions WHERE id = ?").get(boundDisc.id);
    expect(readRowField(olderDiscRow, "status")).toBe("active");
    expect(readRowField(olderDiscRow, "claimed_node_id")).toBeNull();
    expect(readRowField(boundDiscRow, "status")).toBe("active");
    expect(readRowField(boundDiscRow, "claimed_node_id")).toBeNull();

    const evRow = db.prepare("SELECT seq, type, rig_id, node_id, created_at FROM events WHERE seq = ?").get(persisted.seq);
    expect(readRowField(evRow, "type")).toBe("session.detached");
    expect(readRowField(evRow, "rig_id")).toBe(rig.id);
    expect(readRowField(evRow, "node_id")).toBe(node.id);
    expect(readRowField(evRow, "created_at")).toBe(persisted.createdAt);
  });

  it("unbound commit with releaseSessionClaim=true detaches only that row, keeps binding, and releases only that session's claim", () => {
    const { db, storage, sessionRecords, rig, node, older, olderName, boundName, olderDisc, boundDisc } = seedDetachFixture();

    storage.commitSessionDetach({
      rigId: rig.id,
      nodeId: node.id,
      sessionId: older.id,
      sessionName: olderName,
      clearBindingAndNodeClaim: false,
      releaseSessionClaim: true,
    });

    expect(readRowField(db.prepare("SELECT status FROM sessions WHERE id = ?").get(older.id), "status")).toBe("detached");
    expect(sessionRecords.bindingOf(node.id)?.tmuxSession).toBe(boundName);
    expect(readRowField(db.prepare("SELECT status, claimed_node_id FROM discovered_sessions WHERE id = ?").get(olderDisc.id), "status")).toBe("active");
    expect(readRowField(db.prepare("SELECT status, claimed_node_id FROM discovered_sessions WHERE id = ?").get(olderDisc.id), "claimed_node_id")).toBeNull();
    expect(readRowField(db.prepare("SELECT status, claimed_node_id FROM discovered_sessions WHERE id = ?").get(boundDisc.id), "status")).toBe("claimed");
    expect(readRowField(db.prepare("SELECT status, claimed_node_id FROM discovered_sessions WHERE id = ?").get(boundDisc.id), "claimed_node_id")).toBe(node.id);
  });

  it("unbound commit with releaseSessionClaim=false detaches the row and leaves both binding and discovery claim untouched", () => {
    const { db, storage, sessionRecords, rig, node, older, olderName, boundName, olderDisc } = seedDetachFixture();

    storage.commitSessionDetach({
      rigId: rig.id,
      nodeId: node.id,
      sessionId: older.id,
      sessionName: olderName,
      clearBindingAndNodeClaim: false,
      releaseSessionClaim: false,
    });

    expect(readRowField(db.prepare("SELECT status FROM sessions WHERE id = ?").get(older.id), "status")).toBe("detached");
    expect(sessionRecords.bindingOf(node.id)?.tmuxSession).toBe(boundName);
    expect(readRowField(db.prepare("SELECT status, claimed_node_id FROM discovered_sessions WHERE id = ?").get(olderDisc.id), "status")).toBe("claimed");
    expect(readRowField(db.prepare("SELECT status, claimed_node_id FROM discovered_sessions WHERE id = ?").get(olderDisc.id), "claimed_node_id")).toBe(node.id);
  });

  it("atomicity/rollback: when event insertion aborts, session status, binding, and discovery claim all roll back", () => {
    const { db, storage, sessionRecords, rig, node, latest, boundName, boundDisc } = seedDetachFixture();
    db.exec("CREATE TRIGGER abort_detach_event BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'abort_detach_event'); END");

    expect(() => storage.commitSessionDetach({
      rigId: rig.id,
      nodeId: node.id,
      sessionId: latest.id,
      sessionName: boundName,
      clearBindingAndNodeClaim: true,
      releaseSessionClaim: false,
    })).toThrow("abort_detach_event");

    expect(readRowField(db.prepare("SELECT status FROM sessions WHERE id = ?").get(latest.id), "status")).toBe("running");
    expect(sessionRecords.bindingOf(node.id)?.tmuxSession).toBe(boundName);
    expect(readRowField(db.prepare("SELECT status, claimed_node_id FROM discovered_sessions WHERE id = ?").get(boundDisc.id), "status")).toBe("claimed");
    expect(readRowField(db.prepare("SELECT status, claimed_node_id FROM discovered_sessions WHERE id = ?").get(boundDisc.id), "claimed_node_id")).toBe(node.id);
  });

  it("composeRigLifecycleService wires SqliteRigLifecycleStorage and notifies subscribers end-to-end on unclaimSession", async () => {
    const { db, composedRigRepo, sessionRecords, discoveryRepo, rig, node, latest, boundName } = seedDetachFixture();
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const delivered: PersistedEvent[] = [];
    eventBus.subscribe((ev) => { delivered.push(ev); });

    const service = composeRigLifecycleService(composedRigRepo, {
      db,
      sessionRecords,
      discoveryRepo,
      eventBus,
      rigRecords: new SqliteRigRecords(db, composedRigRepo),
      rigDirectory: new SqliteRigDirectory(db),
      queueRepo: composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock }),
      host: fixedHostEnvironment(),
    });

    const result = await service.unclaimSession(latest.id);
    expect(result.ok).toBe(true);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      type: "session.detached",
      rigId: rig.id,
      nodeId: node.id,
      sessionName: boundName,
    });
  });
});

describe("workspaces-pocg.9 (S28, U12d): createSqliteInPlaceRestartStore.persistEvent committed-before-heard & rollback invariant", () => {
  it("INVARIANT (committed-before-heard & atomic rollback): appends via appendEventInTransaction without notifying before commit or on rollback", async () => {
    const db = createLifecycleDb();
    const composedRigRepo = composeRigRepository(db);
    const rig = composedRigRepo.repository.createRig("s28-restart-rig");
    const node = composedRigRepo.repository.addNode(rig.id, mintLogicalId("codex"), { runtime: "codex" });
    const eventBus = new EventBus(new SqliteRigEventLog(db));

    const heard: { type: string; inTransaction: boolean }[] = [];
    eventBus.subscribe((ev) => { heard.push({ type: ev.type, inTransaction: db.inTransaction }); });

    const store = createSqliteInPlaceRestartStore(db);
    const restartEvent = {
      type: "seat.restart_in_place_started" as const,
      rigId: rig.id,
      nodeId: node.id,
      logicalId: mintLogicalId("codex"),
      sessionName: "codex@s28-restart-rig",
      pane: "%1",
      paneShape: "shell_backed" as const,
      oldPid: 1234,
      oldStartedAt: null,
      codexHome: "/tmp/codex-home",
      reason: "s28-contract",
      operator: null,
    };

    // 1. Outer rollback: rolls back byte-identically and never notifies subscribers (kills emit-before-commit).
    const beforeRollback = Buffer.from(db.serialize());
    expect(() =>
      db.transaction(() => {
        store.persistEvent(restartEvent);
        expect(heard).toEqual([]);
        throw new Error("outer-rollback");
      })(),
    ).toThrow("outer-rollback");
    await Promise.resolve();
    expect(Buffer.from(db.serialize()).equals(beforeRollback)).toBe(true);
    expect(heard).toEqual([]);

    // 2. Committed persistEvent writes the row without pre-commit notification; post-commit notifySubscribers delivers it.
    const persisted = store.persistEvent(restartEvent);
    expect(heard).toEqual([]);
    expect(persisted).not.toBeNull();
    const persistedEvent = must(persisted);
    expect(persistedEvent.seq).toBeGreaterThan(0);
    expect(persistedEvent.createdAt).toBeTruthy();
    const row = db.prepare("SELECT type, rig_id, node_id, created_at FROM events WHERE seq = ?").get(persistedEvent.seq);
    expect(readRowField(row, "type")).toBe("seat.restart_in_place_started");
    expect(readRowField(row, "rig_id")).toBe(rig.id);
    expect(readRowField(row, "node_id")).toBe(node.id);
    expect(readRowField(row, "created_at")).toBe(persistedEvent.createdAt);

    eventBus.notifySubscribers(persistedEvent);
    expect(heard).toEqual([{ type: "seat.restart_in_place_started", inTransaction: false }]);

    // 3. N1 (verify-qa S28 nit): BEFORE INSERT ON events trigger abort propagates, leaves DB byte-identical, and notifies 0 subscribers (kills M5_RESTART_SWALLOW_INSERT).
    heard.length = 0;
    db.exec(`
      CREATE TEMP TRIGGER fail_restart_events_insert
      BEFORE INSERT ON events
      BEGIN
        SELECT RAISE(ABORT, 'n1 events insert aborted');
      END;
    `);
    const beforeAbort = Buffer.from(db.serialize());
    try {
      expect(() => store.persistEvent(restartEvent)).toThrow("n1 events insert aborted");
      expect(Buffer.from(db.serialize()).equals(beforeAbort)).toBe(true);
    } finally {
      db.exec(`DROP TRIGGER IF EXISTS temp.fail_restart_events_insert;`);
    }
    await Promise.resolve();
    expect(heard).toEqual([]);
  });
});
