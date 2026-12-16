import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { qitemId } from "../src/domain/qitem-id.js";
const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() { const db = createDb(); opened.push(db); db.exec("CREATE TABLE queue_items (qitem_id TEXT, destination_session TEXT, handed_off_from TEXT, chain_of_record TEXT, state TEXT)"); return { db, items: new SqliteQueueItems(db) }; }
describe("handoff advisory successor lookup", () => {
  it("matches the target ID or destination and direct or chain lineage, across states but never self", () => {
    const { db, items } = fixture();
    const insert = db.prepare("INSERT INTO queue_items VALUES (?, ?, ?, ?, ?)");
    insert.run("source", "self@rig", "source", '["source"]', "done");
    expect(items.hasHandoffAdvisorySuccessor(qitemId("source"), "source")).toBe(false);
    insert.run("s1", "owner@rig", "source", null, "done");
    expect(items.hasHandoffAdvisorySuccessor(qitemId("source"), "s1")).toBe(true);
    expect(items.hasHandoffAdvisorySuccessor(qitemId("source"), "owner@rig")).toBe(true);
    expect(items.hasHandoffAdvisorySuccessor(qitemId("source"), "missing")).toBe(false);
    db.prepare("DELETE FROM queue_items WHERE qitem_id = ?").run("s1");
    insert.run("s2", "later@rig", null, '["other","source"]', "handed-off");
    expect(items.hasHandoffAdvisorySuccessor(qitemId("source"), "s2")).toBe(true);
    expect(items.hasHandoffAdvisorySuccessor(qitemId("source"), "later@rig")).toBe(true);
    expect(items.hasHandoffAdvisorySuccessor(qitemId("other-source"), "later@rig")).toBe(false);
  });
  it("preserves malformed chain and missing/malformed store errors", () => {
    const { db, items } = fixture(); db.prepare("INSERT INTO queue_items VALUES (?, ?, ?, ?, ?)").run("s", "owner@rig", null, "[oops", "pending");
    expect(() => items.hasHandoffAdvisorySuccessor(qitemId("source"), "owner@rig")).toThrow();
    db.exec("DROP TABLE queue_items"); expect(() => items.hasHandoffAdvisorySuccessor(qitemId("source"), "owner@rig")).toThrow();
    db.exec("CREATE TABLE queue_items (broken TEXT)"); expect(() => items.hasHandoffAdvisorySuccessor(qitemId("source"), "owner@rig")).toThrow();
  });
  it("keeps the advisory successor SQL out of QueueRepository", () => {
    const source = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
    expect(source).not.toContain("SELECT 1 FROM queue_items s\n          WHERE (s.qitem_id = ? OR s.destination_session = ?)");
  });
});
