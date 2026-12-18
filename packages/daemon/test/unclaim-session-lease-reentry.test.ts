import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import { composeRigLifecycleService } from "../src/adapters/sqlite-lifecycle-b-composition.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigDirectory } from "../src/adapters/sqlite-rig-directory.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { migrate } from "../src/db/migrate.js";
import { EventBus } from "../src/domain/event-bus.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import type { RigLifecycleService } from "../src/domain/rig-lifecycle-service.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";

const ADOPTED = "dev-adopted@team";

// workspaces-39r49 L550 M3: when unclaimSession is called by sessionName and waits for the
// lifecycle lease, it must re-enter by the resolved session.sessionId rather than sessionRef.
// Otherwise a second claimed row with the same sessionName inserted before lease entry makes
// the re-entry fail with session_ambiguous.
describe("RigLifecycleService.unclaimSession lease re-entry by sessionId (39r49 L550 M3)", () => {
  let db: Database.Database | undefined;

  afterEach(() => {
    db?.close();
    db = undefined;
  });

  function buildWorld(): {
    db: Database.Database;
    seatNodeId: ReturnType<typeof mintNodeId>;
    guard: ReturnType<typeof composeSeatDeliveryGuard>;
    lifecycle: RigLifecycleService;
  } {
    const database = new Database(":memory:");
    db = database;
    migrate(database, ALL_MIGRATIONS);
    database.exec(`
      INSERT INTO rigs (id, name) VALUES ('rig-1', 'team');
      INSERT INTO nodes (id, rig_id, logical_id) VALUES ('node-1', 'rig-1', 'dev.impl');
      INSERT INTO bindings (id, node_id, tmux_session, tmux_pane) VALUES ('bind-1', 'node-1', 'dev-impl@team', '%1');
      INSERT INTO occupant_tenures (id, node_id, generation_ordinal, generation_uuid, kind)
        VALUES ('ten-1', 'node-1', 1, 'gen-1', 'fresh');
      INSERT INTO sessions (id, node_id, session_name, status, origin, created_at)
        VALUES
          ('sess-live', 'node-1', 'dev-impl@team', 'running', 'launched', '2020-01-03 00:00:00'),
          ('sess-first', 'node-1', '${ADOPTED}', 'running', 'claimed', '2020-01-01 00:00:00');
    `);

    const guard = composeSeatDeliveryGuard(database, (target) => resolveGuardTarget(database, target));
    const tmux = new TmuxAdapter(() => Promise.resolve(""));
    tmux.deliveryGuard = guard;

    const rigRepo = composeRigRepository(database);
    const eventBus = new EventBus(new SqliteRigEventLog(database));
    const lifecycle = composeRigLifecycleService(rigRepo, {
      sessionRecords: new SqliteSessionRecords(database),
      host: fixedHostEnvironment(),
      db: database,
      rigRecords: new SqliteRigRecords(database, rigRepo),
      rigDirectory: new SqliteRigDirectory(database),
      discoveryRepo: new SqliteDiscoveryRepository(database),
      eventBus,
      queueRepo: composeQueueRepository(database, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock }),
      tmuxAdapter: tmux,
    });

    return { db: database, seatNodeId: mintNodeId("node-1"), guard, lifecycle };
  }

  it("unclaims the originally resolved row by sessionId even when a duplicate sessionName is inserted before lease entry", async () => {
    const { db: database, seatNodeId, guard, lifecycle } = buildWorld();

    let markEntered!: () => void;
    let releaseLease!: () => void;
    const leaseEntered: Promise<void> = new Promise((resolve) => {
      markEntered = resolve;
    });
    const leaseHold: Promise<void> = new Promise((resolve) => {
      releaseLease = resolve;
    });

    const outerLease = guard.lifecycle([seatNodeId], async () => {
      markEntered();
      await leaseHold;
    });
    await leaseEntered;

    // Call by sessionName (non-exact ref); resolves `sess-first` before queueing behind the held lease.
    const unclaimPromise = lifecycle.unclaimSession(ADOPTED);

    // Insert a second claimed row carrying the same sessionName before the lifecycle lease is released.
    database.exec(`
      INSERT INTO sessions (id, node_id, session_name, status, origin, created_at)
        VALUES ('sess-second', 'node-1', '${ADOPTED}', 'running', 'claimed', '2020-01-02 00:00:00');
    `);

    releaseLease();
    await outerLease;
    const result = await unclaimPromise;

    expect(result).toMatchObject({
      ok: true,
      nodeId: seatNodeId,
      sessionId: "sess-first",
      sessionName: ADOPTED,
    });
    expect(database.prepare("SELECT status FROM sessions WHERE id = ?").get("sess-first")).toEqual({
      status: "detached",
    });
    expect(database.prepare("SELECT status FROM sessions WHERE id = ?").get("sess-second")).toEqual({
      status: "running",
    });
  });
});
