import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { qitemId } from "../src/domain/qitem-id.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() {
  const db = createDb(); opened.push(db); migrate(db, ALL_MIGRATIONS);
  const insert = db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, tags, body) VALUES (?, ?, ?, ?, 'dest@r', ?, ?, ?)`);
  const add = (id: string, tags: string | null, state = "pending", source = "sender@r", body = "body", created = "2026-01-01T00:00:00Z") => insert.run(id, created, created, source, state, tags, body);
  return { db, items: new SqliteQueueItems(db), add };
}
const blocker = "usage-limit-blocker", pool = "provider-pool:one", actor = "wake-ladder@system", lead = "Provider usage limit for one; ";

describe("wake ladder Queue item reads", () => {
  it("finds usage blockers by valid tags, damaged tags, or the exact source/body fallback", () => {
    const { db, items, add } = fixture();
    const lookup = () => items.usageLimitBlockerId(blocker, pool, actor, lead);
    add("unrelated", JSON.stringify([blocker, `${pool}-suffix`])); expect(lookup()).toBeNull();
    add("valid", JSON.stringify([blocker, pool])); expect(lookup()).toBe(qitemId("valid"));
    db.prepare("DELETE FROM queue_items WHERE qitem_id='valid'").run();
    add("damaged", `["${blocker}","${pool}",`); expect(lookup()).toBe(qitemId("damaged"));
    db.prepare("DELETE FROM queue_items WHERE qitem_id='damaged'").run();
    add("wrong-source", "[]", "pending", "other@r", `${lead}reset`);
    add("wrong-body", "[]", "pending", actor, "Provider usage limit for one-extra; reset"); expect(lookup()).toBeNull();
    add("fallback", "[]", "blocked", actor, `${lead}reset`); expect(lookup()).toBe(qitemId("fallback"));
    db.prepare("UPDATE queue_items SET state='done' WHERE qitem_id='fallback'").run(); expect(lookup()).toBeNull();
    db.exec("DROP TABLE queue_items"); expect(lookup).toThrow();
  });

  it("lists active escalation facts in store order with raw tags and lossless times", () => {
    const { db, items, add } = fixture();
    add("z-first", '["wake-escalation"]', "pending", "one@r", "body", "2026-01-01T00:00:00Z");
    add("a-damaged", '["wake-escalation",', "blocked", "two@r", "body", "bad-time");
    add("closed", '["wake-escalation"]', "done"); add("other", '["different"]');
    const original = db.prepare("SELECT qitem_id, source_session, tags, ts_created FROM queue_items WHERE state IN ('pending','in-progress','blocked') AND tags LIKE ?").all('%"wake-escalation"%') as { qitem_id: string }[];
    const found = items.openWakeEscalationAggregates("wake-escalation");
    expect(found.map(row => row.qitemId)).toEqual(original.map(row => row.qitem_id));
    expect(found).toEqual(expect.arrayContaining([
      { qitemId: "z-first", sourceSession: "one@r", tags: '["wake-escalation"]', createdAt: { text: "2026-01-01T00:00:00Z", at: "2026-01-01T00:00:00.000Z" } },
      { qitemId: "a-damaged", sourceSession: "two@r", tags: '["wake-escalation",', createdAt: { text: "bad-time", at: null } },
    ]));
    db.exec("DROP TABLE queue_items"); expect(() => items.openWakeEscalationAggregates("wake-escalation")).toThrow();
  });

  it("counts active escalation rows using the original SQLite LIKE behavior", () => {
    const { db, items, add } = fixture();
    add("a", '["wake-escalation"]'); add("b", '["WAKE-ESCALATION"]', "blocked"); add("c", '["wake-escalation"]', "done"); add("d", '["other"]');
    expect(items.openWakeEscalationCount("wake-escalation")).toBe(2);
    expect(items.openWakeEscalationCount("missing")).toBe(0);
    db.exec("DROP TABLE queue_items"); expect(() => items.openWakeEscalationCount("wake-escalation")).toThrow();
  });

  it("finds the first active dedup match using SQLite LIKE wildcards and preserves failures", () => {
    const { db, items, add } = fixture();
    add("closed", '["wake-escalation:one"]', "done"); add("first", '["wake-escalation:one"]'); add("second", '["wake-escalation:one"]', "blocked");
    const expected = db.prepare("SELECT qitem_id FROM queue_items WHERE state IN ('pending','in-progress','blocked') AND tags LIKE ? LIMIT 1").get('%"wake-escalation:o_e"%') as { qitem_id: string };
    expect(items.openWakeEscalationId("wake-escalation:o_e")).toBe(expected.qitem_id);
    expect(items.openWakeEscalationId("missing")).toBeNull();
    db.exec("DROP TABLE queue_items"); expect(() => items.openWakeEscalationId("wake-escalation:one")).toThrow();
  });

  it("keeps all four wake aggregate reads behind QueueItems", () => {
    const source = readFileSync(new URL("../src/domain/queue-wake-ladder.ts", import.meta.url), "utf8");
    expect(source).not.toContain("SELECT qitem_id, source_session, tags, ts_created FROM queue_items WHERE state IN");
    expect(source).not.toContain("SELECT COUNT(*) AS n FROM queue_items");
    expect(source).not.toContain("SELECT qitem_id FROM queue_items\n      WHERE state IN ('pending', 'in-progress', 'blocked')");
    expect(source).not.toContain("SELECT qitem_id FROM queue_items\n        WHERE state IN ('pending','in-progress','blocked') AND tags LIKE ? LIMIT 1");
  });
});
