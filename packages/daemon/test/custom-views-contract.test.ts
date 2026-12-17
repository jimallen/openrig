import { parseInstant } from "../src/domain/time-values.js";
import { migrate } from "../src/db/migrate.js";
import { viewsCustomSchema } from "../src/db/migrations/030_views_custom.js";
import { describe, expect, it } from "vitest";
import { SqliteCustomViews } from "../src/adapters/sqlite-custom-views.js";
import type { CustomViewWrite, CustomViews } from "../src/domain/custom-views.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { FakeCustomViews } from "./helpers/fake-custom-views.js";
import { createDb } from "../src/db/connection.js";
import { CustomViewDefinitionError } from "../src/domain/custom-views.js";
import { must } from "./helpers/must.js";

function view(id: string, name: string): CustomViewWrite {
  return { viewId: id, viewName: name, definition: "SELECT 42 AS answer", registeredBySession: "first@rig", registeredAt: parseInstant("2001-02-03T04:05:06.000Z") };
}

interface Fixture { views: CustomViews; close(): void; drop(): void }
const cases: [string, () => Fixture][] = [
  ["memory", () => { const views = new FakeCustomViews(); return { views, close: () => { views.close(); }, drop: () => { views.dropTable(); } }; }],
  ["sqlite", () => { const db = createFullTestDb(); migrate(db, [viewsCustomSchema]); return { views: new SqliteCustomViews(db), close: () => db.close(), drop: () => { db.exec("DROP TABLE views_custom"); } }; }],
];

describe.each(cases)("custom views contract: %s", (_name, make) => {
  it("orders names, preserves identity and evaluation time across an update, and deletes by id", () => {
    const f = make();
    try {
      expect(f.views.list()).toEqual([]);
      f.views.save(view("b", "beta"), "insert"); f.views.save(view("a", "Alpha"), "insert");
      expect(f.views.list().map((row) => row.viewName)).toEqual(["Alpha", "beta"]);
      expect(f.views.getByName("missing")).toBeNull();
      f.views.markEvaluated("b", parseInstant("2001-02-04T00:00:00.000Z"));
      f.views.save({ ...view("b", "beta"), definition: "SELECT 42 AS answer", registeredBySession: "next@rig", registeredAt: parseInstant("2001-02-05T00:00:00.000Z") }, "update");
      expect(f.views.getById("b")).toMatchObject({ viewId: "b", registeredBySession: "next@rig", lastEvaluatedAt: "2001-02-04T00:00:00.000Z" });
      expect(f.views.acceptsLimit("SELECT 42 AS answer")).toBe(true);
      expect(f.views.acceptsLimit("SELECT 42 AS answer LIMIT 1")).toBe(false);
      expect(f.views.runDefinition("SELECT 42 AS answer", 7)).toEqual([{ answer: 42 }]);
      f.views.delete("a"); expect(f.views.getById("a")).toBeNull();
      expect(f.views.list().map((row) => row.viewId)).toEqual(["b"]);
    } finally { f.close(); }
  });
  it("returns detached records rather than exposing storage for mutation", () => {
    const f = make();
    try {
      f.views.save(view("a", "alpha"), "insert");
      const read = f.views.getByName("alpha");
      expect(read).not.toBeNull();
      if (!read) throw new Error("fixture was not saved");
      read.definition = "changed outside the port";
      expect(f.views.getById("a")?.definition).toBe("SELECT 42 AS answer");
      const listed = f.views.list();
      must(listed[0]).registeredBySession = "changed@rig";
      expect(f.views.getById("a")?.registeredBySession).toBe("first@rig");
    } finally { f.close(); }
  });
  it("rejects duplicate names and invalid query definitions", () => {
    const f = make();
    try {
      f.views.save(view("a", "same"), "insert");
      expect(() => { f.views.save(view("b", "same"), "insert"); }).toThrow();
      expect(() => f.views.runDefinition("not valid SQL", 1)).toThrow();
    } finally { f.close(); }
  });
  it("reports a failed storage query", () => {
    const f = make();
    try { f.drop(); expect(() => f.views.list()).toThrow(); expect(() => f.views.getByName("missing")).toThrow(); expect(() => f.views.getById("missing")).toThrow(); expect(() => { f.views.save(view("a", "alpha"), "insert"); }).toThrow(); expect(() => { f.views.delete("missing"); }).toThrow(); expect(() => { f.views.markEvaluated("missing", parseInstant("2001-01-01T00:00:00.000Z")); }).toThrow(); }
    finally { f.close(); }
  });
  it("reports a closed backend", () => {
    const f = make(); f.close();
    expect(() => f.views.list()).toThrow(); expect(() => { f.views.save(view("a", "alpha"), "insert"); }).toThrow();
    expect(() => f.views.runDefinition("SELECT 42 AS answer", 1)).toThrow();
  });
});

describe("SQLite custom view evaluation", () => {
  it("refuses an administrative pragma even when SQLite marks it readonly and row-producing", () => {
    const db = createDb();
    try {
      const definition = "/* view definition */ PRAGMA optimize";
      const statement = db.prepare(definition);
      expect(statement.readonly).toBe(true);
      expect(statement.reader).toBe(true);
      const views = new SqliteCustomViews(db);
      expect(views.validateDefinition(definition)).toBe("not-read-only");
      expect(() => views.runDefinition(definition, 1)).toThrow(CustomViewDefinitionError);
    } finally { db.close(); }
  });

  it("returns legacy timestamp text unchanged, including malformed text", () => {
    const db = createFullTestDb(); migrate(db, [viewsCustomSchema]);
    try {
      db.prepare("INSERT INTO views_custom (view_id, view_name, definition, registered_by_session, registered_at, last_evaluated_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run("old", "legacy", "SELECT 1", "operator@rig", "not-a-date", "also-not-a-date");
      expect(new SqliteCustomViews(db).getByName("legacy")).toMatchObject({ registeredAt: "not-a-date", lastEvaluatedAt: "also-not-a-date" });
    } finally { db.close(); }
  });

  it("applies the requested limit unless the stored definition already has one", () => {
    const db = createFullTestDb(); migrate(db, [viewsCustomSchema]);
    try {
      const views = new SqliteCustomViews(db);
      expect(views.runDefinition("SELECT 1 AS n UNION ALL SELECT 2 AS n;", 1)).toEqual([{ n: 1 }]);
      expect(views.runDefinition("SELECT 1 AS n UNION ALL SELECT 2 AS n LIMIT 2", 1)).toEqual([{ n: 1 }, { n: 2 }]);
    } finally { db.close(); }
  });

  it.each([
    "SELECT * FROM pragma_optimize(0x10002)",
    "WITH x AS (SELECT * FROM pragma_optimize(0x10002)) SELECT * FROM x",
    'SELECT * FROM "pragma_optimize"(0x10002)',
    "SELECT * FROM [pragma_optimize](0x10002)",
    "SELECT * FROM main.pragma_optimize(0x10002)",
  ])("SQLite's query-only gate refuses a read-shaped statistics write: %s", (definition) => {
    const db = createFullTestDb(); migrate(db, [viewsCustomSchema]);
    try {
      db.exec("CREATE TABLE probe(k TEXT); CREATE INDEX idx_k ON probe(k); WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM c WHERE n < 50) INSERT INTO probe(k) SELECT 'value-' || n FROM c");
      const views = new SqliteCustomViews(db);
      expect(() => views.runDefinition(definition, 10)).toThrow(CustomViewDefinitionError);
      expect(db.pragma("query_only", { simple: true })).toBe(0);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'sqlite_stat%'").all()).toEqual([]);
      db.prepare("INSERT INTO probe(k) VALUES ('after-refusal')").run();
    } finally { db.close(); }
  });

  it("restores the connection's prior query_only setting after success and a query error", () => {
    const db = createFullTestDb(); migrate(db, [viewsCustomSchema]);
    try {
      const views = new SqliteCustomViews(db);
      db.pragma("query_only = ON");
      expect(views.runDefinition("SELECT 1 AS answer", 1)).toEqual([{ answer: 1 }]);
      expect(db.pragma("query_only", { simple: true })).toBe(1);
      db.pragma("query_only = OFF");
      expect(() => views.runDefinition("SELECT json_extract('bad', '$') AS value", 1)).toThrow("malformed JSON");
      expect(db.pragma("query_only", { simple: true })).toBe(0);
      db.exec("CREATE TABLE after_error(id INTEGER)");
    } finally { db.close(); }
  });
});
