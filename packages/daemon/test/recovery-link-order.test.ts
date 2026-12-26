// workspaces-akzsu: the recovery of a stuck row is the first link of its tag, however many rows hold the tag.
// Migration 160 gives queue_recovery_links the order findQueueRecovery prefers: open first, then newest updated, a time that cannot be read last, then the last id.
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { findQueueRecovery, recoveryTag, type QueueRecoveryRef } from "../src/domain/queue/queue-recovery.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { storedTimeOf } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";
import { LAST_MOMENT, READ_SPELLINGS as READ, REFUSED_SPELLINGS as REFUSED } from "./helpers/stored-time-spellings.js";

const LINKS = "queue_recovery_links";
const BEFORE = ALL_MIGRATIONS.filter((m) => m.name < "160_");
// The rank of a time the daemon cannot read: one before the first moment a Date holds, so it counts as the oldest.
const UNREADABLE = -LAST_MOMENT - 1;
// Every row that holds the tag, read without any link table: with the domain's own choice this is the answer from before migration 160.
const HOLDERS = "SELECT qitem_id, state, ts_updated FROM queue_items WHERE json_valid(tags) AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)";
// What the triggers must always equal: the links made afresh from queue_items, with their moments as the daemon itself reads them.
const REBUILD = `SELECT DISTINCT j.value AS tag, q.qitem_id AS holder, q.state IN ('pending', 'in-progress', 'blocked') AS open, stored_instant_ms(q.ts_updated) AS updated
  FROM queue_items q, json_each(q.tags) j WHERE json_valid(q.tags) AND j.type = 'text' AND substr(j.value, 1, 13) = 'recovery-for:' ORDER BY 1, 2`;
const at = "2026-10-09T10:00:00.000Z";
const tagOf = (id: string): string => recoveryTag(mintQitemId(id));

let db: Database.Database;
const row = (id: string, state: string, tags: string | null, updated = at, into = db): void => {
  into.prepare("INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,tags,body) VALUES (?, ?, ?, 'sender@r', 'worker@r', ?, ?, 'body')").run(id, at, updated, state, tags);
};
const find = (id: string, from = db): QueueRecoveryRef | null => { const { items, transitions } = sqliteQueuePorts(from); return findQueueRecovery(items, transitions, mintQitemId(id)); };
/** The answer from before migration 160: the domain chooses among all the rows that hold the tag. */
const older = (id: string): QueueRecoveryRef | null => {
  const { items, transitions } = sqliteQueuePorts(db); const holders = db.prepare(HOLDERS);
  return findQueueRecovery({ failedWakeAttemptOf: (of) => items.failedWakeAttemptOf(of), recoveryCandidatesOf: (tag, readable) => (readable
    ? (holders.all(tag) as { qitem_id: string; state: string; ts_updated: string }[]).map((held) => ({ qitemId: mintQitemId(held.qitem_id), state: held.state, updatedAt: storedTimeOf(held.ts_updated) }))
    : items.recoveryCandidatesOf(tag, false)) }, transitions, mintQitemId(id));
};
/** The links with everything their key holds; an unreadable time is null, as the daemon reads it. */
const keys = (from = db): unknown[] => from.prepare(`SELECT tag, holder_qitem_id AS holder, closed = 0 AS open, nullif(updated, ${String(UNREADABLE)}) AS updated FROM ${LINKS} ORDER BY 1, 2`).all();
const rebuilt = (from = db): unknown[] => from.prepare(REBUILD).all();
/** What one lookup reads: its statements over queue_items, and how many rows they hand over or have weighed. */
const lookup = (id: string): { found: QueueRecoveryRef | null; plans: string[][]; rows: number } => {
  const { items, transitions } = sqliteQueuePorts(db); const prepare = db.prepare.bind(db); const seen: string[] = []; let rows = 0;
  db.function("stored_instant_ms", { deterministic: true }, (text: unknown) => { rows++; return typeof text === "string" ? Date.parse(text) : null; });
  const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
    const statement = prepare(sql); if (!sql.includes("recovery_links") && !sql.includes("instr(tags") && !sql.includes("json_each(tags)")) return statement;
    seen.push(sql); const all = statement.all.bind(statement); const get = statement.get.bind(statement);
    statement.all = (...args: unknown[]) => { const held = all(...args); rows += held.length; return held; };
    statement.get = (...args: unknown[]) => { const held = get(...args); if (held !== undefined) rows++; return held; };
    return statement;
  });
  const found = findQueueRecovery(items, transitions, mintQitemId(id));
  spy.mockRestore();
  return { found, rows, plans: seen.map((sql) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(tagOf(id)) as { detail: string }[]).map(({ detail }) => detail)) };
};


beforeEach(() => { db = createDb(); migrate(db, ALL_MIGRATIONS); });
afterEach(() => { vi.restoreAllMocks(); db.close(); });

describe("the recovery of a stuck row, by key (migration 160)", () => {
  it("takes the first link of the tag, sorts nothing, and walks no index but the one of rows whose tags cannot be read", () => {
    expect(lookup("nobody").plans).toEqual([
      ["SEARCH l USING PRIMARY KEY (tag=?)", "SEARCH q USING INDEX sqlite_autoindex_queue_items_1 (qitem_id=?)"],
      ["SCAN queue_items USING INDEX idx_queue_items_unreadable_tags"],
    ]);
  });

  it.each([1, 100, 5000])("reads one row of the %i that hold the same tag, and it is the preferred one", (holders) => {
    const tags = JSON.stringify([tagOf("s")]);
    db.transaction(() => { for (let i = 0; i < holders; i++) row(`r${String(i).padStart(5, "0")}`, "done", tags, new Date(Date.parse(at) + ((i * 7919) % 5003) * 1000).toISOString()); })();
    const newest = (db.prepare("SELECT qitem_id AS id FROM queue_items ORDER BY ts_updated DESC, qitem_id DESC LIMIT 1").get() as { id: string }).id;
    const { found, plans, rows } = lookup("s");
    expect(found).toEqual({ qitemId: newest, state: "done" });
    expect(rows).toBe(1);
    expect(plans.flat().filter((step) => step.includes("TEMP B-TREE"))).toEqual([]);
    db.prepare("UPDATE queue_items SET state = 'blocked' WHERE qitem_id = 'r00000'").run();
    expect(find("s")).toEqual({ qitemId: "r00000", state: "blocked" });
  });

  it("ranks every spelling of a time as the daemon reads it, and chooses between two holders as the domain did, for every pair of spellings", () => {
    const times = [...READ, ...REFUSED]; const pairs = times.flatMap((first, i) => times.map((second, j) => ({ first, second, name: `${String(i)}x${String(j)}` })));
    db.transaction(() => { for (const { first, second, name } of pairs) { row(`a-${name}`, "done", JSON.stringify([tagOf(name)]), first); row(`z-${name}`, "done", JSON.stringify([tagOf(name)]), second); } })();
    const moment = (time: string): number => { const read = storedTimeOf(time).at; return read === null ? UNREADABLE : Date.parse(read); };
    expect(pairs.filter(({ first, second, name }) => find(name)?.qitemId !== (moment(first) > moment(second) ? `a-${name}` : `z-${name}`))).toEqual([]);
    expect(keys()).toEqual(rebuilt());
  });


  it("chooses the row the domain chose among all holders, across states, times, encodings, edits and removals", () => {
    let seed = 11; const rnd = (n: number): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    const states = ["pending", "in-progress", "blocked", "done", "canceled", "handed-off"]; const times = [...READ, "some day", "2026-02-30T00:00:00.000Z", ""];
    const state = (): string => must(states[rnd(6)]); const time = (): string => must(times[rnd(times.length)]); const any = (): string => `r${String(rnd(500))}`;
    const tags = (): string | null => {
      const list = Array.from({ length: 1 + rnd(3) }, () => (rnd(4) > 0 ? tagOf(`s${String(rnd(30))}`) : "stuck-sweep-finding")); const json = JSON.stringify(list);
      return [json, JSON.stringify(["note", ...list, 7]), json.replaceAll("recovery", "\\u0072ecovery"), JSON.stringify(Object.fromEntries(list.map((tag, i) => [`k${String(i)}`, tag]))), `${json.slice(0, -1)},`, null][rnd(6)] ?? null;
    };
    for (let i = 0; i < 500; i++) row(`r${String(i)}`, state(), tags(), time());
    for (let i = 0; i < 120; i++) db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(tags(), any());
    for (let i = 0; i < 100; i++) db.prepare("UPDATE queue_items SET state = ? WHERE qitem_id = ?").run(state(), any());
    for (let i = 0; i < 100; i++) db.prepare("UPDATE queue_items SET ts_updated = ? WHERE qitem_id = ?").run(time(), any());
    for (let i = 0; i < 40; i++) db.prepare("DELETE FROM queue_items WHERE qitem_id = ?").run(any());
    const ids = Array.from({ length: 32 }, (_, i) => `s${String(i)}`); const chosen = ids.map((id) => find(id));
    expect(chosen).toEqual(ids.map(older));
    expect(chosen.filter((found) => found !== null).length).toBeGreaterThan(20);
    expect(chosen.filter((found) => found === null).length).toBeGreaterThan(0);
    expect(keys()).toEqual(rebuilt());
    db.prepare("UPDATE queue_items SET qitem_id = 'renamed' WHERE qitem_id = ?").run(must(chosen.find((found) => found !== null && found.unreadable !== true)).qitemId);
    expect(keys()).toEqual(rebuilt());
  });

  it("breaks a tie by the last id in SQLite's order, which differs from JavaScript's only past U+E000 (exec-cos, akzsu)", () => {
    const wide = "r\uff21", emoji = "r\u{1f600}"; const tie = (id: string, holders: string[]): void => { for (const holder of holders) row(`${id}${holder}`, "done", JSON.stringify([tagOf(id)])); };
    tie("s", [wide, emoji]); tie("t", ["r\u00e9", wide, "rz"]); tie("u", ["rz", emoji, "r\ud7ff"]);
    // The one difference: JavaScript compares the halves of the emoji, SQLite its code point.
    expect([older("s"), find("s")].map((found) => found?.qitemId)).toEqual([`s${wide}`, `s${emoji}`]);
    expect([older("t"), find("t")].map((found) => found?.qitemId)).toEqual([`t${wide}`, `t${wide}`]);
    expect([older("u"), find("u")].map((found) => found?.qitemId)).toEqual([`u${emoji}`, `u${emoji}`]);
  });


  it("ranks a write from a connection that has none of the daemon's own functions", () => {
    const plain = new Database(db.serialize());
    expect(() => plain.prepare("SELECT stored_instant_ms('')")).toThrow(/no such function/);
    row("plain", "done", JSON.stringify([tagOf("s")]), "some day", plain);
    expect(keys(plain)).toEqual([{ tag: tagOf("s"), holder: "plain", open: 0, updated: null }]);
    plain.prepare("UPDATE queue_items SET state = 'pending', ts_updated = '+010001-01-01T00:00:00.000Z' WHERE qitem_id = 'plain'").run();
    expect(keys(plain)).toEqual([{ tag: tagOf("s"), holder: "plain", open: 1, updated: Date.parse("+010001-01-01T00:00:00.000Z") }]);
    plain.close();
  });

  it("replaces the links of migration 150 in a database that has them, and answers before it does", () => {
    const earlier = createDb(); migrate(earlier, BEFORE);
    row("old", "done", JSON.stringify([tagOf("s"), tagOf("t")]), "2026-10-08T00:00:00.000Z", earlier); row("new", "done", JSON.stringify([tagOf("s")]), at, earlier); row("damaged", "done", "{", at, earlier); row("none", "done", null, at, earlier);
    expect(find("s", earlier)?.qitemId).toBe("new");
    expect(migrate(earlier, ALL_MIGRATIONS)).toEqual(["160_queue_recovery_link_order.sql"]);
    expect(keys(earlier)).toEqual(rebuilt(earlier));
    expect(keys(earlier)).toHaveLength(3);
    expect(find("s", earlier)?.qitemId).toBe("new");
    earlier.close();
  });
});
