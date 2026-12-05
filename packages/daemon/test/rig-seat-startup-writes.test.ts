import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { nodeId } from "../src/domain/node-id.js";

const open: Database.Database[] = [];
afterEach(() => { for (const db of open.splice(0)) db.close(); });

function world() {
  const db = new Database(":memory:");
  open.push(db);
  db.exec(`CREATE TABLE nodes (id TEXT PRIMARY KEY, restore_policy TEXT, resolved_spec_name TEXT, resolved_spec_version TEXT, resolved_spec_hash TEXT);
    INSERT INTO nodes VALUES ('seat-a', 'original', 'old', '0', 'old-hash'), ('seat-b', 'other', 'other', '1', 'other-hash');`);
  return { db, records: new SqliteRigRepositoryRecords(db), seat: nodeId("seat-a") };
}

describe("recorded seat startup configuration", () => {
  it("sets checkpoint-only restore policy on the requested seat", () => {
    const { db, records, seat } = world();
    records.setNodeRestorePolicy(seat, "checkpoint_only");
    expect(db.prepare("SELECT id, restore_policy FROM nodes ORDER BY id").all()).toEqual([
      { id: "seat-a", restore_policy: "checkpoint_only" }, { id: "seat-b", restore_policy: "other" },
    ]);
  });

  it("records the resolved startup spec and policy only for the requested seat", () => {
    const { db, records, seat } = world();
    records.setNodeResolvedSpec(seat, { restorePolicy: "resume_if_possible", resolvedSpecName: "agent", resolvedSpecVersion: "2", resolvedSpecHash: "sha" });
    expect(db.prepare("SELECT id, restore_policy, resolved_spec_name, resolved_spec_version, resolved_spec_hash FROM nodes ORDER BY id").all()).toEqual([
      { id: "seat-a", restore_policy: "resume_if_possible", resolved_spec_name: "agent", resolved_spec_version: "2", resolved_spec_hash: "sha" },
      { id: "seat-b", restore_policy: "other", resolved_spec_name: "other", resolved_spec_version: "1", resolved_spec_hash: "other-hash" },
    ]);
  });
});
