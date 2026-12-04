import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { seatRows } from "../src/adapters/sqlite-seat-occupants.js";

it("keeps candidate selection and seat facts in one database snapshot", () => {
  const dir = mkdtempSync(join(tmpdir(), "sosy-snapshot-"));
  const path = join(dir, "private.sqlite");
  const reader = createDb(path);
  const writer = createDb(path);
  try {
    reader.exec(`CREATE TABLE rigs(id TEXT PRIMARY KEY, name TEXT, archived_at TEXT);
      CREATE TABLE nodes(id TEXT PRIMARY KEY, rig_id TEXT, logical_id TEXT);
      CREATE TABLE bindings(node_id TEXT, tmux_session TEXT);
      CREATE TABLE sessions(node_id TEXT, session_name TEXT);
      CREATE TABLE occupant_tenures(node_id TEXT, generation_uuid TEXT, generation_ordinal INTEGER, conversation_uuid TEXT);
      INSERT INTO rigs VALUES ('r', 'sosy', NULL);
      INSERT INTO nodes VALUES ('n', 'r', 'a.b.c');`);
    let interleaved = false;
    const observed = new Proxy(reader, {
      get(target, key) {
        if (key === "prepare") return (sql: string) => {
          const statement = target.prepare(sql);
          if (!sql.includes("SELECT n.id AS nodeId, n.logical_id AS logicalId")) return statement;
          return new Proxy(statement, {
            get(inner, method) {
              if (method === "all") return (...args: unknown[]) => {
                const rows: unknown = inner.all(...args);
                writer.prepare("UPDATE rigs SET archived_at = '2026-01-01' WHERE id = 'r'").run();
                interleaved = true;
                return rows;
              };
              const value: unknown = Reflect.get(inner, method, inner);
              const bound: unknown = typeof value === "function" ? value.bind(inner) : value;
              return bound;
            },
          });
        };
        const value: unknown = Reflect.get(target, key, target);
        const bound: unknown = typeof value === "function" ? value.bind(target) : value;
        return bound;
      },
    });
    const rows = seatRows(observed, "a-b.c@sosy");
    expect(interleaved).toBe(true);
    expect(rows).toMatchObject([{ nodeId: "n", archivedAt: null }]);
    expect(writer.prepare("SELECT archived_at FROM rigs WHERE id = 'r'").get()).toEqual({ archived_at: "2026-01-01" });
  } finally {
    writer.close();
    reader.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
