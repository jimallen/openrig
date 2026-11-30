import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { SqliteRsiA2aFacts } from "../src/adapters/sqlite-rsi-a2a-facts.js";

describe("orphaned-job snapshot", () => {
  it("reads jobs, rigs and deletion events in one transaction on its own connection", () => {
    const db = new Database(":memory:");
    try {
      db.exec(`CREATE TABLE rigs (name TEXT, archived_at TEXT);
        CREATE TABLE events (type TEXT, created_at TEXT);
        CREATE TABLE watchdog_jobs (state TEXT, policy TEXT, target_session TEXT, registered_at TEXT);
        INSERT INTO rigs VALUES ('old', '2026-01-01 00:00:00');
        INSERT INTO events VALUES ('rig.deleted', '2026-01-02 00:00:00');
        INSERT INTO watchdog_jobs VALUES ('active', 'parked-owner-consumer', 'seat@old', '2026-01-03 00:00:00');`);
      const facts = new SqliteRsiA2aFacts(":memory:");
      vi.spyOn(facts, "readonlyHandle").mockReturnValue(db);
      const tables = new Map<string, boolean[]>();
      const transactions = vi.spyOn(db, "transaction");
      const prepare = db.prepare.bind(db);
      vi.spyOn(db, "prepare").mockImplementation((sql) => {
        for (const table of ["events", "rigs", "watchdog_jobs"]) {
          if (sql.includes(table)) tables.set(table, [...(tables.get(table) ?? []), db.inTransaction]);
        }
        return prepare(sql);
      });
      facts.inSnapshot(() => {
        expect(facts.latestRigDeletion()).toEqual({ text: "2026-01-02 00:00:00", at: "2026-01-02T00:00:00.000Z" });
        expect(facts.rigs()).toHaveLength(1);
        expect(facts.activeJobs("parked-owner-consumer")).toBe(1);
        expect([...facts.jobRows("parked-owner-consumer", 10)]).toMatchObject([{ registeredAt: { text: "2026-01-03 00:00:00", at: "2026-01-03T00:00:00.000Z" } }]);
      });
      expect([...tables.keys()].sort()).toEqual(["events", "rigs", "watchdog_jobs"]);
      expect([...tables.values()].flat().every(Boolean)).toBe(true);
      expect(transactions).toHaveBeenCalledTimes(1);
    } finally { db.close(); }
  });

  it("keeps damaged stored time text visible in the snapshot", () => {
    const db = new Database(":memory:");
    try {
      db.exec(`CREATE TABLE watchdog_jobs (state TEXT, policy TEXT, target_session TEXT, registered_at TEXT);
        INSERT INTO watchdog_jobs VALUES ('active', 'parked-owner-consumer', 'seat@old', 'bad time');`);
      const facts = new SqliteRsiA2aFacts(":memory:");
      vi.spyOn(facts, "readonlyHandle").mockReturnValue(db);
      expect(facts.inSnapshot(() => [...facts.jobRows("parked-owner-consumer", 1)]))
        .toMatchObject([{ registeredAt: { text: "bad time", at: null } }]);
    } finally { db.close(); }
  });
});
