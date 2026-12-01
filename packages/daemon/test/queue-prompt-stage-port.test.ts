import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { qitemId } from "../src/domain/qitem-id.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => opened.splice(0).forEach(db => db.close()));
function fixture() {
  const db = createDb(); opened.push(db); migrate(db, ALL_MIGRATIONS);
  const insert = db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, tags, body) VALUES (?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 's@r', ?, ?, ?, 'body')`);
  const add = (id: string, state: string, tags: string | null = "[]", dest = "worker@r") => insert.run(id, dest, state, tags);
  const transition = db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, actor_session, transition_note) VALUES (?, '2026-01-01T00:00:00Z', 'pending', ?, ?)");
  return { db, items: new SqliteQueueItems(db), add, note: (id: string, value: string, actor = "s@r") => transition.run(id, actor, value) };
}
const tag = "wake-prompt-refusal", prefix = "prompt-refused:", episode = "prompt-episode:worker@r|1";

describe("Queue prompt stage reads", () => {
  it("selects distinct refusal candidates with open work or an open valid-tag recovery", () => {
    const { db, items, add, note } = fixture();
    add("open", "pending"); add("closed-linked", "done"); add("closed-unlinked", "done"); add("no-note", "pending");
    add("valid-recovery", "blocked", JSON.stringify([tag, "recovery-for:closed-linked"]));
    add("damaged-recovery", "pending", `["${tag}","recovery-for:closed-unlinked",`);
    note("open", `${prefix} first`); note("open", `${prefix} duplicate`); note("closed-linked", `${prefix} old`, "other@r"); note("closed-unlinked", `${prefix} old`); note("no-note", `before ${prefix}`);
    const original = db.prepare(`SELECT DISTINCT q.qitem_id, q.destination_session FROM queue_items q
      JOIN queue_transitions t ON t.qitem_id = q.qitem_id
      WHERE t.transition_note LIKE ? AND (q.state IN ('pending','in-progress','blocked') OR EXISTS (
        SELECT 1 FROM queue_items a WHERE a.state IN ('pending','in-progress','blocked')
        AND json_valid(a.tags) AND EXISTS (SELECT 1 FROM json_each(a.tags) WHERE value = ?)
        AND EXISTS (SELECT 1 FROM json_each(a.tags) WHERE value = 'recovery-for:' || q.qitem_id)))`)
      .all(`${prefix}%`, tag) as Array<{ qitem_id: string; destination_session: string }>;
    const found = items.promptRefusalCandidates(prefix, tag);
    expect(found).toEqual(original.map(row => ({ qitemId: qitemId(row.qitem_id), destinationSession: row.destination_session })));
    expect(found).toHaveLength(2);
    expect(found).toEqual(expect.arrayContaining([{ qitemId: "open", destinationSession: "worker@r" }, { qitemId: "closed-linked", destinationSession: "worker@r" }]));
    db.exec("DROP TABLE queue_transitions"); expect(() => items.promptRefusalCandidates(prefix, tag)).toThrow();
    db.exec("CREATE TABLE queue_transitions (transition_id INTEGER)"); expect(() => items.promptRefusalCandidates(prefix, tag)).toThrow();
  });

  it("recognizes only closed exact-episode valid-JSON prompt dispositions", () => {
    const { db, items, add } = fixture();
    add("active", "pending", JSON.stringify([tag, episode]));
    add("suffix", "done", JSON.stringify([tag, `${episode}x`]));
    add("damaged", "done", `["${tag}","${episode}",`); add("null", "done", null);
    expect(items.hasClosedPromptDisposition(tag, episode)).toBe(false);
    add("closed", "done", JSON.stringify([tag, episode]));
    expect(items.hasClosedPromptDisposition(tag, episode)).toBe(true);
    db.exec("DROP TABLE queue_items"); expect(() => items.hasClosedPromptDisposition(tag, episode)).toThrow();
    db.exec("CREATE TABLE queue_items (qitem_id TEXT)"); expect(() => items.hasClosedPromptDisposition(tag, episode)).toThrow();
  });

  it("returns open valid-JSON prompt aggregate IDs in the original query order", () => {
    const { db, items, add } = fixture();
    add("z-first", "pending", JSON.stringify([tag])); add("a-object", "blocked", JSON.stringify({ value: tag }));
    add("closed", "done", JSON.stringify([tag])); add("damaged", "pending", `["${tag}",`); add("null", "pending", null); add("suffix", "pending", JSON.stringify([`${tag}x`]));
    const original = db.prepare(`SELECT qitem_id FROM queue_items WHERE state IN ('pending','in-progress','blocked') AND json_valid(tags) AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)`).all(tag) as Array<{ qitem_id: string }>;
    const found = items.openPromptAggregateIds(tag);
    expect(found).toEqual(original.map(row => qitemId(row.qitem_id)));
    expect(found).toHaveLength(2);
    expect(found).toEqual(expect.arrayContaining([qitemId("z-first"), qitemId("a-object")]));
    db.exec("DROP TABLE queue_items"); expect(() => items.openPromptAggregateIds(tag)).toThrow();
  });

  it("keeps all three prompt-stage read shapes behind QueueItems", () => {
    const source = readFileSync(new URL("../src/domain/queue-wake-ladder.ts", import.meta.url), "utf8");
    expect(source).not.toContain("SELECT DISTINCT q.qitem_id, q.destination_session FROM queue_items q");
    expect(source).not.toContain("SELECT 1 FROM queue_items WHERE state NOT IN ('pending','in-progress','blocked')");
    expect(source).not.toContain("SELECT qitem_id FROM queue_items WHERE state IN ('pending','in-progress','blocked')\n    AND json_valid(tags)");
  });
});
