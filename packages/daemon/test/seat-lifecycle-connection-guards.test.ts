// workspaces-pocg.9.25b1, b2: SeatLifecycleService refuses, at construction, each collaborator on a connection other than its ports' store: the
// three base guards (rigRepo, sessionRecords, eventBus; the session guard unconditional now that the port is required) and, since b2 runs the
// lifecycle's transactions in the seat writer, the writer's. The checks live in the ports factory (adapters/sqlite-seat-lifecycle-ports.ts),
// reached here through the real construction. Each row swaps ONE collaborator for the same kind over a second database, and expects that
// guard's own text.
import { describe, expect, it } from "vitest";
import { seatPersistence } from "./helpers/seat-persistence.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SeatLifecycleService, type SeatLifecycleDeps } from "../src/domain/seat-lifecycle-service.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { mockTmuxAdapter } from "./helpers/test-app.js";

describe("SeatLifecycleService same-connection guards", () => {
  it("constructs on one connection and refuses each collaborator built over another, with that guard's text", () => {
    const db = createFullTestDb();
    const other = createFullTestDb();
    try {
      const registry = new SessionRegistry(db, new SqliteSessionRecords(db));
      const deps: SeatLifecycleDeps = { ...seatPersistence(db), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, registry), host: fixedHostEnvironment(),
        inventory: inventoryOver(db), rigRepo: new RigRepository(db), sessionRecords: new SqliteSessionRecords(db), eventBus: new EventBus(db, new SqliteRigEventLog(db)),
        tmuxAdapter: mockTmuxAdapter() };
      expect(() => new SeatLifecycleService(deps)).not.toThrow();
      const rows: Array<[string, Partial<SeatLifecycleDeps>]> = [
        ["rigRepo", { rigRepo: new RigRepository(other) }],
        ["sessionRecords", { sessionRecords: new SqliteSessionRecords(other) }],
        ["eventBus", { eventBus: new EventBus(other, new SqliteRigEventLog(other)) }],
        ["seatWriter", { seatWriter: new SqliteSeatWriter(other, new SessionRegistry(other, new SqliteSessionRecords(other))) }],
      ];
      for (const [name, swap] of rows) {
        expect(() => new SeatLifecycleService({ ...deps, ...swap }), name).toThrow(`SeatLifecycleService: ${name} must share the same db handle`);
      }
    } finally {
      other.close();
      db.close();
    }
  });
});
