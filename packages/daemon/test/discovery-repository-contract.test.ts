// workspaces-pocg.9 U5: the DiscoveryRepository port's contract, over real SQLite. These rows were written against the class as it stood at the base
// (domain/discovery-repository.ts, which held the SQL) and pass on it unchanged and on the SQLite adapter that replaced it: a pure move, nothing observable differs.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { sqliteConnectionOf } from "../src/adapters/sqlite-connection-identity.js";
import type { DiscoveryRepository, UpsertData } from "../src/domain/discovery-repository.js";
import { nodeId as mintNodeId, type NodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";

const scan = (over: Partial<UpsertData> = {}): UpsertData => ({
  tmuxSession: mintSessionName("found-a"), tmuxPane: "%1", runtimeHint: "codex", confidence: "high", cwd: "/work/a", ...over,
});

describe("DiscoveryRepository contract (real SQLite)", () => {
  let db: Database.Database;
  let repo: DiscoveryRepository;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    repo = new SqliteDiscoveryRepository(db);
  });
  afterEach(() => db.close());

  const seedNode = (id: string): NodeId => {
    db.prepare("INSERT OR IGNORE INTO rigs (id, name, created_at, updated_at) VALUES ('rig-1','r1',datetime('now'),datetime('now'))").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES (?, 'rig-1', ?)").run(id, `pod.${id}`);
    return mintNodeId(id);
  };
  const setLastSeen = (id: string, at: string) => db.prepare("UPDATE discovered_sessions SET last_seen_at = ? WHERE id = ?").run(at, id);

  it("a first scan inserts an active record with the scanned fields and null for the ones not given", () => {
    const rec = repo.upsertDiscoveredSession(scan({ pid: 42, activeCommand: "codex", tmuxWindow: "w1", evidenceJson: "{\"e\":1}", configJson: "{\"c\":2}" }));
    expect(rec).toMatchObject({
      tmuxSession: "found-a", tmuxPane: "%1", tmuxWindow: "w1", pid: 42, cwd: "/work/a", activeCommand: "codex", runtimeHint: "codex", confidence: "high",
      evidenceJson: "{\"e\":1}", configJson: "{\"c\":2}", status: "active", claimedNodeId: null,
    });
    const bare = repo.upsertDiscoveredSession({ tmuxSession: mintSessionName("found-b"), tmuxPane: "%2", runtimeHint: "unknown", confidence: "low" });
    expect(bare).toMatchObject({ tmuxWindow: null, pid: null, cwd: null, activeCommand: null, evidenceJson: null, configJson: null });
  });

  it("a rescan of the same tmux identity keeps the id and first-seen time and refreshes the mutable fields (including clearing the ones not given)", () => {
    const first = repo.upsertDiscoveredSession(scan({ pid: 1, activeCommand: "old" }));
    db.prepare("UPDATE discovered_sessions SET first_seen_at = '2020-01-01 00:00:00' WHERE id = ?").run(first.id);
    const again = repo.upsertDiscoveredSession(scan({ cwd: "/work/b", runtimeHint: "pi", confidence: "low" }));
    expect(again.id).toBe(first.id);
    // workspaces-pocg.15: the stored text, kept as written, with its reading.
    expect(again.firstSeenAt).toEqual({ at: "2020-01-01T00:00:00.000Z", text: "2020-01-01 00:00:00" });
    expect(again).toMatchObject({ cwd: "/work/b", runtimeHint: "pi", confidence: "low", pid: null, activeCommand: null });
    expect(repo.listDiscovered()).toHaveLength(1);
  });

  it("the same tmux session in another pane is another record", () => {
    const a = repo.upsertDiscoveredSession(scan({ tmuxPane: "%1" }));
    const b = repo.upsertDiscoveredSession(scan({ tmuxPane: "%2" }));
    expect(a.id).not.toBe(b.id);
  });

  it("a rescan of a CLAIMED record that still has its node keeps it claimed", () => {
    const node = seedNode("n1");
    const rec = repo.upsertDiscoveredSession(scan());
    repo.markClaimed(rec.id, node);
    expect(repo.upsertDiscoveredSession(scan({ cwd: "/work/c" }))).toMatchObject({ status: "claimed", claimedNodeId: node, cwd: "/work/c" });
  });

  it("OF-154: a claim whose node was deleted holds nothing, so a rescan makes the record active again", () => {
    const node = seedNode("n1");
    const rec = repo.upsertDiscoveredSession(scan());
    repo.markClaimed(rec.id, node);
    db.prepare("DELETE FROM nodes WHERE id = ?").run(node);
    expect(repo.getDiscoveredSession(rec.id)).toMatchObject({ status: "claimed", claimedNodeId: null });
    expect(repo.upsertDiscoveredSession(scan())).toMatchObject({ id: rec.id, status: "active", claimedNodeId: null });
  });

  it("markVanished vanishes only ACTIVE records among the ids; an empty list does nothing", () => {
    const node = seedNode("n1");
    const a = repo.upsertDiscoveredSession(scan({ tmuxPane: "%1" }));
    const b = repo.upsertDiscoveredSession(scan({ tmuxPane: "%2" }));
    const c = repo.upsertDiscoveredSession(scan({ tmuxPane: "%3" }));
    repo.markClaimed(b.id, node);
    repo.markVanished([]);
    expect(repo.getActiveIds().sort()).toEqual([a.id, c.id].sort());
    repo.markVanished([a.id, b.id]);
    expect(repo.getDiscoveredSession(a.id)?.status).toBe("vanished");
    expect(repo.getDiscoveredSession(b.id)?.status).toBe("claimed");
    expect(repo.getDiscoveredSession(c.id)?.status).toBe("active");
  });

  it("markClaimed records the node; releaseClaimByNodeId returns EVERY record that node claimed to active and clears the node", () => {
    const n1 = seedNode("n1");
    const n2 = seedNode("n2");
    const a = repo.upsertDiscoveredSession(scan({ tmuxPane: "%1" }));
    const b = repo.upsertDiscoveredSession(scan({ tmuxPane: "%2" }));
    const c = repo.upsertDiscoveredSession(scan({ tmuxPane: "%3" }));
    repo.markClaimed(a.id, n1);
    repo.markClaimed(b.id, n1);
    repo.markClaimed(c.id, n2);
    repo.releaseClaimByNodeId(n1);
    expect(repo.getDiscoveredSession(a.id)).toMatchObject({ status: "active", claimedNodeId: null });
    expect(repo.getDiscoveredSession(b.id)).toMatchObject({ status: "active", claimedNodeId: null });
    expect(repo.getDiscoveredSession(c.id)).toMatchObject({ status: "claimed", claimedNodeId: n2 });
  });

  it("releaseClaimByNodeAndSession releases only that tmux session of the node (OF-144)", () => {
    const n1 = seedNode("n1");
    const a = repo.upsertDiscoveredSession(scan({ tmuxSession: mintSessionName("older"), tmuxPane: "%1" }));
    const b = repo.upsertDiscoveredSession(scan({ tmuxSession: mintSessionName("current"), tmuxPane: "%2" }));
    repo.markClaimed(a.id, n1);
    repo.markClaimed(b.id, n1);
    repo.releaseClaimByNodeAndSession(n1, "older");
    expect(repo.getDiscoveredSession(a.id)).toMatchObject({ status: "active", claimedNodeId: null });
    expect(repo.getDiscoveredSession(b.id)).toMatchObject({ status: "claimed", claimedNodeId: n1 });
  });

  it("listDiscovered is newest-seen first, and a status filter narrows it", () => {
    const node = seedNode("n1");
    const a = repo.upsertDiscoveredSession(scan({ tmuxPane: "%1" }));
    const b = repo.upsertDiscoveredSession(scan({ tmuxPane: "%2" }));
    const c = repo.upsertDiscoveredSession(scan({ tmuxPane: "%3" }));
    setLastSeen(a.id, "2024-01-01 00:00:01");
    setLastSeen(b.id, "2024-01-01 00:00:03");
    setLastSeen(c.id, "2024-01-01 00:00:02");
    expect(repo.listDiscovered().map((r) => r.id)).toEqual([b.id, c.id, a.id]);
    repo.markClaimed(c.id, node);
    repo.markVanished([a.id]);
    expect(repo.listDiscovered("active").map((r) => r.id)).toEqual([b.id]);
    expect(repo.listDiscovered("claimed").map((r) => r.id)).toEqual([c.id]);
    expect(repo.listDiscovered("vanished").map((r) => r.id)).toEqual([a.id]);
  });

  it("getByTmuxIdentity finds an active or claimed record and never a vanished one; an unknown identity is null", () => {
    const a = repo.upsertDiscoveredSession(scan());
    expect(repo.getByTmuxIdentity("found-a", "%1")?.id).toBe(a.id);
    repo.markVanished([a.id]);
    expect(repo.getByTmuxIdentity("found-a", "%1")).toBeNull();
    expect(repo.getByTmuxIdentity("nope", "%9")).toBeNull();
    expect(repo.getDiscoveredSession("missing-id")).toBeNull();
  });

  it("sqliteConnectionOf(repo).sharesConnectionWith is true for the handle the repository writes through and false for any other", () => {
    expect(sqliteConnectionOf(repo).sharesConnectionWith(db)).toBe(true);
    const other = createDb();
    try {
      expect(sqliteConnectionOf(repo).sharesConnectionWith(other)).toBe(false);
    } finally {
      other.close();
    }
    expect(sqliteConnectionOf(repo).sharesConnectionWith(undefined)).toBe(false);
    expect(sqliteConnectionOf(repo).sharesConnectionWith({})).toBe(false);
  });
});
