import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { nodeId } from "../src/domain/node-id.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() {
  const db = createDb(); opened.push(db);
  db.exec(`CREATE TABLE bindings (node_id TEXT PRIMARY KEY, launch_nonce TEXT, covered_started_seq INTEGER, persona_session_id TEXT);
    CREATE TABLE persona_launch_provenance (launch_nonce TEXT PRIMARY KEY, node_id TEXT, occupant_generation TEXT, role_realpath TEXT, release_id TEXT, relative_path TEXT, digest TEXT);
    CREATE TABLE occupant_tenures (node_id TEXT, generation_ordinal INTEGER, generation_uuid TEXT);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, node_id TEXT, created_at TEXT);
    CREATE TABLE events (seq INTEGER PRIMARY KEY, node_id TEXT, type TEXT);
    INSERT INTO bindings VALUES ('seat', 'nonce-a', 1, 'session-a');
    INSERT INTO occupant_tenures VALUES ('seat', 1, 'generation-a');
    INSERT INTO sessions VALUES ('session-a', 'seat', '1');
    INSERT INTO persona_launch_provenance VALUES ('nonce-a', 'seat', 'generation-a', '/release-a/role', 'release-a', 'role', 'sha256-bytes-v1:${"a".repeat(64)}');
    INSERT INTO events VALUES (1, 'seat', 'seat.restart_in_place_started');`);
  return db;
}

describe("launched persona identity", () => {
  it("treats a legacy decoded-text digest as unknown", async () => {
    const { SqliteLaunchedPersona } = await import("../src/adapters/sqlite-launched-persona.js");
    const db = fixture();
    db.prepare("UPDATE persona_launch_provenance SET digest = ?").run("a".repeat(64));
    expect(new SqliteLaunchedPersona(db, new SqliteSessionRecords(db)).launchedPersonaOf(nodeId("seat"))).toMatchObject({ kind: "unknown" });
  });
  it("rejects session records from a different connection", async () => {
    const { SqliteLaunchedPersona } = await import("../src/adapters/sqlite-launched-persona.js");
    const db = fixture(); const other = fixture();
    expect(() => new SqliteLaunchedPersona(db, new SqliteSessionRecords(other))).toThrow("sessionRecords must share the same db handle");
  });
  it("returns the record only while nonce, seat and covered launch marker agree", async () => {
    const { SqliteLaunchedPersona } = await import("../src/adapters/sqlite-launched-persona.js");
    const db = fixture(); const launched = new SqliteLaunchedPersona(db, new SqliteSessionRecords(db));
    expect(launched.launchedPersonaOf(nodeId("seat"))).toMatchObject({ kind: "known", releaseId: "release-a", digest: "a".repeat(64) });
    db.prepare("UPDATE bindings SET launch_nonce = ?").run("nonce-b");
    expect(launched.launchedPersonaOf(nodeId("seat"))).toMatchObject({ kind: "unknown" });
    db.prepare("UPDATE bindings SET launch_nonce = ?").run("nonce-a");
    db.prepare("UPDATE persona_launch_provenance SET node_id = ?").run("another-seat");
    expect(launched.launchedPersonaOf(nodeId("seat"))).toMatchObject({ kind: "unknown" });
    db.prepare("UPDATE persona_launch_provenance SET node_id = ?").run("seat");
    db.prepare("INSERT INTO sessions VALUES ('session-b', 'seat', '2')").run();
    expect(launched.launchedPersonaOf(nodeId("seat"))).toMatchObject({ kind: "unknown" });
    db.prepare("DELETE FROM sessions WHERE id = 'session-b'").run();
    db.prepare("INSERT INTO occupant_tenures VALUES ('seat', 2, 'generation-b')").run();
    expect(launched.launchedPersonaOf(nodeId("seat"))).toMatchObject({ kind: "unknown" });
  });
  it("makes an interrupted restart or handover unknown until the new commit covers its marker", async () => {
    const { SqliteLaunchedPersona } = await import("../src/adapters/sqlite-launched-persona.js");
    for (const kind of ["seat.restart_in_place_started", "seat.handover_started"]) {
      const db = fixture(); const launched = new SqliteLaunchedPersona(db, new SqliteSessionRecords(db));
      db.prepare("INSERT INTO events VALUES (2, 'seat', ?)").run(kind);
      expect(launched.launchedPersonaOf(nodeId("seat"))).toMatchObject({ kind: "unknown" });
      db.prepare("UPDATE bindings SET covered_started_seq = 2").run();
      expect(launched.launchedPersonaOf(nodeId("seat"))).toMatchObject({ kind: "known" });
    }
  });
  it("rotates identity at the occupant commit; a failed provenance write cannot revive the old record", async () => {
    const { SqliteLaunchedPersona } = await import("../src/adapters/sqlite-launched-persona.js");
    const { SqlitePersonaLaunchWriter } = await import("../src/adapters/sqlite-persona-launch-writer.js");
    const db = fixture(); const launched = new SqliteLaunchedPersona(db, new SqliteSessionRecords(db));
    const writer = new SqlitePersonaLaunchWriter(db, () => "nonce-b");
    db.prepare("INSERT INTO sessions VALUES ('session-b', 'seat', '2')").run();
    db.transaction(() => writer.beginOccupant(nodeId("seat"), "session-b"))();
    expect(launched.launchedPersonaOf(nodeId("seat"))).toMatchObject({ kind: "unknown" });
    db.exec("CREATE TRIGGER reject_persona BEFORE INSERT ON persona_launch_provenance BEGIN SELECT RAISE(FAIL, 'unwritable'); END");
    expect(() => { writer.recordDelivered(nodeId("seat"), "nonce-b", { occupantGeneration: "generation-a", roleRealpath: "/release-b/role", releaseId: "release-b", relativePath: "role", digest: "b".repeat(64) }); }).not.toThrow();
    expect(launched.launchedPersonaOf(nodeId("seat"))).toMatchObject({ kind: "unknown" });
  });
  it("ignores a late result for the previous nonce and recognizes the matching delivered bytes", async () => {
    const { SqliteLaunchedPersona } = await import("../src/adapters/sqlite-launched-persona.js");
    const { SqlitePersonaLaunchWriter } = await import("../src/adapters/sqlite-persona-launch-writer.js");
    const db = fixture(); const launched = new SqliteLaunchedPersona(db, new SqliteSessionRecords(db));
    const writer = new SqlitePersonaLaunchWriter(db, () => "nonce-b");
    db.prepare("INSERT INTO sessions VALUES ('session-b', 'seat', '2')").run();
    db.prepare("DELETE FROM persona_launch_provenance").run();
    db.transaction(() => writer.beginOccupant(nodeId("seat"), "session-b"))();
    const evidence = { occupantGeneration: "generation-a", roleRealpath: "/release-b/role", releaseId: "release-b", relativePath: "role", digest: "b".repeat(64) };
    writer.recordDelivered(nodeId("seat"), "nonce-a", evidence);
    expect(launched.launchedPersonaOf(nodeId("seat"))).toMatchObject({ kind: "unknown" });
    writer.recordDelivered(nodeId("seat"), "nonce-b", evidence);
    expect(db.prepare("SELECT digest FROM persona_launch_provenance WHERE launch_nonce = ?").get("nonce-b")).toEqual({ digest: "sha256-bytes-v1:" + "b".repeat(64) });
    expect(launched.launchedPersonaOf(nodeId("seat"))).toMatchObject({ kind: "known", releaseId: "release-b", digest: "b".repeat(64) });
  });
  it("only lets delivery for the committed session capture its launch nonce", async () => {
    const { SqlitePersonaLaunchWriter } = await import("../src/adapters/sqlite-persona-launch-writer.js");
    const db = fixture(); const writer = new SqlitePersonaLaunchWriter(db, () => "nonce-b");
    db.prepare("INSERT INTO sessions VALUES ('session-b', 'seat', '2')").run();
    db.transaction(() => writer.beginOccupant(nodeId("seat"), "session-b"))();
    expect(writer.nonceForSession(nodeId("seat"), "session-a")).toBeNull();
    expect(writer.nonceForSession(nodeId("seat"), "session-b")).toBe("nonce-b");
  });
  it("does not revive the old session when the clock moves backwards", async () => {
    const { SqliteLaunchedPersona } = await import("../src/adapters/sqlite-launched-persona.js");
    const { SqlitePersonaLaunchWriter } = await import("../src/adapters/sqlite-persona-launch-writer.js");
    const db = fixture(); const launched = new SqliteLaunchedPersona(db, new SqliteSessionRecords(db));
    expect(launched.launchedPersonaOf(nodeId("seat"))).toMatchObject({ kind: "known" });
    db.prepare("INSERT INTO sessions VALUES ('session-b', 'seat', '0')").run();
    expect(launched.launchedPersonaOf(nodeId("seat"))).toMatchObject({ kind: "unknown" });
    expect(new SqlitePersonaLaunchWriter(db).nonceForSession(nodeId("seat"), "session-a")).toBeNull();
  });
});
