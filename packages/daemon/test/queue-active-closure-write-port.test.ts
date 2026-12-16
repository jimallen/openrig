import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { qitemId } from "../src/domain/qitem-id.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() {
  const db = createDb(); opened.push(db);
  db.exec(`CREATE TABLE queue_items (qitem_id TEXT, state TEXT, closure_reason TEXT, closure_target TEXT);
    INSERT INTO queue_items VALUES ('a','pending','old-reason','old-target'),('b','pending','keep-reason','keep-target')`);
  return { db, items: new SqliteQueueItems(db) };
}
describe("Queue active closure metadata write", () => {
  it("clears only the selected item's closure fields", () => {
    const { db, items } = fixture(); items.clearActiveClosure(qitemId("a"));
    expect(db.prepare("SELECT * FROM queue_items ORDER BY qitem_id").all()).toEqual([
      { qitem_id: "a", state: "pending", closure_reason: null, closure_target: null },
      { qitem_id: "b", state: "pending", closure_reason: "keep-reason", closure_target: "keep-target" },
    ]);
  });
  it("participates in the caller's transaction and propagates storage errors", () => {
    const { db, items } = fixture();
    expect(() => db.transaction(() => { items.clearActiveClosure(qitemId("a")); throw new Error("rollback"); })()).toThrow("rollback");
    expect(db.prepare("SELECT closure_reason, closure_target FROM queue_items WHERE qitem_id = 'a'").get()).toEqual({ closure_reason: "old-reason", closure_target: "old-target" });
    db.exec("DROP TABLE queue_items"); expect(() => { items.clearActiveClosure(qitemId("a")); }).toThrow();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT)"); expect(() => { items.clearActiveClosure(qitemId("a")); }).toThrow();
  });
});
