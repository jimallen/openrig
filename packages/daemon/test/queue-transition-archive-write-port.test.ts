import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";
import { archiveAgedTerminalTransitions } from "../src/adapters/sqlite-storage-retention.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { timeTextOf } from "../src/domain/time-values.js";

const opened: Database.Database[] = [];
afterEach(() => { opened.splice(0).forEach(db => { if (db.open) db.close(); }); });
const now = "2026-07-08T00:00:00.000Z";
const old = "2026-01-01T00:00:00.000Z";
function fixture(liveExtra = "", archiveExtra = "") {
  const db = new Database(":memory:"); opened.push(db);
  db.exec(`CREATE TABLE queue_items (qitem_id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE workflow_instances (status TEXT, current_frontier_json TEXT);
    CREATE TABLE queue_transitions (transition_id INTEGER PRIMARY KEY, qitem_id TEXT, ts TEXT, state TEXT, transition_note TEXT, actor_session TEXT, closure_reason TEXT, closure_target TEXT${liveExtra});
    CREATE TABLE queue_transitions_archive (transition_id INTEGER PRIMARY KEY, qitem_id TEXT, ts TEXT, state TEXT, transition_note TEXT, actor_session TEXT, closure_reason TEXT, closure_target TEXT, archived_at TEXT${archiveExtra})`);
  return { db, transitions: new SqliteQueueTransitions(db) };
}
function seed(db: Database.Database, id: string, n: number, state = "done", ts = old) {
  db.prepare("INSERT INTO queue_items VALUES (?, ?)").run(id, state);
  db.prepare("INSERT INTO queue_transitions (transition_id, qitem_id, ts, state, transition_note, actor_session, closure_reason, closure_target) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(n, id, ts, state, `note:${id}:\u0000é`, "a@rig", "no-follow-on", "");
}
const rows = (db: Database.Database, table: string) => {
  const columns = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(column => column.name));
  const optional = ["identity_provenance", "owner_notification_kind", "owner_notification_level"].filter(column => columns.has(column)).map(column => `,hex(CAST(${column} AS BLOB)) AS ${column}_hex`).join("");
  return db.prepare(`SELECT transition_id,qitem_id,ts,state,hex(CAST(transition_note AS BLOB)) AS note_hex,actor_session,closure_reason,closure_target${optional} FROM ${table} ORDER BY transition_id`).all();
};
const complete = ", identity_provenance TEXT, owner_notification_kind TEXT, owner_notification_level TEXT";
describe("Queue transition archive writer", () => {
  it("refuses an unsafe transition id even when called directly", () => {
    const { db, transitions } = fixture();
    db.prepare("INSERT INTO queue_transitions(transition_id,qitem_id,ts,state,actor_session) VALUES (?, 'a', ?, 'done', 'test')")
      .run(9007199254740993n, old);
    expect(() => transitions.archiveSelected([qitemId("a")], timeTextOf(now))).toThrow("stored_numeric_unavailable");
    expect(db.prepare("SELECT count(*) AS n FROM queue_transitions").get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT count(*) AS n FROM queue_transitions_archive").get()).toEqual({ n: 0 });
  });
  it("keeps archive writes behind QueueTransitions", () => {
    const domain = readFileSync(new URL("../src/domain/queue/queue-retention.ts", import.meta.url), "utf8");
    const adapter = readFileSync(new URL("../src/adapters/sqlite-storage-retention.ts", import.meta.url), "utf8");
    for (const source of [domain, adapter]) {
      expect(source).not.toMatch(/(?:INSERT\s+INTO\s+queue_transitions_archive|DELETE\s+FROM\s+queue_transitions|PRAGMA\s+table_info\(queue_transitions)/i);
    }
    expect(adapter).toContain("transitions.archiveSelected(");
  });
  it("matches the base mixed-batch archived and live row bytes", () => {
    const { db, transitions } = fixture(complete, complete); seed(db, "a", 1); seed(db, "b", 2); seed(db, "active", 3, "in-progress"); seed(db, "recent", 4, "done", "2026-07-07T00:00:00.000Z");
    db.prepare("UPDATE queue_transitions SET identity_provenance=?, owner_notification_kind=?, owner_notification_level=?").run("proof:\u0000é", "kind", "level");
    const before = rows(db, "queue_transitions");
    expect(archiveAgedTerminalTransitions(db, { nowIso: now, batchSize: 1 }, transitions)).toEqual({ archivedQitems: 1, archivedRows: 1 });
    const archive = rows(db, "queue_transitions_archive"); const live = rows(db, "queue_transitions");
    expect([...archive, ...live].sort((a, b) => Number((a as {transition_id: number}).transition_id) - Number((b as {transition_id: number}).transition_id))).toEqual(before);
    console.log("MIXED_ROWS", JSON.stringify({ archive, live }));
    expect(archive).toEqual([before[0]]); expect(live).toEqual(before.slice(1));
    expect(db.prepare("SELECT archived_at FROM queue_transitions_archive").get()).toEqual({ archived_at: now });
  });
  it("commits before item N and rolls back N onward when insertion fails", () => {
    const { db, transitions } = fixture(complete, complete); seed(db, "a", 1); seed(db, "b", 2); seed(db, "c", 3);
    db.prepare("UPDATE queue_transitions SET identity_provenance=?, owner_notification_kind=?, owner_notification_level=?").run("proof:\u0000é", "kind", "level");
    const before = rows(db, "queue_transitions");
    db.exec("CREATE TRIGGER reject_b BEFORE INSERT ON queue_transitions_archive WHEN NEW.qitem_id = 'b' BEGIN SELECT RAISE(ABORT, 'insert failed'); END");
    expect(() => archiveAgedTerminalTransitions(db, { nowIso: now }, transitions)).toThrow("insert failed");
    console.log("PARTIAL_ROWS", JSON.stringify({ archive: rows(db, "queue_transitions_archive"), live: rows(db, "queue_transitions") }));
    expect(rows(db, "queue_transitions_archive")).toEqual([before[0]]);
    expect(rows(db, "queue_transitions")).toEqual(before.slice(1));
  });
  it("rolls back the inserted copy when deletion fails", () => {
    const { db, transitions } = fixture(); seed(db, "a", 1); const before = rows(db, "queue_transitions");
    db.exec("CREATE TRIGGER reject_delete BEFORE DELETE ON queue_transitions BEGIN SELECT RAISE(ABORT, 'delete failed'); END");
    expect(() => transitions.archiveSelected([qitemId("a")], timeTextOf(now))).toThrow("delete failed");
    expect(rows(db, "queue_transitions")).toEqual(before); expect(rows(db, "queue_transitions_archive")).toEqual([]);
  });
  it("refuses loss of identity provenance before writing", () => {
    const { db, transitions } = fixture(", identity_provenance TEXT"); seed(db, "a", 1); const before = rows(db, "queue_transitions");
    expect(() => transitions.archiveSelected([qitemId("a")], timeTextOf(now))).toThrow("queue-retention: archive lacks identity_provenance; apply migrations before archiving");
    expect(rows(db, "queue_transitions")).toEqual(before); expect(rows(db, "queue_transitions_archive")).toEqual([]);
  });
  it.each([0, 1, 2, 3].flatMap(live => [0, 1, 2, 3].map(archive => [live, archive] as const)))("copies owner metadata only when both columns exist on both stores (%i, %i)", (live, archive) => {
    const extra = (mask: number) => `${mask & 1 ? ", owner_notification_kind TEXT" : ""}${mask & 2 ? ", owner_notification_level TEXT" : ""}`;
    const { db, transitions } = fixture(extra(live), extra(archive)); seed(db, "a", 1);
    if (live & 1) db.exec("UPDATE queue_transitions SET owner_notification_kind='kind'");
    if (live & 2) db.exec("UPDATE queue_transitions SET owner_notification_level='level'");
    expect(transitions.archiveSelected([qitemId("a")], timeTextOf(now))).toBe(1);
    if (archive & 1) expect(db.prepare("SELECT owner_notification_kind AS value FROM queue_transitions_archive").get()).toEqual({ value: live === 3 && archive === 3 ? "kind" : null });
    if (archive & 2) expect(db.prepare("SELECT owner_notification_level AS value FROM queue_transitions_archive").get()).toEqual({ value: live === 3 && archive === 3 ? "level" : null });
  });
  it("preserves provenance bytes when both stores support it", () => {
    const { db, transitions } = fixture(", identity_provenance TEXT", ", identity_provenance TEXT"); seed(db, "a", 1);
    db.prepare("UPDATE queue_transitions SET identity_provenance = ?").run("proof:\u0000é");
    expect(transitions.archiveSelected([qitemId("a")], timeTextOf(now))).toBe(1);
    expect(db.prepare("SELECT hex(CAST(identity_provenance AS BLOB)) AS bytes FROM queue_transitions_archive").get()).toEqual({ bytes: "70726F6F663A00C3A9" });
  });
  it("does not inspect schemas for an empty selection", () => {
    const { db, transitions } = fixture(); const prepare = vi.spyOn(db, "prepare").mockImplementation(() => { throw new Error("must not probe"); });
    expect(transitions.archiveSelected([], timeTextOf(now))).toBe(0); expect(prepare).not.toHaveBeenCalled();
  });
});
