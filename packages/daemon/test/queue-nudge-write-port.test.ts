import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { instantOf } from "../src/domain/time-values.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => { if (db.open) db.close(); }); });
const time = instantOf(new Date("2026-01-01T00:00:00.000Z"));
function fixture() {
  const db = createDb(); opened.push(db);
  db.exec(`CREATE TABLE queue_items (qitem_id TEXT, last_nudge_attempt TEXT, last_nudge_result TEXT, body TEXT);
    INSERT INTO queue_items VALUES ('a','old-time','old-result','keep-a'),('b','keep-time','keep-result','keep-b')`);
  return { db, items: new SqliteQueueItems(db) };
}
describe("Queue nudge attempt writer", () => {
  it("keeps the repository nudge writer behind QueueItems", () => {
    const source = readFileSync(fileURLToPath(new URL("../src/domain/queue-repository.ts", import.meta.url)), "utf8");
    const start = source.indexOf("  recordNudgeAttempt(qitemId:");
    const end = source.indexOf("\n  }", start);
    expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
    const method = source.slice(start, end);
    expect(method).toContain("this.items.recordNudgeAttempt(");
    expect(method).not.toMatch(/\bUPDATE\s+queue_items\b/i);
  });

  it.each(["delivered", ""])("stores exact attempt and result %j only on the chosen row", result => {
    const { db, items } = fixture(); items.recordNudgeAttempt(qitemId("a"), time, result, null);
    expect(db.prepare("SELECT * FROM queue_items ORDER BY qitem_id").all()).toEqual([
      { qitem_id: "a", last_nudge_attempt: time, last_nudge_result: result, body: "keep-a" },
      { qitem_id: "b", last_nudge_attempt: "keep-time", last_nudge_result: "keep-result", body: "keep-b" },
    ]);
    items.recordNudgeAttempt(qitemId("missing"), time, result, null);
    expect(db.prepare("SELECT count(*) AS n FROM queue_items").get()).toEqual({ n: 2 });
  });
  it("participates in the caller's transaction and propagates store errors", () => {
    const { db, items } = fixture(); const write = () => { items.recordNudgeAttempt(qitemId("a"), time, "sent", null); };
    expect(() => db.transaction(() => { write(); throw new Error("rollback"); })()).toThrow("rollback");
    expect(db.prepare("SELECT last_nudge_attempt, last_nudge_result FROM queue_items WHERE qitem_id = 'a'").get()).toEqual({ last_nudge_attempt: "old-time", last_nudge_result: "old-result" });
    db.exec("DROP TABLE queue_items"); expect(write).toThrow();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT)"); expect(write).toThrow();
  });
  it("workspaces-tb12y: writes the class with its result where the column exists, so a later result replaces both", () => {
    const db = createDb(); opened.push(db);
    db.exec(`CREATE TABLE queue_items (qitem_id TEXT, last_nudge_attempt TEXT, last_nudge_result TEXT, last_nudge_failure_class TEXT);
      INSERT INTO queue_items VALUES ('a', NULL, NULL, NULL), ('b', 'keep-time', 'failed:keep', 'transient')`);
    const items = new SqliteQueueItems(db);
    items.recordNudgeAttempt(qitemId("a"), time, "failed:gone", "permanent-topology");
    expect(db.prepare("SELECT * FROM queue_items ORDER BY qitem_id").all()).toEqual([
      { qitem_id: "a", last_nudge_attempt: time, last_nudge_result: "failed:gone", last_nudge_failure_class: "permanent-topology" },
      { qitem_id: "b", last_nudge_attempt: "keep-time", last_nudge_result: "failed:keep", last_nudge_failure_class: "transient" },
    ]);
    items.recordNudgeAttempt(qitemId("a"), time, "verified", null);
    expect(db.prepare("SELECT last_nudge_result, last_nudge_failure_class FROM queue_items WHERE qitem_id = 'a'").get())
      .toEqual({ last_nudge_result: "verified", last_nudge_failure_class: null });
  });
  it("propagates a closed connection error", () => {
    const { db, items } = fixture();
    db.close();
    expect(() => { items.recordNudgeAttempt(qitemId("a"), time, "sent", null); }).toThrow("The database connection is not open");
  });
});
