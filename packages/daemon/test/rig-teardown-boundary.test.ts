// S24 (workspaces-pocg.9): RigTeardownOrchestrator persistence boundary, rollback, and event-order pins.
// Proves domain/rig-teardown.ts holds zero runInTransaction / persistWithinTransaction identifiers,
// delegates both atomic teardown seat-cleanup transactions behind named RigTeardownStorage methods
// (commitStoppedSeat and commitAlreadyStoppedSeatIfUnchanged), rolls back byte-identically on
// SQLite failures, guards concurrent rebind/supersede during absence probes, and preserves exact
// teardown event order across live, already-stopped, delete, and delete-blocked paths.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { composeRigRepository, type ComposedRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeRigTeardownOrchestrator } from "../src/adapters/sqlite-lifecycle-b-composition.js";
import { SqliteRigTeardownStorage, nodeRigTeardownFiles } from "../src/adapters/sqlite-rig-teardown.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import type { SessionRecords } from "../src/domain/session-records.js";
import type { SeatWriteOutcome } from "../src/domain/seat/seat-writer.js";
import { SqliteSnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import type { SessionPresence } from "../src/domain/seat-terminal.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import {
  RigTeardownOrchestrator,
  type AlreadyStoppedSeatCommit,
  type RigTeardownStorage,
  type StoppedSeatCommit,
} from "../src/domain/rig-teardown.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName, type SessionName } from "../src/domain/session-name.js";
import type { NodeId } from "../src/domain/node-id.js";
import type { RigId } from "../src/domain/rig-id.js";
import type { PersistedEvent } from "../src/domain/rig-event-types.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
function collectIdentifiers(relPath: string): Set<string> {
  const full = fileURLToPath(new URL(`../src/${relPath}`, import.meta.url));
  const sf = ts.createSourceFile(full, readFileSync(full, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const ids: Set<string> = new Set();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) ids.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return ids;
}

class InMemoryRigTeardownStorage implements RigTeardownStorage {
  private readonly onClearBinding: (nodeId: NodeId) => void;
  private readonly onDetachAdopted: (sessionId: string) => void;
  readonly stoppedCommits: StoppedSeatCommit[] = [];
  readonly alreadyStoppedCommits: AlreadyStoppedSeatCommit[] = [];
  readonly detachedSessions: string[] = [];
  unstoppedRows: { id: string; nodeId: NodeId; sessionName: SessionName }[] = [];

  constructor(
    onClearBinding: (nodeId: NodeId) => void = () => { return; },
    onDetachAdopted: (sessionId: string) => void = () => { return; },
  ) {
    this.onClearBinding = onClearBinding;
    this.onDetachAdopted = onDetachAdopted;
  }

  isRigArchived(): boolean { return false; }

  commitStoppedSeat(input: StoppedSeatCommit, sessions: SessionRecords): SeatWriteOutcome {
    this.stoppedCommits.push(input);
    const r = sessions.markIntentionallyStopped(input.sessionId);
    if (!r.ok) return { kind: "refused", reason: r.reason };
    this.onClearBinding(input.nodeId);
    return r.noop === true ? { kind: "noop" } : { kind: "done" };
  }

  commitAlreadyStoppedSeatIfUnchanged(input: AlreadyStoppedSeatCommit, sessions: SessionRecords): boolean {
    this.alreadyStoppedCommits.push(input);
    if (
      this.unstoppedRows.some((current) => current.id === input.sessionId)
      && JSON.stringify(sessions.bindingOf(input.nodeId)) === JSON.stringify(input.expectedBinding)
    ) {
      sessions.markIntentionallyStopped(input.sessionId);
      this.onClearBinding(input.nodeId);
      return true;
    }
    return false;
  }

  detachAdoptedSession(sessionId: string, sessions: SessionRecords): SeatWriteOutcome {
    this.detachedSessions.push(sessionId);
    const r = sessions.markDetached(sessionId);
    if (!r.ok) return { kind: "refused", reason: r.reason };
    this.onDetachAdopted(sessionId);
    return r.noop === true ? { kind: "noop" } : { kind: "done" };
  }

  readonly stoppedRows: string[] = [];
  readonly restoredRows: { sessionId: string; status: string }[] = [];

  stopSessionRow(sessionId: string, sessions: SessionRecords): SeatWriteOutcome {
    this.stoppedRows.push(sessionId);
    const r = sessions.markIntentionallyStopped(sessionId);
    if (!r.ok) return { kind: "refused", reason: r.reason };
    return r.noop === true ? { kind: "noop" } : { kind: "done" };
  }

  restoreDuplicateAfterFailedKill(sessionId: string, status: string, sessions: SessionRecords): SeatWriteOutcome {
    this.restoredRows.push({ sessionId, status });
    const r = sessions.restoreStatus(sessionId, status, { allowDuplicateLiveSameName: true });
    if (!r.ok) return { kind: "refused", reason: r.reason };
    return r.noop === true ? { kind: "noop" } : { kind: "done" };
  }

  unstoppedLatestEndedSessionsOfRig(): { id: string; nodeId: NodeId; sessionName: SessionName }[] {
    return [...this.unstoppedRows];
  }

  otherActiveRigNodeCwds(): { rigId: RigId; runtime: string | null; cwd: string; sessionName: SessionName | null }[] {
    return [];
  }

  distinctNodeCwdsOfRig(): { runtime: string | null; cwd: string | null; sessionName: SessionName | null }[] {
    return [];
  }
}

function makeTmux(opts?: { killResult?: TmuxResult; probe?: SessionPresence | ((name: string) => SessionPresence) }): TmuxAdapter {
  const killResult: TmuxResult = opts?.killResult ?? { ok: true };
  const resolveProbe = (name: string): SessionPresence => {
    if (typeof opts?.probe === "function") return opts.probe(name);
    return opts?.probe ?? { state: "present" };
  };
  return stubOf<TmuxAdapter>({
    killSession: vi.fn(() => Promise.resolve(killResult)),
    probeSession: vi.fn((name: string) => Promise.resolve(resolveProbe(name))),
    hasSession: vi.fn((name: string) => Promise.resolve(resolveProbe(name).state === "present")),
    createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    listSessions: vi.fn(() => Promise.resolve([])),
    listWindows: vi.fn(() => Promise.resolve([])),
    listPanes: vi.fn(() => Promise.resolve([])),
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    getPanePid: vi.fn(() => Promise.resolve(null)),
    getPaneCommand: vi.fn(() => Promise.resolve(null)),
    capturePaneContent: vi.fn(() => Promise.resolve(null)),
  });
}

describe("S24 (workspaces-pocg.9): RigTeardownStorage boundary, rollback, and event order", () => {
  let db: Database.Database;
  let composedRigRepo: ComposedRigRepository;
  let rigRepo: RigRepository;
  let sessionRecords: SqliteSessionRecords;
  let registry: SessionRegistry;
  let eventBus: EventBus;
  let rigRecords: SqliteRigRecords;
  let snapshotCapture: SqliteSnapshotCapture;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    composedRigRepo = composeRigRepository(db);
    rigRepo = composedRigRepo.repository;
    sessionRecords = new SqliteSessionRecords(db);
    registry = new SessionRegistry(sessionRecords);
    eventBus = new EventBus(new SqliteRigEventLog(db));
    rigRecords = new SqliteRigRecords(db, composedRigRepo);
    snapshotCapture = new SqliteSnapshotCapture({
      db,
      composedRigRepo,
      sessionRegistry: registry,
      sessionRecords,
      snapshotRepo: new SqliteSnapshotRepository(db),
      checkpointStore: new SqliteCheckpointStore(db),
      eventBus,
      podRepo: new SqlitePodRepository(db),
      continuityStates: new SqliteContinuityStates(db),
    });
  });

  afterEach(() => {
    db.close();
  });

  function seedRunningSeat(rigName = "s24-rig", seatName = "build-impl@s24-rig") {
    const rig = rigRepo.createRig(rigName);
    const node = rigRepo.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "terminal", cwd: "/tmp" });
    const session = registry.registerSession(node.id, mintSessionName(seatName));
    forceSessionStatus(registry, session.id, "running");
    seedSeatBinding(registry, node.id, { attachmentType: "tmux", tmuxSession: seatName, tmuxWindow: "0", tmuxPane: "%1" });
    return { rig, node, session, seatName: mintSessionName(seatName) };
  }

  function eventTypesInDb(): string[] {
    return db
      .prepare<[], { type: string }>("SELECT type FROM events ORDER BY seq ASC")
      .all()
      .map((r) => r.type);
  }

  it("AST boundary: domain/rig-teardown.ts holds zero runInTransaction or persistWithinTransaction identifiers and uses named atomic commit methods", () => {
    const ids = collectIdentifiers("domain/rig-teardown.ts");
    expect(ids.has("runInTransaction")).toBe(false);
    expect(ids.has("persistWithinTransaction")).toBe(false);
    expect(ids.has("commitStoppedSeat")).toBe(true);
    expect(ids.has("commitAlreadyStoppedSeatIfUnchanged")).toBe(true);
  });

  it("in-memory RigTeardownStorage drives both commitStoppedSeat (live) and commitAlreadyStoppedSeatIfUnchanged (ended) without SQLite storage", async () => {
    const { rig, node, session, seatName } = seedRunningSeat("s24-mem", "build-impl@s24-mem");
    const fakeStorage = new InMemoryRigTeardownStorage(
      (nodeId) => { sessionRecords.clearBinding(nodeId); },
      (sessionId) => { sessionRecords.markDetached(sessionId); },
    );
    const orchestrator = new RigTeardownOrchestrator({ platform: process.platform,
      storage: fakeStorage,
      files: nodeRigTeardownFiles,
      rigRepo,
      rigRecords,
      sessionRecords,
      eventBus,
      snapshotCapture,
      tmuxAdapter: makeTmux({
        killResult: { ok: true },
        probe: (name) => (name === seatName ? { state: "present" } : { state: "absent" }),
      }),
    });

    const liveRes = await orchestrator.teardown(rig.id);
    expect(liveRes.sessionsKilled).toBe(1);
    expect(fakeStorage.stoppedCommits).toEqual([{ sessionId: session.id, nodeId: node.id }]);
    expect(sessionRecords.bindingOf(node.id)).toBeNull();

    // Second seat: already exited, intentionally_stopped=0, binding still present, pane absent -> recordAlreadyStoppedIntent path
    const { rig: rig2, node: node2, session: session2, seatName: seatName2 } = seedRunningSeat("s24-mem-ended", "build-impl@s24-mem-ended");
    forceSessionStatus(registry, session2.id, "exited");
    const bindingBefore = sessionRecords.bindingOf(node2.id);
    fakeStorage.unstoppedRows = [{ id: session2.id, nodeId: node2.id, sessionName: seatName2 }];

    const endedRes = await orchestrator.teardown(rig2.id);
    expect(endedRes.alreadyStopped).toBe(true);
    expect(fakeStorage.alreadyStoppedCommits).toEqual([
      { rigId: rig2.id, sessionId: session2.id, nodeId: node2.id, expectedBinding: bindingBefore },
    ]);
    expect(sessionRecords.bindingOf(node2.id)).toBeNull();
    const row2 = db.prepare<[string], { intentionally_stopped: number }>("SELECT intentionally_stopped FROM sessions WHERE id = ?").get(session2.id);
    expect(row2?.intentionally_stopped).toBe(1);
  });

  it("SQLite rollback: commitStoppedSeat rolls back markIntentionallyStopped byte-identically when clearBinding aborts", () => {
    const { node, session } = seedRunningSeat("s24-rb1", "build-impl@s24-rb1");
    db.exec(`
      CREATE TRIGGER fail_clear_binding_rb1
      BEFORE DELETE ON bindings
      BEGIN
        SELECT RAISE(ABORT, 'injected clearBinding failure rb1');
      END;
    `);
    const storage = new SqliteRigTeardownStorage(db);
    const beforeBytes = Buffer.from(db.serialize());

    expect(() => { storage.commitStoppedSeat({ sessionId: session.id, nodeId: node.id }, sessionRecords); }).toThrow(
      "injected clearBinding failure rb1",
    );
    expect(Buffer.from(db.serialize()).equals(beforeBytes)).toBe(true);
    const row = db.prepare<[string], { status: string; intentionally_stopped: number }>("SELECT status, intentionally_stopped FROM sessions WHERE id = ?").get(session.id);
    expect(row).toEqual({ status: "running", intentionally_stopped: 0 });
    expect(sessionRecords.bindingOf(node.id)).not.toBeNull();
  });

  it("SQLite rollback & race guards: commitAlreadyStoppedSeatIfUnchanged rolls back on clearBinding failure, refuses rebind/supersede, and commits when unchanged", () => {
    // 1. Trigger failure -> byte-identical rollback
    const { rig: rigA, node: nodeA, session: sessA } = seedRunningSeat("s24-rb2a", "build-impl@s24-rb2a");
    forceSessionStatus(registry, sessA.id, "exited");
    const bindingA = sessionRecords.bindingOf(nodeA.id);
    db.exec(`
      CREATE TRIGGER fail_clear_binding_rb2
      BEFORE DELETE ON bindings
      BEGIN
        SELECT RAISE(ABORT, 'injected clearBinding failure rb2');
      END;
    `);
    const storage = new SqliteRigTeardownStorage(db);
    const beforeA = Buffer.from(db.serialize());
    expect(() =>
      storage.commitAlreadyStoppedSeatIfUnchanged(
        { rigId: rigA.id, sessionId: sessA.id, nodeId: nodeA.id, expectedBinding: bindingA },
        sessionRecords,
      ),
    ).toThrow("injected clearBinding failure rb2");
    expect(Buffer.from(db.serialize()).equals(beforeA)).toBe(true);
    db.exec("DROP TRIGGER fail_clear_binding_rb2;");

    // 2. Concurrent rebind during probe await -> returns false and leaves new binding + session untouched
    const { rig: rigB, node: nodeB, session: sessB } = seedRunningSeat("s24-rb2b", "build-impl@s24-rb2b");
    forceSessionStatus(registry, sessB.id, "exited");
    const staleBindingB = sessionRecords.bindingOf(nodeB.id);
    seedSeatBinding(registry, nodeB.id, { attachmentType: "tmux", tmuxSession: "build-impl@s24-rb2b", tmuxWindow: "1", tmuxPane: "%99" });
    const beforeB = Buffer.from(db.serialize());
    expect(
      storage.commitAlreadyStoppedSeatIfUnchanged(
        { rigId: rigB.id, sessionId: sessB.id, nodeId: nodeB.id, expectedBinding: staleBindingB },
        sessionRecords,
      ),
    ).toBe(false);
    expect(Buffer.from(db.serialize()).equals(beforeB)).toBe(true);

    // 3. Concurrent newer session row (supersede) -> returns false and writes nothing
    const { rig: rigC, node: nodeC, session: sessC, seatName: seatNameC } = seedRunningSeat("s24-rb2c", "build-impl@s24-rb2c");
    forceSessionStatus(registry, sessC.id, "exited");
    const bindingC = sessionRecords.bindingOf(nodeC.id);
    registry.registerSession(nodeC.id, seatNameC);
    const beforeC = Buffer.from(db.serialize());
    expect(
      storage.commitAlreadyStoppedSeatIfUnchanged(
        { rigId: rigC.id, sessionId: sessC.id, nodeId: nodeC.id, expectedBinding: bindingC },
        sessionRecords,
      ),
    ).toBe(false);
    expect(Buffer.from(db.serialize()).equals(beforeC)).toBe(true);

    // 4. Unchanged binding & still latest unstopped ended session -> commits atomically
    expect(
      storage.commitAlreadyStoppedSeatIfUnchanged(
        { rigId: rigA.id, sessionId: sessA.id, nodeId: nodeA.id, expectedBinding: bindingA },
        sessionRecords,
      ),
    ).toBe(true);
    const rowA = db.prepare<[string], { intentionally_stopped: number }>("SELECT intentionally_stopped FROM sessions WHERE id = ?").get(sessA.id);
    expect(rowA?.intentionally_stopped).toBe(1);
    expect(sessionRecords.bindingOf(nodeA.id)).toBeNull();
  });

  it("event order: preserves exact DB + subscriber event order for stop, delete, delete-blocked, and already-stopped paths", async () => {
    // 1. Live teardown (stop only): snapshot.created -> rig.stopped
    const { rig: rigStop } = seedRunningSeat("s24-ev-stop", "build-impl@s24-ev-stop");
    const subStop: string[] = [];
    const unsub1 = eventBus.subscribe((ev: PersistedEvent) => { subStop.push(ev.type); });
    const tdStop = composeRigTeardownOrchestrator(composedRigRepo, { platform: process.platform,
      db,
      sessionRecords,
      eventBus,
      snapshotCapture,
      rigRecords,
      tmuxAdapter: makeTmux({ killResult: { ok: true } }),
    });
    const rStop = await tdStop.teardown(rigStop.id);
    unsub1();
    expect(rStop.sessionsKilled).toBe(1);
    expect(rStop.deleted).toBe(false);
    expect(subStop).toEqual(["snapshot.created", "rig.stopped"]);
    expect(eventTypesInDb().slice(-2)).toEqual(["snapshot.created", "rig.stopped"]);

    // 2. Live teardown (--delete): snapshot.created -> rig.deleted (no rig.stopped)
    const { rig: rigDel } = seedRunningSeat("s24-ev-del", "build-impl@s24-ev-del");
    const subDel: string[] = [];
    const unsub2 = eventBus.subscribe((ev: PersistedEvent) => { subDel.push(ev.type); });
    const rDel = await tdStop.teardown(rigDel.id, { delete: true });
    unsub2();
    expect(rDel.deleted).toBe(true);
    expect(subDel).toEqual(["snapshot.created", "rig.deleted"]);
    expect(eventTypesInDb().slice(-2)).toEqual(["snapshot.created", "rig.deleted"]);

    // 3. Live teardown (--delete with kill failure): snapshot.created ONLY (deleteBlocked, no rig.deleted, no rig.stopped)
    const { rig: rigBlocked } = seedRunningSeat("s24-ev-blocked", "build-impl@s24-ev-blocked");
    const subBlocked: string[] = [];
    const unsub3 = eventBus.subscribe((ev: PersistedEvent) => { subBlocked.push(ev.type); });
    const tdFail = composeRigTeardownOrchestrator(composedRigRepo, { platform: process.platform,
      db,
      sessionRecords,
      eventBus,
      snapshotCapture,
      rigRecords,
      tmuxAdapter: makeTmux({ killResult: { ok: false, code: "kill_failed", message: "boom" } }),
    });
    const rBlocked = await tdFail.teardown(rigBlocked.id, { delete: true });
    unsub3();
    expect(rBlocked.deleteBlocked).toBe(true);
    expect(rBlocked.deleted).toBe(false);
    expect(subBlocked).toEqual(["snapshot.created"]);
    expect(eventTypesInDb().slice(-1)).toEqual(["snapshot.created"]);

    // 4. Already-stopped teardown (stop vs delete): rig.stopped vs rig.deleted
    const rigAlready = rigRepo.createRig("s24-ev-already");
    const subAlready: string[] = [];
    const unsub4 = eventBus.subscribe((ev: PersistedEvent) => { subAlready.push(ev.type); });
    const rAlreadyStop = await tdStop.teardown(rigAlready.id);
    expect(rAlreadyStop.alreadyStopped).toBe(true);
    expect(subAlready).toEqual(["rig.stopped"]);
    subAlready.length = 0;
    const rAlreadyDel = await tdStop.teardown(rigAlready.id, { delete: true });
    unsub4();
    expect(rAlreadyDel.alreadyStopped).toBe(true);
    expect(rAlreadyDel.deleted).toBe(true);
    expect(subAlready).toEqual(["rig.deleted"]);

    // 5. Live teardown (stop only) with a kill failure (workspaces-ac3z): the rig is still running, so the log records
    // rig.stop_partial with the count and never rig.stopped.
    const { rig: rigPartial } = seedRunningSeat("s24-ev-partial", "build-impl@s24-ev-partial");
    const subPartial: PersistedEvent[] = [];
    const unsub5 = eventBus.subscribe((ev: PersistedEvent) => { subPartial.push(ev); });
    const rPartial = await tdFail.teardown(rigPartial.id);
    unsub5();
    expect(rPartial.deleted).toBe(false);
    expect(subPartial.map((ev) => ev.type)).toEqual(["snapshot.created", "rig.stop_partial"]);
    expect(subPartial[1]).toMatchObject({ type: "rig.stop_partial", rigId: rigPartial.id, killFailures: 1 });
    expect(eventTypesInDb().slice(-2)).toEqual(["snapshot.created", "rig.stop_partial"]);
    const stored = db.prepare<[string], { payload: string }>("SELECT payload FROM events WHERE type = 'rig.stop_partial' AND rig_id = ?").get(rigPartial.id);
    expect(JSON.parse(must(stored).payload)).toMatchObject({ rigId: rigPartial.id, killFailures: 1 });
    expect(must(db.prepare<[string], { n: number }>("SELECT COUNT(*) AS n FROM events WHERE type = 'rig.stopped' AND rig_id = ?").get(rigPartial.id)).n).toBe(0);
  });
});
