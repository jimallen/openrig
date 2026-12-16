// workspaces-tb12y (43k2 F507): migration 155 adds queue_items.last_nudge_failure_class and backfills, once, in SQL, every row
// that already holds a recorded failure, from the words the old read-side classifier looked for (exec-cos ruling, option A), so
// no existing label moves. Pinned here: the column from an empty database; an upgrade of a populated older database with a
// before/after label census; idempotence; and every case where SQL LIKE disagrees with the old regex, one fixture each.
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { queueNudgeFailureClassSchema } from "../src/db/migrations/155_queue_nudge_failure_class.js";
import { legacyNudgeFailureClassOfText } from "../src/domain/nudge-failure-class.js";

const opened: Database.Database[] = [];
afterEach(() => { opened.splice(0).forEach((db) => { if (db.open) db.close(); }); });

const BEFORE_155 = ALL_MIGRATIONS.filter((m) => m !== queueNudgeFailureClassSchema);

/** The label the old classifier (queue-repository classifyNudgeFailure, removed here) gave a row: null unless `failed:`. */
function oldLabel(result: string | null): string | null {
  return result !== null && result.startsWith("failed:") ? legacyNudgeFailureClassOfText(result) : null;
}

/** A database as a long-lived install has it before this change: every earlier migration, with rows in queue_items. */
function olderDatabase(results: readonly (string | null)[]): Database.Database {
  const db = createDb(); opened.push(db);
  migrate(db, BEFORE_155);
  const insert = db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body, last_nudge_result)
    VALUES (?, '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', 'a@r', 'b@r', ?, 'routine', 'x', ?)`);
  results.forEach((result, i) => insert.run(`qitem-20261001000000-${i.toString(16).padStart(8, "0")}`, i % 3 === 0 ? "pending" : i % 3 === 1 ? "in-progress" : "done", result));
  return db;
}

const classes = (db: Database.Database) => db.prepare("SELECT last_nudge_result AS result, last_nudge_failure_class AS cls FROM queue_items ORDER BY qitem_id").all() as { result: string | null; cls: string | null }[];

/** Results whose stored class equals the old label: the shapes the live corpus holds, each class, and every non-failure. */
const AGREEING: readonly (string | null)[] = [
  "failed:Session 'operator-agent@kernel' not found. Check available sessions",
  "failed:Refused: 'orch-advisor@v-openrig-build' is at an interactive prompt (target_needs_input). No text was sent.",
  "failed:timeout after 5000ms",
  "failed:transport timed out",
  "failed:Session-timeout",
  "failed:NOT FOUND",
  "failed:Interactive Prompt open",
  "failed:not found after it timed out",
  "failed:ECONNRESET writing to socket",
  "failed:",
  "failed:the wake ended undelivered",
  "failed:core_restarted_send_gone",
  "failed: parked-owner wake delivery — transport timeout after 5000ms",
  "failed:timed  out",
  "failed:time-out",
  "verified", "delivered-ack-pending", "indeterminate:delivery_outcome_unknown", "retained:pump", "unroutable: 'x' has no transport",
  "FAILED:not found", "Failed:timeout",
  null,
];

/** Every case where LIKE and the old regex disagree: the result, the old regex's class, and the class the backfill stores. */
const DIFFERENCES: readonly (readonly [string, string, string])[] = [
  ["failed:timeouts on every attempt", "unknown", "transient"],         // \btimeout\b needs a word end; LIKE '%timeout%' does not
  ["failed:mytimeout", "unknown", "transient"],                        // \b needs a word start before "timeout"
  ["failed:time out", "transient", "unknown"],                         // \s? allows one space in "time out"; LIKE spells only timeout / timed out
  ["failed:timedout", "transient", "unknown"],                         // \s? allows none in "timedout"
  ["failed:time\tout", "transient", "unknown"],                        // \s matches a tab; LIKE's space does not
  ["failed:cannot found", "unknown", "permanent-topology"],            // \bnot needs a word start; "cannot" has none
  ["failed:not foundation", "unknown", "permanent-topology"],          // found\b needs a word end
  ["failed:not foundation, timed out", "transient", "permanent-topology"], // the first rule LIKE matches decides
];

describe("migration 155: queue_items.last_nudge_failure_class", () => {
  it("from an empty database: the column exists, nullable, with nothing written", () => {
    const db = createDb(); opened.push(db);
    migrate(db, ALL_MIGRATIONS);
    const column = (db.prepare("PRAGMA table_info(queue_items)").all() as { name: string; type: string; notnull: number; dflt_value: unknown; pk: number }[])
      .find((c) => c.name === "last_nudge_failure_class");
    expect(column && { name: column.name, type: column.type, notnull: column.notnull, dflt_value: column.dflt_value, pk: column.pk })
      .toEqual({ name: "last_nudge_failure_class", type: "TEXT", notnull: 0, dflt_value: null, pk: 0 });
    expect(db.prepare("SELECT count(*) AS n FROM queue_items").get()).toEqual({ n: 0 });
  });

  it("upgrades a populated older database: every agreeing row keeps exactly the label it had (before/after census)", () => {
    const db = olderDatabase(AGREEING);
    const before = (db.prepare("SELECT last_nudge_result AS result FROM queue_items ORDER BY qitem_id").all() as { result: string | null }[])
      .map((row) => ({ result: row.result, label: oldLabel(row.result) }));
    expect(migrate(db, ALL_MIGRATIONS)).toEqual(["155_queue_nudge_failure_class.sql"]);
    const after = classes(db);
    expect(after.map((row) => ({ result: row.result, label: row.cls }))).toEqual(before);
    const census = (rows: { label: string | null }[]) => rows.reduce<Record<string, number>>((t, r) => ({ ...t, [String(r.label)]: (t[String(r.label)] ?? 0) + 1 }), {});
    expect(census(after.map((r) => ({ label: r.cls })))).toEqual({ "permanent-topology": 3, transient: 6, unknown: 6, null: 8 });
    expect(census(before)).toEqual(census(after.map((r) => ({ label: r.cls }))));
  });

  it.each(DIFFERENCES)("LIKE differs from the old regex on %j: old %s, backfilled %s", (result, old, backfilled) => {
    expect(oldLabel(result), "the old regex's class").toBe(old);
    const db = olderDatabase([result]);
    migrate(db, ALL_MIGRATIONS);
    expect(classes(db)).toEqual([{ result, cls: backfilled }]);
  });

  it("the difference table is complete for the fixtures it names: every other fixture agrees", () => {
    const db = olderDatabase([...AGREEING, ...DIFFERENCES.map(([r]) => r)]);
    migrate(db, ALL_MIGRATIONS);
    const disagreeing = classes(db).filter((row) => row.cls !== oldLabel(row.result)).map((row) => row.result);
    expect(disagreeing).toEqual(DIFFERENCES.map(([r]) => r));
  });

  it("is idempotent: a second run changes nothing, and a class the daemon already wrote is never overwritten", () => {
    const db = olderDatabase(["failed:Session 'b@r' not found", "failed:transport timed out", "verified"]);
    db.exec("ALTER TABLE queue_items ADD COLUMN last_nudge_failure_class TEXT");
    db.prepare("UPDATE queue_items SET last_nudge_failure_class = 'transient' WHERE last_nudge_result = 'failed:Session ''b@r'' not found'").run();
    const backfill = queueNudgeFailureClassSchema.sql.split("\n").filter((line) => !line.includes("ALTER TABLE")).join("\n");
    db.exec(backfill);
    const once = classes(db);
    expect(once).toEqual([
      { result: "failed:Session 'b@r' not found", cls: "transient" },
      { result: "failed:transport timed out", cls: "transient" },
      { result: "verified", cls: null },
    ]);
    db.exec(backfill);
    expect(classes(db)).toEqual(once);
  });
});
