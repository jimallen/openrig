import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { findLatestUsableSnapshot } from "../src/adapters/sqlite-rig-repository-records.js";
import { readStoredJson, readStoredJsonObject, readStoredJsonStrings } from "../src/domain/stored-json.js";
import {
  UnreadableSnapshotError,
  isRestoreUsableSnapshotData,
  summarizeSnapshot,
} from "../src/domain/snapshot-repository.js";
import { deriveNodeLifecycleState } from "../src/domain/node-inventory.js";
import { usableSnapshotOrNull } from "../src/domain/rig-repository.js";
import { decideSnapshotOccupants } from "../src/domain/rehydrate-eligibility.js";
import { readSnapshotStartupCopy } from "../src/domain/seat-startup-source.js";
import { SqliteSeatStartupRecords } from "../src/adapters/sqlite-seat-startup-records.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { createTestApp } from "./helpers/test-app.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

describe("workspaces-oi4t.23.508: Snapshot.data boundary (incomplete JSON vs non-JSON)", () => {
  let db: Database.Database;
  let setup: ReturnType<typeof createTestApp>;
  let snapshotRepo: SqliteSnapshotRepository;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    setup = createTestApp(db);
    snapshotRepo = new SqliteSnapshotRepository(db);
  });

  afterEach(() => {
    db.close();
  });

  it("classifies an incomplete JSON row ('{}') as snapshot_unusable and a non-JSON row as UnreadableSnapshotError", async () => {
    const rig = setup.rigRepo.createRig("boundary-rig");
    setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "terminal" });

    db.prepare(
      "INSERT INTO snapshots (id, rig_id, kind, status, data, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("snap-incomplete", rig.id, "manual", "complete", "{}", "2026-12-17 00:00:01");
    db.prepare(
      "INSERT INTO snapshots (id, rig_id, kind, status, data, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("snap-non-json", rig.id, "manual", "complete", "{not json", "2026-12-17 00:00:02");

    // Non-JSON row: throws UnreadableSnapshotError on getSnapshot, flagged unreadable on listSnapshots,
    // classified snapshot_unusable on selectRestoreUsable.
    expect(() => snapshotRepo.getSnapshot("snap-non-json")).toThrow(UnreadableSnapshotError);
    expect(snapshotRepo.selectRestoreUsable(rig.id, "snap-non-json")).toMatchObject({
      ok: false,
      code: "snapshot_unusable",
    });

    // Incomplete valid-JSON row ('{}'): readable via getSnapshot (NOT UnreadableSnapshotError),
    // fails isRestoreUsableSnapshotData, classified snapshot_unusable on selectRestoreUsable.
    const incomplete = snapshotRepo.getSnapshot("snap-incomplete");
    expect(incomplete).not.toBeNull();
    expect(must(incomplete).data).toEqual({});
    expect(isRestoreUsableSnapshotData(must(incomplete).data)).toBe(false);
    expect(snapshotRepo.selectRestoreUsable(rig.id, "snap-incomplete")).toMatchObject({
      ok: false,
      code: "snapshot_unusable",
    });

    // Listing exposes both: non-JSON flagged unreadable with data: null; '{}' kept readable with data: {}.
    const listed = snapshotRepo.listSnapshots(rig.id);
    expect(listed.map((s) => s.id)).toEqual(["snap-non-json", "snap-incomplete"]);
    expect(listed[0]).toMatchObject({ id: "snap-non-json", data: null, unreadable: "its saved data is not JSON" });
    expect(listed[1]).toMatchObject({ id: "snap-incomplete", data: {} });
    expect("unreadable" in must(listed[1])).toBe(false);

    // Restore with pre-populated snapshotSelection MUST still decode Snapshot.data and refuse cleanly
    // as snapshot_unusable instead of crashing on undefined snapshot.data.rig.name.
    const selection = {
      ...summarizeSnapshot(must(incomplete), 1_000_000_000_000),
      mode: "explicit" as const,
      rationale: "caller pre-selected snapshot",
      newerUsableAlternative: null,
    };
    const restoreOutcome = await setup.restoreOrchestrator.restore("snap-incomplete", {
      adapters: {},
      snapshotSelection: selection,
      fsOps: stubOf<NonNullable<NonNullable<Parameters<typeof setup.restoreOrchestrator.restore>[1]>["fsOps"]>>({ exists: () => true }),
    });
    expect(restoreOutcome).toMatchObject({ ok: false, code: "snapshot_unusable" });
  });

  it("handles valid-JSON scalar/null snapshot rows across L2 usability, lifecycle projection, and occupant matching without throwing", () => {
    const rig = setup.rigRepo.createRig("null-json-rig");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "terminal" });
    const fullRig = must(setup.rigRepo.getRig(rig.id));

    db.prepare(
      "INSERT INTO snapshots (id, rig_id, kind, status, data, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("snap-null", rig.id, "manual", "complete", "null", "2026-12-17 00:00:01");

    const nullSnap = must(snapshotRepo.getSnapshot("snap-null"));
    expect(nullSnap.data).toBeNull();
    expect(isRestoreUsableSnapshotData(nullSnap.data)).toBe(false);
    expect(usableSnapshotOrNull(nullSnap)).toBeNull();
    expect(findLatestUsableSnapshot(db, rig.id)).toBeNull();
    expect(
      deriveNodeLifecycleState({
        sessionStatus: null,
        restoreOutcome: "n-a",
        nodeId: node.id,
        usableSnapshot: nullSnap,
      }),
    ).toBe("detached");
    expect(
      decideSnapshotOccupants(
        fullRig,
        nullSnap,
        [{
          id: "sess-1",
          nodeId: node.id,
          status: "detached",
          resumeType: "claude",
          resumeToken: "tok-1",
          startupStatus: "ready",
          startupCompletedAt: null,
          freshStart: 0,
          restorePolicy: "resume_if_possible",
          stopMark: null,
        }],
        {},
      ),
    ).toBe(false);
    expect(mintNodeId(node.id)).toBe(node.id);
  });

  it("readStoredJson / readStoredJsonObject / readStoredJsonStrings decode stored columns honestly", () => {
    expect(readStoredJson(undefined)).toBeUndefined();
    expect(readStoredJson(null)).toBeUndefined();
    expect(readStoredJson("")).toBeUndefined();
    expect(readStoredJson("{not json")).toBeUndefined();
    expect(readStoredJson("null")).toBeNull();
    expect(readStoredJson("{}")).toEqual({});
    expect(readStoredJsonObject('{"a":1}')).toEqual({ a: 1 });
    expect(readStoredJsonObject("[1,2]")).toBeNull();
    expect(readStoredJsonObject("null")).toBeNull();
    expect(readStoredJsonStrings('["a","b"]')).toEqual(["a", "b"]);
    expect(readStoredJsonStrings('["a",1]')).toBeNull();
  });

  it("rejects malformed resumeToken / activeSessionIdByNode fields and valid-JSON null in readSnapshotStartupCopy without throwing", () => {
    const rig = setup.rigRepo.createRig("corrupt-fields-rig");
    const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex" });

    // Non-string resumeToken must be rejected by both L2 occupant decoder and restore usability decoder.
    const badTokenJson = JSON.stringify({
      rig: { id: rig.id, name: "corrupt-fields-rig", createdAt: "2026-12-17", updatedAt: "2026-12-17" },
      nodes: [{ id: node.id, logicalId: "dev.impl" }],
      edges: [],
      sessions: [{ id: "sess-1", nodeId: node.id, sessionName: "dev-impl@corrupt", status: "detached", resumeToken: 123 }],
      checkpoints: {},
    });
    db.prepare("INSERT INTO snapshots (id, rig_id, kind, status, data, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("snap-bad-token", rig.id, "manual", "complete", badTokenJson, "2026-12-17 00:00:01");

    const badTokenSnap = must(snapshotRepo.getSnapshot("snap-bad-token"));
    expect(isRestoreUsableSnapshotData(badTokenSnap.data)).toBe(false);
    expect(usableSnapshotOrNull(badTokenSnap)).toBeNull();
    expect(
      deriveNodeLifecycleState({
        sessionStatus: null,
        restoreOutcome: "n-a",
        nodeId: node.id,
        usableSnapshot: badTokenSnap,
      }),
    ).toBe("detached");

    // Non-object activeSessionIdByNode (null) must be rejected as snapshot_unusable rather than crashing hasOwnProperty.
    const nullActiveMapJson = JSON.stringify({
      rig: { id: rig.id, name: "corrupt-fields-rig", createdAt: "2026-12-17", updatedAt: "2026-12-17" },
      nodes: [{ id: node.id, logicalId: "dev.impl" }],
      edges: [],
      sessions: [{ id: "sess-1", nodeId: node.id, sessionName: "dev-impl@corrupt", status: "detached" }],
      activeSessionIdByNode: null,
      checkpoints: {},
    });
    db.prepare("INSERT INTO snapshots (id, rig_id, kind, status, data, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("snap-null-active-map", rig.id, "manual", "complete", nullActiveMapJson, "2026-12-17 00:00:02");
    expect(snapshotRepo.selectRestoreUsable(rig.id, "snap-null-active-map")).toMatchObject({
      ok: false,
      code: "snapshot_unusable",
    });

    // Valid-JSON "null" snapshot row in readSnapshotStartupCopy refuses cleanly instead of throwing TypeError.
    db.prepare("INSERT INTO snapshots (id, rig_id, kind, status, data, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("snap-null-startup", rig.id, "manual", "complete", "null", "2026-12-17 00:00:03");
    const startupCopy = readSnapshotStartupCopy(
      new SqliteSeatStartupRecords(db),
      { rigId: rig.id, logicalId: mintLogicalId("dev.impl"), runtime: "codex", cwd: "/tmp" },
      "snap-null-startup",
    );
    expect(startupCopy.ok).toBe(false);
  });
});
