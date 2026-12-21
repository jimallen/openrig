import { describe, expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { SqliteSeatHandoverFacts } from "../src/adapters/sqlite-seat-handover-facts.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { logicalId } from "../src/domain/logical-id.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

// Compare the complete value to the base statement and its three optional-column reads.
describe("handover seat facts", () => {
  it.each([false, true])("preserves the base reads with legacy columns absent=%s", (legacy) => {
    const db = createFullTestDb();
    try {
      const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
      const rig = rigs.createRig("facts-rig");
      const logical = logicalId("dev.impl");
      const node = rigs.addNode(rig.id, logical, { runtime: "codex", cwd: "/seat", model: "model", codexConfigProfile: "profile", remoteControl: true });
      db.prepare("UPDATE nodes SET ask_in_modal = 1, code_mode = 1, claude_config_dir = ? WHERE id = ?").run("/claude", node.id);
      if (legacy) {
        db.exec("ALTER TABLE nodes DROP COLUMN ask_in_modal; ALTER TABLE nodes DROP COLUMN code_mode; ALTER TABLE nodes DROP COLUMN claude_config_dir");
      }
      const row = db.prepare("SELECT id, runtime, cwd, model, codex_config_profile, effort, remote_control FROM nodes WHERE rig_id = ? AND logical_id = ?").get(rig.id, logical) as {
        id: string; runtime: string | null; cwd: string | null; model: string | null; codex_config_profile: string | null; remote_control: number | null;
      };
      const optional = (name: string) => db.prepare("SELECT 1 FROM pragma_table_info('nodes') WHERE name = ?").get(name)
        ? (db.prepare(`SELECT ${name} AS value FROM nodes WHERE id = ?`).get(node.id) as { value: string | number | null }).value : null;
      expect(new SqliteSeatHandoverFacts(db).seat(rig.id, logical)).toEqual({
        id: row.id, runtime: row.runtime, cwd: row.cwd, model: row.model, codexConfigProfile: row.codex_config_profile,
        remoteControl: row.remote_control === 1, askInModal: optional("ask_in_modal") === 1,
        codeMode: optional("code_mode") === 1, claudeConfigDir: optional("claude_config_dir"),
      });
    } finally { db.close(); }
  });

  // workspaces-vf4pb.1: with the column present, code_mode is tri-state. NULL is undeclared (no codeMode, so the default-on policy
  // decides the successor's mode), 0 an explicit opt-out, 1 an explicit opt-in.
  it.each([[null, undefined], [0, false], [1, true]])("reads nodes.code_mode=%s as codeMode %s", (stored, expected) => {
    const db = createFullTestDb();
    try {
      const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
      const rig = rigs.createRig("facts-rig");
      const logical = logicalId("dev.impl");
      const node = rigs.addNode(rig.id, logical, { runtime: "codex", cwd: "/seat" });
      db.prepare("UPDATE nodes SET code_mode = ? WHERE id = ?").run(stored, node.id);
      const seat = must(new SqliteSeatHandoverFacts(db).seat(rig.id, logical));
      expect(Object.hasOwn(seat, "codeMode")).toBe(expected !== undefined);
      expect(seat.codeMode).toBe(expected);
    } finally { db.close(); }
  });
});
