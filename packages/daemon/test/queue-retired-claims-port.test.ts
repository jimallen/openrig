import { readFileSync } from "node:fs";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() { const db = createDb(); opened.push(db); return { db, items: new SqliteQueueItems(db) }; }
describe("retiring generation Queue claims", () => {
  it("returns only in-progress claims of the exact generation, preserving order and multiplicity", () => {
    const { db } = fixture();
    db.exec(`CREATE TABLE queue_items (qitem_id TEXT, state TEXT, claimed_by_generation_uuid TEXT);
      INSERT INTO queue_items VALUES ('z','in-progress','old'),('a','in-progress','old'),('a','in-progress','old'),
      ('new','in-progress','new'),('pending','pending','old'),('blocked','blocked','old'),('null','in-progress',NULL),('empty','in-progress','');`);
    const items = new SqliteQueueItems(db);
    expect(items.claimsOfGeneration("old")).toEqual(["z", "a", "a"]);
    expect(items.claimsOfGeneration("new")).toEqual(["new"]);
    expect(items.claimsOfGeneration("")).toEqual(["empty"]);
    expect(items.claimsOfGeneration("missing")).toEqual([]);
  });
  it("propagates missing and malformed Queue stores", () => {
    const { db, items } = fixture(); expect(() => items.claimsOfGeneration("old")).toThrow();
    db.exec("CREATE TABLE queue_items (broken TEXT)"); expect(() => items.claimsOfGeneration("old")).toThrow();
  });
  it("returns no claims on a legacy store without generation stamps", () => {
    const { db } = fixture();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT, state TEXT)");
    expect(new SqliteQueueItems(db).claimsOfGeneration("old")).toEqual([]);
  });
  it("propagates a legacy store removed after adapter construction", () => {
    const { db } = fixture();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT, state TEXT)");
    const items = new SqliteQueueItems(db);
    expect(items.claimsOfGeneration("old")).toEqual([]);
    db.exec("DROP TABLE queue_items");
    expect(() => items.claimsOfGeneration("old")).toThrow();
  });
  it("propagates a generation-aware store removed after adapter construction", () => {
    const { db } = fixture();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT, state TEXT, claimed_by_generation_uuid TEXT)");
    const items = new SqliteQueueItems(db);
    expect(items.claimsOfGeneration("old")).toEqual([]);
    db.exec("DROP TABLE queue_items");
    expect(() => items.claimsOfGeneration("old")).toThrow();
  });
  it("keeps the generation scan out of QueueRepository", () => {
    const hasClaimedGenerationCode = (code: string): boolean => {
      const file = ts.createSourceFile("queue-repository.ts", code, ts.ScriptTarget.Latest, true);
      let found = false;
      const visit = (node: ts.Node): void => {
        if (found) return;
        if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node) || ts.isIdentifier(node)) {
          if (node.text.includes("claimed_by_generation_uuid")) { found = true; return; }
        }
        ts.forEachChild(node, visit);
      };
      visit(file);
      return found;
    };
    const source = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
    expect(hasClaimedGenerationCode(source)).toBe(false);
    expect(hasClaimedGenerationCode("/* claimed_by_generation_uuid in comment */ const x = 1;")).toBe(false);
    expect(hasClaimedGenerationCode("class X { f() { return \"SELECT qitem_id FROM queue_items WHERE claimed_by_generation_uuid = ?\"; } }")).toBe(true);
  });
});
