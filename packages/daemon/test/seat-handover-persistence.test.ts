import { describe, expect, it, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSeatHandoverFacts } from "../src/adapters/sqlite-seat-handover-facts.js";
import { sqliteSeatHandoverPersistence } from "../src/adapters/sqlite-seat-handover-persistence.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";

describe("handover persistence connection", () => {
  it("accepts one handle and refuses each collaborator on a different handle", () => {
    const db = createFullTestDb();
    const other = createFullTestDb();
    try {
      const records = new SqliteSessionRecords(db);
      const registry = new SessionRegistry(db, records);
      const deps = {
        rigRepo: new RigRepository(db), sessionRegistry: registry, sessionRecords: records,
        discoveryRepo: new SqliteDiscoveryRepository(db), eventBus: new EventBus(db, new SqliteRigEventLog(db)),
        launchGenerations: testLaunchGenerations(db, registry), host: fixedHostEnvironment(),
      };
      const make = sqliteSeatHandoverPersistence(db);
      expect(() => make(deps)).not.toThrow();
      const foreignFacts = new SqliteSeatHandoverFacts(other);
      const connectionCheck = vi.spyOn(SqliteSeatHandoverFacts.prototype, "sharesConnectionWith")
        .mockImplementationOnce((handle) => foreignFacts.sharesConnectionWith(handle));
      expect(() => make(deps)).toThrow("SeatHandoverService: facts must share the same db handle");
      connectionCheck.mockRestore();
      const mismatches = [
        { ...deps, rigRepo: new RigRepository(other) },
        { ...deps, sessionRegistry: new SessionRegistry(other, new SqliteSessionRecords(other)) },
        { ...deps, sessionRecords: new SqliteSessionRecords(other) },
        { ...deps, discoveryRepo: new SqliteDiscoveryRepository(other) },
        { ...deps, eventBus: new EventBus(other, new SqliteRigEventLog(other)) },
        { ...deps, launchGenerations: testLaunchGenerations(other, new SessionRegistry(other, new SqliteSessionRecords(other))) },
      ];
      const names = ["rigRepo", "sessionRegistry", "sessionRecords", "discoveryRepo", "eventBus", "launchGenerations"];
      mismatches.forEach((mismatch, index) => {
        expect(() => make(mismatch)).toThrow(`SeatHandoverService: ${names[index]} must share the same db handle`);
      });
    } finally {
      other.close();
      db.close();
    }
  });
});
