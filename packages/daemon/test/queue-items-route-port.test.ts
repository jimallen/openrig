import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { qitemId } from "../src/domain/qitem-id.js";

describe("QueueItems route questions", () => {
  let db: ReturnType<typeof createDb>;
  beforeEach(() => { db = createDb(); migrate(db, ALL_MIGRATIONS); });
  afterEach(() => { db.close(); });

  it("returns only the requested active destinations in stored-instant and id order", () => {
    const insert = db.prepare(`INSERT INTO queue_items
      (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body, tier)
      VALUES (?, '2026-01-01T00:00:00.000Z', ?, 'sender@rig', ?, ?, ?, ?)`);
    insert.run("q-z", "2026-01-01T12:00:00.000Z", "a@rig", "in-progress", "z body", "mode2");
    insert.run("q-a", "2026-01-01 12:00:00", "a@rig", "in-progress", "a body", null);
    insert.run("q-c", "2026-01-01T11:00:00.000Z", "a@rig", "in-progress", "earlier", null);
    insert.run("q-b", "not-a-time", "b@rig", "in-progress", "b body", null);
    insert.run("q-pending", "2026-01-02T00:00:00.000Z", "a@rig", "pending", "pending", null);
    insert.run("q-other", "2026-01-03T00:00:00.000Z", "other@rig", "in-progress", "other", null);
    const rows = new SqliteQueueItems(db).currentInProgressForSessions(["a@rig", "b@rig"]);
    expect(rows).toEqual([
      { qitemId: "q-z", destinationSession: "a@rig", body: "z body", tier: "mode2" },
      { qitemId: "q-a", destinationSession: "a@rig", body: "a body", tier: null },
      { qitemId: "q-c", destinationSession: "a@rig", body: "earlier", tier: null },
      { qitemId: "q-b", destinationSession: "b@rig", body: "b body", tier: null },
    ]);
    expect(new SqliteQueueItems(db).currentInProgressForSessions(["a@rig"], 1).map((row) => row.qitemId)).toEqual(["q-z"]);
    const closed = createDb();
    const closedItems = new SqliteQueueItems(closed);
    closed.close();
    expect(closedItems.currentInProgressForSessions([])).toEqual([]);
    expect(new SqliteQueueItems(db).currentInProgressForSessions(["absent@rig"])).toEqual([]);
  });

  it("distinguishes an empty queryable queue from a missing queue table", () => {
    const items = new SqliteQueueItems(db);
    expect(() => { items.assertStoreQueryable(); }).not.toThrow();
    db.exec("DROP TABLE queue_items");
    expect(() => { items.assertStoreQueryable(); }).toThrow(/queue_items/);
  });

  it("orders dependents by creation time when update order is reversed", () => {
    const insert = db.prepare(`INSERT INTO queue_items
      (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body, blocked_on)
      VALUES (?, ?, ?, 'author@rig', 'agent@rig', 'blocked', 'body', 'focus')`);
    insert.run("created-first", "2026-01-01T10:00:00Z", "2026-01-01T13:00:00Z");
    insert.run("created-last", "2026-01-01T11:00:00Z", "2026-01-01T12:00:00Z");
    expect(new SqliteQueueItems(db).openDependentsOf(qitemId("focus")).map(row => row.qitemId))
      .toEqual(["created-last", "created-first"]);
  });

  it("matches the attention query's states, timestamp ties and 101-row boundary", () => {
    const insert = db.prepare(`INSERT INTO queue_items
      (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body, summary, blocked_on)
      VALUES (?, ?, ?, 'author@rig', 'agent@rig', ?, 'body', ?, ?)`);
    for (let i = 0; i < 105; i++) {
      const id = `dep-${String(i).padStart(3, "0")}`;
      const stamp = i === 0 ? "bad-time" : i === 103 ? "2026-01-01T13:00:00.000Z" : i % 2 ? "2026-01-01T12:00:00.000Z" : "2026-01-01 12:00:00";
      insert.run(id, stamp, stamp, ["pending", "in-progress", "blocked"][i % 3], i === 104 ? null : `summary ${id}`, "focus");
    }
    insert.run("done", "2027-01-01T00:00:00Z", "2027-01-01T00:00:00Z", "done", "excluded", "focus");
    insert.run("other", "2027-01-01T00:00:00Z", "2027-01-01T00:00:00Z", "pending", "excluded", "other");
    const base = db.prepare("SELECT summary, qitem_id FROM queue_items WHERE blocked_on = ? AND state IN ('pending','in-progress','blocked') ORDER BY stored_instant_ms(ts_created) DESC NULLS LAST, qitem_id DESC LIMIT 101")
      .all("focus") as { summary: string | null; qitem_id: string }[];
    const rows = new SqliteQueueItems(db).openDependentsOf(qitemId("focus"));
    expect(rows).toEqual(base.map(row => ({ qitemId: qitemId(row.qitem_id), summary: row.summary })));
    expect(rows).toHaveLength(101);
    expect(rows[0]?.qitemId).toBe("dep-103");
    expect(rows[1]?.qitemId).toBe("dep-104");
    expect(rows[100]?.qitemId).toBe("dep-004");
    expect(new SqliteQueueItems(db).openDependentsOf(qitemId("absent"))).toEqual([]);
  });
});
