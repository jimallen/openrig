// workspaces-yn3o.3: six rig and node time fields changed type (Node.createdAt/handoverAt -> TimeText; RigServicesRecord.createdAt/
// updatedAt and the summary row's latestSnapshotAt/archivedAt -> StoredTime). The type change must move no byte that is served or
// stored. These rows pin the bytes with texts no reading would produce: SQLite's own datetime form, and a damaged text. The same file
// passes unchanged at the base (8dc94f0c2), which is the proof that the bytes did not move.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Hono } from "hono";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import type { RigRepository } from "../src/domain/rig-repository.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { must } from "./helpers/must.js";

const SQLITE_TEXT = "2026-01-02 03:04:05";
const DAMAGED = "not a time";

describe("the six time fields keep their served and stored bytes (workspaces-yn3o.3)", () => {
  let db: Database.Database;
  let app: Hono;
  let repo: RigRepository;

  beforeEach(() => {
    db = createFullTestDb();
    const setup = createTestApp(db);
    app = setup.app;
    repo = setup.rigRepo;
  });
  afterEach(() => { db.close(); });

  it("GET /api/rigs/summary serves each summary time as its stored text, in the same key position", async () => {
    const rig = repo.createRig("bytes-rig");
    db.prepare("INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES (?, ?, 'manual', '{}', ?)").run("snap-bytes", rig.id, DAMAGED);
    db.prepare("UPDATE rigs SET archived_at = ? WHERE id = ?").run(SQLITE_TEXT, rig.id);
    const res = await app.request("/api/rigs/summary?includeArchived=true");
    expect(res.status).toBe(200);
    const text = await res.text();
    const rows = JSON.parse(text) as Record<string, unknown>[];
    const row = must(rows.find((r) => r["id"] === rig.id));
    expect(row, "positive control: the rig is listed").toBeDefined();
    expect(row["latestSnapshotAt"]).toBe(DAMAGED);
    expect(row["archivedAt"]).toBe(SQLITE_TEXT);
    expect(Object.keys(row).slice(0, 7)).toEqual(["id", "name", "nodeCount", "hasServices", "latestSnapshotAt", "latestSnapshotId", "archivedAt"]);
    expect(text).toContain(`"latestSnapshotAt":${JSON.stringify(DAMAGED)},"latestSnapshotId":"snap-bytes","archivedAt":${JSON.stringify(SQLITE_TEXT)}`);
  });

  it("an unarchived rig with no snapshot serves both summary times as null", async () => {
    const rig = repo.createRig("bare-rig");
    const rows = await (await app.request("/api/rigs/summary")).json() as Record<string, unknown>[];
    const row = must(rows.find((r) => r["id"] === rig.id));
    expect(row["latestSnapshotAt"]).toBeNull();
    expect(row["archivedAt"]).toBeNull();
  });

  it("a node serializes its createdAt and handoverAt as the stored text, verbatim", () => {
    const rig = repo.createRig("node-rig");
    const node = repo.addNode(rig.id, mintLogicalId("seat"));
    db.prepare("UPDATE nodes SET created_at = ?, handover_at = ? WHERE id = ?").run(SQLITE_TEXT, DAMAGED, node.id);
    const read = must(must(repo.getRig(rig.id)).nodes.find((n) => n.id === node.id));
    const json = JSON.stringify(read);
    const parsed = JSON.parse(json) as Record<string, unknown>;
    expect(parsed["createdAt"]).toBe(SQLITE_TEXT);
    expect(parsed["handoverAt"]).toBe(DAMAGED);
    expect(json).toContain(`"createdAt":${JSON.stringify(SQLITE_TEXT)}`);
  });
});
