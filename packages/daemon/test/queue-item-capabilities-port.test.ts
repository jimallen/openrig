import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { qitemId } from "../src/domain/qitem-id.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => { if (db.open) db.close(); }); });
const features = [
  ["notification", "human_intent"], ["questions", "human_questions"], ["reply-threading", "reply_to"],
] as const;
describe("Queue human exchange features", () => {
  it("keeps queue item schema probes inside the adapter", () => {
    const source = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/PRAGMA\s+table_info\(queue_items\)/i);
    expect(source).not.toContain("supportsOptionalField");
    expect(source).toContain("this.items.offers(");
  });
  it.each(features)("caches %s from one construction probe", (feature, column) => {
    const db = createDb(); opened.push(db);
    db.exec(`CREATE TABLE queue_items (qitem_id TEXT, ${column} TEXT)`);
    const prepare = vi.spyOn(db, "prepare");
    const items = new SqliteQueueItems(db);
    expect(prepare.mock.calls.filter(([sql]) => sql === "PRAGMA table_info(queue_items)")).toHaveLength(1);
    for (const [other] of features) expect(items.offers(other)).toBe(other === feature);
    db.exec("DROP TABLE queue_items");
    expect(items.offers(feature)).toBe(true);
    expect(prepare.mock.calls.filter(([sql]) => sql === "PRAGMA table_info(queue_items)")).toHaveLength(1);
  });
  it("treats a failed schema probe as unavailable and caches it", () => {
    const db = createDb(); opened.push(db);
    const original = db.prepare.bind(db);
    const prepare = vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (sql === "PRAGMA table_info(queue_items)") throw new Error("probe failed");
      return original(sql);
    });
    const items = new SqliteQueueItems(db);
    for (const [feature] of features) expect(items.offers(feature)).toBe(false);
    expect(prepare.mock.calls.filter(([sql]) => sql === "PRAGMA table_info(queue_items)")).toHaveLength(1);
    prepare.mockRestore();
  });
  it.each(["summary", "evidence_ref", "minting_generation_uuid"] as const)("keeps %s when it is the only optional column", column => {
    const db = createDb(); opened.push(db);
    db.exec(`CREATE TABLE queue_items (qitem_id TEXT, ${column} TEXT); INSERT INTO queue_items (qitem_id) VALUES ('q')`);
    const items = new SqliteQueueItems(db);
    if (column === "summary") items.setSummary(qitemId("q"), "kept");
    else if (column === "evidence_ref") items.setEvidenceRef(qitemId("q"), "kept");
    else items.setMintingGeneration(qitemId("q"), () => "kept");
    expect(db.prepare(`SELECT ${column} AS value FROM queue_items WHERE qitem_id = ?`).get("q")).toEqual({ value: "kept" });
  });
});


describe("Queue created-list strategy", () => {
  it("keeps the creation-time index probe and strategy out of the domain port", () => {
    const source = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
    const port = readFileSync(new URL("../src/domain/queue-items.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = \?/);
    expect(source).not.toContain("supportsBoundedCreatedWindow");
    expect(port).not.toContain("boundedCreatedWindow");
  });

  it("propagates failed and closed store probes during adapter construction", () => {
    const db = createDb(); opened.push(db);
    const prepare = vi.spyOn(db, "prepare").mockImplementation(() => { throw new Error("index lookup failed"); });
    expect(() => new SqliteQueueItems(db)).toThrow("index lookup failed");
    prepare.mockRestore();
    db.close();
    expect(() => new SqliteQueueItems(db)).toThrow();
  });
});
