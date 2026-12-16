import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { parseInstant } from "../src/domain/time-values.js";

const newTime = parseInstant("2026-05-04T10:00:00.000Z");
const t1 = parseInstant("2026-05-04T10:01:00.000Z");
const t2 = parseInstant("2026-05-04T10:02:00.000Z");

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() {
  const db = createDb(); opened.push(db);
  db.exec(`CREATE TABLE queue_items (qitem_id TEXT, state TEXT, blocked_on TEXT, ts_updated TEXT);
    INSERT INTO queue_items VALUES ('a','blocked','old','old-time'),('b','blocked','other','other-time')`);
  return { db, items: new SqliteQueueItems(db) };
}
describe("Queue blocker completion writes", () => {
  it("retargets only the named item's blocker and timestamp", () => {
    const { db, items } = fixture();
    items.retargetBlocker(qitemId("a"), qitemId("successor"), newTime);
    expect(db.prepare("SELECT * FROM queue_items ORDER BY qitem_id").all()).toEqual([
      { qitem_id: "a", state: "blocked", blocked_on: "successor", ts_updated: newTime },
      { qitem_id: "b", state: "blocked", blocked_on: "other", ts_updated: "other-time" },
    ]);
  });
  it("resumes only the named item, clearing its blocker", () => {
    const { db, items } = fixture();
    items.resumeBlockedItem(qitemId("a"), newTime);
    expect(db.prepare("SELECT * FROM queue_items ORDER BY qitem_id").all()).toEqual([
      { qitem_id: "a", state: "pending", blocked_on: null, ts_updated: newTime },
      { qitem_id: "b", state: "blocked", blocked_on: "other", ts_updated: "other-time" },
    ]);
  });
  it("participates in the caller's transaction and propagates missing-store errors", () => {
    const { db, items } = fixture();
    expect(() => db.transaction(() => { items.retargetBlocker(qitemId("a"), qitemId("next"), t1); items.resumeBlockedItem(qitemId("b"), t2); throw new Error("rollback"); })()).toThrow("rollback");
    expect(db.prepare("SELECT blocked_on, state, ts_updated FROM queue_items ORDER BY qitem_id").all()).toEqual([
      { blocked_on: "old", state: "blocked", ts_updated: "old-time" },
      { blocked_on: "other", state: "blocked", ts_updated: "other-time" },
    ]);
    db.exec("DROP TABLE queue_items");
    expect(() => { items.retargetBlocker(qitemId("a"), qitemId("next"), t1); }).toThrow();
    expect(() => { items.resumeBlockedItem(qitemId("a"), t2); }).toThrow();
  });
});
