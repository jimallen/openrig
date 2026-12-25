// workspaces-8rdb9: the stuck sweep looks for the finding of one stuck row by key, not by reading every tagged row.
// Migration 159 keeps queue_sweep_finding_links (decoded finding tag -> holder row) in step with queue_items through triggers.
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { findingDedupTag } from "../src/domain/queue/queue-stuck-sweep.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { must } from "./helpers/must.js";

const LINKS = "queue_sweep_finding_links";
const BEFORE = ALL_MIGRATIONS.filter((m) => m.name < "159_");
// The statement before migration 159: the reference for which row is chosen.
const REFERENCE = `SELECT qitem_id, state, ts_updated FROM queue_items WHERE (tags LIKE '%"stuck-sweep:%') AND tags LIKE ?
  ORDER BY CASE WHEN state IN ('pending', 'in-progress', 'blocked') THEN 0 ELSE 1 END,
    stored_instant_ms(ts_updated) DESC NULLS FIRST, stored_instant_ms(ts_created) DESC NULLS FIRST, qitem_id DESC LIMIT 1`;
// What the triggers must always equal: the links made afresh from queue_items, with their moments as the daemon itself reads them.
const REBUILD = `SELECT DISTINCT j.value AS tag, q.qitem_id AS holder, q.state IN ('pending', 'in-progress', 'blocked') AS open, stored_instant_ms(q.ts_updated) AS updated, stored_instant_ms(q.ts_created) AS created
  FROM queue_items q, json_each(q.tags) j WHERE json_valid(q.tags) AND j.type = 'text' AND substr(j.value, 1, 12) = 'stuck-sweep:' ORDER BY 1, 2`;
const at = "2026-10-09T10:00:00.000Z";
const tagOf = (id: string): string => findingDedupTag("overdue-claim", mintQitemId(id));

let db: Database.Database;
const row = (id: string, state: string, tags: string | null, updated = at, created = at, into = db): void => {
  into.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,tags,body)
    VALUES (?, ?, ?, 'sender@r', 'worker@r', ?, ?, 'body')`).run(id, created, updated, state, tags);
};
const find = (tag: string, from = db) => sqliteQueuePorts(from).items.sweepFindingByDedupTag(tag);
const links = (from = db): unknown[] => from.prepare(`SELECT tag, holder_qitem_id AS holder FROM ${LINKS} ORDER BY 1, 2`).all();
/** The links with everything their key holds; an unreadable time is null, as the daemon reads it. */
const keys = (from = db): unknown[] => from.prepare(`SELECT tag, holder_qitem_id AS holder, closed = 0 AS open, stored_instant_ms(updated) AS updated, stored_instant_ms(created) AS created FROM ${LINKS} ORDER BY 1, 2`).all();
const rebuilt = (from = db): unknown[] => from.prepare(REBUILD).all();
/** The steps SQLite takes for each statement of one lookup. */
const planOf = (tag: string): string[][] => {
  const prepare = db.prepare.bind(db); const seen: string[] = [];
  const { items } = sqliteQueuePorts(db);
  const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => { seen.push(sql); return prepare(sql); });
  items.sweepFindingByDedupTag(tag);
  spy.mockRestore();
  return seen.filter((sql) => sql.includes("queue_items")).map((sql) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(sql.includes("@tag") ? { tag } : tag) as { detail: string }[]).map(({ detail }) => detail));
};
const retag = (id: string, tags: string | null): void => { db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(tags, id); };

beforeEach(() => { db = createDb(); migrate(db, ALL_MIGRATIONS); });
afterEach(() => { vi.restoreAllMocks(); db.close(); });

describe("the finding of a stuck row, by key (migration 159)", () => {
  it("takes the first link of the tag, sorts nothing, and walks no index but the one of rows whose tags cannot be read", () => {
    expect(planOf(tagOf("nobody"))).toEqual([
      ["SEARCH l USING PRIMARY KEY (tag=?)", "SEARCH q USING INDEX sqlite_autoindex_queue_items_1 (qitem_id=?)"],
      ["SCAN queue_items USING INDEX idx_queue_items_unreadable_tags"],
    ]);
  });

  it.each([1, 100, 5000])("weighs one row of the %i that hold the same tag, and it is the preferred one", (holders) => {
    const tag = tagOf("s"); const tags = JSON.stringify([tag]);
    for (let i = 0; i < holders; i++) row(`r${String(i).padStart(5, "0")}`, "done", tags, new Date(Date.parse(at) + ((i * 7919) % 5003) * 1000).toISOString());
    const newest = (db.prepare("SELECT qitem_id AS id FROM queue_items ORDER BY ts_updated DESC, qitem_id DESC LIMIT 1").get() as { id: string }).id;
    // Rows are weighed in SQL by asking for their moment, or handed over to be weighed: count both.
    let weighed = 0;
    db.function("stored_instant_ms", { deterministic: true }, (text: unknown) => { weighed++; return typeof text === "string" ? Date.parse(text) : null; });
    const { items } = sqliteQueuePorts(db); const prepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      const statement = prepare(sql); const all = statement.all.bind(statement); const get = statement.get.bind(statement);
      statement.all = (...args: unknown[]) => { const found = all(...args); weighed += found.length; return found; };
      statement.get = (...args: unknown[]) => { const found = get(...args); if (sql.includes("queue_items") && found !== undefined) weighed++; return found; };
      return statement;
    });
    expect(items.sweepFindingByDedupTag(tag)?.qitemId).toBe(newest);
    spy.mockRestore();
    expect(weighed).toBe(1);
    expect(planOf(tag).flat().filter((step) => step.includes("TEMP B-TREE"))).toEqual([]);
    db.prepare("UPDATE queue_items SET state = 'blocked' WHERE qitem_id = 'r00000'").run();
    expect(find(tag)?.qitemId).toBe("r00000");
  });

  it("reads a stored time as the daemon does, in every spelling", () => {
    const spellings = ["2026-10-02T00:00:00.000Z", "2026-10-02T00:00:00.123Z", "2026-10-02T00:00:00Z", "2026-10-02 00:00:00", "2024-02-29T23:59:59.999Z", "0001-01-01T00:00:00.000Z", "9999-12-31T23:59:59.999Z",
      "2026-02-30T00:00:00.000Z", "2026-02-29 00:00:00", "2026-13-01T00:00:00Z", "2026-10-02T24:00:00.000Z", "2026-10-02T23:59:60.000Z", "2026-10-02T00:00:00+02:00", "2026-10-02T00:00:00", "2026-10-02 00:00:00.000", "2026-10-02", " 2026-10-02 00:00:00",
      "2026-1a-02T00:00:00.000Z", "2026-10-02t00:00:00.000z", "2459000.5", "now", "some day", ""];
    for (const [i, time] of spellings.entries()) row(`t${String(i)}`, "done", JSON.stringify([tagOf(`t${String(i)}`)]), time, must(spellings[(i + 5) % spellings.length]));
    expect(keys()).toEqual(rebuilt());
    expect((rebuilt() as { updated: number | null }[]).filter(({ updated }) => updated !== null)).toHaveLength(7);
  });

  it("looks at the rows that hold the tag and at no other tagged row, however many there are", () => {
    // A row is tried against the tag by one of these two, or found by key: counting their calls counts the rows that were tried.
    let tried = 0;
    db.function("instr", { deterministic: true }, (text: unknown, part: unknown) => { tried++; return typeof text === "string" && typeof part === "string" ? text.indexOf(part) + 1 : null; });
    db.function("like", { deterministic: true }, (pattern: unknown, text: unknown) => { tried++; return typeof text === "string" && typeof pattern === "string" && text.includes(pattern.replaceAll("%", "")) ? 1 : 0; });
    for (let i = 0; i < 1000; i++) row(`finding-${String(i)}`, "done", JSON.stringify([tagOf(`stuck-${String(i)}`)]));
    tried = 0;
    expect(find(tagOf("absent"))).toBeNull();
    expect(find(tagOf("stuck-500"))?.qitemId).toBe("finding-500");
    expect(tried).toBe(0);
    // Positive control: a row whose tags are damaged has no key, and is tried.
    row("damaged", "pending", "{");
    tried = 0;
    expect(find(tagOf("absent"))).toBeNull();
    expect(tried).toBe(1);
  });

  it("chooses the row the older statement chose: open first, then newest, across states, times, edits and removals", () => {
    let seed = 11; const rnd = (n: number): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    const states = ["pending", "in-progress", "blocked", "done", "canceled", "handed-off"];
    const times = ["2026-10-01T00:00:00.000Z", "2026-10-02 00:00:00", "2026-10-02T00:00:00.000Z", "2026-10-03T00:00:00Z", "some day", "2026-02-30T00:00:00.000Z", "2026-10-02T00:00:00.500Z"];
    const tags = (): string | null => {
      const list = Array.from({ length: 1 + rnd(3) }, () => (rnd(4) > 0 ? tagOf(`s${String(rnd(30))}`) : "stuck-sweep-finding"));
      return [JSON.stringify(list), JSON.stringify(["note", ...list, 7]), `${JSON.stringify(list).slice(0, -1)},`, null][rnd(4)] ?? null;
    };
    for (let i = 0; i < 500; i++) row(`r${String(i)}`, must(states[rnd(6)]), tags(), must(times[rnd(7)]), must(times[rnd(7)]));
    for (let i = 0; i < 120; i++) retag(`r${String(rnd(500))}`, tags());
    for (let i = 0; i < 200; i++) db.prepare("UPDATE queue_items SET state = ?, ts_updated = ? WHERE qitem_id = ?").run(must(states[rnd(6)]), must(times[rnd(7)]), `r${String(rnd(500))}`);
    for (let i = 0; i < 40; i++) db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(must(times[rnd(7)]), `r${String(rnd(500))}`);
    for (let i = 0; i < 40; i++) db.prepare("DELETE FROM queue_items WHERE qitem_id = ?").run(`r${String(rnd(500))}`);
    const chosen = Array.from({ length: 32 }, (_, i) => {
      const tag = tagOf(`s${String(i)}`);
      const old = db.prepare(REFERENCE).get(`%"${tag}"%`) as { qitem_id: string; state: string; ts_updated: string } | undefined;
      const now = find(tag);
      expect(now === null ? null : [now.qitemId, now.state, now.updatedAt.text], tag).toEqual(old === undefined ? null : [old.qitem_id, old.state, old.ts_updated]);
      return now;
    });
    expect(chosen.filter((found) => found !== null).length).toBeGreaterThan(20);
    expect(chosen.filter((found) => found === null).length).toBeGreaterThan(0);
    expect(keys()).toEqual(rebuilt());
  });

  it("still finds a finding whose saved tags are damaged, and puts an open one before a newer closed one that can be read", () => {
    row("damaged", "pending", `["${tagOf("s")}",`);
    expect(find(tagOf("s"))?.qitemId).toBe("damaged");
    row("readable", "done", JSON.stringify([tagOf("s")]), "2026-10-10T10:00:00.000Z");
    expect(find(tagOf("s"))?.qitemId).toBe("damaged");
  });

  it("takes the tag as it is written: another case, or a sign that LIKE reads as a wildcard, is another tag", () => {
    row("upper", "pending", JSON.stringify([tagOf("ABC")]));
    row("dash", "pending", JSON.stringify([tagOf("a-c")]));
    row("escaped", "pending", JSON.stringify([tagOf("e")]).replace("stuck", "\\u0073tuck"));
    expect(["abc", "a_c", "e"].map((id) => find(tagOf(id))?.qitemId ?? null)).toEqual([null, null, "escaped"]);
  });

  it("keeps the links in step with every write, and never fails one", () => {
    const tag = tagOf("s");
    row("twice", "pending", JSON.stringify([tag, tag])); row("other", "pending", JSON.stringify(["stuck-sweep-finding", 7])); row("none", "pending", null); row("broken", "pending", "{");
    expect(links()).toEqual([{ tag, holder: "twice" }]);
    retag("other", JSON.stringify([tag])); retag("broken", JSON.stringify([tagOf("t")])); retag("twice", "[1,");
    expect(links()).toEqual([{ tag, holder: "other" }, { tag: tagOf("t"), holder: "broken" }]);
    db.prepare("UPDATE queue_items SET qitem_id = 'renamed' WHERE qitem_id = 'other'").run();
    db.prepare("UPDATE queue_items SET ts_updated = '2026-10-11T10:00:00.000Z' WHERE qitem_id = 'renamed'").run();
    expect(keys()).toEqual(rebuilt());
    db.prepare("UPDATE queue_items SET state = 'done' WHERE qitem_id = 'renamed'").run();
    db.prepare("DELETE FROM queue_items WHERE qitem_id = 'broken'").run();
    expect(links()).toEqual([{ tag, holder: "renamed" }]);
    expect(keys()).toEqual(rebuilt());
  });

  it("fills the links for the rows that are there when the migration runs, and answers without the table before it", () => {
    const older = createDb();
    try {
      migrate(older, BEFORE);
      row("a", "done", JSON.stringify([tagOf("x"), tagOf("y")]), at, at, older);
      row("b", "pending", `["${tagOf("x")}",`, at, at, older);
      row("c", "pending", null, at, at, older);
      const answers = () => ["x", "y", "z"].map((id) => find(tagOf(id), older)?.qitemId ?? null);
      expect(answers()).toEqual(["b", "a", null]);
      expect(migrate(older, ALL_MIGRATIONS)).toEqual(ALL_MIGRATIONS.filter((m) => m.name >= "159_").map((m) => m.name));
      expect(links(older)).toEqual([{ tag: tagOf("x"), holder: "a" }, { tag: tagOf("y"), holder: "a" }]);
      expect(keys(older)).toEqual(rebuilt(older));
      expect(answers()).toEqual(["b", "a", null]);
    } finally { older.close(); }
  });
});
