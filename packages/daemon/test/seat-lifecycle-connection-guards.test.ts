import { describe, expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { sqliteSeatLifecycleStore } from "../src/adapters/sqlite-seat-lifecycle-ports.js";
import { logicalId } from "../src/domain/logical-id.js";

describe("one lifecycle store", () => {
  it("refuses each collaborator on another connection with its own text", () => {
    const db = createFullTestDb();
    const other = createFullTestDb();
    try {
      const on = (connection: typeof db) => {
        const sessionRecords = new SqliteSessionRecords(connection);
        const registry = new SessionRegistry(connection, sessionRecords);
        const composedRigRepo = composeRigRepository(connection);
        return { composedRigRepo, rigRepo: composedRigRepo.repository, sessionRecords, eventBus: new EventBus(connection, new SqliteRigEventLog(connection)),
          seatWriter: new SqliteSeatWriter(connection, registry) };
      };
      const deps = on(db);
      const store = sqliteSeatLifecycleStore(db, deps);
      expect(Object.isFrozen(store)).toBe(true);
      expect(store.rigRepo).toBe(deps.rigRepo);
      expect(store.sessionRecords).toBe(deps.sessionRecords);
      expect(store.eventBus).toBe(deps.eventBus);
      expect(store.seatWriter).toBe(deps.seatWriter);
      for (const name of ["rigRepo", "sessionRecords", "eventBus", "seatWriter"] as const) {
        const key = name === "rigRepo" ? "composedRigRepo" : name;
        expect(() => sqliteSeatLifecycleStore(db, { ...deps, [key]: on(other)[key] }), name)
          .toThrow(`SeatLifecycleService: ${name} must share the same db handle`);
      }
    } finally { other.close(); db.close(); }
  });

  it("records the delivered startup context and spec provenance through the store", () => {
    const db = createFullTestDb();
    try {
      const composedRigRepo = composeRigRepository(db);
      const rigRepo = composedRigRepo.repository;
      const rig = rigRepo.createRig("startup-map");
      const node = rigRepo.addNode(rig.id, logicalId("dev.impl"), { runtime: "codex", cwd: "/seat" });
      const sessionRecords = new SqliteSessionRecords(db);
      const store = sqliteSeatLifecycleStore(db, {
        composedRigRepo, sessionRecords,
        eventBus: new EventBus(db, new SqliteRigEventLog(db)),
        seatWriter: new SqliteSeatWriter(db, new SessionRegistry(db, sessionRecords)),
      });
      const entries = [{ category: "skill" as const, effectiveId: "role", sourceSpec: "spec", sourcePath: "/source",
        resourcePath: "role", absolutePath: "/seat/role", classification: "safe_projection" as const }];
      const files = [{ path: "role", absolutePath: "/seat/role", ownerRoot: "/seat", deliveryHint: "send_text" as const,
        required: true, appliesOn: ["fresh_start" as const] }];
      const actions = [{ type: "send_text" as const, value: "hello", phase: "after_ready" as const,
        appliesOn: ["fresh_start" as const], idempotent: true }];
      store.ports.startupContext.record({ nodeId: node.id, entries, resolvedStartupFiles: files, startupActions: actions,
        runtime: "codex", provenance: { name: "spec", version: "v1", hash: "abc" } });
      const row = db.prepare("SELECT projection_entries_json, resolved_files_json, startup_actions_json, runtime FROM node_startup_context WHERE node_id = ?").get(node.id) as {
        projection_entries_json: string; resolved_files_json: string; startup_actions_json: string; runtime: string;
      };
      expect(JSON.parse(row.projection_entries_json)).toMatchObject([{ effectiveId: "role", sourcePath: "/source" }]);
      expect(JSON.parse(row.resolved_files_json)).toEqual(files);
      expect(JSON.parse(row.startup_actions_json)).toEqual(actions);
      expect(row.runtime).toBe("codex");
      expect(db.prepare("SELECT resolved_spec_name, resolved_spec_version, resolved_spec_hash FROM nodes WHERE id = ?").get(node.id))
        .toEqual({ resolved_spec_name: "spec", resolved_spec_version: "v1", resolved_spec_hash: "abc" });
    } finally { db.close(); }
  });
});
