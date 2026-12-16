import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { instantOf } from "../src/domain/time-values.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => { if (db.open) db.close(); }); });
function fixture(current: boolean) {
  const db = createDb(); opened.push(db);
  db.exec(`CREATE TABLE queue_items (qitem_id TEXT PRIMARY KEY, ts_created TEXT, ts_updated TEXT, source_session TEXT, destination_session TEXT, state TEXT, priority TEXT, tier TEXT, tags TEXT, handed_off_from TEXT, chain_of_record TEXT, body TEXT, expires_at TEXT DEFAULT 'default-expiry'${current ? ", target_repo TEXT" : ""})`);
  return { db, items: new SqliteQueueItems(db) };
}
const successor = { id: qitemId("next"), at: instantOf(new Date("2026-01-01T00:00:00.000Z")), source: "from@rig", destination: "to@rig", priority: "normal", tier: "work", tags: '["x"]', handedOffFrom: qitemId("previous"), chain: '["a"]', body: "body", targetRepo: "repo", destinationTarget: targetNode.unrecorded("test") };

describe("Queue handoff successor writer", () => {
  it.each([["handoff", "handoffAndComplete"], ["handoffAndComplete", "closeCrossHostHandoffSource"]])("keeps %s successor insertion behind QueueItems", (name, next) => {
    const source = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
    const start = source.indexOf(`  ${name}(`); const end = source.indexOf(`  ${next}(`, start);
    expect(start).toBeGreaterThan(-1);
    const method = source.slice(start, end < 0 ? undefined : end);
    expect(method).toContain("this.items.insertHandoffSuccessor(");
    expect(method).not.toMatch(/INSERT\s+INTO\s+queue_items/i);
  });
  it.each([true, false])("preserves fields and omitted defaults (target repo column: %s)", current => {
    const { db, items } = fixture(current);
    items.insertHandoffSuccessor(successor);
    expect(db.prepare("SELECT * FROM queue_items").get()).toEqual({ qitem_id: "next", ts_created: "2026-01-01T00:00:00.000Z", ts_updated: "2026-01-01T00:00:00.000Z", source_session: "from@rig", destination_session: "to@rig", state: "pending", priority: "normal", tier: "work", tags: '["x"]', handed_off_from: "previous", chain_of_record: '["a"]', body: "body", expires_at: "default-expiry", ...(current ? { target_repo: "repo" } : {}) });
    expect(() => { items.insertHandoffSuccessor(successor); }).toThrow();
  });
  it("preserves null and empty fields and transaction rollback", () => {
    const { db, items } = fixture(true);
    expect(() => db.transaction(() => { items.insertHandoffSuccessor({ ...successor, tier: null, tags: null, body: "", targetRepo: null }); throw new Error("rollback"); })()).toThrow("rollback");
    expect(db.prepare("SELECT COUNT(*) AS n FROM queue_items").get()).toEqual({ n: 0 });
    items.insertHandoffSuccessor({ ...successor, tier: null, tags: null, body: "", targetRepo: null });
    expect(db.prepare("SELECT tier,tags,body,target_repo FROM queue_items").get()).toEqual({ tier: null, tags: null, body: "", target_repo: null });
  });
  it("propagates missing, malformed and closed store errors", () => {
    const { db, items } = fixture(true);
    db.exec("DROP TABLE queue_items"); expect(() => { items.insertHandoffSuccessor(successor); }).toThrow();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT)"); expect(() => { items.insertHandoffSuccessor(successor); }).toThrow();
    db.close(); expect(() => { items.insertHandoffSuccessor(successor); }).toThrow();
  });
});
