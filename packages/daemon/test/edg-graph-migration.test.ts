import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";

describe("EDG graph persistence migration", () => {
  it("creates all three graph tables on an empty database", () => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'edg_*' ORDER BY name").all();
      expect(tables).toEqual([
        { name: "edg_graphs" },
        { name: "edg_node_executions" },
        { name: "edg_substitution_certificates" },
      ]);
      expect(db.prepare(`SELECT "notnull", dflt_value FROM pragma_table_info('edg_substitution_certificates') WHERE name = 'selector_tokens'`).get())
        .toEqual({ notnull: 0, dflt_value: null });
    } finally {
      db.close();
    }
  });
  it("upgrades a populated private database without altering existing schema or rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "edg-upgrade-"));
    let db = createDb(join(dir, "history.sqlite"));
    try {
      const edgMigrationNames = new Set(["154_edg_graphs_and_certificates.sql", "156_edg_graphs_code_mode.sql", "157_edg_graphs_fallback_cause.sql"]);
      migrate(db, ALL_MIGRATIONS.filter(m => !edgMigrationNames.has(m.name)));
      db.exec("INSERT INTO rigs(id,name) VALUES ('rig','private'); INSERT INTO nodes(id,rig_id,logical_id) VALUES ('seat','rig','worker'); INSERT INTO events(rig_id,node_id,type,payload) VALUES ('rig','seat','historical','{}')");
      const schema = db.prepare("SELECT type,name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all();
      const rigs = db.prepare("SELECT * FROM rigs").all();
      const nodes = db.prepare("SELECT * FROM nodes").all();
      const events = db.prepare("SELECT * FROM events").all();
      const copyPath = join(dir, "upgrade-copy.sqlite");
      db.prepare("VACUUM INTO ?").run(copyPath);
      db.close();
      db = createDb(copyPath);
      expect(migrate(db, ALL_MIGRATIONS)).toEqual([
        "154_edg_graphs_and_certificates.sql",
        "156_edg_graphs_code_mode.sql",
        "157_edg_graphs_fallback_cause.sql",
      ]);
      const after = db.prepare("SELECT type,name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT GLOB 'edg_*' AND name NOT GLOB 'idx_edg_*' ORDER BY type,name").all();
      expect(after).toEqual(schema);
      expect(db.prepare("SELECT * FROM rigs").all()).toEqual(rigs);
      expect(db.prepare("SELECT * FROM nodes").all()).toEqual(nodes);
      expect(db.prepare("SELECT * FROM events").all()).toEqual(events);
      expect(db.pragma("foreign_key_check")).toEqual([]);
      expect(migrate(db, ALL_MIGRATIONS)).toEqual([]);
      const source = createDb(join(dir, "history.sqlite"));
      try {
        expect(source.prepare("SELECT * FROM rigs").all()).toEqual(rigs);
        expect(source.prepare("SELECT * FROM nodes").all()).toEqual(nodes);
        expect(source.prepare("SELECT * FROM events").all()).toEqual(events);
        expect(source.prepare("SELECT name FROM sqlite_master WHERE name GLOB 'edg_*'").all()).toEqual([]);
      } finally { source.close(); }
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});
