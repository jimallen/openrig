import { describe, expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { sqliteSeatLifecycleStore } from "../src/adapters/sqlite-seat-lifecycle-ports.js";

describe("one lifecycle store", () => {
  it("refuses each collaborator on another connection with its own text", () => {
    const db = createFullTestDb();
    const other = createFullTestDb();
    try {
      const on = (connection: typeof db) => {
        const sessionRecords = new SqliteSessionRecords(connection);
        const registry = new SessionRegistry(connection, sessionRecords);
        return { rigRepo: new RigRepository(connection), sessionRecords, eventBus: new EventBus(connection, new SqliteRigEventLog(connection)),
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
        expect(() => sqliteSeatLifecycleStore(db, { ...deps, [name]: on(other)[name] }), name)
          .toThrow(`SeatLifecycleService: ${name} must share the same db handle`);
      }
    } finally { other.close(); db.close(); }
  });
});
