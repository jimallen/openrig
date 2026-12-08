import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { currentConversationOfSeat, seatRows } from "../src/adapters/sqlite-seat-occupants.js";

describe("seat occupant SQLite facts", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = createFullTestDb();
    db.exec(`INSERT INTO rigs (id, name) VALUES ('r', 'rig');
      INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('n', 'r', 'worker', 'codex');`);
  });
  afterEach(() => db.close());

  it("reads the newest tenure and falls back when its conversation is null", () => {
    db.exec(`INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind, conversation_uuid)
      VALUES ('t1', 'n', 1, 'g1', 'fresh', 'c1'), ('t2', 'n', 2, 'g2', 'fresh', NULL);`);
    expect(seatRows(db, "worker@rig")).toMatchObject([{ nodeId: "n", occupant: "g2", conversation: "g2" }]);
    expect(currentConversationOfSeat(db, "worker@rig")).toBe("g2");
    db.prepare("UPDATE occupant_tenures SET conversation_uuid = 'c2' WHERE id = 't2'").run();
    expect(currentConversationOfSeat(db, "worker@rig")).toBe("c2");
    expect(seatRows(db, "missing@rig")).toEqual([]);
    expect(currentConversationOfSeat(db, "missing@rig")).toBeNull();
  });

  it("observes a column added later and caches the present schema per handle (positive-only)", () => {
    db.exec(`ALTER TABLE occupant_tenures DROP COLUMN conversation_uuid;
      INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind)
      VALUES ('t1', 'n', 1, 'g1', 'fresh');`);
    expect(currentConversationOfSeat(db, "worker@rig")).toBe("g1");
    db.exec("ALTER TABLE occupant_tenures ADD COLUMN conversation_uuid TEXT; UPDATE occupant_tenures SET conversation_uuid = 'new';");
    const prepareSpy = vi.spyOn(db, "prepare");
    try {
      expect(currentConversationOfSeat(db, "worker@rig")).toBe("new");
      for (let i = 0; i < 5; i += 1) {
        expect(currentConversationOfSeat(db, "worker@rig")).toBe("new");
      }
      const pragmaProbes = prepareSpy.mock.calls.filter(([sql]) => /PRAGMA\s+table_info\s*\(\s*occupant_tenures\s*\)/i.test(sql)).length;
      expect(pragmaProbes).toBe(1);
    } finally {
      prepareSpy.mockRestore();
    }
  });

  it("reads a legacy tenure schema without the conversation column", () => {
    db.exec(`ALTER TABLE occupant_tenures DROP COLUMN conversation_uuid;
      INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind)
      VALUES ('t1', 'n', 1, 'legacy', 'fresh');`);
    expect(seatRows(db, "worker@rig")).toMatchObject([{ occupant: "legacy", conversation: "legacy" }]);
    expect(currentConversationOfSeat(db, "worker@rig")).toBe("legacy");
  });
});
