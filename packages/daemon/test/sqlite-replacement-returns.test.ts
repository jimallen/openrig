import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { SqliteReplacementReturns } from "../src/adapters/sqlite-replacement-returns.js";
import { replacementReturnsSchema } from "../src/db/migrations/152_replacement_returns.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { nodeId } from "../src/domain/node-id.js";
import type { ReplacementReturnItem, ReplacementReturnMember } from "../src/domain/seat-messaging/replacement-returns.js";
import { must } from "./helpers/must.js";

const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
function fixture() {
  const db = new Database(":memory:"); databases.push(db);
  db.exec(`CREATE TABLE outbox_entries(outbox_id TEXT PRIMARY KEY, sender_session TEXT, destination_session TEXT, body TEXT,
    target_node_id TEXT, target_node_recorded INTEGER NOT NULL DEFAULT 1, occupant_generation TEXT, retired_at TEXT, message_state TEXT, delivery_state TEXT, ack_detail TEXT);`);
  db.exec(replacementReturnsSchema.sql);
  const insert = db.prepare("INSERT INTO outbox_entries(outbox_id, sender_session, destination_session, body, target_node_id, message_state, delivery_state) VALUES (?, 'sender@rig', 'seat@rig', ?, 'old-node', 'accepted', 'pending')");
  const member = (id: string, verdict: "absent" | "unknown"): ReplacementReturnMember => ({ id: messageId(id), sender: "sender@rig", seat: "seat@rig", generation: null, target: targetNode.node(nodeId("old-node")), verdict });
  const settle = (id: string) => () => db.prepare("UPDATE outbox_entries SET message_state = 'undeliverable', delivery_state = 'failed' WHERE outbox_id = ? AND message_state = 'accepted'").run(id).changes === 1;
  return { db, insert, member, settle, store: new SqliteReplacementReturns(db) };
}

describe("replacement returns", () => {
  it("seals once after the last row, then makes a separate item for a late arrival", () => {
    const f = fixture(); const items: ReplacementReturnItem[] = [];
    f.insert.run("one", "first body"); f.insert.run("two", "second body");
    f.store.settle(f.member("one", "absent"), f.settle("one"), (item) => { items.push(item); return "created"; });
    expect(items).toEqual([]);
    f.store.settle(f.member("two", "unknown"), f.settle("two"), (item) => { items.push(item); return "created"; });
    expect(items).toHaveLength(1);
    expect(must(items[0]).absent).toMatchObject([{ id: "one", body: "first body" }]);
    expect(must(items[0]).unknown).toMatchObject([{ id: "two", body: "second body" }]);
    const original = JSON.stringify(items[0]);
    f.insert.run("three", "late body");
    f.store.settle(f.member("three", "absent"), f.settle("three"), (item) => { items.push(item); return "created"; });
    expect(items).toHaveLength(2);
    expect(must(items[1]).qitemId).not.toBe(must(items[0]).qitemId);
    expect(JSON.stringify(items[0])).toBe(original);
    f.store.sweep((item) => { items.push(item); return "created"; });
    expect(items).toHaveLength(2);
  });

  it("rolls back settlement and enrolment if creating the item fails", () => {
    const f = fixture(); f.insert.run("one", "body");
    expect(() => { f.store.settle(f.member("one", "unknown"), f.settle("one"), () => { throw new Error("creation failed"); }); }).toThrow("creation failed");
    expect(f.db.prepare("SELECT message_state FROM outbox_entries WHERE outbox_id = 'one'").get()).toEqual({ message_state: "accepted" });
    expect(f.db.prepare("SELECT count(*) AS n FROM replacement_return_members").get()).toEqual({ n: 0 });
    const items: ReplacementReturnItem[] = [];
    f.store.settle(f.member("one", "unknown"), f.settle("one"), (item) => { items.push(item); return "created"; });
    expect(items).toHaveLength(1);
  });

  it("seals an orphaned open cohort after restart exactly once", () => {
    const f = fixture(); f.insert.run("one", "first"); f.insert.run("two", "other");
    f.store.settle(f.member("one", "absent"), f.settle("one"), () => { throw new Error("premature seal"); });
    f.settle("two")();
    const items: ReplacementReturnItem[] = [];
    new SqliteReplacementReturns(f.db).sweep((item) => { items.push(item); return "created"; });
    new SqliteReplacementReturns(f.db).sweep((item) => { items.push(item); return "created"; });
    expect(items).toHaveLength(1);
    expect(must(items[0]).absent).toMatchObject([{ id: "one", body: "first" }]);
  });
});
