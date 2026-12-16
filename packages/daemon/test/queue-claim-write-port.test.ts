import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { instantOf, parseInstant } from "../src/domain/time-values.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => { if (db.open) db.close(); }); });
const at = instantOf(new Date("2026-01-01T00:00:00.000Z"));
const deadline = parseInstant("2026-01-01T00:30:00.000Z");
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
    const write = () => { items.recordClaim(qitemId("a"), at, deadline, () => "generation-a"); };
    expect(() => db.transaction(() => { write(); throw new Error("rollback"); })()).toThrow("rollback");
    expect(db.prepare("SELECT state FROM queue_items WHERE qitem_id = 'a'").get()).toEqual({ state: "blocked" });
    write();
    expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id = 'a'").get()).toEqual({ qitem_id: "a", state: "in-progress", ts_updated: at, claimed_at: at, closure_required_at: deadline, blocked_on: null, body: "keep-a", ...(hasGeneration ? { claimed_by_generation_uuid: "generation-a" } : {}) });
    items.recordUnclaim(qitemId("a"), at);
    expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id = 'a'").get()).toEqual({ qitem_id: "a", state: "pending", ts_updated: at, claimed_at: null, closure_required_at: null, blocked_on: null, body: "keep-a", ...(hasGeneration ? { claimed_by_generation_uuid: null } : {}) });
    items.recordClaim(qitemId("missing"), at, null, () => null);
    items.recordUnclaim(qitemId("missing"), at);
    expect(db.prepare("SELECT state,ts_updated,body FROM queue_items WHERE qitem_id = 'b'").get()).toEqual({ state: "pending", ts_updated: "other", body: "keep-b" });
    if (hasGeneration) { items.recordClaim(qitemId("a"), at, null, () => null); expect(db.prepare("SELECT claimed_by_generation_uuid FROM queue_items WHERE qitem_id = 'a'").get()).toEqual({ claimed_by_generation_uuid: null }); }
  });
  it.each(["claim", "unclaim"] as const)("propagates %s missing, malformed and closed store errors", (kind) => {
    const { db, items } = fixture(true);
    const write = () => { if (kind === "claim") items.recordClaim(qitemId("a"), at, null, () => null); else items.recordUnclaim(qitemId("a"), at); };
    db.exec("DROP TABLE queue_items"); expect(write).toThrow();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT)"); expect(write).toThrow();
    db.close(); expect(write).toThrow("The database connection is not open");
  });
  it("does not resolve a claimant on a legacy schema", () => {
    const { db, items } = fixture(false);
    let called = false;
    items.recordClaim(qitemId("a"), at, null, () => { called = true; return "generation-a"; });
    expect(called).toBe(false);
    expect(db.prepare("SELECT state FROM queue_items WHERE qitem_id = 'a'").get()).toEqual({ state: "in-progress" });
    items.recordUnclaim(qitemId("a"), at);
    expect(db.prepare("SELECT state FROM queue_items WHERE qitem_id = 'a'").get()).toEqual({ state: "pending" });
  });
  it("leaves the claim untouched when the claimant resolver throws", () => {
    const { db, items } = fixture(true);
    expect(() => { db.transaction(() => { items.recordClaim(qitemId("a"), at, null, () => { throw new Error("resolver failed"); }); })(); }).toThrow("resolver failed");
    expect(db.prepare("SELECT state, ts_updated, claimed_at, blocked_on, claimed_by_generation_uuid FROM queue_items WHERE qitem_id = 'a'").get())
      .toEqual({ state: "blocked", ts_updated: "old", claimed_at: null, blocked_on: "parent", claimed_by_generation_uuid: null });
  });
  it.each([false, true])("unclaim preserves an existing blocker on generation schema=%s", (hasGeneration) => {
    const { db, items } = fixture(hasGeneration);
    items.recordUnclaim(qitemId("a"), at);
    expect(db.prepare("SELECT state, blocked_on FROM queue_items WHERE qitem_id = 'a'").get())
      .toEqual({ state: "pending", blocked_on: "parent" });
  });
});
