import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { qitemId } from "../src/domain/qitem-id.js";
import type { HumanAnswers } from "../src/domain/human-questions.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() {
  const db = createDb(); opened.push(db);
  db.exec(`CREATE TABLE queue_items (qitem_id TEXT, human_answers TEXT, marker TEXT);
    INSERT INTO queue_items VALUES ('a',NULL,'first'),('b','old','second');`);
  return { db, items: new SqliteQueueItems(db) };
}

describe("Queue human-answer writes", () => {
  it("stores exact JSON for option and typed answers on only the named row", () => {
    const { db, items } = fixture();
    const answers: HumanAnswers = { db: "sqlite", ship: { kind: "typed-reply", text: "yes ☃", placement: "first-unanswered", unansweredCount: 0 } };
    items.setHumanAnswers(qitemId("a"), answers);
    expect(db.prepare("SELECT * FROM queue_items ORDER BY qitem_id").all()).toEqual([
      { qitem_id: "a", human_answers: JSON.stringify(answers), marker: "first" },
      { qitem_id: "b", human_answers: "old", marker: "second" },
    ]);
    expect(() => db.transaction(() => { items.setHumanAnswers(qitemId("a"), { db: "pg" }); throw new Error("rollback"); })()).toThrow("rollback");
    expect(db.prepare("SELECT human_answers FROM queue_items WHERE qitem_id = ?").get("a")).toEqual({ human_answers: JSON.stringify(answers) });
  });
  it("stores empty answers, ignores missing ids and propagates serialization errors", () => {
    const { db, items } = fixture();
    items.setHumanAnswers(qitemId("a"), {});
    items.setHumanAnswers(qitemId("missing"), { q: "answer" });
    expect(db.prepare("SELECT human_answers FROM queue_items WHERE qitem_id = ?").get("a")).toEqual({ human_answers: "{}" });
    const bad: HumanAnswers = { q: "answer" };
    Object.defineProperty(bad, "toJSON", { value: () => { throw new Error("encoding failed"); } });
    expect(() => { items.setHumanAnswers(qitemId("a"), bad); }).toThrow("encoding failed");
    expect(db.prepare("SELECT human_answers FROM queue_items WHERE qitem_id = ?").get("a")).toEqual({ human_answers: "{}" });
  });
  it("propagates missing and malformed store errors", () => {
    const { db, items } = fixture(); db.exec("DROP TABLE queue_items");
    expect(() => { items.setHumanAnswers(qitemId("a"), { q: "a" }); }).toThrow();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT)");
    expect(() => { items.setHumanAnswers(qitemId("a"), { q: "a" }); }).toThrow();
  });
  it("keeps the answer update SQL out of QueueRepository", () => {
    const source = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
    expect(source).not.toContain("UPDATE queue_items SET human_answers = ? WHERE qitem_id = ?");
  });
});
