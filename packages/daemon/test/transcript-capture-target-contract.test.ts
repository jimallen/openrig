import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { sessionName } from "../src/domain/session-name.js";
import type { SessionRecords } from "../src/domain/session-records.js";

type Targets = Pick<SessionRecords, "runningTranscriptCaptures">;
interface Fixture {
  rigs: { id: string; name: string }[];
  nodes: { id: string; rig: string }[];
  sessions: { id: string; node: string; name: string; status: string }[];
  bindings: { node: string; kind: string | null; name: string | null }[];
}

// SQLite's BINARY collation compares UTF-8 bytes, not locale or UTF-16 code units.
const binaryTextOrder = (a: string, b: string): number => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));

function fake(f: Fixture): Targets {
  return { runningTranscriptCaptures: () => f.sessions.flatMap((session) => {
    if (session.status !== "running") return [];
    const latest = f.sessions.filter((candidate) => candidate.node === session.node)
      .sort((a, b) => binaryTextOrder(b.id, a.id))[0];
    if (latest?.id !== session.id) return [];
    const node = f.nodes.find((candidate) => candidate.id === session.node);
    const rig = f.rigs.find((candidate) => candidate.id === node?.rig);
    if (!rig) return [];
    return f.bindings.filter((binding) => binding.node === session.node && (binding.kind === null || binding.kind === "tmux" || binding.kind === "hc") && binding.name === session.name)
      .map(() => ({ rigName: rig.name, sessionName: sessionName(session.name) }));
  }) };
}

function sqlite(f: Fixture): { targets: Targets; close: () => void } {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE rigs(id TEXT PRIMARY KEY, name TEXT); CREATE TABLE nodes(id TEXT PRIMARY KEY, rig_id TEXT); CREATE TABLE sessions(id TEXT PRIMARY KEY, node_id TEXT, session_name TEXT, status TEXT); CREATE TABLE bindings(node_id TEXT, attachment_type TEXT, tmux_session TEXT)");
  const addRig = db.prepare("INSERT INTO rigs VALUES (?, ?)");
  for (const rig of f.rigs) addRig.run(rig.id, rig.name);
  const addNode = db.prepare("INSERT INTO nodes VALUES (?, ?)");
  for (const node of f.nodes) addNode.run(node.id, node.rig);
  const addSession = db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?)");
  for (const session of f.sessions) addSession.run(session.id, session.node, session.name, session.status);
  const addBinding = db.prepare("INSERT INTO bindings VALUES (?, ?, ?)");
  for (const binding of f.bindings) addBinding.run(binding.node, binding.kind, binding.name);
  return { targets: new SqliteSessionRecords(db), close: () => db.close() };
}

const fixture: Fixture = {
  rigs: [{ id: "r1", name: "team" }, { id: "r2", name: "other" }],
  nodes: ["n1", "n2", "n3", "n4", "n5", "n6", "n7", "n8", "n9"].map((id) => ({ id, rig: id === "n7" ? "r2" : "r1" })),
  sessions: [
    { id: "s01", node: "n1", name: "tmux@team", status: "running" },
    { id: "s02", node: "n2", name: "null@team", status: "running" },
    { id: "s03", node: "n3", name: "hc@team", status: "running" },
    { id: "s04", node: "n4", name: "external@team", status: "running" },
    { id: "s05", node: "n5", name: "old@team", status: "running" },
    { id: "s06", node: "n5", name: "new@team", status: "exited" },
    { id: "s07", node: "n6", name: "mismatch@team", status: "running" },
    { id: "s08", node: "n7", name: "old@other", status: "exited" },
    { id: "s09", node: "n7", name: "new@other", status: "running" },
    { id: "s10", node: "n8", name: "unknown@team", status: "running" },
    { id: "s11", node: "n9", name: "exited@team", status: "exited" },
  ],
  bindings: [
    { node: "n1", kind: "tmux", name: "tmux@team" }, { node: "n2", kind: null, name: "null@team" },
    { node: "n3", kind: "hc", name: "hc@team" }, { node: "n4", kind: "external_cli", name: "external@team" },
    { node: "n5", kind: "tmux", name: "old@team" }, { node: "n6", kind: "tmux", name: "someone@team" },
    { node: "n7", kind: "tmux", name: "new@other" }, { node: "n8", kind: "unknown", name: "unknown@team" },
    { node: "n9", kind: "tmux", name: "exited@team" },
  ],
};

describe.each(["fake", "sqlite"] as const)("transcript restart targets: %s", (kind) => {
  it("returns only the newest running sessions bound to tmux or hc", () => {
    const store = kind === "fake" ? { targets: fake(fixture), close: () => { return; } } : sqlite(fixture);
    try {
      const rows = store.targets.runningTranscriptCaptures().sort((a, b) => a.sessionName.localeCompare(b.sessionName));
      expect(rows).toEqual([{ rigName: "team", sessionName: "hc@team" }, { rigName: "other", sessionName: "new@other" }, { rigName: "team", sessionName: "null@team" }, { rigName: "team", sessionName: "tmux@team" }]);
    } finally { store.close(); }
  });
  it.each([["A", "a"], ["\uE000", "\u{10000}"]])("uses SQLite binary order for IDs %s and %s", (olderId, newerId) => {
    const tied: Fixture = {
      rigs: [{ id: "r", name: "team" }], nodes: [{ id: "n", rig: "r" }],
      sessions: [{ id: olderId, node: "n", name: "older@team", status: "exited" }, { id: newerId, node: "n", name: "current@team", status: "running" }],
      bindings: [{ node: "n", kind: "tmux", name: "current@team" }],
    };
    const store = kind === "fake" ? { targets: fake(tied), close: () => { return; } } : sqlite(tied);
    try { expect(store.targets.runningTranscriptCaptures()).toEqual([{ rigName: "team", sessionName: "current@team" }]); }
    finally { store.close(); }
  });
  it("returns an empty list for an empty inventory", () => {
    const empty: Fixture = { rigs: [], nodes: [], sessions: [], bindings: [] };
    const store = kind === "fake" ? { targets: fake(empty), close: () => { return; } } : sqlite(empty);
    try { expect(store.targets.runningTranscriptCaptures()).toEqual([]); }
    finally { store.close(); }
  });
});
