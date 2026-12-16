import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { SqliteRunningNameFacts } from "../src/adapters/sqlite-running-name-facts.js";
import type { RunningNameFacts, RunningSessionFact } from "../src/domain/running-name-guard.js";
import { rigId } from "../src/domain/rig-id.js";
import { nodeId } from "../src/domain/node-id.js";
import { must } from "./helpers/must.js";

const rigA = rigId("rig-a");
const rigB = rigId("rig-b");
const nodeA = nodeId("node-a");
const nodeB = nodeId("node-b");
const nodeC = nodeId("node-c");
interface Session { id: string; nodeId: typeof nodeA; name: string; status: string }
const sessions: Session[] = [
  { id: "01", nodeId: nodeA, name: "old", status: "running" },
  { id: "03", nodeId: nodeA, name: "shared", status: "exited" },
  { id: "02", nodeId: nodeB, name: "shared", status: "running" },
  { id: "\uE000", nodeId: nodeC, name: "other", status: "running" },
  { id: "𐀀", nodeId: nodeC, name: "other", status: "exited" },
  { id: "00a", nodeId: nodeA, name: "\uE000", status: "exited" },
  { id: "00b", nodeId: nodeA, name: "𐀀", status: "exited" },
];
const sqliteOrder = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));
const rigOf = new Map([[nodeA, rigA], [nodeB, rigA], [nodeC, rigB]]);

class FakeRunningNameFacts implements RunningNameFacts {
  private closed = false;
  private broken = false;
  close() { this.closed = true; }
  breakQueries() { this.broken = true; }
  private check() { if (this.closed || this.broken) throw new Error("unavailable"); }
  countStoredRunningSessions(rig: typeof rigA): number {
    this.check(); return sessions.filter(s => rigOf.get(s.nodeId) === rig && s.status === "running").length;
  }
  runningSessions(rig: typeof rigA): RunningSessionFact[] {
    this.check(); return sessions.filter(s => rigOf.get(s.nodeId) === rig && s.status === "running").map(s => ({
      id: s.id, nodeId: s.nodeId,
      newestId: must(sessions.filter(t => t.nodeId === s.nodeId).map(t => t.id).sort(sqliteOrder).at(-1)),
    }));
  }
  sessionNames(rig: typeof rigA): string[] {
    this.check(); const bindings = [{ node: nodeA, name: "bound" }, { node: nodeB, name: "shared" }, { node: nodeC, name: "foreign" }];
    return [...new Set([...sessions.filter(s => rigOf.get(s.nodeId) === rig).map(s => s.name), ...bindings.filter(b => rigOf.get(b.node) === rig).map(b => b.name)])].sort(sqliteOrder);
  }
}

function sqliteHarness() {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE nodes (id TEXT PRIMARY KEY, rig_id TEXT); CREATE TABLE sessions (id TEXT PRIMARY KEY, node_id TEXT, session_name TEXT, status TEXT); CREATE TABLE bindings (node_id TEXT, tmux_session TEXT)");
  const node = db.prepare("INSERT INTO nodes VALUES (?, ?)"); for (const [id, rig] of rigOf) node.run(id, rig);
  const session = db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?)"); for (const s of sessions) session.run(s.id, s.nodeId, s.name, s.status);
  const binding = db.prepare("INSERT INTO bindings VALUES (?, ?)"); binding.run(nodeA, "bound"); binding.run(nodeB, "shared"); binding.run(nodeC, "foreign"); binding.run(nodeA, null);
  return { db, facts: new SqliteRunningNameFacts(db, db), close: () => db.close(), breakQueries: () => { db.exec("DROP TABLE sessions"); } };
}
function fakeHarness() { const facts = new FakeRunningNameFacts(); return { facts, close: () => { facts.close(); }, breakQueries: () => { facts.breakQueries(); } }; }

describe.each([["SQLite", sqliteHarness], ["fake", fakeHarness]] as const)("running-name facts contract: %s", (_name, make) => {
  it("scopes the stored count to running sessions of the rig", () => { const h = make(); try { expect(h.facts.countStoredRunningSessions(rigA)).toBe(2); expect(h.facts.countStoredRunningSessions(rigB)).toBe(1); expect(h.facts.countStoredRunningSessions(rigId("missing"))).toBe(0); } finally { h.close(); } });
  it("identifies each running row and its node's newest row, including a newer exited row", () => { const h = make(); try { expect(h.facts.runningSessions(rigA)).toEqual(expect.arrayContaining([{ id: "01", nodeId: nodeA, newestId: "03" }, { id: "02", nodeId: nodeB, newestId: "02" }])); expect(h.facts.runningSessions(rigA)).toHaveLength(2); expect(h.facts.runningSessions(rigB)).toEqual([{ id: "\uE000", nodeId: nodeC, newestId: "𐀀" }]); expect(h.facts.runningSessions(rigId("missing"))).toEqual([]); } finally { h.close(); } });
  it("unions distinct names in SQLite order without other rigs or null bindings", () => { const h = make(); try { expect(h.facts.sessionNames(rigA)).toEqual(["bound", "old", "shared", "\uE000", "𐀀"]); expect(h.facts.sessionNames(rigB)).toEqual(["foreign", "other"]); expect(h.facts.sessionNames(rigId("missing"))).toEqual([]); } finally { h.close(); } });
  it("propagates unavailable and failed-query reads", () => { const h = make(); h.breakQueries(); try { expect(() => h.facts.countStoredRunningSessions(rigA)).toThrow(); expect(() => h.facts.runningSessions(rigA)).toThrow(); expect(() => h.facts.sessionNames(rigA)).toThrow(); } finally { h.close(); } const closed = make(); closed.close(); expect(() => closed.facts.countStoredRunningSessions(rigA)).toThrow(); expect(() => closed.facts.runningSessions(rigA)).toThrow(); expect(() => closed.facts.sessionNames(rigA)).toThrow(); });
});


it("the SQLite facts see a session inserted inside their caller's transaction", () => {
  const h = sqliteHarness();
  const other = sqliteHarness();
  try {
    h.db.transaction(() => {
      h.db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?)").run("04", nodeB, "transactional", "running");
      expect(h.facts.countStoredRunningSessions(rigA)).toBe(3);
      expect(other.facts.countStoredRunningSessions(rigA)).toBe(2);
      expect(h.facts.runningSessions(rigA)).toEqual(expect.arrayContaining([{ id: "04", nodeId: nodeB, newestId: "04" }]));
      expect(h.facts.sessionNames(rigA)).toContain("transactional");
    })();
  } finally { other.close(); h.close(); }
});

it("running-name facts expose no connection identity to the domain", () => {
  const h = sqliteHarness();
  try { expect("sharesConnectionWith" in h.facts).toBe(false); } finally { h.close(); }
});

it("the SQLite facts adapter refuses a different owning connection", () => {
  const h = sqliteHarness();
  const other = sqliteHarness();
  try { expect(() => new SqliteRunningNameFacts(other.db, h.db)).toThrow("running-name facts must share the owning database connection"); }
  finally { other.close(); h.close(); }
});
