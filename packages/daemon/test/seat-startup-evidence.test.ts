import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { nodeId } from "../src/domain/node-id.js";

const open: Database.Database[] = [];
afterEach(() => { for (const db of open.splice(0)) db.close(); });

function world() {
  const db = new Database(":memory:");
  open.push(db);
  db.exec(`
    CREATE TABLE nodes (id TEXT PRIMARY KEY, agent_ref TEXT);
    CREATE TABLE node_startup_context (node_id TEXT, projection_entries_json TEXT, resolved_files_json TEXT);
    CREATE TABLE occupant_tenures (generation_uuid TEXT, node_id TEXT, native_session_id_at_boot TEXT);
    CREATE TABLE applied_launch_observations (generation_uuid TEXT);
  `);
  return { db, reads: new SqliteSeatReader(db), seat: nodeId("seat-a"), other: nodeId("seat-b") };
}

describe("seat startup evidence", () => {
  it("refuses a first-start retry when any saved startup context exists", () => {
    const { db, reads, seat, other } = world();
    expect(reads.hasStartupContext(seat)).toBe(false);
    db.prepare("INSERT INTO node_startup_context VALUES (?, ?, ?)").run(seat, "not-json", "also-not-json");
    expect(reads.hasStartupContext(seat)).toBe(true);
    expect(reads.hasStartupContext(other)).toBe(false);
  });

  it("refuses a first-start retry when a native identity was recorded at boot", () => {
    const { db, reads, seat, other } = world();
    db.prepare("INSERT INTO occupant_tenures VALUES (?, ?, ?)").run("g0", seat, null);
    expect(reads.hasNativeIdentityOrAppliedLaunch(seat)).toBe(false);
    db.prepare("INSERT INTO occupant_tenures VALUES (?, ?, ?)").run("g1", seat, "native-id");
    expect(reads.hasNativeIdentityOrAppliedLaunch(seat)).toBe(true);
    expect(reads.hasNativeIdentityOrAppliedLaunch(other)).toBe(false);
  });

  it("refuses a first-start retry when a launch was applied even without a native identity", () => {
    const { db, reads, seat, other } = world();
    db.prepare("INSERT INTO occupant_tenures VALUES (?, ?, ?)").run("g1", seat, null);
    db.prepare("INSERT INTO occupant_tenures VALUES (?, ?, ?)").run("g2", other, null);
    db.prepare("INSERT INTO applied_launch_observations VALUES (?)").run("g2");
    expect(reads.hasNativeIdentityOrAppliedLaunch(seat)).toBe(false);
    db.prepare("INSERT INTO applied_launch_observations VALUES (?)").run("g1");
    expect(reads.hasNativeIdentityOrAppliedLaunch(seat)).toBe(true);
  });

  it("resolves provenance only from the requested seat's recorded agent reference", () => {
    const { db, reads, seat, other } = world();
    db.prepare("INSERT INTO nodes VALUES (?, ?)").run(seat, "path:/reviewed/agent");
    expect(reads.agentReferenceOf(seat)).toBe("path:/reviewed/agent");
    expect(reads.agentReferenceOf(other)).toBeNull();
  });

  it("keeps saved projection columns raw for provenance, including malformed JSON", () => {
    const { db, reads, seat, other } = world();
    db.prepare("INSERT INTO node_startup_context VALUES (?, ?, ?)").run(seat, "not-json", "[]");
    expect(reads.startupProjectionOf(seat)).toEqual({ projectionEntriesJson: "not-json", resolvedFilesJson: "[]" });
    expect(reads.startupProjectionOf(other)).toBeNull();
  });
});
