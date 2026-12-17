import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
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
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { occupantInvalidatorQueue, occupantInvalidatorWatchdog } from "../src/adapters/occupant-invalidator-ports.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeSeatHandoverService } from "../src/adapters/sqlite-seat-services-composition.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { must } from "./helpers/must.js";

function partial<T>(members: Partial<T>): T { return members as T; }

describe("handover persistence connection", () => {
  it.each(["watchdog", "queue", "both"] as const)("refuses the %s invalidator participant on another handle before any invalidation", (mismatch) => {
    const db = createFullTestDb();
    const other = createFullTestDb();
    try {
      const records = new SqliteSessionRecords(db);
      const registry = new SessionRegistry(records);
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const deps = { rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), sessionRegistry: registry, sessionRecords: records,
        discoveryRepo: new SqliteDiscoveryRepository(db), eventBus, launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment() };
      const queueOn = (handle: typeof db) => {
        const bus = new EventBus(new SqliteRigEventLog(handle));
        const queue = composeQueueRepository(handle, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
        return occupantInvalidatorQueue(queue);
      };
      const invalidate = vi.fn();
      const invalidator = (watchdogDb: typeof db, queueDb: typeof db) => new DefaultOccupantInvalidator({
        enforcer: { invalidateOccupant: invalidate }, contextUsage: { invalidateOccupantSidecar: invalidate },
        watchdog: occupantInvalidatorWatchdog(new SqliteWatchdogJobs(watchdogDb, systemClock)), queue: queueOn(queueDb),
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
      const queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock });
      const release = vi.spyOn(queue, "releaseClaimsByGeneration").mockReturnValue(3);
      const timers = vi.spyOn(queue, "currentParkTimerIds").mockReturnValue(["park-timer"]);
      const participant = occupantInvalidatorQueue(queue);
      expect(participant.releaseClaimsByGeneration("retiring-generation")).toBe(3);
      expect(release).toHaveBeenCalledWith("retiring-generation");
      expect(must(participant.currentParkTimerIds?.())).toEqual(["park-timer"]);
      expect(timers).toHaveBeenCalledOnce();
    } finally { db.close(); }
  });
  it("accepts one handle and refuses each collaborator on a different handle", () => {
    const db = createFullTestDb();
    const other = createFullTestDb();
    try {
      const records = new SqliteSessionRecords(db);
      const registry = new SessionRegistry(records);
      const deps = {
        rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), sessionRegistry: registry, sessionRecords: records,
        discoveryRepo: new SqliteDiscoveryRepository(db), eventBus: new EventBus(new SqliteRigEventLog(db)),
        launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(),
      };
      const make = sqliteSeatHandoverPersistence(db);
      expect(() => make(deps)).not.toThrow();
      const mismatches: [string, typeof deps][] = [
        ["sessionRegistry", { ...deps, sessionRegistry: new SessionRegistry(new SqliteSessionRecords(other)) }],
        ["sessionRecords", { ...deps, sessionRecords: new SqliteSessionRecords(other) }],
        ["discoveryRepo", { ...deps, discoveryRepo: new SqliteDiscoveryRepository(other) }],
        ["eventBus", { ...deps, eventBus: new EventBus(new SqliteRigEventLog(other)) }],
        ["launchGenerations", { ...deps, launchGenerations: testLaunchGenerations(other) }],
      ];
      const foreign = composeRigRepository(other);
      const foreignDeps = { ...deps, nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(other)), launchObservations: new SqliteAppliedLaunchObservations(other), seatHandoverPersistence: make };
      expect(() => composeSeatHandoverService(foreign, partial<Parameters<typeof composeSeatHandoverService>[1]>(foreignDeps))).toThrow("SeatHandoverService: rigRepo must share the same db handle");
      mismatches.forEach(([name, mismatch]) => {
        expect(() => make(mismatch)).toThrow(`SeatHandoverService: ${name} must share the same db handle`);
      });
    } finally {
      other.close();
      db.close();
    }
  });
});
