import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { instantOf } from "../src/domain/time-values.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => opened.splice(0).forEach(db => { if (db.open) db.close(); }));
const at = instantOf(new Date("2026-01-01T00:00:00.000Z"));
function fixture(hasGeneration: boolean) {
  const db = createDb(); opened.push(db);
  db.exec(`CREATE TABLE queue_items (qitem_id TEXT, state TEXT, ts_updated TEXT, claimed_at TEXT, closure_required_at TEXT, blocked_on TEXT, body TEXT${hasGeneration ? ", claimed_by_generation_uuid TEXT" : ""});
    INSERT INTO queue_items (qitem_id,state,ts_updated,claimed_at,closure_required_at,blocked_on,body) VALUES ('a','blocked','old',NULL,'old-deadline','parent','keep-a'),('b','pending','other',NULL,NULL,NULL,'keep-b')`);
  return { db, items: new SqliteQueueItems(db) };
}
describe("Queue claim writers", () => {
  it("keeps claim and unclaim writes behind QueueItems", () => {
    const source = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
    const start = source.indexOf("  claim(input:"); const end = source.indexOf("  unclaim(", start);
    const unclaimEnd = source.indexOf("  update(", end);
    expect(start).toBeGreaterThan(-1); expect(end).toBeGreaterThan(start); expect(unclaimEnd).toBeGreaterThan(end);
    expect(source.slice(start, end)).toContain("this.items.recordClaim(");
    expect(source.slice(end, unclaimEnd)).toContain("this.items.recordUnclaim(");
    expect(source.slice(start, unclaimEnd)).not.toMatch(/UPDATE\s+queue_items/i);
  });
  it.each([false, true])("preserves claim, unclaim, row scope and transaction on generation schema=%s", (hasGeneration) => {
    const { db, items } = fixture(hasGeneration);
    const write = () => items.recordClaim(qitemId("a"), at, "deadline", hasGeneration, "generation-a");
    expect(() => db.transaction(() => { write(); throw new Error("rollback"); })()).toThrow("rollback");
    expect(db.prepare("SELECT state FROM queue_items WHERE qitem_id = 'a'").get()).toEqual({ state: "blocked" });
    write();
    expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id = 'a'").get()).toEqual({ qitem_id: "a", state: "in-progress", ts_updated: at, claimed_at: at, closure_required_at: "deadline", blocked_on: null, body: "keep-a", ...(hasGeneration ? { claimed_by_generation_uuid: "generation-a" } : {}) });
    items.recordUnclaim(qitemId("a"), at, hasGeneration);
    expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id = 'a'").get()).toEqual({ qitem_id: "a", state: "pending", ts_updated: at, claimed_at: null, closure_required_at: null, blocked_on: null, body: "keep-a", ...(hasGeneration ? { claimed_by_generation_uuid: null } : {}) });
    items.recordClaim(qitemId("missing"), at, null, hasGeneration, null);
    items.recordUnclaim(qitemId("missing"), at, hasGeneration);
    expect(db.prepare("SELECT state,ts_updated,body FROM queue_items WHERE qitem_id = 'b'").get()).toEqual({ state: "pending", ts_updated: "other", body: "keep-b" });
    if (hasGeneration) { items.recordClaim(qitemId("a"), at, null, true, null); expect(db.prepare("SELECT claimed_by_generation_uuid FROM queue_items WHERE qitem_id = 'a'").get()).toEqual({ claimed_by_generation_uuid: null }); }
  });
  it.each(["claim", "unclaim"] as const)("propagates %s missing, malformed and closed store errors", (kind) => {
    const { db, items } = fixture(true);
    const write = () => kind === "claim" ? items.recordClaim(qitemId("a"), at, null, true, null) : items.recordUnclaim(qitemId("a"), at, true);
    db.exec("DROP TABLE queue_items"); expect(write).toThrow();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT)"); expect(write).toThrow();
    db.close(); expect(write).toThrow("The database connection is not open");
  });
  it("refuses generation writes on a legacy schema when incorrectly requested", () => {
    const { items } = fixture(false);
    expect(() => items.recordClaim(qitemId("a"), at, null, true, "generation-a")).toThrow();
    expect(() => items.recordUnclaim(qitemId("a"), at, true)).toThrow();
  });
  it.each([false, true])("unclaim preserves an existing blocker on generation schema=%s", (hasGeneration) => {
    const { db, items } = fixture(hasGeneration);
    items.recordUnclaim(qitemId("a"), at, hasGeneration);
    expect(db.prepare("SELECT state, blocked_on FROM queue_items WHERE qitem_id = 'a'").get())
      .toEqual({ state: "pending", blocked_on: "parent" });
  });
});
