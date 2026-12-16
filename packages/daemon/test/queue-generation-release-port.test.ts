import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { instantOf } from "../src/domain/time-values.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => { if (db.open) db.close(); }); });
const at = instantOf(new Date("2026-01-01T00:00:00.000Z"));
function fixture() {
  const db = createDb(); opened.push(db);
  db.exec(`CREATE TABLE queue_items (qitem_id TEXT, state TEXT, ts_updated TEXT, claimed_at TEXT, closure_required_at TEXT, claimed_by_generation_uuid TEXT, blocked_on TEXT, body TEXT);
    INSERT INTO queue_items VALUES ('a','in-progress','old','claimed','deadline','generation-a','parent','keep-a'),('b','in-progress','other','claimed-b','deadline-b','generation-b','parent-b','keep-b')`);
  return { db, items: new SqliteQueueItems(db) };
}
describe("Queue generation release writer", () => {
  it("keeps generation release's write behind QueueItems", () => {
    const source = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
    const start = source.indexOf("  releaseClaimsByGeneration("); const end = source.indexOf("  private activityReader", start);
    expect(start).toBeGreaterThan(-1); expect(end).toBeGreaterThan(start);
    const method = source.slice(start, end);
    expect(method).toContain("this.items.releaseGenerationClaim(");
    expect(method).not.toMatch(/UPDATE\s+queue_items/i);
  });
  it("clears the claim on exactly one row and preserves unrelated fields", () => {
    const { db, items } = fixture();
    items.releaseGenerationClaim(qitemId("a"), at);
    expect(db.prepare("SELECT * FROM queue_items ORDER BY qitem_id").all()).toEqual([
      { qitem_id: "a", state: "pending", ts_updated: at, claimed_at: null, closure_required_at: null, claimed_by_generation_uuid: null, blocked_on: "parent", body: "keep-a" },
      { qitem_id: "b", state: "in-progress", ts_updated: "other", claimed_at: "claimed-b", closure_required_at: "deadline-b", claimed_by_generation_uuid: "generation-b", blocked_on: "parent-b", body: "keep-b" },
    ]);
    items.releaseGenerationClaim(qitemId("missing"), at); items.releaseGenerationClaim(qitemId(""), at);
    expect(db.prepare("SELECT count(*) AS n FROM queue_items").get()).toEqual({ n: 2 });
  });
  it("participates in caller rollback and propagates missing, malformed and closed store errors", () => {
    const { db, items } = fixture(); const write = () => { items.releaseGenerationClaim(qitemId("a"), at); };
    expect(() => db.transaction(() => { write(); throw new Error("rollback"); })()).toThrow("rollback");
    expect(db.prepare("SELECT state FROM queue_items WHERE qitem_id = 'a'").get()).toEqual({ state: "in-progress" });
    db.exec("DROP TABLE queue_items"); expect(write).toThrow();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT)"); expect(write).toThrow();
    db.close(); expect(write).toThrow("The database connection is not open");
  });
});
