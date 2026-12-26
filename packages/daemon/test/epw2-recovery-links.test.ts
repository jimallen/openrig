import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// workspaces-epw2: a recovery lookup reads the rows that carry the tag, not every recovery row ever written.
// Migration 150 keeps queue_recovery_links (decoded recovery tag -> holder row) in step with queue_items through triggers,
// and bounds the damaged-tags lookup by its own partial index. Every lookup must still choose exactly what the
// pre-150 statements chose, and the table must never drift from a fresh rebuild.
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { sqliteQueuePorts, composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { EventBus } from "../src/domain/event-bus.js";
import { findQueueRecovery, recoveryTag } from "../src/domain/queue/queue-recovery.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { must } from "./helpers/must.js";

const LINKS = "queue_recovery_links";
const UNREADABLE_INDEX = "idx_queue_items_unreadable_tags";
// The pre-150 statements, kept here as the reference every lookup must agree with.
const READABLE_REFERENCE = `SELECT qitem_id, state, ts_updated FROM queue_items
  WHERE json_valid(tags) AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)`;
const DAMAGED_REFERENCE = `SELECT qitem_id, state, ts_updated FROM queue_items
  WHERE NOT json_valid(tags) AND instr(tags, '"' || ? || '"') > 0`;
// A fresh rebuild of the link table from queue_items: what the triggers must always equal.
const REBUILD = `SELECT DISTINCT j.value AS tag, q.qitem_id AS holder FROM queue_items q, json_each(q.tags) j
  WHERE json_valid(q.tags) AND j.type = 'text' AND substr(j.value, 1, 13) = 'recovery-for:' ORDER BY 1, 2`;

const at = "2026-10-09T10:00:00.000Z";

describe("workspaces-epw2: recovery lookups by recovered qitem (migration 150)", () => {
  let db: Database.Database;
  let repo: ComposedQueueRepository;
  function row(id: string, state = "done", tags: string | null = "[]", updated = at): void {
    db.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,tags,body)
      VALUES (?, ?, ?, 'sender@r', 'worker@r', ?, ?, 'body')`).run(id, at, updated, state, tags);
  }
  function preparedDuring(pick: (sql: string) => boolean, run: () => unknown): string[] {
    const prepare = db.prepare.bind(db); const seen: string[] = [];
    const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => { if (pick(sql)) seen.push(sql); return prepare(sql); });
    try { run(); } finally { spy.mockRestore(); }
    return seen;
  }
  const plan = (sql: string, ...args: unknown[]): string =>
    (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((r) => r.detail).join(" | ");
  const links = (): { tag: string; holder: string }[] =>
    db.prepare(`SELECT tag, holder_qitem_id AS holder FROM ${LINKS} ORDER BY 1, 2`).all() as { tag: string; holder: string }[];
  const rebuild = (): { tag: string; holder: string }[] => db.prepare(REBUILD).all() as { tag: string; holder: string }[];
  const sorted = <T extends { qitem_id: string }>(rows: T[]): T[] => [...rows].sort((a, b) => (a.qitem_id < b.qitem_id ? -1 : a.qitem_id > b.qitem_id ? 1 : 0));

  beforeEach(() => {
    db = createDb(); migrate(db, ALL_MIGRATIONS);
    repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); });

  it("the readable lookup searches the link table by tag; it never walks the recovery rows", () => {
    row("source", "pending");
    for (let i = 0; i < 50; i++) row(`closed-${String(i)}`, "done", JSON.stringify([recoveryTag(mintQitemId(`other-${String(i)}`))]));
    const seen = preparedDuring((sql) => sql.includes("SELECT") && (sql.includes(`FROM ${LINKS}`) || sql.includes("json_each(tags) WHERE value = ?")),
      () => findQueueRecovery(sqliteQueuePorts(db).items, sqliteQueuePorts(db).transitions, mintQitemId("source")));
    expect(seen.length).toBeGreaterThan(0);
    const readable = seen.find((sql) => !sql.includes("NOT json_valid"));
    expect(readable).toBeDefined();
    const detail = plan(must(readable), recoveryTag(mintQitemId("source")));
    expect(detail).toMatch(new RegExp(`SEARCH \\w* ?(${LINKS}|l) USING (PRIMARY KEY|INDEX)`));
    expect(detail).not.toMatch(/SCAN/);
  });

  it("the damaged-tags lookup reads only rows whose tags are not valid JSON", () => {
    row("source", "pending");
    const seen = preparedDuring((sql) => sql.includes("NOT json_valid(tags)") && sql.includes("SELECT qitem_id, state, ts_updated"),
      () => findQueueRecovery(sqliteQueuePorts(db).items, sqliteQueuePorts(db).transitions, mintQitemId("source")));
    expect(seen.length).toBeGreaterThan(0);
    expect(plan(must(seen[0]), recoveryTag(mintQitemId("source")))).toContain(UNREADABLE_INDEX);
  });

  it("answers as the pre-150 statements across encodings, states, times, edits and deletes", () => {
    let seed = 11; const rnd = (): number => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const ids = Array.from({ length: 60 }, (_, i) => (i % 9 === 0 ? `odd"${String(i)}\\'%_` : `qitem-${String(i)}`));
    const encodings = [
      (t: string[]) => JSON.stringify(t),
      (t: string[]) => JSON.stringify(t).replace(/recovery/g, "\\u0072ecovery"),
      (t: string[]) => JSON.stringify(Object.fromEntries(t.map((v, i) => [`k${String(i)}`, v]))),
      (t: string[]) => `${JSON.stringify(t).slice(0, -1)},`,
      (t: string[]) => JSON.stringify([...t, 42, null, { nested: t[0] }, t[0]]),
      (t: string[]) => JSON.stringify(t.map((v) => v.toUpperCase())),
      () => null,
    ];
    const states = ["pending", "in-progress", "blocked", "done", "canceled"];
    const tagsFor = (i: number): string | null => {
      const tags = Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => (rnd() < 0.7 ? recoveryTag(mintQitemId(must(ids[Math.floor(rnd() * ids.length)]))) : `stuck-sweep:k:${String(i)}`));
      return must(encodings[Math.floor(rnd() * encodings.length)])(tags);
    };
    for (let i = 0; i < 600; i++) row(`r-${String(i)}`, states[Math.floor(rnd() * states.length)], tagsFor(i), `2026-10-0${String(1 + Math.floor(rnd() * 8))}T00:00:00.000Z`);
    for (let i = 0; i < 150; i++) db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(tagsFor(1000 + i), `r-${String(Math.floor(rnd() * 600))}`);
    for (let i = 0; i < 40; i++) db.prepare("DELETE FROM queue_items WHERE qitem_id = ?").run(`r-${String(Math.floor(rnd() * 600))}`);
    const items = sqliteQueuePorts(db).items;
    let compared = 0; let held = 0;
    for (const id of [...ids, "absent"]) {
      const tag = recoveryTag(mintQitemId(id));
      for (const [readable, reference] of [[true, READABLE_REFERENCE], [false, DAMAGED_REFERENCE]] as const) {
        const holders = sorted(db.prepare(reference).all(tag) as { qitem_id: string; state: string; ts_updated: string }[]);
        held += readable ? holders.length : 0;
        // Since migration 160 the readable lookup hands over the one row findQueueRecovery prefers among them; the damaged one still hands over all.
        const open = (state: string): number => (states.indexOf(state) < 3 ? 1 : 0);
        const expected = (readable ? holders.sort((a, b) => open(b.state) - open(a.state) || Date.parse(b.ts_updated) - Date.parse(a.ts_updated) || (a.qitem_id < b.qitem_id ? 1 : -1)).slice(0, 1) : holders)
          .map((r) => ({ qitemId: r.qitem_id, state: r.state, updatedText: r.ts_updated }));
        const actual = items.recoveryCandidatesOf(tag, readable).map((c) => ({ qitemId: String(c.qitemId), state: c.state, updatedText: c.updatedAt.text }))
          .sort((a, b) => (a.qitemId < b.qitemId ? -1 : a.qitemId > b.qitemId ? 1 : 0));
        expect(actual, `${id} readable=${String(readable)}`).toEqual(expected);
        compared++;
      }
    }
    expect(compared).toBe((ids.length + 1) * 2);
    expect(held).toBeGreaterThan(ids.length * 2); // most tags are held by several rows, so there was a choice to make
  });

  it("never drifts: after inserts, tag edits, closes and deletes the link table equals a fresh rebuild", async () => {
    const source = await repo.create({ sourceSession: "sender@r", destinationSession: "worker@r", body: "source", nudge: false });
    const t = recoveryTag(source.qitemId);
    const viaCreate = await repo.create({ sourceSession: "sender@r", destinationSession: "orch@r", body: "finding", tags: ["note", t], nudge: false });
    row("raw-array", "pending", JSON.stringify([t, t]));
    row("raw-object", "blocked", JSON.stringify({ a: t, b: "x" }));
    row("raw-escaped", "pending", JSON.stringify([t]).replace("recovery", "\\u0072ecovery"));
    row("raw-damaged", "pending", `["${t}",`);
    row("raw-null", "pending", null);
    row("raw-other", "pending", JSON.stringify(["recovery-for", "Recovery-for:x", 7]));
    expect(links()).toEqual(rebuild());
    sqliteQueuePorts(db).items.replaceWakeAggregateTags(mintQitemId("raw-other"), ["wake-escalation", t]);
    db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = 'raw-array'").run(JSON.stringify(["no-longer"]));
    db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = 'raw-damaged'").run(JSON.stringify([t]));
    db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = 'raw-escaped'").run("{damaged");
    db.prepare("UPDATE queue_items SET tags = NULL WHERE qitem_id = 'raw-object'").run();
    expect(links()).toEqual(rebuild());
    repo.update({ qitemId: viaCreate.qitemId, actorSession: "orch@r", state: "done", closureReason: "no-follow-on", transitionNote: "closed" });
    db.prepare("UPDATE queue_items SET state = 'canceled', body = 'edited' WHERE qitem_id = 'raw-damaged'").run();
    db.prepare("UPDATE queue_items SET qitem_id = 'raw-renamed' WHERE qitem_id = 'raw-other'").run();
    expect(links()).toEqual(rebuild());
    db.prepare("DELETE FROM queue_items WHERE qitem_id IN ('raw-renamed', 'raw-null')").run();
    expect(links()).toEqual(rebuild());
    expect(links().length).toBeGreaterThan(0);
  });

  it("a write whose tags are not valid JSON still succeeds (the triggers never fail a queue write)", () => {
    expect(() => { row("damaged-insert", "pending", "{"); }).not.toThrow();
    row("valid", "pending", JSON.stringify([recoveryTag(mintQitemId("s"))]));
    expect(() => db.prepare("UPDATE queue_items SET tags = '[1,' WHERE qitem_id = 'valid'").run()).not.toThrow();
    expect(links()).toEqual([]);
  });

  it("the triggers exist after every migration has run (a later table rebuild that dropped them fails here)", () => {
    const triggers = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'queue_items' AND name LIKE 'queue_recovery_links_%' ORDER BY name")
      .all() as { name: string }[]).map((r) => r.name);
    expect(triggers).toEqual(["queue_recovery_links_ad", "queue_recovery_links_ai", "queue_recovery_links_ap", "queue_recovery_links_au"]);
  });

  it("migrates up from the pre-150 schema: existing rows are backfilled exactly", () => {
    const fresh = createDb();
    try {
      const before = ALL_MIGRATIONS.filter((m) => m.name < "150_");
      expect(before.length).toBeLessThan(ALL_MIGRATIONS.length);
      expect(ALL_MIGRATIONS.some((m) => m.name.startsWith("150_"))).toBe(true);
      migrate(fresh, before);
      const insert = fresh.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,tags,body)
        VALUES (?, ?, ?, 'sender@r', 'worker@r', ?, ?, 'body')`);
      insert.run("a", at, at, "done", JSON.stringify([recoveryTag(mintQitemId("x")), recoveryTag(mintQitemId("y"))]));
      insert.run("b", at, at, "pending", JSON.stringify({ k: recoveryTag(mintQitemId("x")) }));
      insert.run("c", at, at, "pending", `["${recoveryTag(mintQitemId("x"))}",`);
      insert.run("d", at, at, "pending", null);
      expect(migrate(fresh, ALL_MIGRATIONS)).toEqual(ALL_MIGRATIONS.filter((m) => m.name >= "150_").map((m) => m.name));
      expect(fresh.prepare(`SELECT tag, holder_qitem_id AS holder FROM ${LINKS} ORDER BY 1, 2`).all()).toEqual(fresh.prepare(REBUILD).all());
      expect(fresh.prepare(`SELECT count(*) AS n FROM ${LINKS}`).get()).toEqual({ n: 3 });
    } finally {
      fresh.close();
    }
  });

  it("a database without the link table (a test DB of partial migrations) still answers through the pre-150 read", () => {
    const partial = createDb();
    try {
      migrate(partial, ALL_MIGRATIONS.filter((m) => m.name < "150_"));
      const insert = partial.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,tags,body)
        VALUES (?, ?, ?, 'sender@r', 'worker@r', ?, ?, 'body')`);
      insert.run("holder", at, at, "pending", JSON.stringify([recoveryTag(mintQitemId("x"))]));
      insert.run("damaged", at, at, "pending", `["${recoveryTag(mintQitemId("x"))}",`);
      const items = sqliteQueuePorts(partial).items;
      expect(items.recoveryCandidatesOf(recoveryTag(mintQitemId("x")), true).map((c) => c.qitemId)).toEqual(["holder"]);
      expect(items.recoveryCandidatesOf(recoveryTag(mintQitemId("x")), false).map((c) => c.qitemId)).toEqual(["damaged"]);
    } finally {
      partial.close();
    }
  });
});
