import { describe, expect, it } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { mintBootEpoch } from "../src/domain/time-values.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";

describe("finite telemetry app registration", () => {
  it("preserves legacy app construction and reports an unavailable epoch honestly", async () => {
    const db = createFullTestDb();
    try {
      // The shared fixture deliberately omits the lifecycle store and epoch.
      const { app } = createTestApp(db);
      const response = await app.request("/api/telemetry/v1/events");
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ code: "telemetry_read_unavailable" });
    } finally { db.close(); }
  });

  it("binds the real server registration to the supplied process boot epoch", async () => {
    const db = createFullTestDb();
    try {
      const { app } = createTestApp(db, { appDeps: { daemonBootEpoch: mintBootEpoch("fixture-process-boot") } });
      const response = await app.request("/api/telemetry/v1/events");
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        source: { bootEpoch: "fixture-process-boot", sequenceSpaceId: null },
        rows: [],
        coverage: { gaps: [{ code: "historical_events_not_read", through: "0" }] },
      });
    } finally { db.close(); }
  });

  it("Q2c-1: the real server registration answers the queue-transitions stream through the repository's port (not unavailable)", async () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    try {
      const queueRepo = new QueueRepository(db, new EventBus(db, new SqliteRigEventLog(db)), sqliteQueuePorts(db));
      const { app } = createTestApp(db, { appDeps: { daemonBootEpoch: mintBootEpoch("fixture-process-boot"), queueRepo } });
      const response = await app.request("/api/telemetry/v1/queue-transitions");
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ rows: [] });
    } finally { db.close(); }
  });
});
