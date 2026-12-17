import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import type { ActivitySession, AgentActivitySessions } from "../src/domain/agent-activity-sessions.js";
import { nodeId, type NodeId } from "../src/domain/node-id.js";
import { rigId } from "../src/domain/rig-id.js";
import { sessionName, type SessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";

const rows: (ActivitySession & { archived: boolean })[] = [
  { sessionId: "A", rigId: rigId("live"), nodeId: nodeId("one"), sessionName: sessionName("seat@rig"), runtime: "omp", archived: false },
  { sessionId: "a", rigId: rigId("live"), nodeId: nodeId("one"), sessionName: sessionName("seat@rig"), runtime: "omp", archived: false },
  { sessionId: "z", rigId: rigId("old"), nodeId: nodeId("two"), sessionName: sessionName("seat@rig"), runtime: "codex", archived: true },
];
const binaryNewest = (a: ActivitySession, b: ActivitySession) => Buffer.compare(Buffer.from(b.sessionId), Buffer.from(a.sessionId));
function withoutArchive(row: ActivitySession & { archived: boolean }): ActivitySession {
  return { sessionId: row.sessionId, rigId: row.rigId, nodeId: row.nodeId, sessionName: row.sessionName, runtime: row.runtime };
}
class FakeActivitySessions implements AgentActivitySessions {
  closed = false;
  failed = false;
  private check(): void { if (this.closed || this.failed) throw new Error("activity session backend unavailable"); }
  resolve(input: { sessionName?: string | null; nodeId?: NodeId | null }): ActivitySession | null {
    if (input.nodeId) {
      this.check();
      const row = rows.filter((item) => item.nodeId === input.nodeId).sort(binaryNewest)[0];
      if (row?.sessionName) return withoutArchive(row);
    }
    if (!input.sessionName) return null;
    this.check();
    const matching = rows.filter((item) => item.sessionName === input.sessionName);
    const live = matching.filter((item) => !item.archived);
    const row = (live.length ? live : matching).sort(binaryNewest)[0];
    return row ? withoutArchive(row) : null;
  }
  newestIdOnNode(name: SessionName, node: NodeId): string | null {
    this.check();
    return rows.filter((item) => item.nodeId === node && item.sessionName === name).sort(binaryNewest)[0]?.sessionId ?? null;
  }
}

interface Harness { port: AgentActivitySessions; close(): void; fail(): void }
function sqlite(): Harness {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE rigs (id TEXT PRIMARY KEY, archived_at TEXT);
    CREATE TABLE nodes (id TEXT PRIMARY KEY, rig_id TEXT, runtime TEXT);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, node_id TEXT, session_name TEXT);
    INSERT INTO rigs VALUES ('live',NULL),('old','2026-01-01');
    INSERT INTO nodes VALUES ('one','live','omp'),('two','old','codex');
    INSERT INTO sessions VALUES ('A','one','seat@rig'),('a','one','seat@rig'),('z','two','seat@rig');`);
  return { port: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)),
    close: () => { if (db.open) db.close(); }, fail: () => { db.exec("DROP TABLE sessions; DROP TABLE nodes"); } };
}
function fake(): Harness {
  const port = new FakeActivitySessions();
  return { port, close: () => { port.closed = true; }, fail: () => { port.failed = true; } };
}
for (const [label, make] of [["SQLite", sqlite], ["fake", fake]] as const) {
  describe(`activity sessions contract: ${label}`, () => {
    it("selects the newest binary id on the requested node and otherwise the newest live name", () => {
      const h = make();
      try {
        expect(h.port.resolve({ nodeId: nodeId("one"), sessionName: "seat@rig" })).toEqual(withoutArchive(must(rows[1])));
        expect(h.port.resolve({ sessionName: "seat@rig" })).toEqual(withoutArchive(must(rows[1])));
        expect(h.port.resolve({ nodeId: nodeId("two"), sessionName: "seat@rig" })).toEqual(withoutArchive(must(rows[2])));
        expect(h.port.resolve({ nodeId: nodeId("missing"), sessionName: "seat@rig" })).toEqual(withoutArchive(must(rows[1])));
        expect(h.port.resolve({ sessionName: "missing" })).toBeNull();
        expect(h.port.newestIdOnNode(sessionName("seat@rig"), nodeId("one"))).toBe("a");
        expect(h.port.newestIdOnNode(sessionName("missing"), nodeId("one"))).toBeNull();
      } finally { h.close(); }
    });
    it("propagates a failed query", () => {
      const h = make();
      try { h.fail(); expect(() => h.port.resolve({ nodeId: nodeId("one") })).toThrow();
        expect(() => h.port.resolve({ sessionName: "seat@rig" })).toThrow();
        expect(() => h.port.newestIdOnNode(sessionName("seat@rig"), nodeId("one"))).toThrow(); }
      finally { h.close(); }
    });
    it("propagates a closed backend and leaves an empty request empty", () => {
      const h = make(); h.close();
      expect(h.port.resolve({})).toBeNull();
      expect(() => h.port.resolve({ nodeId: nodeId("one") })).toThrow();
      expect(() => h.port.resolve({ sessionName: "seat@rig" })).toThrow();
      expect(() => h.port.newestIdOnNode(sessionName("seat@rig"), nodeId("one"))).toThrow();
    });
  });
}
