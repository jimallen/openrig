import { expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteSeatDeliveryGuardStorage } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { nodeId } from "../src/domain/node-id.js";
import { parseInstant } from "../src/domain/time-values.js";

it("refuses an unsafe generated change id without altering another change", () => {
  const db = createDb();
  try {
    db.exec(`CREATE TABLE seat_delivery_guards (node_id TEXT PRIMARY KEY, desired INTEGER, effective INTEGER, actor TEXT, reason TEXT, changed_at TEXT);
      CREATE TABLE seat_delivery_guard_changes (id INTEGER PRIMARY KEY AUTOINCREMENT, node_id TEXT, desired INTEGER, previous_desired INTEGER,
        previous_effective INTEGER, actor TEXT, reason TEXT, requested_at TEXT, effective_at TEXT);`);
    db.prepare(`INSERT INTO seat_delivery_guard_changes(id,node_id,desired,previous_desired,previous_effective,actor,reason,requested_at)
      VALUES(?, 'old', 1, 0, 0, 'test', 'test', 'then')`).run(9007199254740992n);
    const storage = new SqliteSeatDeliveryGuardStorage(db);
    const at = parseInstant("2026-12-15T00:00:00.000Z");
    expect(() => storage.recordPreferenceChange(nodeId("new"), true, "test", "test", at))
      .toThrow("stored_numeric_unavailable: seat delivery guard change id");
    expect(() => { storage.activatePreferenceChange(nodeId("new"), true, 9007199254740993n, at); })
      .toThrow("stored_numeric_unavailable: seat delivery guard change id");
    expect(db.prepare("SELECT effective_at FROM seat_delivery_guard_changes WHERE node_id = 'old'").get()).toEqual({ effective_at: null });
    expect(db.prepare("SELECT count(*) AS n FROM seat_delivery_guards").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT count(*) AS n FROM seat_delivery_guard_changes").get()).toEqual({ n: 1 });
  } finally { db.close(); }
});
