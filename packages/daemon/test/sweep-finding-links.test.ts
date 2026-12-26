// workspaces-8rdb9: the stuck sweep looks for the finding of one stuck row by key, not by reading every tagged row.
// Migration 159 keeps queue_sweep_finding_links (decoded finding tag -> holder row) in step with queue_items through triggers.
import Database from "better-sqlite3";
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
// The rank of a time the daemon cannot read: one past the last moment a Date holds, so it counts as the newest.
const LAST = 8640000000000000; const UNREADABLE = LAST + 1;
// Each spelling a stored time can have, at the edges of what the daemon reads, and near misses that it does not read.
const READ = ["2026-10-02T00:00:00.000Z", "2026-10-02T00:00:00.123Z", "2026-10-02T00:00:00Z", "2026-10-02 00:00:00", "2024-02-29T23:59:59.999Z", "1900-02-28T00:00:00.000Z", "1969-12-31T23:59:59.999Z", "0000-01-01T00:00:00.000Z", "0000-02-29 00:00:00",
  "0001-01-01T00:00:00.000Z", "9999-12-31T23:59:59.999Z", "+010000-01-01T00:00:00.000Z", "+010001-01-01T00:00:00.000Z", "+012000-02-29T12:00:00.007Z", "+275760-09-13T00:00:00.000Z", "-000001-12-31T23:59:59.999Z", "-000004-02-29T00:00:00.000Z", "-000400-02-29T00:00:00.001Z", "-271821-04-20T00:00:00.000Z"];
const REFUSED = ["2026-02-30T00:00:00.000Z", "2026-02-29 00:00:00", "1900-02-29T00:00:00.000Z", "2026-13-01T00:00:00Z", "2026-10-02T24:00:00.000Z", "2026-10-02T23:59:60.000Z", "2026-10-02T00:00:00+02:00", "2026-10-02T00:00:00", "2026-10-02 00:00:00.000", "2026-10-02", " 2026-10-02 00:00:00", "2026-10-02T00:00:00.000Z\u0000",
  "2026-10-02T00:00:00Z\u0000", "2026-10-02 00:00:00\u0000", "2026-1a-02T00:00:00.000Z", "2o26-10-02T00:00:00.000Z", "2026-10-02t00:00:00.000z", "+002026-10-02T00:00:00.000Z", "+009999-12-31T23:59:59.999Z", "-000000-01-01T00:00:00.000Z", "-2026-10-02T00:00:00.000Z", "+010000-01-01T00:00:00Z", "+010000-01-01 00:00:00", "+010001-02-29T00:00:00.000Z",
  "+01000a-01-01T00:00:00.000Z", "+275760-09-13T00:00:00.001Z", "-271821-04-19T23:59:59.999Z", "+999999-01-01T00:00:00.000Z", "2459000.5", "now", "some day", ""];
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
const keys = (from = db): unknown[] => from.prepare(`SELECT tag, holder_qitem_id AS holder, closed = 0 AS open, nullif(updated, ${String(UNREADABLE)}) AS updated, nullif(created, ${String(UNREADABLE)}) AS created FROM ${LINKS} ORDER BY 1, 2`).all();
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

  it("ranks a stored time as the daemon reads it, in every spelling, and at 4000 moments over the whole range of a Date", () => {
    let seed = 7; const rnd = (n: number): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    const moments = Array.from({ length: 4000 }, (_, i) => new Date(i % 2 === 0 ? (rnd(2000001) - 1000000) * 8640000000 + rnd(8640000) * (rnd(2) - 1) : Date.parse(at) + rnd(100000000) * 1009).toISOString());
    const two = (n: number): string => String(n).padStart(2, "0");
    const days = ["1900", "2024", "2026", "-000100", "+010000", "+010001"].flatMap((year) => Array.from({ length: 14 * 33 }, (_, i) => `${year}-${two(Math.floor(i / 33))}-${two(i % 33)}T00:00:00.000Z`));
    const clocks = Array.from({ length: 62 }, (_, i) => [`2026-10-02T${two(i)}:00:00.000Z`, `2026-10-02T00:${two(i)}:00Z`, `2026-10-02 00:00:${two(i)}`]).flat();
    const fractions = Array.from({ length: 1000 }, (_, i) => `2026-10-02T23:59:59.${String(i).padStart(3, "0")}Z`);
    const times = [...READ, ...REFUSED, ...days, ...clocks, ...fractions, ...moments,
 ...moments.filter((time) => time.length === 24).flatMap((time) => [`${time.slice(0, 19)}Z`, time.slice(0, 19).replace("T", " ")])];
    db.transaction(() => { for (const [i, time] of times.entries()) row(`t${String(i)}`, "done", JSON.stringify([tagOf(`t${String(i)}`)]), time, must(times[(i + 5) % times.length])); })();
    expect(keys()).toEqual(rebuilt());
    db.exec("UPDATE queue_items SET ts_updated = CAST(ts_updated AS BLOB) WHERE qitem_id = 't0'");
    expect(keys()).toEqual(rebuilt());
    // Positive control: the daemon itself reads the first list and refuses the second.
    const read = db.prepare("SELECT stored_instant_ms(?) IS NOT NULL").pluck();
    expect([READ, REFUSED].map((list) => new Set(list.map((time) => read.get(time))))).toEqual([new Set([1]), new Set([0])]);
    expect(moments.filter((time) => time.startsWith("+")).length).toBeGreaterThan(500);
    expect(moments.filter((time) => time.startsWith("-")).length).toBeGreaterThan(500);
  });

  it("chooses between two holders as the older statement did, for every pair of spellings", () => {
    const times = [...READ, ...REFUSED]; const pairs = times.flatMap((first, i) => times.map((second, j) => ({ first, second, name: `${String(i)}x${String(j)}` })));
    db.transaction(() => { for (const { first, second, name } of pairs) { row(`a-${name}`, "done", JSON.stringify([tagOf(name)]), first); row(`z-${name}`, "done", JSON.stringify([tagOf(name)]), second); } })();
    const older = db.prepare(REFERENCE.replace("WHERE", "WHERE qitem_id IN (?, ?) AND")); const { items } = sqliteQueuePorts(db);
    const wrong = pairs.filter(({ name }) => items.sweepFindingByDedupTag(tagOf(name))?.qitemId !== (older.get(`a-${name}`, `z-${name}`, `%"${tagOf(name)}"%`) as { qitem_id: string }).qitem_id);
    expect(wrong).toEqual([]);
    // Review 381: the later of two moments past the year 9999 wins, though its id comes first.
    row("z-earlier", "done", JSON.stringify([tagOf("far")]), "+010000-01-01T00:00:00.000Z"); row("a-later", "done", JSON.stringify([tagOf("far")]), "+010001-01-01T00:00:00.000Z");
    expect(items.sweepFindingByDedupTag(tagOf("far"))?.qitemId).toBe("a-later");
  });


  it("ranks a write from a connection that has none of the daemon's own functions", () => {
    const plain = new Database(db.serialize());
    expect(() => plain.prepare("SELECT stored_instant_ms('')")).toThrow(/no such function/);
    row("plain", "done", JSON.stringify([tagOf("s")]), "+010000-01-01T00:00:00.000Z", at, plain);
    plain.prepare("UPDATE queue_items SET state = 'pending', ts_updated = '+010001-01-01T00:00:00.000Z' WHERE qitem_id = 'plain'").run();
    expect(keys(plain)).toEqual([{ tag: tagOf("s"), holder: "plain", open: 1, updated: Date.parse("+010001-01-01T00:00:00.000Z"), created: Date.parse(at) }]);
    plain.close();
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
    const times = ["2026-10-01T00:00:00.000Z", "2026-10-02 00:00:00", "2026-10-02T00:00:00.000Z", "2026-10-03T00:00:00Z", "some day", "2026-02-30T00:00:00.000Z", "2026-10-02T00:00:00.500Z", "+010000-01-01T00:00:00.000Z", "+010001-01-01T00:00:00.000Z", "-000001-01-01T00:00:00.000Z"];
    const tags = (): string | null => {
      const list = Array.from({ length: 1 + rnd(3) }, () => (rnd(4) > 0 ? tagOf(`s${String(rnd(30))}`) : "stuck-sweep-finding"));
      return [JSON.stringify(list), JSON.stringify(["note", ...list, 7]), `${JSON.stringify(list).slice(0, -1)},`, null][rnd(4)] ?? null;
    };
    for (let i = 0; i < 500; i++) row(`r${String(i)}`, must(states[rnd(6)]), tags(), must(times[rnd(times.length)]), must(times[rnd(times.length)]));
    for (let i = 0; i < 120; i++) retag(`r${String(rnd(500))}`, tags());
    for (let i = 0; i < 200; i++) db.prepare("UPDATE queue_items SET state = ?, ts_updated = ? WHERE qitem_id = ?").run(must(states[rnd(6)]), must(times[rnd(times.length)]), `r${String(rnd(500))}`);
    for (let i = 0; i < 40; i++) db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(must(times[rnd(times.length)]), `r${String(rnd(500))}`);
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
