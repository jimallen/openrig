import { afterEach, describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";

const opened: ReturnType<typeof createDb>[] = [];
afterEach(() => { opened.splice(0).forEach(db => db.close()); });
function fixture() {
  const db = createDb(); opened.push(db);
  db.exec(`CREATE TABLE nodes (id TEXT PRIMARY KEY);
    CREATE TABLE bindings (id TEXT PRIMARY KEY, node_id TEXT UNIQUE, tmux_session TEXT);
    INSERT INTO nodes VALUES ('seat'); INSERT INTO bindings VALUES ('binding','seat','dev@rig');`);
  return db;
}

describe("persona provenance additive migration", () => {
  it("preserves old rows through forward, rollback, old-style write and second forward", async () => {
    const { PERSONA_LAUNCH_PROVENANCE_ROLLBACK_SQL } = await import("../src/db/migrations/141_persona_launch_provenance.js");
    const db = createDb(); opened.push(db);
    const oldMigrations = ALL_MIGRATIONS.filter(migration => migration.name !== "141_persona_launch_provenance.sql");
    migrate(db, oldMigrations);
    db.exec("INSERT INTO rigs(id,name) VALUES ('rig','r'); INSERT INTO nodes(id,rig_id,logical_id) VALUES ('seat','rig','dev.impl'); INSERT INTO bindings(id,node_id,tmux_session) VALUES ('binding','seat','dev@r');");
    const rows = () => db.prepare("SELECT id, node_id, tmux_session FROM bindings ORDER BY id").all();
    const before = rows(); migrate(db, ALL_MIGRATIONS); expect(rows()).toEqual(before);
    db.prepare("UPDATE bindings SET launch_nonce = 'nonce-a', persona_session_id = 'session-a', covered_started_seq = 0").run();
    db.prepare("INSERT INTO persona_launch_provenance (launch_nonce,node_id,role_realpath,release_id,relative_path,digest) VALUES ('nonce-a','seat','/release/role','release','role',?)").run("a".repeat(64));
    db.exec(PERSONA_LAUNCH_PROVENANCE_ROLLBACK_SQL);
    // The old binary writes only its pre-existing columns; it does not know the new ones.
    db.prepare("UPDATE bindings SET tmux_session = ? WHERE node_id = ?").run("dev@r", "seat");
    expect(rows()).toEqual(before);
    migrate(db, ALL_MIGRATIONS);
    expect(db.prepare("SELECT launch_nonce, persona_session_id FROM bindings").get()).toEqual({ launch_nonce: null, persona_session_id: null });
    expect(db.prepare("SELECT launch_nonce FROM persona_launch_provenance").all()).toEqual([{ launch_nonce: "nonce-a" }]);
  });
  it("keeps old rows unknown, and rollback nulls nonces without deleting history", async () => {
    const { personaLaunchProvenanceSchema, PERSONA_LAUNCH_PROVENANCE_ROLLBACK_SQL } = await import("../src/db/migrations/141_persona_launch_provenance.js");
    const db = fixture();
    migrate(db, [personaLaunchProvenanceSchema]);
    expect(db.prepare("SELECT node_id, tmux_session, launch_nonce FROM bindings").get()).toEqual({ node_id: "seat", tmux_session: "dev@rig", launch_nonce: null });
    db.prepare("UPDATE bindings SET launch_nonce = ? WHERE node_id = ?").run("nonce-a", "seat");
    db.prepare("INSERT INTO persona_launch_provenance (launch_nonce, node_id, role_realpath, release_id, relative_path, digest) VALUES (?, ?, ?, ?, ?, ?)")
      .run("nonce-a", "seat", "/release-a/role", "release-a", "role", "a".repeat(64));
    db.exec(PERSONA_LAUNCH_PROVENANCE_ROLLBACK_SQL);
    expect(db.prepare("SELECT launch_nonce FROM bindings").get()).toEqual({ launch_nonce: null });
    expect(db.prepare("SELECT launch_nonce FROM persona_launch_provenance").all()).toEqual([{ launch_nonce: "nonce-a" }]);
    migrate(db, [personaLaunchProvenanceSchema]);
    expect(db.prepare("SELECT launch_nonce FROM bindings").get()).toEqual({ launch_nonce: null });
  });
});
