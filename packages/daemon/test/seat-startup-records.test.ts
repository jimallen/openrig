import { storedTimeOf } from "../src/domain/time-values.js";
import { describe, expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { logicalId } from "../src/domain/logical-id.js";
import { rigId } from "../src/domain/rig-id.js";
import { SqliteSeatStartupRecords } from "../src/adapters/sqlite-seat-startup-records.js";
import { readStoredStartupContext } from "../src/domain/seat-startup-source.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

const parseJson = (value: string): unknown => JSON.parse(value);

describe("seat startup records", () => {
  it("decodes the selected seat's row and preserves malformed JSON as the same refusal", () => {
    const db = createFullTestDb();
    try {
      const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
      const rig = rigs.createRig("startup-records");
      const seat = rigs.addNode(rig.id, logicalId("one"));
      const excluded = rigs.addNode(rig.id, logicalId("two"));
      const insert = db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)");
      insert.run(seat.id, "[]", "[]", "[]", "claude-code");
      insert.run(excluded.id, "[{}]", "[]", "[]", "codex");
      const records = new SqliteSeatStartupRecords(db);
      const row = db.prepare("SELECT projection_entries_json, resolved_files_json, startup_actions_json, runtime FROM node_startup_context WHERE node_id = ?").get(seat.id) as { projection_entries_json: string; resolved_files_json: string; startup_actions_json: string; runtime: string };
      expect(records.launchContext(seat.id)).toEqual({ kind: "readable", projectionEntries: parseJson(row.projection_entries_json), resolvedStartupFiles: parseJson(row.resolved_files_json), startupActions: parseJson(row.startup_actions_json), runtime: row.runtime, projectionText: row.projection_entries_json, filesText: row.resolved_files_json, actionsText: row.startup_actions_json });
      expect(records.restoreContextFields(seat.id)).toEqual({ projectionEntries: { ok: true, value: [] }, resolvedFiles: { ok: true, value: [] }, startupActions: { ok: true, value: [] }, runtime: row.runtime });
      expect(records.ownSnapshot(seat.id)).toEqual({ projectionEntries: [], resolvedStartupFiles: [], startupActions: [], runtime: "claude-code" });
      db.prepare("UPDATE node_startup_context SET resolved_files_json = ? WHERE node_id = ?").run("{bad", seat.id);
      expect(records.hasContext(seat.id)).toBe(true);
      let reason = "";
      try { JSON.parse("{bad"); } catch (error) { reason = error instanceof Error ? error.message : String(error); }
      expect(records.launchContext(seat.id)).toEqual({ kind: "unreadable", reason });
      expect(records.restoreContextFields(seat.id)?.resolvedFiles).toEqual({ ok: false, reason });
      const malformed = readStoredStartupContext(records, seat.id, ".");
      expect(malformed).toMatchObject({ ok: false, unparseable: true, refusal: { code: "startup_context_malformed" } });
      if (malformed.ok) throw new Error("expected malformed startup context");
      expect(malformed.refusal.message).toContain(`JSON parse failed: ${reason}`);
      expect(() => records.ownSnapshot(seat.id)).toThrow();
      db.prepare("DELETE FROM node_startup_context WHERE node_id = ?").run(seat.id);
      expect(records.launchContext(seat.id)).toEqual({ kind: "missing" });
      expect(records.restoreContextFields(seat.id)).toBeNull();
      expect(records.hasContext(seat.id)).toBe(false);
      expect(records.hasContext(excluded.id)).toBe(true);
    } finally { db.close(); }
  });

  it("reads every snapshot in base order while excluding another rig and retaining damage", () => {
    const db = createFullTestDb();
    try {
      const insert = db.prepare("INSERT INTO snapshots (id, rig_id, kind, status, data, created_at) VALUES (?, ?, 'manual', 'complete', ?, ?)");
      const payload = (id: string) => JSON.stringify({ nodes: [{ id, logicalId: "seat" }], nodeStartupContext: { [id]: { runtime: "pi" } } });
      insert.run("old", "rig-one", payload("old-node"), "2026-01-01");
      insert.run("tie-first", "rig-one", payload("first-node"), "2026-01-02");
      insert.run("tie-second", "rig-one", payload("second-node"), "2026-01-02");
      insert.run("damaged", "rig-one", "{bad", "zz-invalid-time");
      insert.run("excluded", "rig-two", payload("foreign-node"), "2026-01-04");
      const rows = db.prepare(`SELECT id, kind, created_at, NOT json_valid(data) AS damaged,
        CASE WHEN json_valid(data) THEN json_extract(data, '$.nodes') END AS nodes,
        CASE WHEN json_valid(data) THEN json_extract(data, '$.nodeStartupContext') END AS ctx
        FROM snapshots WHERE rig_id = ? ORDER BY created_at DESC, rowid DESC`).all("rig-one") as Array<{ id: string; kind: string; created_at: string; damaged: number; nodes: string | null; ctx: string | null }>;
      const expected = rows.map((row) => ({ id: row.id, kind: row.kind, createdAt: storedTimeOf(row.created_at), damaged: !!row.damaged,
        nodes: row.nodes ? parseJson(row.nodes) : null, contexts: row.ctx ? parseJson(row.ctx) : null }));
      const records = new SqliteSeatStartupRecords(db);
      const actual = [...records.snapshotCopies(rigId("rig-one"))];
      expect(actual.map((row) => row.id)).toEqual(["damaged", "tie-second", "tie-first", "old"]);
      expect(actual).toEqual(expected);
      expect(actual[0]?.createdAt).toEqual({ at: null, text: "zz-invalid-time" });
      expect(records.namedSnapshot("damaged")).toEqual({ kind: "unreadable", rigId: "rig-one" });
      expect(records.namedSnapshot("excluded")).toMatchObject({ kind: "readable", rigId: "rig-two" });
      expect(records.namedSnapshot("absent")).toEqual({ kind: "missing" });
    } finally { db.close(); }
  });
});
