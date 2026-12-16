import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { qitemId } from "../src/domain/qitem-id.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() {
  const db = createDb(); opened.push(db);
  db.exec(`CREATE TABLE queue_items (qitem_id TEXT, summary TEXT, evidence_ref TEXT, minting_generation_uuid TEXT);
    INSERT INTO queue_items VALUES ('a','old-summary','old-evidence','old-generation'),('b','other-summary','other-evidence','other-generation');`);
  return { db, items: new SqliteQueueItems(db) };
}

describe("Queue additive metadata writes", () => {
  it("writes each exact value only to the named item and field, including an empty string", () => {
    const { db, items } = fixture();
    items.setSummary(qitemId("a"), "");
    items.setEvidenceRef(qitemId("a"), "proof: \u2603");
    items.setMintingGeneration(qitemId("a"), () => "generation-1");
    items.setSummary(qitemId("missing"), "ignored");
    expect(db.prepare("SELECT * FROM queue_items ORDER BY qitem_id").all()).toEqual([
      { qitem_id: "a", summary: "", evidence_ref: "proof: \u2603", minting_generation_uuid: "generation-1" },
      { qitem_id: "b", summary: "other-summary", evidence_ref: "other-evidence", minting_generation_uuid: "other-generation" },
    ]);
    items.setEvidenceRef(qitemId("a"), "");
    items.setMintingGeneration(qitemId("a"), () => "");
    expect(db.prepare("SELECT evidence_ref, minting_generation_uuid FROM queue_items WHERE qitem_id = ?").get("a"))
      .toEqual({ evidence_ref: "", minting_generation_uuid: "" });
  });
  it("propagates absent and malformed storage errors", () => {
    const { db, items } = fixture(); db.exec("DROP TABLE queue_items");
    const writes = [() => { items.setSummary(qitemId("a"), "x"); }, () => { items.setEvidenceRef(qitemId("a"), "x"); }, () => { items.setMintingGeneration(qitemId("a"), () => "x"); }];
    for (const write of writes) expect(write).toThrow();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT)");
    for (const write of writes) expect(write).toThrow();
  });
  it("keeps metadata SQL out of QueueRepository", () => {
    const source = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
    const hasMetadataUpdateSql = (text: string): boolean =>
      /\bUPDATE\s+queue_items\s+SET\s+(?:summary|evidence_ref|minting_generation_uuid)\s*=/i.test(text);
    expect(hasMetadataUpdateSql("UPDATE  queue_items  SET  summary = ?  WHERE  qitem_id = ?")).toBe(true);
    expect(hasMetadataUpdateSql("UPDATE\n  queue_items\n  SET\n  evidence_ref = ?")).toBe(true);
    expect(hasMetadataUpdateSql("UPDATE queue_items SET minting_generation_uuid = ?")).toBe(true);
    expect(hasMetadataUpdateSql(source)).toBe(false);
  });
});
