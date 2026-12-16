import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { storedTimeOf } from "../src/domain/time-values.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() { const db = createDb(); opened.push(db); return { db, items: new SqliteQueueItems(db) }; }

describe("workflow keepalive Queue frontier facts", () => {
  it("returns requested rows in the original database order with their raw deadline facts", () => {
    const { db, items } = fixture();
    db.exec(`CREATE TABLE queue_items (qitem_id TEXT PRIMARY KEY, destination_session TEXT, state TEXT, ts_created TEXT, claimed_at TEXT, closure_required_at TEXT);
      INSERT INTO queue_items VALUES ('a','first@rig','pending','bad',NULL,'2026-01-03 00:00:00'), ('b','second@rig','done','2026-01-01T10:00:00Z','2026-01-02 10:00:00',NULL), ('c','other@rig','pending','x',NULL,NULL);`);
    expect(items.keepaliveFrontierOf([qitemId("b"), qitemId("a"), qitemId("a"), qitemId("missing")])).toEqual([
      { qitemId: "a", destinationSession: "first@rig", state: "pending", createdAt: storedTimeOf("bad"), claimedAt: null, closureRequiredAt: storedTimeOf("2026-01-03 00:00:00") },
      { qitemId: "b", destinationSession: "second@rig", state: "done", createdAt: storedTimeOf("2026-01-01T10:00:00Z"), claimedAt: storedTimeOf("2026-01-02 10:00:00"), closureRequiredAt: null },
    ]);
  });
  it("short circuits an empty frontier and propagates missing or malformed stores", () => {
    const { db, items } = fixture();
    expect(items.keepaliveFrontierOf([])).toEqual([]);
    expect(() => items.keepaliveFrontierOf([qitemId("a")])).toThrow();
    db.exec("CREATE TABLE queue_items (broken TEXT)");
    expect(() => items.keepaliveFrontierOf([qitemId("a")])).toThrow();
  });
  it("removes the frontier SQL from the policy", () => {
    const source = readFileSync(new URL("../src/domain/policies/workflow-keepalive.ts", import.meta.url), "utf8");
    expect(source).not.toContain("FROM queue_items WHERE qitem_id IN");
  });
  it("passes duplicate frontier ids directly to SQLite without deduplicating past its variable limit", () => {
    const { db, items } = fixture();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT PRIMARY KEY, destination_session TEXT, state TEXT, ts_created TEXT, claimed_at TEXT, closure_required_at TEXT);");
    const duplicates = Array.from({ length: 32_767 }, () => qitemId("dup"));
    expect(() => items.keepaliveFrontierOf(duplicates)).toThrow(/too many SQL variables/i);
  });
});
