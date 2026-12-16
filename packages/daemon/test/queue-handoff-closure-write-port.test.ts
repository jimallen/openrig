import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { parseInstant } from "../src/domain/time-values.js";

const handoffAt = parseInstant("2026-05-04T10:00:00.000Z");

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() {
  const db = createDb(); opened.push(db);
  db.exec(`CREATE TABLE queue_items (qitem_id TEXT, state TEXT, ts_updated TEXT, handed_off_to TEXT, closure_reason TEXT, closure_target TEXT, body TEXT);
    INSERT INTO queue_items VALUES ('a','pending','old','old-dest','old-reason','old-target','keep-a'),('b','pending','old','keep-dest','keep-reason','keep-target','keep-b')`);
  return { db, items: new SqliteQueueItems(db) };
}
describe("Queue handoff closure writer", () => {
  it.each(["handed-off", "done"] as const)("sets exact %s fields on only the selected item", state => {
    const { db, items } = fixture(); items.recordHandoff(qitemId("a"), state, handoffAt, "dest@rig", "item@remote");
    expect(db.prepare("SELECT * FROM queue_items ORDER BY qitem_id").all()).toEqual([
      { qitem_id: "a", state, ts_updated: handoffAt, handed_off_to: "dest@rig", closure_reason: "handed_off_to", closure_target: "item@remote", body: "keep-a" },
      { qitem_id: "b", state: "pending", ts_updated: "old", handed_off_to: "keep-dest", closure_reason: "keep-reason", closure_target: "keep-target", body: "keep-b" },
    ]);
  });
  it("rolls back and propagates missing or malformed store errors", () => {
    const { db, items } = fixture();
    expect(() => db.transaction(() => { items.recordHandoff(qitemId("a"), "done", handoffAt, "dest", "target"); throw new Error("rollback"); })()).toThrow("rollback");
    expect(db.prepare("SELECT state FROM queue_items WHERE qitem_id = 'a'").get()).toEqual({ state: "pending" });
    db.exec("DROP TABLE queue_items"); expect(() => { items.recordHandoff(qitemId("a"), "done", handoffAt, "dest", "target"); }).toThrow();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT)"); expect(() => { items.recordHandoff(qitemId("a"), "done", handoffAt, "dest", "target"); }).toThrow();
  });
});
