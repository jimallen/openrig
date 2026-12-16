import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { instantOf } from "../src/domain/time-values.js";

const time = instantOf(new Date("2026-01-01T00:00:00.000Z"));

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() {
  const db = createDb(); opened.push(db);
  db.exec(`CREATE TABLE queue_items (qitem_id TEXT, state TEXT, ts_updated TEXT, closure_reason TEXT, closure_target TEXT, handed_off_to TEXT, blocked_on TEXT, body TEXT);
    INSERT INTO queue_items VALUES ('a','done','old','old-reason','old-target','old-handoff','old-blocker','keep-a'),('b','done','old','keep-reason','keep-target','keep-handoff','keep-blocker','keep-b')`);
  return { db, items: new SqliteQueueItems(db) };
}
describe("Queue state and closure writer", () => {
  it.each([true, false])("preserves exact reopen and null semantics (reopen: %s)", reopen => {
    const { db, items } = fixture();
    items.updateStateAndClosure(qitemId("a"), { state: "blocked", updatedAt: time, reopen, closureReason: null, closureTarget: null, handedOffTo: null, blockedOn: null });
    expect(db.prepare("SELECT * FROM queue_items ORDER BY qitem_id").all()).toEqual([
      { qitem_id: "a", state: "blocked", ts_updated: time, closure_reason: reopen ? null : "old-reason", closure_target: reopen ? null : "old-target", handed_off_to: "old-handoff", blocked_on: null, body: "keep-a" },
      { qitem_id: "b", state: "done", ts_updated: "old", closure_reason: "keep-reason", closure_target: "keep-target", handed_off_to: "keep-handoff", blocked_on: "keep-blocker", body: "keep-b" },
    ]);
  });
  it("stores explicit closure, owner and blocker values", () => {
    const { db, items } = fixture();
    items.updateStateAndClosure(qitemId("a"), { state: "blocked", updatedAt: time, reopen: false, closureReason: "blocked_on", closureTarget: "blocker", handedOffTo: "owner", blockedOn: "blocker" });
    expect(db.prepare("SELECT state, closure_reason, closure_target, handed_off_to, blocked_on FROM queue_items WHERE qitem_id = 'a'").get())
      .toEqual({ state: "blocked", closure_reason: "blocked_on", closure_target: "blocker", handed_off_to: "owner", blocked_on: "blocker" });
  });
  it("rolls back and propagates missing or malformed store errors", () => {
    const { db, items } = fixture();
    const change = () => { items.updateStateAndClosure(qitemId("a"), { state: "pending", updatedAt: time, reopen: true, closureReason: null, closureTarget: null, handedOffTo: null, blockedOn: null }); };
    expect(() => db.transaction(() => { change(); throw new Error("rollback"); })()).toThrow("rollback");
    expect(db.prepare("SELECT state, closure_reason FROM queue_items WHERE qitem_id = 'a'").get()).toEqual({ state: "done", closure_reason: "old-reason" });
    db.exec("DROP TABLE queue_items"); expect(change).toThrow();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT)"); expect(change).toThrow();
  });
});
