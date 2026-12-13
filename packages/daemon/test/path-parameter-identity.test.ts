import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { afterEach, describe, expect, it } from "vitest";
import type { SeatInventory } from "../src/domain/node-inventory.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { Hono } from "hono";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { seatRoutes } from "../src/routes/seat.js";
import { nodesRoutes } from "../src/routes/sessions.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SeatStatusService } from "../src/domain/seat-status-service.js";

const databases: ReturnType<typeof createDb>[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function fixture() {
  const db = createDb(); databases.push(db); migrate(db, ALL_MIGRATIONS);
  const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const rig = repo.createRig("owned-path-identity");
  for (const name of ["dev.%", "dev.%20", "dev. ", "dev.%2F", "dev./", "dev.é", "dev.normal"]) {
    repo.addNode(rig.id, mintLogicalId(name), { runtime: "terminal" });
  }
  const app: Hono<{ Variables: { rigRepo: RigRepository; eventBus: EventBus; seatInventory: SeatInventory; nativePermissions: NativePermissionStore; launchObservations: SqliteAppliedLaunchObservations; seatStatusService: SeatStatusService; queueRepo: { itemReads: SqliteQueueItems } } }> = new Hono();
  app.use("*", async (c, next) => { const eventLog = new SqliteRigEventLog(db); const inventory = inventoryOver(db); const nativePermissions = new NativePermissionStore(new SqliteNativePermissionRecords(db)); const launchObservations = new SqliteAppliedLaunchObservations(db); c.set("rigRepo", repo); c.set("eventBus", new EventBus(eventLog)); c.set("seatInventory", inventory); c.set("nativePermissions", nativePermissions); c.set("launchObservations", launchObservations); c.set("seatStatusService", new SeatStatusService({ rigRepo: repo, eventLog, inventory, nativePermissions, launchObservations })); c.set("queueRepo", { itemReads: new SqliteQueueItems(db) }); await next(); });
  app.route("/seat", seatRoutes);
  app.route("/rigs/:rigId/nodes", nodesRoutes);
  return { app, rig };
}

describe("route parameter identity is decoded once by Hono", () => {
  for (const name of ["dev.%", "dev.%20", "dev.%2F", "dev.é", "dev.normal"]) {
    it(`preserves node identity ${name} without retargeting another row`, async () => {
      const { app, rig } = fixture();
      const response = await app.request(`/rigs/${rig.id}/nodes/${encodeURIComponent(name)}`);
      expect(response.status).toBe(200);
      expect(((await response.json()) as { logicalId: string }).logicalId).toBe(name);
    });
    it(`preserves the canonical seat reference ${name}`, async () => {
      const { app } = fixture();
      const ref = `${name}@owned-path-identity`;
      const response = await app.request(`/seat/status/${encodeURIComponent(ref)}`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { logical_id: string; seat_ref: string };
      expect(body.logical_id).toBe(name);
      expect(body.seat_ref).toBe(ref);
    });
  }
});
