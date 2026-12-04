import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => opened.splice(0).forEach(db => { if (db.open) db.close(); }));
const fields = [
  ["targetRepo", "target_repo"], ["summary", "summary"], ["humanIntent", "human_intent"],
  ["replyTo", "reply_to"], ["humanQuestions", "human_questions"], ["evidenceRef", "evidence_ref"],
  ["mintingGeneration", "minting_generation_uuid"], ["claimedGeneration", "claimed_by_generation_uuid"],
] as const;
function fixture() { const db = createDb(); opened.push(db); return { db, items: new SqliteQueueItems(db) }; }
describe("Queue item optional field capabilities", () => {
  it("keeps queue item schema probes behind the port", () => {
    const source = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/PRAGMA\s+table_info\(queue_items\)/i);
    expect(source).toContain("this.items.supportsOptionalField(");
  });
  it.each(fields)("detects %s independently on current and older stores", (field, column) => {
    const { db, items } = fixture();
    expect(items.supportsOptionalField(field)).toBe(false);
    db.exec(`CREATE TABLE queue_items (qitem_id TEXT, ${column} TEXT)`);
    for (const [other] of fields) expect(items.supportsOptionalField(other)).toBe(other === field);
    db.exec("DROP TABLE queue_items"); expect(items.supportsOptionalField(field)).toBe(false);
  });
  it("returns false for failed queries and a closed connection", () => {
    const { db, items } = fixture();
    const prepare = vi.spyOn(db, "prepare").mockImplementation(() => { throw new Error("probe failed"); });
    expect(items.supportsOptionalField("summary")).toBe(false); prepare.mockRestore();
    db.close(); expect(items.supportsOptionalField("summary")).toBe(false);
  });
});


describe("Queue created-list capability", () => {
  it("keeps the creation-time index probe behind QueueItems", () => {
    const source = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = \?/);
    expect(source).toContain("this.items.supportsBoundedCreatedWindow()");
  });

  it("observes index creation and removal on each call", () => {
    const { db, items } = fixture();
    db.exec("CREATE TABLE queue_items (ts_created TEXT)");
    expect(items.supportsBoundedCreatedWindow()).toBe(false);
    db.exec("CREATE INDEX unrelated ON queue_items(ts_created)");
    expect(items.supportsBoundedCreatedWindow()).toBe(false);
    db.exec("CREATE INDEX idx_queue_items_ts_created ON queue_items(ts_created)");
    expect(items.supportsBoundedCreatedWindow()).toBe(true);
    db.exec("DROP INDEX idx_queue_items_ts_created");
    expect(items.supportsBoundedCreatedWindow()).toBe(false);
  });

  it("propagates failed and closed store probes", () => {
    const { db, items } = fixture();
    const prepare = vi.spyOn(db, "prepare").mockImplementation(() => { throw new Error("index lookup failed"); });
    expect(() => items.supportsBoundedCreatedWindow()).toThrow("index lookup failed");
    prepare.mockRestore();
    db.close();
    expect(() => items.supportsBoundedCreatedWindow()).toThrow();
  });
});
