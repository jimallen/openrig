import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { QueueItemDuplicateIdError } from "../src/domain/queue-items.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { instantOf, timeTextOf } from "../src/domain/time-values.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => { if (db.open) db.close(); }); });
const at = instantOf(new Date("2026-01-01T00:00:00.000Z"));
function fixture(hasTargetRepo: boolean) {
  const db = createDb(); opened.push(db);
  db.exec(`CREATE TABLE queue_items (qitem_id TEXT PRIMARY KEY, ts_created TEXT, ts_updated TEXT, source_session TEXT, destination_session TEXT, state TEXT, priority TEXT, tier TEXT, tags TEXT, expires_at TEXT, chain_of_record TEXT, handed_off_from TEXT, body TEXT${hasTargetRepo ? ", target_repo TEXT" : ""})`);
  return { db, items: new SqliteQueueItems(db) };
}
describe("Queue create writer", () => {
  it("keeps the initial create insert behind QueueItems", () => {
    const source = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
    const start = source.indexOf("  private createInTransactionalContext("); const end = source.indexOf("  private validateReplyTo(", start);
    expect(start).toBeGreaterThan(-1); expect(end).toBeGreaterThan(start);
    const method = source.slice(start, end);
    expect(method).toContain("this.items.insertCreatedItem(");
    expect(method).not.toMatch(/INSERT\s+INTO\s+queue_items/i);
  });
  it.each([false, true])("inserts exact values on target-repo schema=%s", (hasTargetRepo) => {
    const { db, items } = fixture(hasTargetRepo);
    const data = { id: qitemId("a"), at, source: "source@rig", destination: "dest@rig", priority: "routine", tier: null, tags: '["å"]', expiresAt: timeTextOf(" invalid expiry "), chain: "[]", handedOffFrom: null, body: "", targetRepo: "repo", destinationTarget: targetNode.unrecorded("test") };
    items.insertCreatedItem(data);
    expect(db.prepare("SELECT * FROM queue_items").get()).toEqual({ qitem_id: "a", ts_created: at, ts_updated: at, source_session: "source@rig", destination_session: "dest@rig", state: "pending", priority: "routine", tier: null, tags: '["å"]', expires_at: " invalid expiry ", chain_of_record: "[]", handed_off_from: null, body: "", ...(hasTargetRepo ? { target_repo: "repo" } : {}) });
    expect(() => { items.insertCreatedItem(data); }).toThrow(QueueItemDuplicateIdError);
    const other = { ...data, id: qitemId("b"), tags: null, expiresAt: null, chain: null, body: "body", targetRepo: null };
    expect(() => db.transaction(() => { items.insertCreatedItem(other); throw new Error("rollback"); })()).toThrow("rollback");
    expect(db.prepare("SELECT count(*) AS n FROM queue_items").get()).toEqual({ n: 1 });
  });
  it("propagates missing, malformed and closed store errors", () => {
    const { db, items } = fixture(true);
    const data = { id: qitemId("a"), at, source: "s", destination: "d", priority: "routine", tier: null, tags: null, expiresAt: null, chain: null, handedOffFrom: null, body: "", targetRepo: null, destinationTarget: targetNode.unrecorded("test") };
    const write = () => { items.insertCreatedItem(data); };
    db.exec("DROP TABLE queue_items"); expect(write).toThrow();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT)"); expect(write).toThrow();
    db.close(); expect(write).toThrow("The database connection is not open");
  });
});
