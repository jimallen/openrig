import { expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { qitemId } from "../src/domain/qitem-id.js";
import { instantOf } from "../src/domain/time-values.js";
it("includes a successor created exactly at the inclusive end", () => {
  const db = createDb();
  try {
    migrate(db, ALL_MIGRATIONS);
    const add = db.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,handed_off_from,body)
      VALUES (?, ?, ?, 'sender@r', 'worker@r', 'pending', ?, 'work')`);
    add.run("root", "2026-11-26T10:00:00.000Z", "2026-11-26T10:00:00.000Z", null);
    add.run("child", "2026-11-26T12:00:00Z", "2026-11-26T12:00:00Z", "root");
    db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES ('child','2026-11-26T12:00:00Z','pending','worker@r')").run();
    const rows = () => sqliteQueuePorts(db).transitions.listForHandoffWindow(qitemId("root"), instantOf(new Date("2026-11-26T11:00:00Z")), instantOf(new Date("2026-11-26T12:00:00Z")), 100);
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = 'child'").run("2026-11-26T12:00:00.000Z");
    expect(rows().map((r) => r.qitemId), "canonical control").toEqual(["child"]);
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = 'child'").run("2026-11-26T12:00:00Z");
    expect(rows().map((r) => r.qitemId), "same instant in ISO-Z seconds").toEqual(["child"]);
  } finally { db.close(); }
});

// workspaces-3gvk, fail safe (CoS 08:31Z): a successor whose creation time no reading parses may lie inside the window, so it
// stays in the lineage and its in-window transitions are kept.
it("keeps a successor whose creation time no reading parses", () => {
  const db = createDb();
  try {
    migrate(db, ALL_MIGRATIONS);
    const add = db.prepare(`INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,handed_off_from,body)
      VALUES (?, ?, ?, 'sender@r', 'worker@r', 'pending', ?, 'work')`);
    add.run("root", "2026-11-26T10:00:00.000Z", "2026-11-26T10:00:00.000Z", null);
    add.run("child", "not a time", "2026-11-26T11:30:00.000Z", "root");
    db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session) VALUES ('child','2026-11-26T11:30:00.000Z','pending','worker@r')").run();
    const rows = sqliteQueuePorts(db).transitions.listForHandoffWindow(qitemId("root"), instantOf(new Date("2026-11-26T11:00:00Z")), instantOf(new Date("2026-11-26T12:00:00Z")), 100);
    expect(rows.map((r) => r.qitemId)).toEqual(["child"]);
  } finally { db.close(); }
});
