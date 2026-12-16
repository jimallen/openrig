import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { qitemId } from "../src/domain/qitem-id.js";
const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() { const db = createDb(); opened.push(db); return { db, items: new SqliteQueueItems(db) }; }
describe("Queue wake item reads", () => {
  it("returns exact item state and preserves missing and null state", () => {
    const { db, items } = fixture();
    db.exec(`CREATE TABLE queue_items (qitem_id TEXT, state TEXT, last_nudge_result TEXT);
      INSERT INTO queue_items VALUES ('a','pending',NULL),('b','done',NULL),('c',NULL,NULL)`);
    expect(items.wakeItemStateOf(qitemId("a"))).toBe("pending");
    expect(items.wakeItemStateOf(qitemId("b"))).toBe("done");
    expect(items.wakeItemStateOf(qitemId("c"))).toBeNull();
    expect(items.wakeItemStateOf(qitemId("none"))).toBeUndefined();
  });
  it("finds only active rows with the exact pump result in stored order", () => {
    const { db, items } = fixture();
    db.exec(`CREATE TABLE queue_items (qitem_id TEXT, state TEXT, last_nudge_result TEXT);
      INSERT INTO queue_items VALUES ('z','pending','retained:pump'),('a','in-progress','retained:pump'),('b','blocked','retained:pump'),
      ('closed','done','retained:pump'),('other','pending','retained:pump-more'),('none','pending',NULL)`);
    expect(items.pumpedWakeCandidateIds("retained:pump")).toEqual(["z", "a", "b"]);
    expect(items.pumpedWakeCandidateIds("retained:pump-more")).toEqual(["other"]);
    expect(items.pumpedWakeCandidateIds("missing")).toEqual([]);
  });
  it("propagates missing and malformed Queue stores", () => {
    const { db, items } = fixture(); const reads = [() => items.wakeItemStateOf(qitemId("a")), () => items.pumpedWakeCandidateIds("retained:pump")];
    for (const read of reads) expect(read).toThrow(); db.exec("CREATE TABLE queue_items (broken TEXT)"); for (const read of reads) expect(read).toThrow();
  });
  it("keeps these wake reads out of the repository", () => {
    const source = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
    expect(source).not.toContain("SELECT state FROM queue_items WHERE qitem_id = ?");
    expect(source).not.toContain("SELECT qitem_id FROM queue_items WHERE last_nudge_result = ?");
  });
});
