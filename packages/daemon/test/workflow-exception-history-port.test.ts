import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() { const db = createDb(); opened.push(db); return { db, items: new SqliteQueueItems(db) }; }
const query = { occurrence: "occurrence:p", instance: "instance:i", workflow: "workflow:w", recovery: "recovery:p" };
const required = ["occurrence:p", "instance:i", "workflow:w", "workflow-exception", "exception:stuck_overdue"];

describe("historical stuck exception Queue read", () => {
  it("requires all exact tags, excludes the recovery tag and returns the first matching row regardless of state", () => {
    const { db, items } = fixture();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT, destination_session TEXT, state TEXT, tags TEXT)");
    const insert = db.prepare("INSERT INTO queue_items VALUES (?, ?, ?, ?)");
    for (let i = 0; i < required.length; i++) insert.run(`missing-${String(i)}`, "owner", "pending", JSON.stringify(required.filter((_, n) => n !== i)));
    insert.run("substring", "owner", "pending", JSON.stringify(required.map(x => `${x}-extra`)));
    insert.run("modern", "owner", "pending", JSON.stringify([...required, query.recovery]));
    insert.run("broken", "owner", "pending", "[oops");
    insert.run("object", "owner", "pending", JSON.stringify({ occurrence: "occurrence:p" }));
    insert.run("historical", "old@rig", "done", JSON.stringify(required));
    insert.run("later", "later@rig", "pending", JSON.stringify(required));
    expect(items.historicalStuckExceptionOf(query)).toEqual({ qitemId: "historical", destinationSession: "old@rig" });
    db.prepare("DELETE FROM queue_items WHERE qitem_id IN ('historical','later')").run();
    expect(items.historicalStuckExceptionOf(query)).toBeNull();
  });
  it("propagates missing and malformed stores", () => {
    const { db, items } = fixture();
    expect(() => items.historicalStuckExceptionOf(query)).toThrow();
    db.exec("CREATE TABLE queue_items (broken TEXT)");
    expect(() => items.historicalStuckExceptionOf(query)).toThrow();
  });
  it("keeps the query out of the exception policy", () => {
    const source = readFileSync(new URL("../src/domain/workflow/workflow-exception-escalation.ts", import.meta.url), "utf8");
    expect(source).not.toContain("SELECT qitem_id, destination_session FROM queue_items");
  });
});
