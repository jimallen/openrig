import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";

const opened: Database.Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.close(); });
function fixture() {
  const db = new Database(":memory:"); opened.push(db);
  db.exec(`CREATE TABLE rigs(id TEXT PRIMARY KEY, name TEXT, archived_at TEXT);
    CREATE TABLE nodes(id TEXT PRIMARY KEY, rig_id TEXT, runtime TEXT);
    CREATE TABLE sessions(id TEXT PRIMARY KEY, node_id TEXT, session_name TEXT, status TEXT, created_at TEXT);
    INSERT INTO rigs VALUES ('live','rig',NULL), ('archived','rig','2026-01-01');
    INSERT INTO nodes VALUES ('a','live','claude-code'), ('b','archived','codex'), ('c','live','claude-code');`);
  const insert = db.prepare("INSERT INTO sessions VALUES (?, ?, 'seat@rig', ?, ?)");
  const lookup = new SqliteSessionNameLookup(db);
  const seat = (name = "seat@rig"): { nodeId: string; runtime: string | null } | null => Reflect.apply(Reflect.get(lookup, "newestRunningSeat"), lookup, [name]);
  const choose = (name = "seat@rig"): string | null => seat(name)?.nodeId ?? null;
  return { db, insert, choose, seat };
}

describe("native inbox newest running session question", () => {
  it("filters running first, then orders by creation time and id, without archive preference", () => {
    const { insert, choose, seat } = fixture();
    insert.run("z", "a", "running", "2026-01-01");
    insert.run("a", "b", "running", "2026-06-01");
    insert.run("zz", "c", "stopped", "2026-12-01");
    insert.run("zzz", "missing-node", "running", "2026-12-02");
    expect(choose()).toBe("b");
    expect(seat()).toEqual({ nodeId: "b", runtime: "codex" });
    insert.run("b", "c", "running", "2026-06-01");
    expect(choose()).toBe("c");
    expect(choose("missing@rig")).toBeNull();
  });
  it("sees uncommitted changes on its connection and rollback", () => {
    const { db, insert, choose } = fixture();
    insert.run("a", "a", "running", "2026-01-01");
    const rollback = new Error("rollback");
    expect(() => db.transaction(() => {
      insert.run("b", "b", "running", "2026-06-01");
      expect(choose()).toBe("b");
      throw rollback;
    })()).toThrow(rollback);
    expect(choose()).toBe("a");
    db.prepare("UPDATE sessions SET status = 'stopped'").run();
    expect(choose()).toBeNull();
  });
});
