import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() { const db = createDb(); opened.push(db); return { db, items: new SqliteQueueItems(db) }; }

describe("rig lifecycle active Queue lookup", () => {
  it("returns exact destination matches in active states once, ordered by ID", () => {
    const { db, items } = fixture();
    db.exec(`CREATE TABLE queue_items (qitem_id TEXT, destination_session TEXT, state TEXT);
      INSERT INTO queue_items VALUES ('z','seat@r','pending'),('a','seat@r','in-progress'),('b','other@r','blocked'),
        ('closed','seat@r','done'),('prefix','seat@r-extra','pending'),('denied','seat@r','denied')`);
    expect(items.activeIdsForDestinations(["seat@r", "other@r", "seat@r"])).toEqual(["a", "b", "z"]);
    expect(items.activeIdsForDestinations(["missing"])).toEqual([]);
  });
  it("short-circuits empty input and propagates missing or malformed stores for nonempty input", () => {
    const { db, items } = fixture();
    expect(items.activeIdsForDestinations([])).toEqual([]);
    expect(() => items.activeIdsForDestinations(["seat@r"])).toThrow();
    db.exec("CREATE TABLE queue_items (broken TEXT)");
    expect(() => items.activeIdsForDestinations(["seat@r"])).toThrow();
  });
  it("keeps the active-item query out of rig-lifecycle-service", () => {
    const s = readFileSync(new URL("../src/domain/rig-lifecycle-service.ts", import.meta.url), "utf8");
    expect(s).not.toContain("FROM queue_items");
  });
  it("filters out rows recorded for a different destination node when ownedNodeIds is given while keeping owned, noLocalNode, and unrecorded rows", () => {
    const db = createDb();
    opened.push(db);
    db.exec(`CREATE TABLE queue_items (qitem_id TEXT, destination_session TEXT, state TEXT, destination_node_id TEXT, destination_node_recorded INTEGER NOT NULL DEFAULT 0);
      INSERT INTO queue_items VALUES
        ('own','seat@r','pending','node-new',1),
        ('dead','seat@r','pending','node-old',1),
        ('absent','seat@r','pending',NULL,1),
        ('legacy','seat@r','in-progress',NULL,0)`);
    const items = new SqliteQueueItems(db);
    expect(items.activeIdsForDestinations(["seat@r"], [mintNodeId("node-new")])).toEqual(["absent", "legacy", "own"]);
    expect(items.activeIdsForDestinations(["seat@r"], [mintNodeId("node-old"), mintNodeId("node-new")])).toEqual(["absent", "dead", "legacy", "own"]);
    expect(items.activeIdsForDestinations(["seat@r"])).toEqual(["absent", "dead", "legacy", "own"]);
  });
});
