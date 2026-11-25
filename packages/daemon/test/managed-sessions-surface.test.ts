// workspaces-egy6.15: `@openrig/daemon/managed-sessions` is a narrow *-surface entry, and the rule behind it (which sessions a database manages)
// is the daemon's. Pins the package export, the names, the imports, and the rule itself on the minimal pre-121 schema `rig destroy` reads.
import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as surface from "../src/managed-sessions-surface.js";
import { listManagedSessionNames } from "../src/adapters/sqlite-managed-sessions.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, unknown> };

describe("@openrig/daemon/managed-sessions surface", () => {
  it("the package export points at the surface file", () => {
    expect(pkg.exports["./managed-sessions"]).toEqual({ types: "./dist/managed-sessions-surface.d.ts", import: "./dist/managed-sessions-surface.js" });
  });

  it("carries exactly the read, the adapter's own function", () => {
    expect(Object.keys(surface).sort()).toEqual(["listManagedSessionNames"]);
    expect(surface.listManagedSessionNames).toBe(listManagedSessionNames);
  });

  it("imports only the adapter", () => {
    const imports = [...readFileSync(new URL("../src/managed-sessions-surface.ts", import.meta.url), "utf8").matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(imports).toEqual(["./adapters/sqlite-managed-sessions.js", "./adapters/sqlite-managed-sessions.js"]);
  });
});

describe("listManagedSessionNames: the rule over nodes, bindings and sessions", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(":memory:");
    // Only columns that exist before migration 121 (attachment_type is the column default 'tmux' there), as `rig destroy` reads an unmigrated database.
    db.exec(`
      CREATE TABLE nodes (id TEXT PRIMARY KEY);
      CREATE TABLE bindings (id TEXT PRIMARY KEY, node_id TEXT NOT NULL, tmux_session TEXT, attachment_type TEXT NOT NULL DEFAULT 'tmux', external_session_name TEXT);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, node_id TEXT NOT NULL, session_name TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    `);
  });
  afterEach(() => { db.close(); });
  const node = (id: string) => db.prepare("INSERT INTO nodes (id) VALUES (?)").run(id);
  const binding = (id: string, nodeId: string, tmux: string | null, type: string) =>
    db.prepare("INSERT INTO bindings (id, node_id, tmux_session, attachment_type) VALUES (?, ?, ?, ?)").run(id, nodeId, tmux, type);
  const session = (id: string, nodeId: string, name: string, createdAt: string) =>
    db.prepare("INSERT INTO sessions (id, node_id, session_name, created_at) VALUES (?, ?, ?, ?)").run(id, nodeId, name, createdAt);

  it("a tmux binding names its session; duplicates collapse and the result is sorted", () => {
    node("n1"); node("n2"); node("n3");
    binding("b1", "n1", "zeta@demo", "tmux"); binding("b2", "n2", "alpha@demo", "tmux"); binding("b3", "n3", "alpha@demo", "tmux");
    expect(listManagedSessionNames(db, "tmux")).toEqual(["alpha@demo", "zeta@demo"]);
  });

  it("a node with no binding row reads as tmux and takes its LATEST session by created_at", () => {
    node("n1");
    session("s1", "n1", "old-name@demo", "2026-04-10T08:00:00Z");
    session("s2", "n1", "current-name@demo", "2026-04-10T08:05:00Z");
    expect(listManagedSessionNames(db, "tmux")).toEqual(["current-name@demo"]);
  });

  it("a bindingless node is also an hc candidate, and an hc binding is not a tmux one", () => {
    node("bare"); node("hc-node"); node("tmux-node");
    session("s1", "bare", "bare-seat@demo", "2026-04-10T08:00:00Z");
    binding("b1", "hc-node", "hc-seat@demo", "hc"); binding("b2", "tmux-node", "tmux-seat@demo", "tmux");
    expect(listManagedSessionNames(db, "hc")).toEqual(["bare-seat@demo", "hc-seat@demo"]);
    expect(listManagedSessionNames(db, "tmux")).toEqual(["bare-seat@demo", "tmux-seat@demo"]);
  });

  it("an external binding is neither, and a blank name is dropped", () => {
    node("n1"); node("n2");
    binding("b1", "n1", "ext@demo", "external_cli");
    binding("b2", "n2", "   ", "tmux");
    expect(listManagedSessionNames(db, "tmux")).toEqual([]);
    expect(listManagedSessionNames(db, "hc")).toEqual([]);
  });
});
