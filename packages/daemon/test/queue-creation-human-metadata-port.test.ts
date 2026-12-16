import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { qitemId } from "../src/domain/qitem-id.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() {
  const db = createDb(); opened.push(db);
  db.exec(`CREATE TABLE queue_items (qitem_id TEXT, human_intent TEXT, human_detail TEXT, reply_to TEXT, human_questions TEXT);
    INSERT INTO queue_items VALUES ('a','old','old','old','old'),('b','keep','keep','keep','keep')`);
  return { db, items: new SqliteQueueItems(db) };
}
const questions = [{ id: "q", question: "Choice?", options: [{ id: "yes", label: "Yes" }] }];
describe("Queue creation human metadata writers", () => {
  it("writes the exact intent and nullable detail only to the named item", () => {
    const { db, items } = fixture();
    items.setHumanIntent(qitemId("a"), null, "");
    expect(db.prepare("SELECT human_intent, human_detail FROM queue_items WHERE qitem_id = 'a'").get()).toEqual({ human_intent: null, human_detail: "" });
    expect(db.prepare("SELECT human_intent, human_detail FROM queue_items WHERE qitem_id = 'b'").get()).toEqual({ human_intent: "keep", human_detail: "keep" });
  });
  it("writes the exact reply only to the named item", () => {
    const { db, items } = fixture(); items.setReplyTo(qitemId("a"), qitemId("parent"));
    expect(db.prepare("SELECT reply_to FROM queue_items ORDER BY qitem_id").all()).toEqual([{ reply_to: "parent" }, { reply_to: "keep" }]);
  });
  it("writes the exact JSON questions only to the named item", () => {
    const { db, items } = fixture(); items.setHumanQuestions(qitemId("a"), questions);
    expect(db.prepare("SELECT human_questions FROM queue_items ORDER BY qitem_id").all()).toEqual([{ human_questions: JSON.stringify(questions) }, { human_questions: "keep" }]);
  });
  it("propagates missing-column errors and rolls all writes back on failure", () => {
    const { db, items } = fixture();
    expect(() => db.transaction(() => { items.setHumanIntent(qitemId("a"), "decision", "detail"); items.setReplyTo(qitemId("a"), qitemId("parent")); items.setHumanQuestions(qitemId("a"), questions); throw new Error("rollback"); })()).toThrow("rollback");
    expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id = 'a'").get()).toEqual({ qitem_id: "a", human_intent: "old", human_detail: "old", reply_to: "old", human_questions: "old" });
    db.exec("DROP TABLE queue_items; CREATE TABLE queue_items (qitem_id TEXT)");
    expect(() => { items.setHumanIntent(qitemId("a"), null, null); }).toThrow();
    expect(() => { items.setReplyTo(qitemId("a"), qitemId("parent")); }).toThrow();
    expect(() => { items.setHumanQuestions(qitemId("a"), questions); }).toThrow();
  });
  it("keeps these SQL writes out of QueueRepository", () => {
    const source = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
    expect(source).not.toContain("UPDATE queue_items SET human_intent = ?, human_detail = ? WHERE qitem_id = ?");
    expect(source).not.toContain("UPDATE queue_items SET reply_to = ? WHERE qitem_id = ?");
    expect(source).not.toContain("UPDATE queue_items SET human_questions = ? WHERE qitem_id = ?");
  });
});
