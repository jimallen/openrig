import { expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteAttentionBoard } from "../src/adapters/sqlite-attention-board.js";

it("selects active rigs and resolves names, including archived and missing rigs", () => {
  const db = createDb();
  try {
    migrate(db, ALL_MIGRATIONS);
    db.prepare("INSERT INTO rigs(id, name, archived_at) VALUES (?, ?, ?)").run("active", "Active team", null);
    db.prepare("INSERT INTO rigs(id, name, archived_at) VALUES (?, ?, ?)").run("archived", "Old team", "2026-01-01");
    const board = new SqliteAttentionBoard(db);
    expect(board.activeRigIds()).toEqual(["active"]);
    expect(board.rigName("active")).toBe("Active team");
    expect(board.rigName("archived")).toBe("Old team");
    expect(board.rigName("missing")).toBeNull();
  } finally { db.close(); }
});

it("selects only the newest 201 manifest-bound workflow IDs in stored order", () => {
  const db = createDb();
  try {
    migrate(db, ALL_MIGRATIONS);
    const insert = db.prepare("INSERT INTO workflow_instances(instance_id, workflow_name, workflow_version, created_by_session, created_at, lifecycle_binding_json) VALUES (?, 'fixture', '1', 'owner@rig', ?, ?)");
    for (let i = 0; i < 203; i++) {
      const id = String(i).padStart(3, "0");
      insert.run(`bound-${id}`, id, "{}");
    }
    insert.run("unbound-newest", "999", null);
    const ids = new SqliteAttentionBoard(db).recentBoundWorkflowIds();
    expect(ids).toHaveLength(201);
    expect(ids[0]).toBe("bound-202");
    expect(ids[200]).toBe("bound-002");
    expect(ids).not.toContain("unbound-newest");
    expect(ids).not.toContain("bound-001");
  } finally { db.close(); }
});
