import { describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { snapshotListingEntryView, type SnapshotData } from "../src/domain/snapshot-repository.js";
import { buildRestorePlanPreview, previewSessionRows } from "../src/domain/restore-plan-preview.js";
import { rigId as mintRigId, type RigId } from "../src/domain/rig-id.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";
import { usableSnapshot } from "./helpers/usable-snapshot.js";

// workspaces-pocg.15 (slice: Snapshot.createdAt). The column is filled by its DEFAULT (datetime('now')); no producer writes it. Both adapters
// that map a snapshot row carry the stored text verbatim (TimeText): every read path keeps the snapshot and its spelling, and what is served
// (the listing, the restore preview, a restore selection) is the stored text. The two decision readers keep parseSqliteUtcMs on the text,
// exactly as the base: a listing's ageMs and restore's strictly-newer fallback when the selected row was pruned (CoS go, 14:04Z).

const RIG: RigId = mintRigId("rig-1");

function data(): SnapshotData {
  return { rig: { id: RIG, name: "r01", createdAt: timeTextOf("2026-03-23"), updatedAt: timeTextOf("2026-03-23") }, nodes: [], edges: [], sessions: [], checkpoints: {} };
}

function seeded(): Database.Database {
  const db = createFullTestDb();
  db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'r01')").run();
  return db;
}

// Stored as raw SQL, so a row can hold any text a hand or an old writer could have left.
function storeSnapshot(db: Database.Database, id: string, kind: string, createdAt: string): void {
  db.prepare("INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, 'rig-1', ?, ?, ?)").run(id, kind, JSON.stringify(data()), createdAt);
}

const SPELLINGS = [
  ["SQLite's UTC datetime text", "2026-07-02 12:00:00"],
  ["canonical ISO", "2026-07-02T12:00:00.123Z"],
  ["ISO without milliseconds", "2026-07-02T12:00:00Z"],
  ["an offset spelling", "2026-07-02T13:00:00+01:00"],
  ["text with no reading as a moment", "not a time"],
] as const;

describe("Snapshot.createdAt keeps the stored text (workspaces-pocg.15)", () => {
  it("a new snapshot reads back the column DEFAULT in SQLite's own spelling", () => {
    const db = seeded();
    try {
      const created = new SqliteSnapshotRepository(db).createSnapshot(RIG, "manual", data());
      const stored = (db.prepare("SELECT created_at FROM snapshots WHERE id = ?").get(created.id) as { created_at: string }).created_at;
      expect(created.createdAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
      expect(created.createdAt).toBe(stored);
    } finally { db.close(); }
  });

  it.each(SPELLINGS)("a snapshot stored as %s is kept by every read path and served verbatim", (_label, text) => {
    const db = seeded();
    try {
      storeSnapshot(db, "s1", "auto-pre-down", text);
      const repo = new SqliteSnapshotRepository(db);
      expect(repo.getSnapshot("s1")?.createdAt).toBe(text);
      expect(repo.getLatestSnapshot(RIG)?.createdAt).toBe(text);
      expect(repo.findLatestAutoPreDown(RIG)?.createdAt).toBe(text);
      expect(repo.findLatestRestoreUsable(RIG)?.createdAt).toBe(text);
      const listed = repo.listSnapshots(RIG);
      expect(listed.map((s) => s.createdAt)).toEqual([text]);
      const servedEntry = JSON.parse(JSON.stringify(snapshotListingEntryView(must(listed[0])))) as { createdAt: unknown };
      expect(servedEntry.createdAt).toBe(text);
      const records = new SqliteRigRepositoryRecords(db);
      expect(records.latestSnapshotOf(RIG)?.createdAt).toBe(text);
      expect([...records.latestSnapshotOfEachRig()].map((s) => s.createdAt)).toEqual([text]);
      const rig = must(new RigRepository(records).getRig(RIG));
      const snapshot = usableSnapshot(repo.getSnapshot("s1"));
      const preview = buildRestorePlanPreview(rig, snapshot, previewSessionRows(new SqliteSessionRecords(db), rig, snapshot), undefined, Date.now());
      const servedPreview = JSON.parse(JSON.stringify(preview)) as { snapshot: { createdAt: unknown } | null };
      expect(servedPreview.snapshot?.createdAt).toBe(text);
    } finally { db.close(); }
  });

  it.each([
    ["SQLite's UTC datetime text", "2026-07-02 12:00:00", 5000],
    ["ISO without milliseconds", "2026-07-02T12:00:00Z", 5000],
    ["an offset spelling", "2026-07-02T13:00:00+01:00", 5000],
    ["text with no reading as a moment", "not a time", Number.NaN],
  ])("a restore selection of a snapshot stored as %s serves the text and reads its age with parseSqliteUtcMs, as the base", (_label, text, ageMs) => {
    const db = seeded();
    try {
      storeSnapshot(db, "s1", "auto-pre-down", text);
      const outcome = new SqliteSnapshotRepository(db).selectRestoreUsable(RIG, undefined, Date.parse("2026-07-02T12:00:05Z"));
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.selection.createdAt).toBe(text);
      // A text with no reading gives NaN, as at the base (Math.max(0, NaN) is NaN); it is not clamped to 0 and the snapshot is not dropped.
      expect(outcome.selection.ageMs).toBe(ageMs);
    } finally { db.close(); }
  });

  // The selected row is pruned between ranking and the newer-row scan (the "concurrent pruner" branch): only strictly newer timestamps
  // count, compared with parseSqliteUtcMs on both texts. A comparison against a text with no reading is false, so no alternative is offered.
  it.each([
    ["both texts read: the newer row is offered, its text verbatim", "2026-07-02 12:00:00", "2026-07-02 13:00:00", "newer"],
    ["a readable row outranks a row whose text has no reading: no alternative", "not a time", "2026-07-02 13:00:00", null],
    ["the candidate's text has no reading: no alternative", "2026-07-02 12:00:00", "not a time", null],
  ])("restore's strictly-newer fallback with the selected row pruned, %s", (_label, selectedText, candidateText, expected) => {
    const db = seeded();
    try {
      storeSnapshot(db, "selected", "auto-pre-down", selectedText);
      storeSnapshot(db, "newer", "manual", candidateText);
      const repo = new SqliteSnapshotRepository(db);
      const rank = repo.findLatestRestoreUsable.bind(repo);
      vi.spyOn(repo, "findLatestRestoreUsable").mockImplementation((rigId) => {
        const chosen = rank(rigId);
        expect(chosen?.id).toBe(selectedText === "not a time" ? "newer" : "selected");
        db.prepare("DELETE FROM snapshots WHERE id = 'selected'").run();
        return chosen;
      });
      const outcome = repo.selectRestoreUsable(RIG, undefined, Date.parse("2026-07-03T00:00:00Z"));
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.selection.createdAt).toBe(selectedText === "not a time" ? candidateText : selectedText);
      expect(outcome.selection.newerUsableAlternative?.snapshotId ?? null).toBe(expected);
      if (expected) expect(outcome.selection.newerUsableAlternative?.createdAt).toBe(candidateText);
    } finally { db.close(); }
  });
});
