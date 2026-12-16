import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() { const db = createDb(); opened.push(db); return { db, items: new SqliteQueueItems(db) }; }

describe("Queue counts", () => {
  it("counts exact destination and state, source, and the requested active states", () => {
    const { db, items } = fixture();
    db.exec(`CREATE TABLE queue_items (source_session TEXT, destination_session TEXT, state TEXT);
      INSERT INTO queue_items VALUES ('a@rig','b@rig','pending'), ('a@rig','b@rig','in-progress'),
      ('b@rig','b@rig','blocked'), ('other','b@rig','done'), ('a@rig','else@rig','pending'),
      (NULL,'b@rig',NULL), ('a@rig',NULL,'blocked');`);
    expect(items.countDestinationState("b@rig", "pending")).toBe(1);
    expect(items.countDestinationState("b@rig", "done")).toBe(1);
    expect(items.countDestinationState("else@rig", "pending")).toBe(1);
    expect(items.countDestinationState("none", "pending")).toBe(0);
    expect(items.countSource("a@rig")).toBe(4);
    expect(items.countSource("b@rig")).toBe(1);
    expect(items.countSource("none")).toBe(0);
    expect(items.countDestinationStates("b@rig", ["pending", "in-progress", "blocked"])).toBe(3);
    expect(items.countDestinationStates("b@rig", ["done"])).toBe(1);
    expect(items.countDestinationStates("else@rig", ["pending", "blocked"])).toBe(1);
    expect(items.countDestinationStates("none", ["pending"])).toBe(0);
  });
  it("propagates missing and malformed Queue stores for each count", () => {
    const { db, items } = fixture();
    const counts = [() => items.countDestinationState("b", "pending"), () => items.countSource("a"), () => items.countDestinationStates("b", ["pending"])];
    for (const count of counts) expect(count).toThrow();
    db.exec("CREATE TABLE queue_items (broken TEXT)");
    for (const count of counts) expect(count).toThrow();
  });
  it("keeps these counts out of QueueRepository", () => {
    const source = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
    expect(source).not.toContain("SELECT COUNT(*) AS n FROM queue_items WHERE destination_session = ? AND state = ?");
    expect(source).not.toContain("SELECT COUNT(*) AS n FROM queue_items WHERE source_session = ?");
    expect(source).not.toContain("SELECT COUNT(*) AS n FROM queue_items WHERE destination_session = ? AND state IN");
  });
});
