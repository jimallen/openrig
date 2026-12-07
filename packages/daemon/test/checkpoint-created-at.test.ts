import { describe, expect, it } from "vitest";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { logicalId } from "../src/domain/logical-id.js";
import type { RigId } from "../src/domain/rig-id.js";
import type { NodeId } from "../src/domain/node-id.js";

// workspaces-pocg.15 (slice: Checkpoint.createdAt). The column is filled by its DEFAULT (datetime('now')); no producer writes it and no
// decision reads it. The store reads it back as the stored text, verbatim (TimeText): every read path keeps the checkpoint and its
// spelling, and a captured snapshot copies it byte for byte, whatever the row holds.

interface Seeded { db: Database.Database; store: SqliteCheckpointStore; rigId: RigId; nodeId: NodeId }

function seed(): Seeded {
  const db = createFullTestDb();
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const rig = rigRepo.createRig("r-ckpt");
  const node = rigRepo.addNode(rig.id, logicalId("worker"), { role: "worker", runtime: "claude-code" });
  return { db, store: new SqliteCheckpointStore(db), rigId: rig.id, nodeId: node.id };
}

function storeCreatedAt(db: Database.Database, id: string, text: string): void {
  db.prepare("UPDATE checkpoints SET created_at = ? WHERE id = ?").run(text, id);
}

function capturedCheckpointJson(s: Seeded): string {
  const sessionRecords = new SqliteSessionRecords(s.db);
  const capture = new SnapshotCapture({ db: s.db, podRepo: new SqlitePodRepository(s.db), composedRigRepo: composeRigRepository(s.db),
    sessionRegistry: new SessionRegistry(sessionRecords), sessionRecords, eventBus: new EventBus(new SqliteRigEventLog(s.db)),
    snapshotRepo: new SqliteSnapshotRepository(s.db), checkpointStore: s.store, continuityStates: new SqliteContinuityStates(s.db) });
  const snap = capture.captureSnapshot(s.rigId, "manual");
  // The persisted row, not the returned object: what a later restore or listing reads.
  const row = s.db.prepare("SELECT data FROM snapshots WHERE id = ?").get(snap.id) as { data: string };
  const data = JSON.parse(row.data) as { checkpoints: Record<string, { createdAt: unknown } | null> };
  return JSON.stringify(data.checkpoints[s.nodeId]?.createdAt);
}

describe("Checkpoint.createdAt keeps the stored text (workspaces-pocg.15)", () => {
  it("a new checkpoint reads back the column DEFAULT in SQLite's own spelling", () => {
    const s = seed();
    try {
      const created = s.store.createCheckpoint(s.nodeId, { summary: "s", keyArtifacts: [] });
      expect(created.createdAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
      const stored = (s.db.prepare("SELECT created_at FROM checkpoints WHERE id = ?").get(created.id) as { created_at: string }).created_at;
      expect(created.createdAt).toBe(stored);
    } finally { s.db.close(); }
  });

  it.each([
    ["SQLite's UTC datetime text", "2026-07-02 12:00:00"],
    ["canonical ISO", "2026-07-02T12:00:00.123Z"],
    ["ISO without milliseconds", "2026-07-02T12:00:00Z"],
    ["an offset spelling", "2026-07-02T13:00:00+01:00"],
    ["text with no reading as a moment", "not a time"],
  ])("a checkpoint stored as %s is kept by every read path and copied into a snapshot verbatim", (_label, text) => {
    const s = seed();
    try {
      const created = s.store.createCheckpoint(s.nodeId, { summary: "s", keyArtifacts: [] });
      storeCreatedAt(s.db, created.id, text);
      expect(s.store.getLatestCheckpoint(s.nodeId)?.createdAt).toBe(text);
      expect(s.store.getCheckpointsForNode(s.nodeId).map((c) => c.createdAt)).toEqual([text]);
      expect(s.store.getCheckpointsForRig(s.rigId)[s.nodeId]?.createdAt).toBe(text);
      expect(capturedCheckpointJson(s)).toBe(JSON.stringify(text));
    } finally { s.db.close(); }
  });
});
