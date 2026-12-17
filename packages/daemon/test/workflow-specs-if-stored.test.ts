import { clockFrom } from "./helpers/clock-from.js";
// workspaces-nqjb: the spec library's "if stored" read. A store that never had the workflow_specs table is an ordinary empty (undefined); a table that
// exists but cannot be read the way the adapter reads it throws, so the caller can name it. The table name and the sqlite_master check live here, in
// the adapter, and not in the slice-detail domain.
import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { WorkflowSpecCache } from "../src/domain/workflow/workflow-spec-cache.js";
import { nodeLifecycleFiles } from "../src/adapters/node-lifecycle-files.js";

describe("SqliteWorkflowSpecs.findByNameVersionIfStored", () => {
  it("answers undefined when the store has no workflow_specs table", () => {
    const db = new Database(":memory:");
    expect(new SqliteWorkflowSpecs(db).findByNameVersionIfStored("a", "1")).toBeUndefined();
  });

  it("throws, naming the reason, when the table exists but cannot be read", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE workflow_specs (name TEXT)");
    expect(() => new SqliteWorkflowSpecs(db).findByNameVersionIfStored("a", "1")).toThrow(/no such column/);
  });

  it("answers undefined for a readable table with no such spec", () => {
    const db = new Database(":memory:");
    db.exec(`CREATE TABLE workflow_specs (spec_id TEXT, name TEXT, version TEXT, purpose TEXT, target_rig TEXT, roles_json TEXT, steps_json TEXT,
      coordination_terminal_turn_rule TEXT, source_path TEXT, source_hash TEXT, cached_at TEXT)`);
    expect(new SqliteWorkflowSpecs(db).findByNameVersionIfStored("a", "1")).toBeUndefined();
  });
});

// workspaces-b5qy (unit B): the execution view reads the stored spec text only to display it.
describe("WorkflowSpecCache.storedSpecJson", () => {
  it("answers null when the store has no workflow_specs table", () => {
    const cache = new WorkflowSpecCache(new SqliteWorkflowSpecs(new Database(":memory:")), nodeLifecycleFiles, clockFrom(() => new Date()));
    expect(cache.storedSpecJson("a", "1")).toBeNull();
  });

  it("still throws when the table exists but cannot be read, so the caller can name it", () => {
    const db = new Database(":memory:");
    db.exec("CREATE TABLE workflow_specs (name TEXT)");
    expect(() => new WorkflowSpecCache(new SqliteWorkflowSpecs(db), nodeLifecycleFiles, clockFrom(() => new Date())).storedSpecJson("a", "1")).toThrow(/no such column/);
  });
});
