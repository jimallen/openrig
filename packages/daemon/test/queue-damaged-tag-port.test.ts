import { afterEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { qitemId } from "../src/domain/qitem-id.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() {
  const db = createDb(); opened.push(db); migrate(db, ALL_MIGRATIONS);
  const insert = db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, tags, body) VALUES (?, ?, ?, 's@r', 'd@r', ?, ?, 'body')`);
  const add = (id: string, tags: string | null, state = "pending", at = "2026-01-01T00:00:00Z") => insert.run(id, at, at, state, tags);
  return { db, items: new SqliteQueueItems(db), add };
}

describe("Queue damaged tags and wake aggregate writes", () => {
  it("finds exact quoted damaged tags in original instant order with optional exclusions and states", () => {
    const { db, items, add } = fixture();
    add("bad-time", '["a","instance:i1",', "pending", "bad-time");
    add("hit", '["a","instance:i1",', "pending", "2026-01-01 01:02:03");
    add("linked", '["a","instance:i1","recovery-for:x",', "pending", "2026-01-01T02:00:00Z");
    add("closed", '["a","instance:i1",', "done", "2026-01-01T03:00:00Z");
    add("prefix", '["a","instance:i10",'); add("readable", '["a","instance:i1"]'); add("null", null);
    expect(items.damagedTaggedItems({ tags: ["a", "instance:i1"], without: "recovery-for:x", states: ["pending"] })).toEqual([
      { qitemId: "bad-time", state: "pending", tsCreated: { text: "bad-time", at: null } },
      { qitemId: "hit", state: "pending", tsCreated: { text: "2026-01-01 01:02:03", at: "2026-01-01T01:02:03.000Z" } },
    ]);
    expect(items.damagedTaggedItems({ tags: ["a"], states: ["done"] }).map(row => row.qitemId)).toEqual([qitemId("closed")]);
    expect(() => items.damagedTaggedItems({ tags: [] })).toThrow();
    db.exec("DROP TABLE queue_items"); expect(() => items.damagedTaggedItems({ tags: ["a"] })).toThrow();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT)"); expect(() => items.damagedTaggedItems({ tags: ["a"] })).toThrow();
  });

  it("writes exact tag JSON for the exact ID and shares the enclosing transaction", () => {
    const { db, items, add } = fixture();
    add("", "[]"); add("other", "[]");
    items.replaceWakeAggregateTags(qitemId(""), ["quote:\"", "λ", "λ"]);
    const read = (id: string) => (db.prepare("SELECT tags FROM queue_items WHERE qitem_id = ?").get(id) as { tags: string }).tags;
    expect(read("")).toBe(JSON.stringify(["quote:\"", "λ", "λ"])); expect(read("other")).toBe("[]");
    items.replaceWakeAggregateTags(qitemId("missing"), ["x"]); expect(read("other")).toBe("[]");
    expect(() => db.transaction(() => { items.replaceWakeAggregateTags(qitemId(""), ["changed"]); throw new Error("transition failed"); })()).toThrow("transition failed");
    expect(read("")).toBe(JSON.stringify(["quote:\"", "λ", "λ"]));
    db.exec("DROP TABLE queue_items"); expect(() => { items.replaceWakeAggregateTags(qitemId(""), []); }).toThrow();
  });

  it("keeps damaged tag selection and both wake tag writes behind Queue ports", () => {
    expect(existsSync(new URL("../src/domain/damaged-tag-rows.ts", import.meta.url))).toBe(false);
    const ladder = readFileSync(new URL("../src/domain/queue-wake-ladder.ts", import.meta.url), "utf8");
    expect(ladder).not.toContain('UPDATE queue_items SET tags = ? WHERE qitem_id = ?');
  });
});
