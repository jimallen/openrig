import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatInventoryFacts } from "../src/adapters/sqlite-seat-inventory-facts.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { nodeId } from "../src/domain/node-id.js";

describe("restore aggregate reads", () => {
  it("distinguishes a missing seat from nullable saved facts", () => {
    const db = new Database(":memory:");
    try {
      db.exec("CREATE TABLE nodes (id TEXT PRIMARY KEY, rig_id TEXT, logical_id TEXT, runtime TEXT, resolved_spec_version TEXT)");
      db.prepare("INSERT INTO nodes VALUES (?, ?, ?, ?, ?)").run("seat", "rig", "member", null, null);
      const seats = new SqliteSeatInventoryFacts(db, new SqliteSeatReader(db));
      expect(seats.restoreSeatIdentity(nodeId("seat"))).toEqual({ runtime: null, logicalId: "member" });
      expect(seats.restoreSeatIdentity(nodeId("missing"))).toBeNull();
      expect(seats.restoreSpecVersion(nodeId("seat"))).toBeNull();
      db.prepare("UPDATE nodes SET resolved_spec_version = ? WHERE id = ?").run("v2", "seat");
      expect(seats.restoreSpecVersion(nodeId("seat"))).toBe("v2");
      expect(seats.restoreRig(nodeId("seat"))).toBe("rig");
      expect(seats.restoreRig(nodeId("missing"))).toBeNull();
    } finally { db.close(); }
  });
  it("keeps a damaged snapshot present and distinguishes a missing snapshot", () => {
    const db = new Database(":memory:");
    try {
      db.exec("CREATE TABLE snapshots (id TEXT PRIMARY KEY, data TEXT)");
      db.prepare("INSERT INTO snapshots VALUES (?, ?)").run("damaged", "{broken");
      const snapshots = new SqliteSnapshotRepository(db);
      expect(snapshots.hasSnapshot("damaged")).toBe(true);
      expect(snapshots.hasSnapshot("missing")).toBe(false);
    } finally { db.close(); }
  });

  it("rechecks the exact session and selects the newest by creation time then id", () => {
    const db = new Database(":memory:");
    try {
      db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, node_id TEXT, session_name TEXT, status TEXT,
        resume_type TEXT, resume_token TEXT, resume_provenance TEXT, resume_rotated_from TEXT,
        resume_rotated_process TEXT, resume_launch_process TEXT, created_at TEXT)`);
      db.exec("CREATE TABLE bindings (node_id TEXT, tmux_session TEXT)");
      db.prepare("INSERT INTO bindings VALUES (?, ?)").run("seat", "bound");
      const insert = db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?)");
      insert.run("z", "seat", "first", "running", "codex_id", "old", "2025-01-01");
      insert.run("a", "seat", "later-a", "running", "codex_id", "token-a", "2026-01-01");
      insert.run("b", "seat", "later-b", "running", "claude_id", "token-b", "2026-01-01");
      insert.run("other", "other-seat", "other", "running", "codex_id", "other", "2027-01-01");
      const sessions = new SqliteSessionRecords(db);
      expect(sessions.latestRestoreIdentity(nodeId("seat"))?.id).toBe("b");
      expect(sessions.restoreBindingName(nodeId("seat"))).toBe("bound");
      expect(sessions.restoreBindingName(nodeId("missing"))).toBeNull();
      expect(sessions.latestRestoreSession(nodeId("seat"))?.sessionName).toBe("later-b");
      expect(sessions.restoreSession("a")).toMatchObject({ nodeId: "seat", sessionName: "later-a", resumeToken: "token-a" });
      expect(sessions.restoreResume("a")).toEqual({ resumeType: "codex_id", resumeToken: "token-a" });
      db.prepare("UPDATE sessions SET resume_token = ? WHERE id = ?").run("changed", "a");
      expect(sessions.restoreSession("a")?.resumeToken).toBe("changed");
      expect(sessions.restoreSession("missing")).toBeNull();
      expect(sessions.latestRestoreSession(nodeId("missing"))).toBeNull();
    } finally { db.close(); }
  });
});
