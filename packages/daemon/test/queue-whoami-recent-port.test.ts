import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { registerStoredInstantMs } from "../src/db/connection.js";
import { compareStoredInstants } from "../src/domain/time-values.js";
import { qitemId, type QitemId } from "../src/domain/qitem-id.js";
import { must } from "./helpers/must.js";

interface Row { id: string; destination: string; state: string; updated: string | null }
type Fault = "closed" | "missing-table" | "missing-column" | "missing-function" | "function-error";
interface Harness { seed(row: Row): void; fault(fault: Fault): void; recent(destination: string, limit: number): QitemId[]; snapshot<T>(read: () => T): T; close(): void }
function fake(): Harness {
  const rows: Row[] = []; let fault: Fault | undefined;
  return {
    seed: (row) => { rows.push(row); }, fault: (value) => { fault = value; }, close: () => { fault = "closed"; },
    snapshot: (read) => { if (fault === "closed") throw new Error("closed"); return read(); },
    recent: (destination, limit) => {
      if (fault !== undefined || !Number.isSafeInteger(limit)) throw new Error(fault ?? "invalid limit");
      const sorted = rows.filter((row) => row.destination === destination && ["pending", "in-progress", "blocked"].includes(row.state))
        .sort((a, b) => compareStoredInstants(a.updated, b.updated, "desc") || Buffer.compare(Buffer.from(b.id), Buffer.from(a.id)))
        .map((row) => qitemId(row.id));
      return limit < 0 ? sorted : sorted.slice(0, limit);
    },
  };
}
function sqlite(): Harness {
  let db = new Database(":memory:"); registerStoredInstantMs(db);
  db.exec("CREATE TABLE queue_items (qitem_id TEXT, destination_session TEXT, state TEXT, ts_updated TEXT)");
  let items = new SqliteQueueItems(db);
  return {
    seed: (row) => { db.prepare("INSERT INTO queue_items VALUES (?, ?, ?, ?)").run(row.id, row.destination, row.state, row.updated); },
    fault: (fault) => {
      if (fault === "closed") db.close();
      if (fault === "missing-table") db.exec("DROP TABLE queue_items");
      if (fault === "missing-column") { db.exec("DROP TABLE queue_items; CREATE TABLE queue_items (qitem_id TEXT)"); }
      if (fault === "function-error") db.function("stored_instant_ms", (value: unknown) => { throw new Error(`time read failed (${String(value)})`); });
      if (fault === "missing-function") {
        const saved = db.prepare("SELECT * FROM queue_items").all() as { qitem_id: string; destination_session: string; state: string; ts_updated: string | null }[];
        db.close(); db = new Database(":memory:");
        db.exec("CREATE TABLE queue_items (qitem_id TEXT, destination_session TEXT, state TEXT, ts_updated TEXT)");
        for (const row of saved) db.prepare("INSERT INTO queue_items VALUES (?, ?, ?, ?)").run(row.qitem_id, row.destination_session, row.state, row.ts_updated);
        items = new SqliteQueueItems(db);
      }
    },
    recent: (destination, limit) => items.recentActiveIdsForDestination(destination, limit),
    snapshot: (read) => items.withReadSnapshot(read),
    close: () => { if (db.open) db.close(); },
  };
}
const rows: Row[] = [
  { id: "new", destination: "seat", state: "pending", updated: "2026-02-01T00:00:00.000Z" },
  { id: "a", destination: "seat", state: "pending", updated: "2026-01-01T00:00:00Z" },
  { id: "A", destination: "seat", state: "blocked", updated: "2026-01-01 00:00:00" },
  { id: "\uE000", destination: "seat", state: "in-progress", updated: "2026-01-01T00:00:00Z" },
  { id: "\u{10000}", destination: "seat", state: "pending", updated: "2026-01-01T00:00:00Z" },
  { id: "bad", destination: "seat", state: "pending", updated: "unreadable" },
  { id: "nil", destination: "seat", state: "blocked", updated: null },
  { id: "other", destination: "other", state: "pending", updated: "2030-01-01T00:00:00Z" },
  { id: "done", destination: "seat", state: "done", updated: "2030-01-01T00:00:00Z" },
];
describe.each([["fake", fake], ["SQLite", sqlite]] as const)("recent active queue items: %s", (_name, make) => {
  it("orders instants, SQLite binary ties and unreadable values and applies the limit", () => {
    const h = make(); try { for (const row of rows) h.seed(row);
      expect(h.recent("seat", 20)).toEqual(["new", "\u{10000}", "\uE000", "a", "A", "nil", "bad"]);
      expect(h.recent("seat", 3)).toEqual(["new", "\u{10000}", "\uE000"]);
      expect(h.recent("seat", -1)).toHaveLength(7);
      expect(h.recent("seat", 0)).toEqual([]);
      expect(h.recent("unknown", 20)).toEqual([]);
    } finally { h.close(); }
  });
  it.each(["closed", "missing-table", "missing-column", "missing-function", "function-error"] as const)("propagates %s backend errors", (fault) => {
    const h = make(); try { h.seed(must(rows[0])); h.fault(fault); expect(() => h.recent("seat", 20)).toThrow(); } finally { h.close(); }
  });
  it.each([1.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects invalid limit %s", (limit) => {
    const h = make(); try { h.seed(must(rows[0])); expect(() => h.recent("seat", limit)).toThrow(); } finally { h.close(); }
  });
  it("returns snapshot results and propagates callback and closed-store errors", () => {
    const h = make(); try {
      expect(h.snapshot(() => "ok")).toBe("ok");
      expect(() => h.snapshot(() => { throw new Error("read failed"); })).toThrow("read failed");
      h.fault("closed"); expect(() => h.snapshot(() => "unreachable")).toThrow();
    } finally { h.close(); }
  });
});

it("keeps whoami's recent selection at the QueueItems boundary", () => {
  const source = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
  const start = source.indexOf("  whoami(session:");
  const end = source.indexOf("  countOpenFor(", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const whoami = source.slice(start, end);
  expect(whoami).toContain("this.items.recentActiveIdsForDestination(session, limit)");
  expect(whoami).not.toMatch(/SELECT\s+[\s\S]*?FROM\s+queue_items/i);
});
