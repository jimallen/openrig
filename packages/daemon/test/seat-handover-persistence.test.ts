import { describe, expect, it, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { sqliteSeatHandoverPersistence } from "../src/adapters/sqlite-seat-handover-persistence.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { DefaultOccupantInvalidator } from "../src/domain/occupant-invalidator.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { occupantInvalidatorQueue } from "../src/adapters/occupant-invalidator-ports.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeSeatHandoverService } from "../src/adapters/sqlite-seat-services-composition.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";

function partial<T>(members: Partial<T>): T { return members as T; }

describe("handover persistence connection", () => {
  it.each(["watchdog", "queue", "both"] as const)("refuses the %s invalidator participant on another handle before any invalidation", (mismatch) => {
    const db = createFullTestDb();
    const other = createFullTestDb();
    try {
      const records = new SqliteSessionRecords(db);
      const registry = new SessionRegistry(db, records);
      const eventBus = new EventBus(db, new SqliteRigEventLog(db));
      const deps = { rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), sessionRegistry: registry, sessionRecords: records,
        discoveryRepo: new SqliteDiscoveryRepository(db), eventBus, launchGenerations: testLaunchGenerations(db, registry), host: fixedHostEnvironment() };
      const queueOn = (handle: typeof db) => {
        const bus = new EventBus(handle, new SqliteRigEventLog(handle));
        const queue = new QueueRepository(handle, bus, sqliteQueuePorts(handle));
        return occupantInvalidatorQueue(queue);
      };
      const invalidate = vi.fn();
      const invalidator = (watchdogDb: typeof db, queueDb: typeof db) => new DefaultOccupantInvalidator({
        enforcer: { invalidateOccupant: invalidate }, contextUsage: { invalidateOccupantSidecar: invalidate },
        watchdog: new SqliteWatchdogJobs(watchdogDb), queue: queueOn(queueDb),
      });
      const make = sqliteSeatHandoverPersistence(db);
      expect(() => make({ ...deps, occupantInvalidator: invalidator(db, db) })).not.toThrow();
      expect(() => make({ ...deps, occupantInvalidator: new DefaultOccupantInvalidator({ enforcer: { invalidateOccupant: invalidate }, contextUsage: { invalidateOccupantSidecar: invalidate } }) })).not.toThrow();
      const candidate = invalidator(mismatch === "queue" ? db : other, mismatch === "watchdog" ? db : other);
      expect(() => make({ ...deps, occupantInvalidator: candidate })).toThrow("SeatHandoverService: occupantInvalidator must share the same db handle");
      expect(invalidate).not.toHaveBeenCalled();
    } finally { other.close(); db.close(); }
  });
  it("the queue participant forwards generation release and park-timer reads to its repository", () => {
    const db = createFullTestDb();
    try {
      const queue = new QueueRepository(db, new EventBus(db, new SqliteRigEventLog(db)), sqliteQueuePorts(db));
      const release = vi.spyOn(queue, "releaseClaimsByGeneration").mockReturnValue(3);
      const timers = vi.spyOn(queue, "currentParkTimerIds").mockReturnValue(["park-timer"]);
      const participant = occupantInvalidatorQueue(queue);
      expect(participant.releaseClaimsByGeneration("retiring-generation")).toBe(3);
      expect(release).toHaveBeenCalledWith("retiring-generation");
      expect(participant.currentParkTimerIds!()).toEqual(["park-timer"]);
      expect(timers).toHaveBeenCalledOnce();
    } finally { db.close(); }
  });
  it("accepts one handle and refuses each collaborator on a different handle", () => {
    const db = createFullTestDb();
    const other = createFullTestDb();
    try {
      const records = new SqliteSessionRecords(db);
      const registry = new SessionRegistry(db, records);
      const deps = {
        rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), sessionRegistry: registry, sessionRecords: records,
        discoveryRepo: new SqliteDiscoveryRepository(db), eventBus: new EventBus(db, new SqliteRigEventLog(db)),
        launchGenerations: testLaunchGenerations(db, registry), host: fixedHostEnvironment(),
      };
      const make = sqliteSeatHandoverPersistence(db);
      expect(() => make(deps)).not.toThrow();
      const mismatches = [
        { ...deps, sessionRegistry: new SessionRegistry(other, new SqliteSessionRecords(other)) },
        { ...deps, sessionRecords: new SqliteSessionRecords(other) },
        { ...deps, discoveryRepo: new SqliteDiscoveryRepository(other) },
        { ...deps, eventBus: new EventBus(other, new SqliteRigEventLog(other)) },
        { ...deps, launchGenerations: testLaunchGenerations(other, new SessionRegistry(other, new SqliteSessionRecords(other))) },
      ];
      const names = ["sessionRegistry", "sessionRecords", "discoveryRepo", "eventBus", "launchGenerations"];
      const foreign = composeRigRepository(other);
      const foreignDeps = { ...deps, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(other)), launchObservations: new SqliteAppliedLaunchObservations(other), seatHandoverPersistence: make };
      expect(() => composeSeatHandoverService(foreign, partial<Parameters<typeof composeSeatHandoverService>[1]>(foreignDeps))).toThrow("SeatHandoverService: rigRepo must share the same db handle");
      mismatches.forEach((mismatch, index) => {
        expect(() => make(mismatch)).toThrow(`SeatHandoverService: ${names[index]} must share the same db handle`);
      });
    } finally {
      other.close();
      db.close();
    }
  });
});
