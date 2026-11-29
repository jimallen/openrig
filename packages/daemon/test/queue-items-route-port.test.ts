import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";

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
    closed.close();
    expect(new SqliteQueueItems(closed).currentInProgressForSessions([])).toEqual([]);
    expect(new SqliteQueueItems(db).currentInProgressForSessions(["absent@rig"])).toEqual([]);
  });

  it("distinguishes an empty queryable queue from a missing queue table", () => {
    const items = new SqliteQueueItems(db);
    expect(() => items.assertStoreQueryable()).not.toThrow();
    db.exec("DROP TABLE queue_items");
    expect(() => items.assertStoreQueryable()).toThrow(/queue_items/);
  });
});
