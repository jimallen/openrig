import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { findQueueRecovery, recoveryTag } from "../src/domain/queue-recovery.js";
import { qitemId } from "../src/domain/qitem-id.js";

describe("workspaces-8j53 recovery order", () => {
  it("chooses the newer instant across ISO and SQLite timestamp forms", () => {
    const db = new Database(":memory:");
    try {
      migrate(db, ALL_MIGRATIONS);
      const add = db.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,tags,body)
        VALUES (?, '2026-11-27T09:00:00Z', ?, 'sender@r', 'worker@r', 'pending', ?, 'work')`);
      const tags = JSON.stringify([recoveryTag(qitemId("source"))]);
      add.run("old-iso", "2026-11-27T10:00:00.000Z", tags);
      add.run("new-sqlite", "2026-11-27 11:00:00", tags);
      expect(db.prepare("SELECT COUNT(*) AS n FROM queue_items").get()).toEqual({ n: 2 });
      expect(findQueueRecovery(db, sqliteQueuePorts(db).transitions, qitemId("source"))).toEqual({ qitemId: "new-sqlite", state: "pending" });
    } finally { db.close(); }
  });
  it.each(["readable", "damaged"])("orders %s candidates by instant, puts unreadable times last and breaks ties by ID", (kind) => {
    const db = new Database(":memory:");
    try {
      migrate(db, ALL_MIGRATIONS);
      const tag = recoveryTag(qitemId("source"));
      const tags = kind === "readable" ? JSON.stringify([tag]) : `["${tag}",`;
      const add = db.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,tags,body)
        VALUES (?, '2026-11-27 09:00:00', ?, 'sender@r', 'worker@r', ?, ?, 'work')`);
      add.run("z-unreadable", "invalid", "pending", tags);
      add.run("a-old", "2026-11-27T10:00:00.000Z", "pending", tags);
      add.run("b-new", "2026-11-27 11:00:00", "pending", tags);
      add.run("c-tied", "2026-11-27T11:00:00.000Z", "blocked", tags);
      add.run("z-closed", "2026-11-27T12:00:00.000Z", "done", tags);
      const expected = { qitemId: "c-tied", state: "blocked", ...(kind === "damaged" ? { unreadable: true } : {}) };
      expect(findQueueRecovery(db, sqliteQueuePorts(db).transitions, qitemId("source"))).toEqual(expected);
      db.prepare("DELETE FROM queue_items WHERE qitem_id IN ('a-old', 'b-new', 'c-tied')").run();
      expect(findQueueRecovery(db, sqliteQueuePorts(db).transitions, qitemId("source"))).toEqual({ qitemId: "z-unreadable", state: "pending", ...(kind === "damaged" ? { unreadable: true } : {}) });
    } finally { db.close(); }
  });

  it.each(["readable", "damaged"])("preserves ISO-Z seconds ordering for %s tags", (kind) => {
    const db = new Database(":memory:");
    try {
      migrate(db, ALL_MIGRATIONS);
      const tag = recoveryTag(qitemId("source"));
      const tags = kind === "readable" ? JSON.stringify([tag]) : `["${tag}",`;
      const add = db.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,tags,body)
        VALUES (?, '2026-11-27 09:00:00', ?, 'sender@r', 'worker@r', 'pending', ?, 'work')`);
      add.run("z-old", "2026-11-27T10:00:00Z", tags);
      add.run("a-new", "2026-11-27T11:00:00Z", tags);
      const lookup = () => findQueueRecovery(db, sqliteQueuePorts(db).transitions, qitemId("source"));
      const ref = (id: string) => ({ qitemId: id, state: "pending", ...(kind === "damaged" ? { unreadable: true } : {}) });
      expect(lookup()).toEqual(ref("a-new"));
      add.run("b-sqlite-tie", "2026-11-27 11:00:00", tags);
      expect(lookup()).toEqual(ref("b-sqlite-tie"));
      add.run("c-later-ms", "2026-11-27T11:00:00.001Z", tags);
      expect(lookup()).toEqual(ref("c-later-ms"));
      add.run("z-invalid", "2026-02-30T12:00:00Z", tags);
      expect(lookup()).toEqual(ref("c-later-ms"));
    } finally { db.close(); }
  });

});
