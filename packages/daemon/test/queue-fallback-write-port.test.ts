import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { instantOf } from "../src/domain/time-values.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => { if (db.open) db.close(); }); });
const time = instantOf(new Date("2026-01-01T00:00:00.000Z"));
function fixture() {
  const db = createDb(); opened.push(db);
  db.exec(`CREATE TABLE queue_items (qitem_id TEXT, destination_session TEXT, ts_updated TEXT, chain_of_record TEXT, resolution TEXT, body TEXT);
    INSERT INTO queue_items VALUES ('a','old','old-time','[]',NULL,'keep-a'),('b','other','other-time','[]','keep','keep-b')`);
  return { db, items: new SqliteQueueItems(db) };
}
describe("Queue fallback writer", () => {
  it("keeps routeToFallback's write behind QueueItems", () => {
    const source = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
    const start = source.indexOf("  routeToFallback("); const end = source.indexOf("  private getByIdOrThrow(", start);
    expect(start).toBeGreaterThan(-1); expect(end).toBeGreaterThan(start);
    const method = source.slice(start, end);
    expect(method).toContain("this.items.recordFallbackRoute(");
    expect(method).not.toMatch(/UPDATE\s+queue_items/i);
  });
  it.each([["", "[]", ""], ["fallback@r", '["fallback-from:å@r"]', "fallback: unavailable"]])("writes exact values to one row", (destination, chain, resolution) => {
    const { db, items } = fixture();
    items.recordFallbackRoute(qitemId("a"), destination, time, chain, resolution, targetNode.unrecorded("test"));
    expect(db.prepare("SELECT * FROM queue_items ORDER BY qitem_id").all()).toEqual([
      { qitem_id: "a", destination_session: destination, ts_updated: time, chain_of_record: chain, resolution, body: "keep-a" },
      { qitem_id: "b", destination_session: "other", ts_updated: "other-time", chain_of_record: "[]", resolution: "keep", body: "keep-b" },
    ]);
    items.recordFallbackRoute(qitemId("missing"), destination, time, chain, resolution, targetNode.unrecorded("test"));
    expect(db.prepare("SELECT count(*) AS n FROM queue_items").get()).toEqual({ n: 2 });
  });
  it("participates in the caller transaction and propagates missing, malformed and closed store errors", () => {
    const { db, items } = fixture(); const write = () => { items.recordFallbackRoute(qitemId("a"), "new", time, "[]", "fallback: reason", targetNode.unrecorded("test")); };
    expect(() => db.transaction(() => { write(); throw new Error("rollback"); })()).toThrow("rollback");
    expect(db.prepare("SELECT destination_session FROM queue_items WHERE qitem_id = 'a'").get()).toEqual({ destination_session: "old" });
    db.exec("DROP TABLE queue_items"); expect(write).toThrow();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT)"); expect(write).toThrow();
    db.close(); expect(write).toThrow("The database connection is not open");
  });
  it("clears claim columns when clearClaim is true (with and without claimed_by_generation_uuid)", () => {
    for (const withGen of [true, false]) {
      const db = createDb(); opened.push(db);
      const genCol = withGen ? ", claimed_by_generation_uuid TEXT" : "";
      const genVal = withGen ? ", 'gen-old'" : "";
      db.exec(`CREATE TABLE queue_items (qitem_id TEXT, destination_session TEXT, state TEXT, claimed_at TEXT, closure_required_at TEXT${genCol}, ts_updated TEXT, chain_of_record TEXT, resolution TEXT);
        INSERT INTO queue_items VALUES ('a','old','in-progress','2026-01-01T00:00:00Z','2026-01-01T01:00:00Z'${genVal},'old-time','[]',NULL)`);
      const items = new SqliteQueueItems(db);
      items.recordFallbackRoute(qitemId("a"), "fallback@r", time, '["fallback-from:old"]', "fallback: removed", targetNode.node(mintNodeId("node-fb")), true);
      expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id = 'a'").get()).toEqual({
        qitem_id: "a",
        destination_session: "fallback@r",
        state: "pending",
        claimed_at: null,
        closure_required_at: null,
        ...(withGen ? { claimed_by_generation_uuid: null } : {}),
        ts_updated: time,
        chain_of_record: '["fallback-from:old"]',
        resolution: "fallback: removed",
      });
    }
  });
});
