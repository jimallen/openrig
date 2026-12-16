import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteReviewRecords } from "../src/adapters/sqlite-review-records.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach((db) => db.close()); });

describe("review workflow schema failure", () => {
  it("reports the genuinely absent workflow table as absent", () => {
    const db = createDb();
    opened.push(db);
    expect(new SqliteReviewRecords(db).listActiveWorkflowInstances()).toEqual({ kind: "schema_absent" });
  });

  it("does not classify a different missing table or a lookalike error as workflow schema absence", () => {
    const db = createDb();
    opened.push(db);
    const records = new SqliteReviewRecords(db);
    let error: unknown;
    try { db.prepare("SELECT * FROM unrelated_table").get(); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(Error);
    expect(records.classifyWorkflowReadFailure(error)).toBe("other");
    expect(records.classifyWorkflowReadFailure(new Error("no such table: workflow_instances"))).toBe("other");
  });

  it("does not hide a malformed existing workflow table", () => {
    const db = createDb();
    opened.push(db);
    db.exec("CREATE TABLE workflow_instances (broken TEXT)");
    expect(() => new SqliteReviewRecords(db).listActiveWorkflowInstances()).toThrow();
  });
});
