import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => opened.splice(0).forEach(db => db.close()));
function fixture() { const db = createDb(); opened.push(db); return { db, items: new SqliteQueueItems(db) }; }
describe("retiring generation Queue claims", () => {
  it("returns only in-progress claims of the exact generation, preserving order and multiplicity", () => {
    const { db } = fixture();
    db.exec(`CREATE TABLE queue_items (qitem_id TEXT, state TEXT, claimed_by_generation_uuid TEXT);
      INSERT INTO queue_items VALUES ('z','in-progress','old'),('a','in-progress','old'),('a','in-progress','old'),
      ('new','in-progress','new'),('pending','pending','old'),('blocked','blocked','old'),('null','in-progress',NULL),('empty','in-progress','');`);
    const items = new SqliteQueueItems(db);
    expect(items.claimsOfGeneration("old")).toEqual(["z", "a", "a"]);
    expect(items.claimsOfGeneration("new")).toEqual(["new"]);
    expect(items.claimsOfGeneration("")).toEqual(["empty"]);
    expect(items.claimsOfGeneration("missing")).toEqual([]);
  });
  it("propagates missing and malformed Queue stores", () => {
    const { db, items } = fixture(); expect(() => items.claimsOfGeneration("old")).toThrow();
    db.exec("CREATE TABLE queue_items (broken TEXT)"); expect(() => items.claimsOfGeneration("old")).toThrow();
  });
  it("returns no claims on a legacy store without generation stamps", () => {
    const { db } = fixture();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT, state TEXT)");
    expect(new SqliteQueueItems(db).claimsOfGeneration("old")).toEqual([]);
  });
  it("propagates a legacy store removed after adapter construction", () => {
    const { db } = fixture();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT, state TEXT)");
    const items = new SqliteQueueItems(db);
    expect(items.claimsOfGeneration("old")).toEqual([]);
    db.exec("DROP TABLE queue_items");
    expect(() => items.claimsOfGeneration("old")).toThrow();
  });
  it("propagates a generation-aware store removed after adapter construction", () => {
    const { db } = fixture();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT, state TEXT, claimed_by_generation_uuid TEXT)");
    const items = new SqliteQueueItems(db);
    expect(items.claimsOfGeneration("old")).toEqual([]);
    db.exec("DROP TABLE queue_items");
    expect(() => items.claimsOfGeneration("old")).toThrow();
  });
  it("keeps the generation scan out of QueueRepository", () => {
    const source = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
    expect(source).not.toContain("SELECT qitem_id FROM queue_items WHERE state = 'in-progress' AND claimed_by_generation_uuid = ?");
  });
});
