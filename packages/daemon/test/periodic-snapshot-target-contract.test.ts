import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { rigId } from "../src/domain/rig-id.js";
import type { SessionRecords } from "../src/domain/session-records.js";
import { must } from "./helpers/must.js";

type Targets = Pick<SessionRecords, "rigsWithLatestRunningSessions">;
interface Fixture {
  rigs: { id: string; archived: boolean }[];
  nodes: { id: string; rig: string }[];
  sessions: { id: string; node: string; status: string; created: string }[];
}

// SQLite's BINARY collation compares UTF-8 bytes, not locale or UTF-16 code units.
const binaryTextOrder = (a: string, b: string): number => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));

function fake(f: Fixture): Targets {
  return { rigsWithLatestRunningSessions: () => f.rigs.filter((rig) => !rig.archived && f.nodes.some((node) => {
    if (node.rig !== rig.id) return false;
    const latest = f.sessions.filter((session) => session.node === node.id)
      .sort((a, b) => binaryTextOrder(b.created, a.created) || binaryTextOrder(b.id, a.id))[0];
    return latest?.status === "running";
  })).map((rig) => rigId(rig.id)) };
}

function sqlite(f: Fixture): { targets: Targets; close: () => void } {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE rigs(id TEXT PRIMARY KEY, archived_at TEXT); CREATE TABLE nodes(id TEXT PRIMARY KEY, rig_id TEXT); CREATE TABLE sessions(id TEXT PRIMARY KEY, node_id TEXT, status TEXT, created_at TEXT)");
  const addRig = db.prepare("INSERT INTO rigs VALUES (?, ?)");
  for (const rig of f.rigs) addRig.run(rig.id, rig.archived ? "2026-01-01" : null);
  const addNode = db.prepare("INSERT INTO nodes VALUES (?, ?)");
  for (const node of f.nodes) addNode.run(node.id, node.rig);
  const addSession = db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?)");
  for (const session of f.sessions) addSession.run(session.id, session.node, session.status, session.created);
  return { targets: new SqliteSessionRecords(db), close: () => db.close() };
}

const fixture: Fixture = {
  rigs: ["a", "b", "c", "d", "e", "empty"].map((id) => ({ id, archived: id === "c" })),
  nodes: ["a1", "a2", "b1", "c1", "d1", "e1"].map((id) => ({ id, rig: must(id[0]) })),
  sessions: [
    { id: "a01", node: "a1", status: "running", created: "2026-01-01" },
    { id: "a02", node: "a2", status: "running", created: "2026-01-01" },
    { id: "b01", node: "b1", status: "running", created: "2026-01-01" },
    { id: "b02", node: "b1", status: "exited", created: "2026-01-02" },
    { id: "c01", node: "c1", status: "running", created: "2026-01-01" },
    { id: "d01", node: "d1", status: "exited", created: "2026-01-01" },
    { id: "d02", node: "d1", status: "running", created: "2026-01-01" },
    { id: "e01", node: "e1", status: "running", created: "2026-01-01" },
    { id: "e02", node: "e1", status: "exited", created: "2026-01-01" },
  ],
};

describe.each(["fake", "sqlite"] as const)("latest-running rig contract: %s", (kind) => {
  it("returns each unarchived rig once based on each node's newest session", () => {
    const store = kind === "fake" ? { targets: fake(fixture), close: () => { return; } } : sqlite(fixture);
    try { expect(store.targets.rigsWithLatestRunningSessions().sort()).toEqual(["a", "d"]); }
    finally { store.close(); }
  });
  it.each([["A", "a"], ["\uE000", "\u{10000}"]])("uses SQLite binary order for tied IDs %s and %s", (olderId, newerId) => {
    const tied: Fixture = {
      rigs: [{ id: "r", archived: false }], nodes: [{ id: "n", rig: "r" }],
      sessions: [{ id: olderId, node: "n", status: "exited", created: "2026-01-01" }, { id: newerId, node: "n", status: "running", created: "2026-01-01" }],
    };
    const store = kind === "fake" ? { targets: fake(tied), close: () => { return; } } : sqlite(tied);
    try { expect(store.targets.rigsWithLatestRunningSessions()).toEqual(["r"]); }
    finally { store.close(); }
  });
  it("returns no rigs for an empty inventory", () => {
    const empty: Fixture = { rigs: [], nodes: [], sessions: [] };
    const store = kind === "fake" ? { targets: fake(empty), close: () => { return; } } : sqlite(empty);
    try { expect(store.targets.rigsWithLatestRunningSessions()).toEqual([]); }
    finally { store.close(); }
  });
});
