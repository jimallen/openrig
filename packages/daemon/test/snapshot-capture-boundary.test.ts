// S25 (workspaces-pocg.9, U4): SnapshotCaptureStore persistence boundary, rollback, and post-commit notify pins.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { composeRigRepository, type ComposedRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { logicalId as mintLogicalId, type LogicalId } from "../src/domain/logical-id.js";
import type { RigId } from "../src/domain/rig-id.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import type { SnapshotCaptureStore } from "../src/domain/snapshot-capture-store.js";
import type { NodeStartupSnapshot, Snapshot, SnapshotData, SnapshotRepository } from "../src/domain/snapshot-repository.js";
import type { PersistedEvent } from "../src/domain/types.js";

function collectIdentifiersAndStrings(relPath: string): Set<string> {
  const full = fileURLToPath(new URL(`../src/${relPath}`, import.meta.url));
  const sf = ts.createSourceFile(full, readFileSync(full, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const tokens = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) || ts.isStringLiteral(node)) tokens.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return tokens;
}

class InMemorySnapshotCaptureStore implements SnapshotCaptureStore {
  readonly calls: Array<{ rigId: RigId; kind: string; data: SnapshotData }> = [];
  nextSeq = 42;

  sharesConnectionWith(): boolean { return true; }
  isConnectionSharedBy(): boolean { return true; }
  nodeStartupSnapshot(): NodeStartupSnapshot | null { return null; }
  logicalIdOf(): LogicalId | undefined { return undefined; }

  persistSnapshotAndEvent(
    snapshots: Pick<SnapshotRepository, "createSnapshot">,
    rigId: RigId,
    kind: string,
    data: SnapshotData,
  ): { snapshot: Snapshot; persistedEvent: PersistedEvent } {
    this.calls.push({ rigId, kind, data });
    const snapshot = snapshots.createSnapshot(rigId, kind, data);
    const persistedEvent: PersistedEvent = {
      type: "snapshot.created",
      rigId,
      snapshotId: snapshot.id,
      kind,
      seq: this.nextSeq++,
      createdAt: "2026-12-07T00:00:00Z",
    };
    return { snapshot, persistedEvent };
  }
}

describe("S25 (workspaces-pocg.9, U4): SnapshotCaptureStore boundary, rollback, and notify order", () => {
  let db: Database.Database;
  let composedRigRepo: ComposedRigRepository;
  let sessionRecords: SqliteSessionRecords;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let snapshotRepo: SqliteSnapshotRepository;
  let checkpointStore: SqliteCheckpointStore;
  let podRepo: SqlitePodRepository;
  let continuityStates: SqliteContinuityStates;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    composedRigRepo = composeRigRepository(db);
    sessionRecords = new SqliteSessionRecords(db);
    sessionRegistry = new SessionRegistry(sessionRecords);
    eventBus = new EventBus(new SqliteRigEventLog(db));
    snapshotRepo = new SqliteSnapshotRepository(db);
    checkpointStore = new SqliteCheckpointStore(db);
    podRepo = new SqlitePodRepository(db);
    continuityStates = new SqliteContinuityStates(db);
  });

  afterEach(() => {
    db.close();
  });

  it("AST boundary: snapshot-capture domain & SQLite store hold zero persistWithinTransaction identifiers or string literals", () => {
    for (const relPath of [
      "domain/snapshot-capture-store.ts",
      "domain/snapshot-capture.ts",
      "adapters/sqlite-snapshot-capture-store.ts",
    ]) {
      expect(collectIdentifiersAndStrings(relPath).has("persistWithinTransaction"), relPath).toBe(false);
    }
    expect(collectIdentifiersAndStrings("adapters/sqlite-snapshot-capture-store.ts").has("appendEventInTransaction")).toBe(true);
  });

  it("in-memory SnapshotCaptureStore drives SnapshotCapture.captureSnapshot and emits post-commit subscriber notification", () => {
    const rig = composedRigRepo.repository.createRig("s25-mem");
    composedRigRepo.repository.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "terminal", cwd: "/tmp" });

    const fakeStore = new InMemorySnapshotCaptureStore();
    const notifySpy = vi.spyOn(eventBus, "notifySubscribers");

    const capture = new SnapshotCapture({
      store: fakeStore,
      rigRepo: composedRigRepo.repository,
      sessionRegistry,
      sessionRecords,
      eventBus,
      snapshotRepo,
      checkpointStore,
      continuityStates,
      podRepo,
    });

    const snap = capture.captureSnapshot(rig.id, "manual");

    expect(fakeStore.calls).toHaveLength(1);
    expect(fakeStore.calls[0]?.rigId).toBe(rig.id);
    expect(fakeStore.calls[0]?.kind).toBe("manual");
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(notifySpy).toHaveBeenCalledWith({
      type: "snapshot.created",
      rigId: rig.id,
      snapshotId: snap.id,
      kind: "manual",
      seq: 42,
      createdAt: "2026-12-07T00:00:00Z",
    });
  });

  it("SQLite rollback & commit: rolls back snapshot byte-identically with 0 notifications when event insert aborts, then commits atomically when unblocked", () => {
    const rig = composedRigRepo.repository.createRig("s25-sqlite");
    composedRigRepo.repository.addNode(rig.id, mintLogicalId("build.impl"), { runtime: "terminal", cwd: "/tmp" });

    const capture = new SqliteSnapshotCapture({
      db,
      composedRigRepo,
      sessionRegistry,
      sessionRecords,
      eventBus,
      snapshotRepo,
      checkpointStore,
      continuityStates,
      podRepo,
    });

    const received: PersistedEvent[] = [];
    const unsub = eventBus.subscribe((ev) => { received.push(ev); });

    db.exec(`
      CREATE TRIGGER fail_snapshot_event_insert
      BEFORE INSERT ON events
      WHEN NEW.type = 'snapshot.created'
      BEGIN
        SELECT RAISE(ABORT, 'injected snapshot.created insert failure');
      END;
    `);
    const beforeBytes = Buffer.from(db.serialize());

    expect(() => capture.captureSnapshot(rig.id, "manual")).toThrow("injected snapshot.created insert failure");
    expect(Buffer.from(db.serialize()).equals(beforeBytes)).toBe(true);
    expect(received).toEqual([]);
    const snapCountAfterFail = db.prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM snapshots").get();
    expect(snapCountAfterFail?.c).toBe(0);

    db.exec("DROP TRIGGER fail_snapshot_event_insert;");

    const snap = capture.captureSnapshot(rig.id, "manual");
    unsub();

    expect(received).toHaveLength(1);
    expect(received[0]?.type).toBe("snapshot.created");
    const dbEvent = db
      .prepare<[number], { seq: number; rig_id: string | null; type: string; payload: string }>(
        "SELECT seq, rig_id, type, payload FROM events WHERE seq = ?",
      )
      .get(received[0]!.seq);
    expect(dbEvent?.rig_id).toBe(rig.id);
    expect(dbEvent?.type).toBe("snapshot.created");
    expect(JSON.parse(dbEvent!.payload)).toMatchObject({ type: "snapshot.created", rigId: rig.id, snapshotId: snap.id, kind: "manual" });
  });
});
