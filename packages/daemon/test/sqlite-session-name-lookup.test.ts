import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { renderSessionNameAmbiguity, selectLiveSessionMatches, selectNewestSessionMatch, selectSessionBinding, sessionNameRigIds, type SessionNameCandidate } from "../src/domain/session-name-lookup.js";
import { findBindingNodeLiveFirst, findLatestSessionNameMatch, isNodeInArchivedRig, isSessionNameRunning, resolveRunningSeat } from "./helpers/legacy-latest-session-name-match.js";
import { describeAmbiguousSessionName, findSessionNameMatches, type SessionNameMatch } from "./helpers/legacy-session-name-matches.js";
import { nodeId } from "../src/domain/node-id.js";
import { rigId } from "../src/domain/rig-id.js";
import { must } from "./helpers/must.js";

const opened: Database.Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.close(); });
const asDomain = (row: SessionNameMatch): SessionNameCandidate => ({ id: row.id, nodeId: row.node_id, sessionName: row.session_name, rigId: row.rig_id === "" ? "" : rigId(row.rig_id) });

function full(archivedColumn = true) {
  const db = new Database(":memory:"); opened.push(db);
  db.exec(`CREATE TABLE rigs(id TEXT PRIMARY KEY, name TEXT${archivedColumn ? ", archived_at TEXT" : ""});
    CREATE TABLE nodes(id TEXT PRIMARY KEY, rig_id TEXT, logical_id TEXT);
    CREATE TABLE sessions(id TEXT PRIMARY KEY, node_id TEXT, session_name TEXT, status TEXT, created_at TEXT, origin TEXT DEFAULT 'launched');
    CREATE TABLE bindings(id INTEGER PRIMARY KEY, node_id TEXT, tmux_session TEXT);`);
  const rig = db.prepare(`INSERT INTO rigs(id,name${archivedColumn ? ",archived_at" : ""}) VALUES (?,?${archivedColumn ? ",?" : ""})`);
  for (const [id, at] of [["r1", null], ["r2", null], ["r3", "2026-01-01"]] as const) {
    if (archivedColumn) rig.run(id, "same", at); else rig.run(id, "same");
  }
  db.exec(`INSERT INTO nodes VALUES ('n1','r1','dev.impl'), ('n2','r2','dev.impl'), ('n3','r3','dev.impl');
    INSERT INTO sessions(id,node_id,session_name,status,created_at) VALUES ('a','n1','dev@same','running','2026-01-01'), ('b','n2','dev@same','exited','2026-01-01'),
      ('z','n3','dev@same','running','2026-01-01'), ('old','n3','old@same','running','2025-01-01');
    UPDATE sessions SET origin = 'claimed' WHERE id IN ('b','z');
    INSERT INTO bindings VALUES (1,'n1','dev@same'), (2,'n2','dev@same'), (3,'n3','dev@same');`);
  return db;
}

function partial() {
  const db = new Database(":memory:"); opened.push(db);
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,node_id TEXT,session_name TEXT,status TEXT);
    CREATE TABLE bindings(id INTEGER PRIMARY KEY,node_id TEXT,tmux_session TEXT);
    INSERT INTO sessions VALUES ('a','n1','partial','running'), ('z','n2','partial','exited');
    INSERT INTO bindings VALUES (1,'n1','partial'), (2,'n2','partial');`);
  return db;
}

describe("session-name lookup port parity", () => {
  it("selects live rigs first, preserves SQLite id order, and falls back to archived or missing", () => {
    const db = full(), lookup = new SqliteSessionNameLookup(db);
    for (const name of ["dev@same", "old@same", "missing"]) {
      const legacy = findSessionNameMatches(db, name);
      expect(lookup.matches(name)).toEqual(legacy.map(asDomain));
      const latest = findLatestSessionNameMatch(db, name);
      expect(lookup.latest(name)).toEqual(latest ? asDomain(latest) : null);
    }
    expect(lookup.matches("dev@same").map((row) => row.id)).toEqual(["b", "a"]);
    expect(lookup.matches("old@same").map((row) => row.id)).toEqual(["old"]);
  });

  it("uses the historical ordering when the archive column is absent", () => {
    const db = full(false), lookup = new SqliteSessionNameLookup(db);
    expect(lookup.matches("dev@same")).toEqual(findSessionNameMatches(db, "dev@same").map(asDomain));
    expect(lookup.latest("dev@same")?.id).toBe("z");
  });

  it("retains partial-schema fallback and the old errors for missing topology", () => {
    const db = partial(), lookup = new SqliteSessionNameLookup(db);
    expect(lookup.latest("partial")).toEqual(asDomain(must(findLatestSessionNameMatch(db, "partial"))));
    expect(lookup.latest("missing")).toBeNull();
    expect(lookup.bindingNode("partial")).toBe(findBindingNodeLiveFirst(db, "partial"));
    expect(lookup.running("partial")).toBe(isSessionNameRunning(db, "partial"));
    expect(lookup.isNodeArchived(nodeId("n1"))).toBe(false);
    expect(() => findSessionNameMatches(db, "partial")).toThrow();
    expect(() => lookup.matches("partial")).toThrow();
    expect(() => lookup.composedSeats("rig", "seat")).toThrow();
    expect(() => describeAmbiguousSessionName(db, "partial", [must(findLatestSessionNameMatch(db, "partial"))])).toThrow();
    expect(() => lookup.rigFacts([must(lookup.latest("partial"))])).toThrow();
  });

  it.each(["rigs", "nodes"] as const)("falls back when only the %s topology table exists", (table) => {
    const db = partial();
    if (table === "rigs") db.exec("CREATE TABLE rigs(id TEXT PRIMARY KEY, name TEXT, archived_at TEXT)");
    else db.exec("CREATE TABLE nodes(id TEXT PRIMARY KEY, rig_id TEXT, logical_id TEXT)");
    const lookup = new SqliteSessionNameLookup(db), legacy = findLatestSessionNameMatch(db, "partial");
    expect(lookup.latest("partial")).toEqual(legacy ? asDomain(legacy) : null);
    expect(lookup.latest("partial")?.id).toBe("z");
    expect(lookup.bindingNode("partial")).toBe(findBindingNodeLiveFirst(db, "partial"));
    expect(lookup.running("partial")).toBe(isSessionNameRunning(db, "partial"));
  });

  it("preserves binding, running, composed-seat and archived-node answers", () => {
    const db = full(), lookup = new SqliteSessionNameLookup(db);
    expect(lookup.bindingNode("dev@same")).toBe(findBindingNodeLiveFirst(db, "dev@same"));
    expect(lookup.bindingNode("dev@same")).toBe("n2");
    for (const name of ["dev@same", "old@same", "missing"]) {
      expect(lookup.running(name)).toBe(isSessionNameRunning(db, name));
      expect(lookup.runningSeat(name)).toBe(resolveRunningSeat(db, name));
    }
    expect(lookup.composedSeats("same", "dev-impl")).toEqual([]);
    expect(lookup.composedSeats("same", "dev")).toEqual([
      { nodeId: nodeId("n1"), archived: false }, { nodeId: nodeId("n2"), archived: false },
    ]);
    for (const id of ["n1", "n3", "missing"]) expect(lookup.isNodeArchived(nodeId(id))).toBe(isNodeInArchivedRig(db, nodeId(id)));
    db.prepare("UPDATE rigs SET archived_at = '2026-02-01' WHERE id IN ('r1','r2')").run();
    expect(lookup.bindingNode("dev@same")).toBe(findBindingNodeLiveFirst(db, "dev@same"));
    expect(lookup.bindingNode("dev@same")).toBe("n3");
  });

  it("keeps ambiguity text exactly, including missing and archived rigs", () => {
    const db = full(), lookup = new SqliteSessionNameLookup(db);
    for (const name of ["dev@same", "old@same", "missing"]) {
      const legacy = findSessionNameMatches(db, name), matches = lookup.matches(name);
      expect(renderSessionNameAmbiguity(name, matches, lookup.rigFacts(matches))).toBe(describeAmbiguousSessionName(db, name, legacy));
    }
    const unknownRig = findSessionNameMatches(db, "dev@same").map((row) => ({ ...row, rig_id: "missing-rig" }));
    const unknownMatches = unknownRig.map(asDomain);
    const unknownMessage = renderSessionNameAmbiguity("dev@same", unknownMatches, lookup.rigFacts(unknownMatches));
    expect(unknownMessage).toContain("Multiple seats in the same rig");
    expect(unknownMessage).toContain("n1");
    expect(unknownMessage).toContain("n2");
    db.prepare("UPDATE rigs SET archived_at = '2026-01-01' WHERE id IN ('r1','r2')").run();
    const legacy = findSessionNameMatches(db, "dev@same"), matches = lookup.matches("dev@same");
    expect(renderSessionNameAmbiguity("dev@same", matches, lookup.rigFacts(matches))).toBe(describeAmbiguousSessionName(db, "dev@same", legacy));
  });

  it("the pure live-first rule preserves order and requests fallback when empty", () => {
    const db = full(), lookup = new SqliteSessionNameLookup(db);
    const live = lookup.matches("dev@same");
    expect(selectLiveSessionMatches(live)).toEqual(live);
    expect(selectLiveSessionMatches([])).toBeNull();
    expect(selectNewestSessionMatch(live)?.id).toBe("b");
    expect(selectNewestSessionMatch([])).toBeNull();
    expect(sessionNameRigIds([...live, must(live[0])])).toEqual([rigId("r2"), rigId("r1")]);
    expect(selectSessionBinding([{ nodeId: nodeId("old"), archived: true }, { nodeId: nodeId("live"), archived: false }])).toBe("live");
    expect(selectSessionBinding([{ nodeId: nodeId("new-old"), archived: true }, { nodeId: nodeId("old-old"), archived: true }])).toBe("new-old");
    expect(selectSessionBinding([])).toBeNull();
  });

  it("reads on the supplied connection inside the caller transaction, including rollback", () => {
    const db = full(), lookup = new SqliteSessionNameLookup(db);
    expect(lookup.running("dev@same")).toBe(false);
    expect(lookup.bindingNode("dev@same")).toBe("n2");
    expect(() => db.transaction(() => {
      db.prepare("UPDATE sessions SET status = 'running' WHERE id = 'b'").run();
      expect(lookup.running("dev@same")).toBe(true);
      db.prepare("UPDATE bindings SET node_id = 'n1' WHERE id = 2").run();
      expect(lookup.bindingNode("dev@same")).toBe("n1");
      db.prepare("UPDATE rigs SET archived_at = '2026-02-01' WHERE id IN ('r1','r2')").run();
      expect(lookup.latest("dev@same")?.id).toBe("z");
      throw new Error("rollback control");
    })()).toThrow("rollback control");
    expect(lookup.running("dev@same")).toBe(false);
    expect(lookup.bindingNode("dev@same")).toBe("n2");
    expect(lookup.latest("dev@same")?.id).toBe("b");
    const other = full(); other.prepare("UPDATE sessions SET status = 'running' WHERE id = 'b'").run();
    expect(new SqliteSessionNameLookup(other).running("dev@same")).toBe(true);
    expect(lookup.running("dev@same")).toBe(false);
  });
});
