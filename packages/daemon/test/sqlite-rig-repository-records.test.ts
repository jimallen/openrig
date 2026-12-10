// workspaces-yn3o.2: SqliteRigRepositoryRecords translates the nodes table into the RigRepositoryRecords port's words. These rows pin
// that translation over a real migrated database: each storable declaration maps to its column, JSON text decodes (absent, undecodable
// or decoded), the pi.link_operator_models flag reads absent / declared / damaged, and the connection question is about its own handle.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import type { StorableSeatDeclaration } from "../src/domain/rig-repository-records.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import type { NodeId } from "../src/domain/node-id.js";

const DECLARATIONS: Record<StorableSeatDeclaration, string> = {
  askInModal: "ask_in_modal", codeMode: "code_mode", taskRef: "task_ref", claudeConfigDir: "claude_config_dir",
  envPassthrough: "env_passthrough", modelOverrides: "model_overrides", linkOperatorModels: "pi_link_operator_models", piSkills: "pi_skills", remoteControl: "remote_control", chrome: "chrome",
};

describe("SqliteRigRepositoryRecords translates the nodes table into the port's words (workspaces-yn3o.2)", () => {
  let db: Database.Database;
  let records: SqliteRigRepositoryRecords;
  let node: NodeId;

  beforeEach(() => {
    db = createFullTestDb();
    records = new SqliteRigRepositoryRecords(db);
    const repo = new RigRepository(records);
    node = repo.addNode(repo.createRig("r").id, mintLogicalId("seat")).id;
  });
  afterEach(() => { db.close(); });

  const set = (column: string, value: unknown): void => { db.prepare(`UPDATE nodes SET ${column} = ? WHERE id = ?`).run(value, node); };

  it("each storable declaration is answered by its own column", () => {
    for (const [declaration, column] of Object.entries(DECLARATIONS) as Array<[StorableSeatDeclaration, string]>) {
      expect(records.canStore(declaration), declaration).toBe(true);
      db.exec(`ALTER TABLE nodes DROP COLUMN ${column}`);
      expect(records.canStore(declaration), `${declaration} after dropping ${column}`).toBe(false);
      db.close();
      db = createFullTestDb();
      records = new SqliteRigRepositoryRecords(db);
    }
  });

  it("refuses an enabled Chrome declaration on an older schema while preserving off behavior", () => {
    db.exec("ALTER TABLE nodes DROP COLUMN chrome");
    const fields = { remoteControl: false, askInModal: false, codeMode: false };
    expect(() => records.writeClaudeRetainedFields(node, { ...fields, chrome: true })).toThrow("nodes.chrome migration is missing");
    expect(records.writeClaudeRetainedFields(node, { ...fields, chrome: false })).toBe(true);
  });

  it("model overrides and env names decode as absent, undecodable or the decoded value", () => {
    expect(records.storedModelOverrides(node)).toEqual({ kind: "absent" });
    set("model_overrides", "");
    expect(records.storedModelOverrides(node)).toEqual({ kind: "absent" });
    set("model_overrides", "not json");
    expect(records.storedModelOverrides(node)).toEqual({ kind: "undecodable" });
    set("model_overrides", '{"contextWindow":1}');
    expect(records.storedModelOverrides(node)).toEqual({ kind: "decoded", value: { contextWindow: 1 } });
    set("env_passthrough", '["A"]');
    expect(records.storedEnvPassthrough(node)).toEqual({ kind: "decoded", value: ["A"] });
    set("env_passthrough", "[");
    expect(records.storedEnvPassthrough(node)).toEqual({ kind: "undecodable" });
  });

  it("the link flag reads absent, declared (1) or damaged (anything else)", () => {
    expect(records.storedLinkOperatorModels(node)).toBe("absent");
    set("pi_link_operator_models", 1);
    expect(records.storedLinkOperatorModels(node)).toBe("declared");
    set("pi_link_operator_models", 2);
    expect(records.storedLinkOperatorModels(node)).toBe("damaged");
    set("pi_link_operator_models", 0);
    expect(records.storedLinkOperatorModels(node)).toBe("damaged");
  });

  it("shares a connection only with its own handle", () => {
    const other = createFullTestDb();
    try {
      expect(records.sharesConnectionWith(db)).toBe(true);
      expect(records.sharesConnectionWith(other)).toBe(false);
    } finally { other.close(); }
  });
});
