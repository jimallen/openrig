// workspaces-pocg.9.5 R3b-1: the saved startup contexts port (adapter over a real store), deriveRole over a fake port,
// and the census that production wires both new ports and no route reads the raw "db" key for them.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { SqliteSavedStartupContexts } from "../src/adapters/sqlite-saved-startup-contexts.js";
import { deriveRole as runDeriveRole } from "../src/domain/current-work.js";
import { nodeCurrentWorkFiles } from "../src/adapters/node-current-work-files.js";

const deriveRole = (
  contexts: Parameters<typeof runDeriveRole>[0],
  nodeId: Parameters<typeof runDeriveRole>[1],
) => runDeriveRole(contexts, nodeId, nodeCurrentWorkFiles);
import type { SavedStartupContexts } from "../src/domain/saved-startup-contexts.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { parseInstant, sqliteUtcOf } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

const NODE = mintNodeId("node-1");

describe("SqliteSavedStartupContexts", () => {
  let db: Database.Database;
  beforeEach(() => {
    db = createFullTestDb();
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'r')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('node-1', 'rig-1', 'a.b', 'codex')").run();
  });
  afterEach(() => { db.close(); });
  const put = (json: string, at = "2026-01-02 03:04:05") =>
    db.prepare("INSERT OR REPLACE INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime, created_at) VALUES ('node-1', '[]', ?, '[]', 'codex', ?)").run(json, at);

  it("answers null when the node has no saved context", () => {
    expect(new SqliteSavedStartupContexts(db).resolvedFilesOf(NODE)).toBeNull();
  });
  it("answers the decoded entries and the write time as stored", () => {
    put('[{"path":"a.md"}]');
    expect(new SqliteSavedStartupContexts(db).resolvedFilesOf(NODE)).toEqual({
      entries: [{ path: "a.md" }], recordedAt: "2026-01-02T03:04:05.000Z", recordedAtText: "2026-01-02 03:04:05",
    });
  });
  it("a production-default row (created_at from the column DEFAULT datetime('now')) is an Instant that writes back to its own stored text", () => {
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES ('node-1', '[]', '[]', '[]', 'codex')").run();
    const saved = new SqliteSavedStartupContexts(db).resolvedFilesOf(NODE);
    expect(saved?.recordedAt).not.toBeNull();
    expect(saved?.recordedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.000Z$/);
    expect(sqliteUtcOf(must(must(saved).recordedAt))).toBe(must(saved).recordedAtText);
    expect(parseInstant(must(must(saved).recordedAt))).toBe(must(saved).recordedAt); // canonical: parseInstant takes it back unchanged
  });
  it("a malformed created_at is not an Instant: recordedAt is null and the stored text is kept as written", () => {
    put("[]", "yesterday-ish");
    expect(new SqliteSavedStartupContexts(db).resolvedFilesOf(NODE)).toEqual({ entries: [], recordedAt: null, recordedAtText: "yesterday-ish" });
    put("[]", "2026-13-40 25:61:61"); // right shape, impossible date
    expect(new SqliteSavedStartupContexts(db).resolvedFilesOf(NODE)).toMatchObject({ recordedAt: null, recordedAtText: "2026-13-40 25:61:61" });
  });
  it("throws when the record does not decode, and when the table is gone", () => {
    put("{not json");
    expect(() => new SqliteSavedStartupContexts(db).resolvedFilesOf(NODE)).toThrow();
    db.exec("DROP TABLE node_startup_context");
    expect(() => new SqliteSavedStartupContexts(db).resolvedFilesOf(NODE)).toThrow();
  });
});

describe("deriveRole over the port", () => {
  const fake = (r: ReturnType<SavedStartupContexts["resolvedFilesOf"]> | Error): SavedStartupContexts => ({
    resolvedFilesOf: () => { if (r instanceof Error) throw r; return r; },
  });
  it("no port or no node is unknown: calling node unavailable", () => {
    expect(deriveRole(undefined, NODE)).toEqual({ state: "unknown", reason: "calling node unavailable", files: [] });
    expect(deriveRole(fake(null), null)).toEqual({ state: "unknown", reason: "calling node unavailable", files: [] });
  });
  it("no saved context is no-record, never unknown", () => {
    expect(deriveRole(fake(null), NODE)).toEqual({ state: "no-record", files: [] });
  });
  it("an unreadable record is unknown, never no-record", () => {
    const r = deriveRole(fake(new Error("boom")), NODE);
    expect(r.state).toBe("unknown");
    expect(r.state).not.toBe("no-record");
  });
  it("a non-array record is malformed", () => {
    expect(deriveRole(fake({ entries: { x: 1 }, recordedAt: null, recordedAtText: "t" }), NODE)).toMatchObject({ state: "unknown", reason: "malformed startup record" });
  });
  it("entries with no role marker are not-declared and carry the write time", () => {
    expect(deriveRole(fake({ entries: [], recordedAt: parseInstant("2026-01-02T03:04:05.000Z"), recordedAtText: "2026-01-02 03:04:05" }), NODE))
      .toMatchObject({ state: "not-declared", recordedAt: "2026-01-02 03:04:05" });
  });
  it("the wire value is the SQLite form written back from the Instant, and a malformed row prints its raw text, as at base", () => {
    expect(deriveRole(fake({ entries: [], recordedAt: parseInstant("2026-11-24T04:05:06.000Z"), recordedAtText: "ignored while an Instant exists" }), NODE).recordedAt)
      .toBe("2026-11-24 04:05:06");
    expect(deriveRole(fake({ entries: [], recordedAt: null, recordedAtText: "yesterday-ish" }), NODE))
      .toMatchObject({ state: "not-declared", recordedAt: "yesterday-ish" });
  });
});

describe("census: both ports are wired in production and the routes no longer read the raw db key", () => {
  const src = path.resolve(__dirname, "../src");
  const read = (p: string) => fs.readFileSync(path.join(src, p), "utf8");
  it("startup.ts assigns both deps from the adapters", () => {
    const s = read("startup.ts");
    expect(s).toMatch(/deps\.missionControlDestinations = new SqliteMissionControlDestinations\(db\)/);
    expect(s).toMatch(/deps\.savedStartupContexts = new SqliteSavedStartupContexts\(db\)/);
  });
  it("server.ts sets both onto the request context", () => {
    const s = read("server.ts");
    expect(s).toMatch(/c\.set\("missionControlDestinations"[^,]*, deps\.missionControlDestinations\)/);
    expect(s).toMatch(/c\.set\("savedStartupContexts"[^,]*, deps\.savedStartupContexts\)/);
  });
  it("routes/mission-control.ts and the role path in routes/queue.ts read no raw db", () => {
    expect(read("routes/mission-control.ts")).not.toMatch(/c\.get\("db"|better-sqlite3/);
    expect(read("routes/queue.ts")).not.toMatch(/deriveRole\(c\.get\("db"/);
    expect(read("domain/current-work.ts")).not.toContain("better-sqlite3");
  });
});
