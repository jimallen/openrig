import { timeTextOf } from "../src/domain/time-values.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { snapshotsSchema } from "../src/db/migrations/004_snapshots.js";
import type { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import type { SnapshotData } from "../src/domain/snapshot-repository.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";
import { usableSnapshotData } from "./helpers/usable-snapshot.js";

function setupDb(): Database.Database {
  const db = createDb();
  migrate(db, [coreSchema, snapshotsSchema]);
  return db;
}

function sampleData(): SnapshotData {
  return {
    rig: { id: mintRigId("rig-1"), name: "r01", createdAt: timeTextOf("2026-03-23"), updatedAt: timeTextOf("2026-03-23") },
    nodes: [],
    edges: [],
    sessions: [],
    checkpoints: {},
  };
}

describe("SnapshotRepository", () => {
  let db: Database.Database;
  let repo: SnapshotRepository;

  beforeEach(() => {
    db = setupDb();
    repo = new SqliteSnapshotRepository(db);
  });

  afterEach(() => {
    db.close();
  });

  it("createSnapshot persists and returns Snapshot with parsed data, status, createdAt", () => {
    const snap = repo.createSnapshot(mintRigId("rig-1"), "manual", sampleData());

    expect(snap.id).toBeDefined();
    expect(snap.rigId).toBe("rig-1");
    expect(snap.kind).toBe("manual");
    expect(snap.status).toBe("complete");
    expect(snap.createdAt).toBeDefined();
    expect(usableSnapshotData(snap).rig.name).toBe("r01");
    expect(usableSnapshotData(snap).checkpoints).toEqual({});
  });

  it("getSnapshot returns snapshot with parsed SnapshotData + status + createdAt", () => {
    const created = repo.createSnapshot(mintRigId("rig-1"), "manual", sampleData());
    const fetched = repo.getSnapshot(created.id);

    expect(fetched).not.toBeNull();
    expect(must(fetched).id).toBe(created.id);
    expect(must(fetched).status).toBe("complete");
    expect(must(fetched).createdAt).toBe(created.createdAt);
    expect(usableSnapshotData(fetched).rig.name).toBe("r01");
  });

  it("getSnapshot nonexistent -> null", () => {
    expect(repo.getSnapshot("nonexistent")).toBeNull();
  });

  it("getLatestSnapshot: explicit timestamps, returns newest", () => {
    db.prepare(
      "INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run("snap-old", "rig-1", "manual", JSON.stringify(sampleData()), "2026-03-23 01:00:00");
    db.prepare(
      "INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run("snap-new", "rig-1", "manual", JSON.stringify(sampleData()), "2026-03-23 03:00:00");
    db.prepare(
      "INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run("snap-mid", "rig-1", "manual", JSON.stringify(sampleData()), "2026-03-23 02:00:00");

    const latest = repo.getLatestSnapshot(mintRigId("rig-1"));
    expect(latest).not.toBeNull();
    expect(must(latest).id).toBe("snap-new");
  });

  it("same-second snapshots select and retain the last inserted capture", () => {
    const insert = db.prepare("INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, 'rig-1', 'auto-pre-down', ?, '2026-09-30 01:00:00')");
    insert.run("snap-z-first", JSON.stringify(sampleData()));
    insert.run("snap-a-second", JSON.stringify(sampleData()));
    expect(repo.getLatestSnapshot(mintRigId("rig-1"))?.id).toBe("snap-a-second");
    expect(repo.findLatestAutoPreDown(mintRigId("rig-1"))?.id).toBe("snap-a-second");
    expect(repo.findLatestRestoreUsable(mintRigId("rig-1"))?.id).toBe("snap-a-second");
    expect(repo.listSnapshots(mintRigId("rig-1")).map(s => s.id)).toEqual(["snap-a-second", "snap-z-first"]);
    expect(repo.pruneSnapshotsByKind(mintRigId("rig-1"), "auto-pre-down", 1)).toBe(1);
    expect(repo.getSnapshot("snap-a-second")).not.toBeNull();
  });

  it("same-second explicit selection discloses a newer usable insertion", () => {
    const insert = db.prepare("INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, 'rig-1', 'manual', ?, '2026-09-30 01:00:00')");
    insert.run("snap-z-first", JSON.stringify(sampleData()));
    insert.run("snap-a-second", JSON.stringify(sampleData()));
    const outcome = repo.selectRestoreUsable(mintRigId("rig-1"), "snap-z-first");
    expect(outcome.ok && outcome.selection.newerUsableAlternative?.snapshotId).toBe("snap-a-second");
  });

  it.each(["not-a-moment", "", "2026-02-31 00:00:00", "2026-02-31T12:00:00+01:00", 123])("ranks an unreadable restore timestamp (%s) after a readable source", (unreadableTime) => {
    const insert = db.prepare("INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, 'rig-1', ?, ?, ?)");
    insert.run("good-manual", "manual", JSON.stringify(sampleData()), "2026-09-30 01:00:00");
    insert.run("bad-auto", "auto-pre-down", JSON.stringify(sampleData()), unreadableTime);

    expect(repo.findLatestRestoreUsable(mintRigId("rig-1"))?.id).toBe("good-manual");
    const explicit = repo.selectRestoreUsable(mintRigId("rig-1"), "bad-auto");
    expect(explicit.ok && explicit.snapshot.id).toBe("bad-auto");
    const automatic = repo.selectRestoreUsable(mintRigId("rig-1"));
    expect(automatic.ok && automatic.snapshot.id).toBe("good-manual");
    expect(automatic.ok && automatic.selection.newerUsableAlternative).toBeNull();
  });

  it("keeps an unreadable-time snapshot as an automatic last resort", () => {
    db.prepare("INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES ('only-bad-time', 'rig-1', 'auto-pre-down', ?, 'not-a-moment')")
      .run(JSON.stringify(sampleData()));
    expect(repo.findLatestRestoreUsable(mintRigId("rig-1"))?.id).toBe("only-bad-time");
    const selected = repo.selectRestoreUsable(mintRigId("rig-1"));
    expect(selected.ok && selected.snapshot.id).toBe("only-bad-time");
    expect(selected.ok && selected.selection.ageMs).toBeNaN();
  });

  it("keeps stored-text ordering when valid SQLite and ISO capture times are mixed", () => {
    const insert = db.prepare("INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, 'rig-1', 'auto-periodic', ?, ?)");
    insert.run("sqlite-noon", JSON.stringify(sampleData()), "2026-07-02 12:00:00");
    insert.run("iso-eleven", JSON.stringify(sampleData()), "2026-07-02T11:00:00Z");

    expect(repo.findLatestRestoreUsable(mintRigId("rig-1"))?.id).toBe("iso-eleven");
    const explicit = repo.selectRestoreUsable(mintRigId("rig-1"), "sqlite-noon");
    expect(explicit.ok && explicit.selection.newerUsableAlternative?.snapshotId).toBe("iso-eleven");
  });

  it.each([
    ["offset", "2026-03-01T12:00:00.1234+01:00"],
    ["UTC", "2026-03-01T11:00:00.1234Z"],
  ])("keeps an ISO %s spelling with extended fractional seconds readable for ranking", (_label, createdAt) => {
    const insert = db.prepare("INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, 'rig-1', ?, ?, ?)");
    insert.run("offset-manual", "manual", JSON.stringify(sampleData()), createdAt);
    insert.run("bad-auto", "auto-pre-down", JSON.stringify(sampleData()), "not-a-moment");
    expect(repo.findLatestRestoreUsable(mintRigId("rig-1"))?.id).toBe("offset-manual");
  });

  it("same-second unscoped pruning also preserves the newest capture", () => {
    const insert = db.prepare("INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, 'rig-1', 'manual', ?, '2026-09-30 01:00:00')");
    insert.run("snap-z-first", JSON.stringify(sampleData()));
    insert.run("snap-a-second", JSON.stringify(sampleData()));
    expect(repo.pruneSnapshots(mintRigId("rig-1"), 1)).toBe(1);
    expect(repo.getSnapshot("snap-a-second")).not.toBeNull();
  });

  it("restore selection skips malformed JSON without hiding corrupt generic reads", () => {
    const good = repo.createSnapshot(mintRigId("rig-1"), "auto-pre-down", sampleData());
    db.prepare("INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES ('corrupt', 'rig-1', 'manual', '{broken', '2099-01-01 00:00:00')").run();
    const selection = repo.selectRestoreUsable(mintRigId("rig-1"));
    expect(selection.ok && selection.snapshot.id).toBe(good.id);
    expect(selection.ok && selection.selection.newerUsableAlternative).toBeNull();
    expect(repo.selectRestoreUsable(mintRigId("rig-1"), "corrupt")).toEqual(expect.objectContaining({ ok: false, code: "snapshot_unusable" }));
    // OF-51: the generic listing does not hide the corrupt row (this row's original point) and does not throw for it either:
    // it names it, flagged unreadable, beside the readable one.
    const listed = repo.listSnapshots(mintRigId("rig-1"));
    expect(listed.map((s) => [s.id, "unreadable" in s])).toEqual([["corrupt", true], [good.id, false]]);
    expect(() => repo.getSnapshot("corrupt")).toThrow(/damaged/);
  });

  it("malformed nested roster data cannot throw or block a healthy fallback", () => {
    const good = repo.createSnapshot(mintRigId("rig-1"), "manual", sampleData());
    db.prepare("UPDATE snapshots SET created_at = '2026-01-01 00:00:00' WHERE id = ?").run(good.id);
    const malformed = sampleData();
    Reflect.set(malformed, "topologyRoster", null);
    const bad = repo.createSnapshot(mintRigId("rig-1"), "auto-pre-down", malformed);
    expect(repo.findLatestRestoreUsable(mintRigId("rig-1"))?.id).toBe(good.id);
    expect(repo.selectRestoreUsable(mintRigId("rig-1"), bad.id)).toEqual(expect.objectContaining({ ok: false, code: "snapshot_unusable" }));
    expect(repo.selectRestoreUsable(mintRigId("rig-1")).ok).toBe(true);
  });

  it("same-second alternative discovery skips damaged rows before and after the newest usable insertion", () => {
    const insert = db.prepare("INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, 'rig-1', 'manual', ?, '2026-09-30 01:00:00')");
    insert.run("snap-z-first", JSON.stringify(sampleData()));
    insert.run("broken-json-middle", "{broken");
    insert.run("bad-roster-middle", JSON.stringify({ ...sampleData(), topologyRoster: null }));
    insert.run("snap-a-second", JSON.stringify(sampleData()));
    insert.run("broken-json-last", "{broken");
    const explicit = repo.selectRestoreUsable(mintRigId("rig-1"), "snap-z-first");
    expect(explicit.ok && explicit.selection.newerUsableAlternative?.snapshotId).toBe("snap-a-second");
    const automatic = repo.selectRestoreUsable(mintRigId("rig-1"));
    expect(automatic.ok && automatic.snapshot.id).toBe("snap-a-second");
    expect(automatic.ok && automatic.selection.newerUsableAlternative).toBeNull();
    // OF-51: both damaged JSON rows are named in the listing, flagged; the well-formed-but-unusable one is a normal row.
    const listed = repo.listSnapshots(mintRigId("rig-1"));
    expect(listed.filter((s) => "unreadable" in s).map((s) => s.id).sort()).toEqual(["broken-json-last", "broken-json-middle"]);
    expect(listed).toHaveLength(5);
  });

  it.each([false, true])("a second SQLite writer pruning the selected row preserves strict newer fallback (newer: %s)", (hasNewer) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-phase-"));
    const file = path.join(directory, "snapshots.db");
    const reader = createDb(file);
    const writer = createDb(file);
    const selectionRepo = new SqliteSnapshotRepository(reader);
    let restorePhase = () => { return; };
    try {
      migrate(reader, [coreSchema, snapshotsSchema]);
      writer.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'r01')").run();
      const insert = writer.prepare("INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, 'rig-1', ?, ?, ?)");
      insert.run("older-last", "manual", JSON.stringify(sampleData()), "2025-01-01 00:00:00");
      insert.run("older", "manual", JSON.stringify(sampleData()), "2026-01-01 00:00:00");
      insert.run("selected", "auto-pre-down", JSON.stringify(sampleData()), "2026-02-01 00:00:00");
      insert.run("same-second", "manual", JSON.stringify(sampleData()), "2026-02-01 00:00:00");
      if (hasNewer) insert.run("strictly-newer", "manual", JSON.stringify(sampleData()), "2026-03-01 00:00:00");
      const select = selectionRepo.findLatestRestoreUsable.bind(selectionRepo);
      const phase = vi.spyOn(selectionRepo, "findLatestRestoreUsable").mockImplementation((rigId) => {
        const actual = select(rigId);
        expect(actual?.id).toBe("selected");
        writer.prepare("DELETE FROM snapshots WHERE id = ?").run(must(actual).id);
        return actual;
      });
      restorePhase = () => { phase.mockRestore(); };
      const outcome = selectionRepo.selectRestoreUsable(mintRigId("rig-1"));
      expect(outcome.ok && outcome.snapshot.id).toBe("selected");
      expect(outcome.ok && outcome.selection.newerUsableAlternative?.snapshotId).toBe(hasNewer ? "strictly-newer" : undefined);
      expect(outcome.ok && outcome.selection.newerUsableAlternative).toEqual(hasNewer ? expect.objectContaining({ snapshotId: "strictly-newer" }) : null);
      expect(writer.prepare("SELECT id FROM snapshots WHERE id = 'selected'").get()).toBeUndefined();
    } finally {
      restorePhase();
      writer.close();
      reader.close();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("a pruned last-resort unreadable source yields to a newly readable source", () => {
    const insert = db.prepare("INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, 'rig-1', ?, ?, ?)");
    insert.run("bad-last-resort", "auto-pre-down", JSON.stringify(sampleData()), "2026-02-31T12:00:00+01:00");
    const rank = repo.findLatestRestoreUsable.bind(repo);
    vi.spyOn(repo, "findLatestRestoreUsable").mockImplementation((rigId) => {
      const selected = rank(rigId);
      expect(selected?.id).toBe("bad-last-resort");
      db.prepare("DELETE FROM snapshots WHERE id = 'bad-last-resort'").run();
      insert.run("readable-now", "manual", JSON.stringify(sampleData()), "2026-03-01 00:00:00");
      return selected;
    });

    const outcome = repo.selectRestoreUsable(mintRigId("rig-1"));
    expect(outcome.ok && outcome.snapshot.id).toBe("bad-last-resort");
    expect(outcome.ok && outcome.selection.newerUsableAlternative?.snapshotId).toBe("readable-now");
  });

  it("getLatestSnapshot with no snapshots -> null", () => {
    expect(repo.getLatestSnapshot(mintRigId("rig-1"))).toBeNull();
  });

  it("listSnapshots returns in created_at DESC order (newest first)", () => {
    db.prepare(
      "INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run("s1", "rig-1", "manual", "{}", "2026-03-23 01:00:00");
    db.prepare(
      "INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run("s2", "rig-1", "pre_restore", "{}", "2026-03-23 02:00:00");
    db.prepare(
      "INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run("s3", "rig-1", "manual", "{}", "2026-03-23 03:00:00");

    const all = repo.listSnapshots(mintRigId("rig-1"));
    expect(all.map((s) => s.id)).toEqual(["s3", "s2", "s1"]);
  });

  it("listSnapshots filtered by kind preserves DESC order", () => {
    db.prepare(
      "INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run("s1", "rig-1", "manual", "{}", "2026-03-23 01:00:00");
    db.prepare(
      "INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run("s2", "rig-1", "pre_restore", "{}", "2026-03-23 02:00:00");
    db.prepare(
      "INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run("s3", "rig-1", "manual", "{}", "2026-03-23 03:00:00");

    const manualOnly = repo.listSnapshots(mintRigId("rig-1"), { kind: "manual" });
    expect(manualOnly.map((s) => s.id)).toEqual(["s3", "s1"]);

    const preRestore = repo.listSnapshots(mintRigId("rig-1"), { kind: "pre_restore" });
    expect(preRestore).toHaveLength(1);
    expect(must(preRestore[0]).id).toBe("s2");
  });

  it("listSnapshots with limit returns newest N in order", () => {
    db.prepare(
      "INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run("s1", "rig-1", "manual", "{}", "2026-03-23 01:00:00");
    db.prepare(
      "INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run("s2", "rig-1", "manual", "{}", "2026-03-23 02:00:00");
    db.prepare(
      "INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, ?, ?, ?, ?)"
    ).run("s3", "rig-1", "manual", "{}", "2026-03-23 03:00:00");

    const limited = repo.listSnapshots(mintRigId("rig-1"), { limit: 2 });
    expect(limited).toHaveLength(2);
    expect(limited.map((s) => s.id)).toEqual(["s3", "s2"]); // newest 2
  });

  it("pruneSnapshots keeps newest N, deletes oldest, returns deleted count", () => {
    for (let i = 1; i <= 5; i++) {
      db.prepare(
        "INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, ?, ?, ?, ?)"
      ).run(`s${String(i)}`, "rig-1", "manual", "{}", `2026-03-23 0${String(i)}:00:00`);
    }

    const deleted = repo.pruneSnapshots(mintRigId("rig-1"), 2);
    expect(deleted).toBe(3);

    const remaining = repo.listSnapshots(mintRigId("rig-1"));
    expect(remaining).toHaveLength(2);
    expect(remaining.map((s) => s.id)).toEqual(["s5", "s4"]); // newest 2 survive
  });

  // L3b: findLatestRestoreUsable
  describe("findLatestRestoreUsable (L3b)", () => {
    function dataWithSession(opts?: { sessionName?: string; nodeId?: string; rigId?: string }): SnapshotData {
      return {
        rig: { id: mintRigId(opts?.rigId ?? "rig-1"), name: "r01", createdAt: timeTextOf("2026-04-28"), updatedAt: timeTextOf("2026-04-28") },
        nodes: [],
        edges: [],
        sessions: [{
          id: "sess-1",
          nodeId: mintNodeId(opts?.nodeId ?? "node-a"),
          sessionName: mintSessionName(opts?.sessionName ?? "r01-worker"),
          status: "detached",
          resumeType: null,
          resumeToken: null,
          restorePolicy: "resume_if_possible",
          lastSeenAt: null,
          createdAt: timeTextOf("2026-04-28T00:00:00Z"),
          origin: "launched",
          startupStatus: "ready",
          startupCompletedAt: null,
        }],
        checkpoints: {},
      };
    }

    function insertRaw(id: string, rigId: string, kind: string, dataJson: string, createdAt: string): void {
      db.prepare("INSERT INTO snapshots (id, rig_id, kind, status, data, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(id, rigId, kind, "complete", dataJson, createdAt);
    }

    it("returns auto-pre-down when one exists (preference signal)", () => {
      repo.createSnapshot(mintRigId("rig-1"), "manual", dataWithSession());
      const auto = repo.createSnapshot(mintRigId("rig-1"), "auto-pre-down", dataWithSession());

      const result = repo.findLatestRestoreUsable(mintRigId("rig-1"));
      expect(result).not.toBeNull();
      expect(must(result).id).toBe(auto.id);
      expect(must(result).kind).toBe("auto-pre-down");
    });

    it("returns latest manual when no auto-pre-down exists", () => {
      const m = repo.createSnapshot(mintRigId("rig-1"), "manual", dataWithSession());

      const result = repo.findLatestRestoreUsable(mintRigId("rig-1"));
      expect(result).not.toBeNull();
      expect(must(result).id).toBe(m.id);
      expect(must(result).kind).toBe("manual");
    });

    it("returns latest manual when multiple manuals exist (created_at DESC, id DESC)", () => {
      insertRaw("s1", "rig-1", "manual", JSON.stringify(dataWithSession()), "2026-04-27 10:00:00");
      insertRaw("s2", "rig-1", "manual", JSON.stringify(dataWithSession()), "2026-04-28 10:00:00");
      insertRaw("s3", "rig-1", "manual", JSON.stringify(dataWithSession()), "2026-04-28 09:00:00");

      const result = repo.findLatestRestoreUsable(mintRigId("rig-1"));
      expect(must(result).id).toBe("s2"); // newest by created_at
    });

    it("prefers auto-pre-down over a newer manual snapshot", () => {
      insertRaw("auto-old", "rig-1", "auto-pre-down", JSON.stringify(dataWithSession()), "2026-04-27 10:00:00");
      insertRaw("manual-new", "rig-1", "manual", JSON.stringify(dataWithSession()), "2026-04-28 10:00:00");

      const result = repo.findLatestRestoreUsable(mintRigId("rig-1"));
      expect(must(result).id).toBe("auto-old");
      expect(must(result).kind).toBe("auto-pre-down");
    });

    it("selects an exact usable snapshot and discloses a newer alternative", () => {
      insertRaw("auto-old", "rig-1", "auto-pre-down", JSON.stringify(dataWithSession()), "2026-04-27 10:00:00");
      insertRaw("manual-new", "rig-1", "manual", JSON.stringify(dataWithSession()), "2026-04-28 10:00:00");

      const result = repo.selectRestoreUsable(mintRigId("rig-1"), "manual-new", Date.parse("2026-04-29T10:00:00Z"));

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.snapshot.id).toBe("manual-new");
      expect(result.selection).toMatchObject({
        mode: "explicit",
        snapshotId: "manual-new",
        kind: "manual",
        ageMs: 24 * 60 * 60 * 1000,
        newerUsableAlternative: null,
      });
    });

    it("keeps automatic crash-insurance ranking and reports the newer manual alternative", () => {
      insertRaw("auto-old", "rig-1", "auto-pre-down", JSON.stringify(dataWithSession()), "2026-04-27 10:00:00");
      insertRaw("manual-new", "rig-1", "manual", JSON.stringify(dataWithSession()), "2026-04-28 10:00:00");

      const result = repo.selectRestoreUsable(mintRigId("rig-1"), undefined, Date.parse("2026-04-29T10:00:00Z"));

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.snapshot.id).toBe("auto-old");
      expect(result.selection.mode).toBe("automatic");
      expect(result.selection.rationale).toMatch(/crash-insurance/i);
      expect(result.selection.newerUsableAlternative).toMatchObject({ snapshotId: "manual-new", kind: "manual" });
    });

    it("refuses wrong-rig and unusable exact snapshots", () => {
      insertRaw("other-rig", "rig-2", "manual", JSON.stringify(dataWithSession({ rigId: "rig-2" })), "2026-04-28 10:00:00");
      insertRaw("broken", "rig-1", "manual", "{}", "2026-04-28 11:00:00");

      expect(repo.selectRestoreUsable(mintRigId("rig-1"), "other-rig")).toMatchObject({ ok: false, code: "snapshot_wrong_rig" });
      expect(repo.selectRestoreUsable(mintRigId("rig-1"), "broken")).toMatchObject({ ok: false, code: "snapshot_unusable" });
    });

    it("refuses malformed explicit roster and occupant metadata", () => {
      insertRaw("bad-roster", "rig-1", "manual", JSON.stringify({
        ...dataWithSession(),
        topologyRoster: { version: 1, source: "operator_explicit", intendedNodeIds: ["missing-node"] },
      }), "2026-04-28 10:00:00");
      insertRaw("bad-occupant", "rig-1", "manual", JSON.stringify({
        ...dataWithSession(),
        activeOccupantsByNode: { "node-1": { kind: "resolved", sessionId: "" } },
      }), "2026-04-28 11:00:00");

      expect(repo.selectRestoreUsable(mintRigId("rig-1"), "bad-roster")).toMatchObject({ ok: false, code: "snapshot_unusable" });
      expect(repo.selectRestoreUsable(mintRigId("rig-1"), "bad-occupant")).toMatchObject({ ok: false, code: "snapshot_unusable" });
    });

    it("refuses explicit occupant metadata with missing or cross-node session evidence", () => {
      const data = dataWithSession();
      data.nodes = [{ id: "node-a", logicalId: "dev.a" } as SnapshotData["nodes"][number]];
      insertRaw("missing-occupant", "rig-1", "manual", JSON.stringify({
        ...data,
        activeOccupantsByNode: {},
      }), "2026-04-28 10:00:00");
      insertRaw("cross-node-occupant", "rig-1", "manual", JSON.stringify({
        ...data,
        activeOccupantsByNode: { "node-a": { kind: "resolved", sessionId: "missing-session" } },
      }), "2026-04-28 11:00:00");

      expect(repo.selectRestoreUsable(mintRigId("rig-1"), "missing-occupant")).toMatchObject({ ok: false, code: "snapshot_unusable" });
      expect(repo.selectRestoreUsable(mintRigId("rig-1"), "cross-node-occupant")).toMatchObject({ ok: false, code: "snapshot_unusable" });
    });

    it("returns null when no snapshot exists", () => {
      expect(repo.findLatestRestoreUsable(mintRigId("rig-1"))).toBeNull();
    });

    it("skips a corrupted-JSON snapshot and considers next candidate", () => {
      insertRaw("s-broken", "rig-1", "manual", "{ this is not valid json", "2026-04-28 11:00:00");
      const good = repo.createSnapshot(mintRigId("rig-1"), "manual", dataWithSession());
      // Force ordering: re-insert good with older created_at so corrupt is "newest"
      db.prepare("UPDATE snapshots SET created_at = ? WHERE id = ?").run("2026-04-28 10:00:00", good.id);
      db.prepare("UPDATE snapshots SET created_at = ? WHERE id = ?").run("2026-04-28 11:00:00", "s-broken");

      const result = repo.findLatestRestoreUsable(mintRigId("rig-1"));
      expect(result).not.toBeNull();
      expect(must(result).id).toBe(good.id);
    });

    it("skips a snapshot with missing sessionName on a session and considers next", () => {
      const broken = JSON.parse(JSON.stringify(dataWithSession())) as { sessions: { sessionName?: string }[] };
      must(broken.sessions[0]).sessionName = "";
      insertRaw("s-no-session-name", "rig-1", "manual", JSON.stringify(broken), "2026-04-28 11:00:00");
      const good = repo.createSnapshot(mintRigId("rig-1"), "manual", dataWithSession());
      db.prepare("UPDATE snapshots SET created_at = ? WHERE id = ?").run("2026-04-28 10:00:00", good.id);

      const result = repo.findLatestRestoreUsable(mintRigId("rig-1"));
      expect(must(result).id).toBe(good.id);
    });

    it("skips a snapshot with missing nodeId on a session and considers next", () => {
      const broken = JSON.parse(JSON.stringify(dataWithSession())) as { sessions: { nodeId?: string }[] };
      delete must(broken.sessions[0]).nodeId;
      insertRaw("s-no-node-id", "rig-1", "manual", JSON.stringify(broken), "2026-04-28 11:00:00");
      const good = repo.createSnapshot(mintRigId("rig-1"), "manual", dataWithSession());
      db.prepare("UPDATE snapshots SET created_at = ? WHERE id = ?").run("2026-04-28 10:00:00", good.id);

      const result = repo.findLatestRestoreUsable(mintRigId("rig-1"));
      expect(must(result).id).toBe(good.id);
    });

    it("returns null when no snapshot has restore-usable structural metadata", () => {
      const noRig = JSON.stringify({ nodes: [], edges: [], sessions: [], checkpoints: {} });
      const noNodes = JSON.stringify({ rig: { id: "x", name: "r", createdAt: "", updatedAt: "" }, edges: [], sessions: [], checkpoints: {} });
      insertRaw("s-no-rig", "rig-1", "manual", noRig, "2026-04-28 11:00:00");
      insertRaw("s-no-nodes", "rig-1", "manual", noNodes, "2026-04-28 12:00:00");

      const result = repo.findLatestRestoreUsable(mintRigId("rig-1"));
      expect(result).toBeNull();
    });

    it("accepts a snapshot with empty sessions array (matches validatePreRestore)", () => {
      // RestoreOrchestrator.validatePreRestore allows an empty sessions array
      // (only missing/non-array is rejected). The helper must match.
      const empty = sampleData();
      const s = repo.createSnapshot(mintRigId("rig-1"), "manual", empty);

      const result = repo.findLatestRestoreUsable(mintRigId("rig-1"));
      expect(result).not.toBeNull();
      expect(must(result).id).toBe(s.id);
    });

    it("regression: findLatestAutoPreDown unchanged (still returns auto-pre-down only, no kind fallback)", () => {
      repo.createSnapshot(mintRigId("rig-1"), "manual", dataWithSession());
      // No auto-pre-down: findLatestAutoPreDown returns null even though a
      // valid manual exists. findLatestRestoreUsable would return the manual.
      expect(repo.findLatestAutoPreDown(mintRigId("rig-1"))).toBeNull();
      expect(repo.findLatestRestoreUsable(mintRigId("rig-1"))).not.toBeNull();
    });
  });
});


describe("snapshot pruning above SQLite's parameter limit", () => {
  it.each(["all", "kind"] as const)("prunes %s history without one bind parameter per discarded snapshot", mode => {
    const db = setupDb();
    try {
      const repo = new SqliteSnapshotRepository(db);
      const insert = db.prepare("INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, ?, ?, ?, ?)");
      const data = JSON.stringify(sampleData());
      db.transaction(() => {
        for (let i = 0; i < 40000; i++) insert.run(`history-${String(i)}`, "large-rig", "auto-periodic", data, "2026-03-23 12:00:00");
        insert.run("manual-control", "large-rig", "manual", data, "2026-03-22 12:00:00");
        insert.run("other-rig-control", "other-rig", "auto-periodic", data, "2026-03-22 12:00:00");
      })();
      const expectedDeleted = mode === "kind" ? 39990 : 39991;
      expect(mode === "kind" ? repo.pruneSnapshotsByKind(mintRigId("large-rig"), "auto-periodic", 10) : repo.pruneSnapshots(mintRigId("large-rig"), 10)).toBe(expectedDeleted);
      expect(repo.listSnapshots(mintRigId("large-rig"), { kind: "auto-periodic" }).map(r => r.id)).toEqual(Array.from({length:10}, (_,i)=>`history-${String(39999-i)}`));
      expect(repo.getSnapshot("other-rig-control")).not.toBeNull();
      expect(repo.getSnapshot("manual-control") === null).toBe(mode === "all");
    } finally { db.close(); }
  });
});
