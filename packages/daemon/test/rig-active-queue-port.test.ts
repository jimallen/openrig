import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => opened.splice(0).forEach(db => db.close()));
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
});
