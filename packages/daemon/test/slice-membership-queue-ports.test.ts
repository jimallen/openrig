import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() { const db = createDb(); opened.push(db); return { db, items: new SqliteQueueItems(db) }; }

describe("slice membership Queue ports", () => {
  it("reports current table and tags-column shape without caching it", () => {
    const { db, items } = fixture();
    expect(items.sliceMembershipShape()).toEqual({ tablePresent: false, tagsPresent: false });
    db.exec("CREATE TABLE queue_items (qitem_id TEXT, body TEXT)");
    expect(items.sliceMembershipShape()).toEqual({ tablePresent: true, tagsPresent: false });
    db.exec("ALTER TABLE queue_items ADD COLUMN tags TEXT");
    expect(items.sliceMembershipShape()).toEqual({ tablePresent: true, tagsPresent: true });
    db.exec("DROP TABLE queue_items");
    expect(items.sliceMembershipShape()).toEqual({ tablePresent: false, tagsPresent: false });
  });
  it("streams typed candidates in creation instant and ID order", () => {
    const { db, items } = fixture();
    db.exec(`CREATE TABLE queue_items (qitem_id TEXT, tags TEXT, ts_created TEXT);
      INSERT INTO queue_items VALUES ('old','["slice:s"]','2026-01-01T10:00:00Z'),
        ('a','["slice:s"]','2026-01-01 11:00:00'), ('z','["slice:s"]','2026-01-01 11:00:00'),
        ('bad','["slice:s"]','bad time'), ('other','["not-a-slice"]','2027-01-01T00:00:00Z')`);
    expect(Array.from(items.sliceTaggedMembership()).map(row => row.qitemId)).toEqual(["z", "a", "old", "bad"]);
  });
  it("streams fallback body and optional raw tags in store order", () => {
    const { db, items } = fixture();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT, body TEXT, tags TEXT); INSERT INTO queue_items VALUES ('a','one','[oops'),('b','two',NULL)");
    expect(Array.from(items.sliceFallbackMembership(true))).toEqual([{ qitemId: "a", body: "one", tags: "[oops" }, { qitemId: "b", body: "two", tags: null }]);
    db.exec("DROP TABLE queue_items; CREATE TABLE queue_items (qitem_id TEXT, body TEXT); INSERT INTO queue_items VALUES ('c','three')");
    expect(Array.from(items.sliceFallbackMembership(false))).toEqual([{ qitemId: "c", body: "three", tags: undefined }]);
  });
  it("propagates missing and malformed stream execution errors", () => {
    const { db, items } = fixture();
    expect(() => Array.from(items.sliceTaggedMembership())).toThrow();
    expect(() => Array.from(items.sliceFallbackMembership(false))).toThrow();
    db.exec("CREATE TABLE queue_items (broken TEXT)");
    expect(() => Array.from(items.sliceTaggedMembership())).toThrow();
    expect(() => Array.from(items.sliceFallbackMembership(true))).toThrow();
  });
  it("reads selected member creation texts, retaining null and damaged text", () => {
    const { db, items } = fixture();
    db.exec(`CREATE TABLE queue_items (qitem_id TEXT, ts_created TEXT, ts_updated TEXT);
      INSERT INTO queue_items VALUES ('a','2026-01-01 10:00:00','x'),('b',NULL,'x'),('c','bad time','x')`);
    const rows = items.sliceMemberCreatedTimes([mintQitemId("a"), mintQitemId("b"), mintQitemId("missing"), mintQitemId("c")]);
    expect(rows.map(r => [r.qitemId, r.createdAt?.text ?? null])).toEqual([["a", "2026-01-01 10:00:00"], ["b", null], ["c", "bad time"]]);
    expect(items.sliceMemberCreatedTimes([])).toEqual([]);
  });
  it("reads the newest valid update instant only among selected member IDs", () => {
    const { db, items } = fixture();
    db.exec(`CREATE TABLE queue_items (qitem_id TEXT, ts_created TEXT, ts_updated TEXT);
      INSERT INTO queue_items VALUES ('a','x','2026-01-01T10:00:00Z'),('b','x','2026-01-01 11:00:00'),('bad','x','bad'),('outside','x','2027-01-01T00:00:00Z')`);
    expect(items.sliceMemberLatestUpdate([mintQitemId("a"), mintQitemId("b"), mintQitemId("bad")])).toBe("2026-01-01T11:00:00.000Z");
    expect(items.sliceMemberLatestUpdate([mintQitemId("bad")])).toBeNull();
    expect(items.sliceMemberLatestUpdate([])).toBeNull();
  });
  it("propagates member time read failures", () => {
    const { db, items } = fixture();
    expect(() => items.sliceMemberCreatedTimes([mintQitemId("a")])).toThrow();
    expect(() => items.sliceMemberLatestUpdate([mintQitemId("a")])).toThrow();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT)");
    expect(() => items.sliceMemberCreatedTimes([mintQitemId("a")])).toThrow();
    expect(() => items.sliceMemberLatestUpdate([mintQitemId("a")])).toThrow();
  });
  it("keeps member time queries out of the slice indexer", () => {
    const s = readFileSync(new URL("../src/domain/slices/slice-indexer.ts", import.meta.url), "utf8");
    expect(s).not.toContain("SELECT qitem_id, ts_created FROM queue_items");
    expect(s).not.toContain("SELECT MAX(stored_instant_ms(ts_updated)) AS mx FROM queue_items");
  });

  it("keeps membership schema and scans out of the slice indexer", () => {
    const s = readFileSync(new URL("../src/domain/slices/slice-indexer.ts", import.meta.url), "utf8");
    expect(s).not.toContain("PRAGMA table_info(queue_items)");
    expect(s).not.toContain("SELECT qitem_id, tags FROM queue_items WHERE tags LIKE");
    expect(s).not.toContain("SELECT qitem_id, body, tags FROM queue_items");
    expect(s).not.toContain("SELECT qitem_id, body FROM queue_items");
  });
});
