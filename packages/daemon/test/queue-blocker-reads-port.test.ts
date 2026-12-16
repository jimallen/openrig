import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { qitemId } from "../src/domain/qitem-id.js";
const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() { const db = createDb(); opened.push(db); return { db, items: new SqliteQueueItems(db) }; }
describe("Queue blocker completion reads", () => {
  it("returns blocked dependents and matching handoff successors in database order", () => {
    const { db, items } = fixture();
    db.exec(`CREATE TABLE queue_items (qitem_id TEXT, destination_session TEXT, state TEXT, blocked_on TEXT, handed_off_from TEXT);
      INSERT INTO queue_items VALUES ('z','waiter@rig','blocked','blocker',NULL),('a','waiter2@rig','blocked','blocker',NULL),
      ('pending','waiter@rig','pending','blocker',NULL),('other','waiter@rig','blocked','else',NULL),
      ('s2','worker@rig','done',NULL,'blocker'),('s1','worker@rig','pending',NULL,'blocker'),
      ('wrong-dest','else@rig','pending',NULL,'blocker'),('wrong-source','worker@rig','pending',NULL,'else');`);
    expect(items.blockedWaitersOf(qitemId("blocker"))).toEqual([{ qitemId: "z", destinationSession: "waiter@rig" }, { qitemId: "a", destinationSession: "waiter2@rig" }]);
    expect(items.handoffSuccessorIdsOf(qitemId("blocker"), "worker@rig")).toEqual(["s2", "s1"]);
    expect(items.blockedWaitersOf(qitemId("missing"))).toEqual([]);
    expect(items.handoffSuccessorIdsOf(qitemId("blocker"), "missing")).toEqual([]);
  });
  it("reads rows inserted earlier in the same transaction", () => {
    const { db, items } = fixture(); db.exec("CREATE TABLE queue_items (qitem_id TEXT, destination_session TEXT, state TEXT, blocked_on TEXT, handed_off_from TEXT)");
    db.transaction(() => {
      db.prepare("INSERT INTO queue_items VALUES (?, ?, ?, ?, ?)").run("s", "worker@rig", "pending", null, "blocker");
      expect(items.handoffSuccessorIdsOf(qitemId("blocker"), "worker@rig")).toEqual(["s"]);
    })();
  });
  it("propagates missing and malformed Queue stores", () => {
    const { db, items } = fixture(); const reads = [() => items.blockedWaitersOf(qitemId("x")), () => items.handoffSuccessorIdsOf(qitemId("x"), "owner")];
    for (const read of reads) expect(read).toThrow(); db.exec("CREATE TABLE queue_items (broken TEXT)"); for (const read of reads) expect(read).toThrow();
  });
  it("keeps these blocker SQL reads out of QueueRepository", () => {
    const source = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
    expect(source).not.toContain("SELECT qitem_id, destination_session FROM queue_items WHERE blocked_on = ? AND state = 'blocked'");
    expect(source).not.toContain("SELECT qitem_id FROM queue_items WHERE handed_off_from = ? AND destination_session = ?");
  });
});
