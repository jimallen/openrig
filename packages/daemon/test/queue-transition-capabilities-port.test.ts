import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteQueueTransitions } from "../src/adapters/sqlite-queue-transitions.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => opened.splice(0).forEach(db => { if (db.open) db.close(); }));
function fixture() { const db = createDb(); opened.push(db); return { db, transitions: new SqliteQueueTransitions(db) }; }
describe("Queue transition capabilities", () => {
  it("keeps live transition schema probes behind the port", () => {
    const source = readFileSync(new URL("../src/domain/queue-repository.ts", import.meta.url), "utf8");
    expect(source).not.toContain('detectTable(db, "queue_transitions")');
    expect(source).not.toMatch(/PRAGMA\s+table_info\(queue_transitions\)/i);
    expect(source).toContain("this.transitionLog.constructionCapabilities(");
  });
  it.each([
    ["", false, false], [", identity_provenance TEXT", true, false],
    [", owner_notification_kind TEXT", false, false], [", owner_notification_level TEXT", false, false],
    [", owner_notification_kind TEXT, owner_notification_level TEXT", false, true],
    [", identity_provenance TEXT, owner_notification_kind TEXT, owner_notification_level TEXT", true, true],
  ])("detects provenance and owner capability for schema %s", (columns, provenance, owner) => {
    const { db, transitions } = fixture();
    expect(transitions.constructionCapabilities()).toEqual({ present: false, provenance: false, ownerNotification: false });
    db.exec(`CREATE TABLE queue_transitions (transition_id INTEGER${columns})`);
    expect(transitions.constructionCapabilities()).toEqual({ present: true, provenance, ownerNotification: owner });
    db.exec("DROP TABLE queue_transitions");
    expect(transitions.constructionCapabilities()).toEqual({ present: false, provenance: false, ownerNotification: false });
  });
  it("treats a failed table lookup as absent but propagates a failed column read", () => {
    const { db, transitions } = fixture(); const original = db.prepare.bind(db);
    const prepare = vi.spyOn(db, "prepare").mockImplementation(sql => {
      if (sql.includes("sqlite_master")) throw new Error("lookup failed"); return original(sql);
    });
    expect(transitions.constructionCapabilities()).toEqual({ present: false, provenance: false, ownerNotification: false });
    prepare.mockRestore(); db.exec("CREATE TABLE queue_transitions (transition_id INTEGER)");
    vi.spyOn(db, "prepare").mockImplementation(sql => {
      if (sql.includes("PRAGMA table_info(queue_transitions)")) throw new Error("columns failed"); return original(sql);
    });
    expect(() => transitions.constructionCapabilities()).toThrow("columns failed");
  });
});
