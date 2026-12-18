import { clockReading } from "./helpers/clock-reading.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { composeMissionControlFleetCliCapability } from "../src/adapters/sqlite-mission-control-fleet-composition.js";
import { composeViewProjector } from "../src/adapters/sqlite-custom-views.js";
import { SqliteStreamItems } from "../src/adapters/sqlite-stream-items.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { SqliteMissionControlDestinations } from "../src/adapters/sqlite-mission-control-destinations.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { streamItemsSchema } from "../src/db/migrations/023_stream_items.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { viewsCustomSchema } from "../src/db/migrations/030_views_custom.js";
import { missionControlActionsSchema } from "../src/db/migrations/037_mission_control_actions.js";
import { EventBus } from "../src/domain/event-bus.js";
import { sqliteQueuePorts, composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { StreamStore } from "../src/domain/stream-store.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { parseInstant } from "../src/domain/time-values.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { MissionControlReadLayer } from "../src/domain/mission-control/mission-control-read-layer.js";
import { MissionControlAuditBrowse } from "../src/domain/mission-control/audit-browse.js";
import { MissionControlNotificationDispatcher } from "../src/domain/mission-control/notification-dispatcher.js";
import { missionControlRoutes } from "../src/routes/mission-control.js";
import type {
  NotificationAdapter,
  NotificationDeliveryResult,
  NotificationPayload,
} from "../src/domain/mission-control/notification-adapter-types.js";
import { SqliteMissionControlActionStore } from "../src/adapters/sqlite-mission-control-action-store.js";
import { SqliteMissionControlWriteStore } from "../src/adapters/sqlite-mission-control-write-store.js";
import { SqliteMissionControlAuditSearch } from "../src/adapters/sqlite-mission-control-audit-search.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { objectOf, objectsOf } from "./helpers/json-values.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

class FakeAdapter implements NotificationAdapter {
  readonly mechanism = "fake";
  readonly target = "fake://test";
  calls: NotificationPayload[] = [];
  send(payload: NotificationPayload): Promise<NotificationDeliveryResult> {
    this.calls.push(payload);
    return Promise.resolve({ ok: true, ack: "fake-ok" });
  }
}

function buildApp(opts: {
  db: Database.Database;
  bus: EventBus;
  queueRepo: ComposedQueueRepository;
  withDispatcher: boolean;
}): { app: Hono<{ Variables: Record<string, unknown> }>; adapter: FakeAdapter | null; auditBrowse: MissionControlAuditBrowse; actionLog: MissionControlActionLog } {
  const { db } = opts;
  const viewProjector = composeViewProjector(db, sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, { clock: systemClock });
  const streamStore = new StreamStore(new SqliteStreamItems(db, opts.bus, nodeMonotonicClock), opts.bus);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const fleetCli = composeMissionControlFleetCliCapability({ clock: clockReading(() => new Date()), queueItems: new SqliteQueueItems(db), db, eventBus: opts.bus, rigRepo });
  const actionLog = new MissionControlActionLog(new SqliteMissionControlActionStore(db));
  const writeContract = new MissionControlWriteContract({ clock: clockReading(() => new Date()), store: new SqliteMissionControlWriteStore({
    db,
    eventBus: opts.bus,
    queueRepo: opts.queueRepo,
    actionLog,
  }), queueRepo: opts.queueRepo });
  const readLayer = new MissionControlReadLayer({ clock: clockReading(() => new Date()),
    queueRepo: opts.queueRepo,
    viewProjector,
    streamStore,
    fleetCliCapability: fleetCli,
  });
  const auditBrowse = new MissionControlAuditBrowse(new SqliteMissionControlAuditSearch(db));
  let adapter: FakeAdapter | null = null;
  let dispatcher: MissionControlNotificationDispatcher | null = null;
  if (opts.withDispatcher) {
    adapter = new FakeAdapter();
    dispatcher = new MissionControlNotificationDispatcher({ clock: clockReading(() => new Date()),
      queueItems: sqliteQueuePorts(db).items,
      eventBus: opts.bus,
      adapter,
    });
  }
  const app: Hono<{ Variables: Record<string, unknown> }> = new Hono();
  app.use("*", async (c, next) => {
    c.set("eventBus", opts.bus);
    c.set("missionControlDestinations", new SqliteMissionControlDestinations(db));
    c.set("missionControlReadLayer", readLayer);
    c.set("missionControlWriteContract", writeContract);
    c.set("missionControlActionLog", actionLog);
    c.set("missionControlFleetCliCapability", fleetCli);
    c.set("missionControlAuditBrowse", auditBrowse);
    if (dispatcher) c.set("missionControlNotificationDispatcher", dispatcher);
    await next();
  });
  app.route(
    "/api/mission-control",
    missionControlRoutes(),
  );
  return { app, adapter, auditBrowse, actionLog };
}

describe("mission-control routes Phase B (PL-005)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let queueRepo: ComposedQueueRepository;

  beforeEach(() => {
    db = createDb();
    migrate(db, [
      coreSchema, eventsSchema, streamItemsSchema,
      queueItemsSchema, queueTransitionsSchema, viewsCustomSchema,
      missionControlActionsSchema,
    ]);
    db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
    bus = new EventBus(new SqliteRigEventLog(db));
    queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
  });

  afterEach(() => db.close());

  // workspaces-06u5: the routes hold no bearer check; the /api peer-trust gate decides (server.ts, peer-trust-gate.test.ts).
  describe("POST /action and reads need no token", () => {
    it("returns 200 on a write with no Authorization", async () => {
      const { app } = buildApp({ db, bus, queueRepo, withDispatcher: false });
      const created = await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "x" });
      const res = await app.request("/api/mission-control/action", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "h@r" },
        body: JSON.stringify({ verb: "approve", qitemId: created.qitemId }),
      });
      expect(res.status).toBe(200);
    });

    it("a read (GET /views/:name) needs no Authorization", async () => {
      const { app } = buildApp({ db, bus, queueRepo, withDispatcher: false });
      const res = await app.request("/api/mission-control/views/active-work");
      expect(res.status).toBe(200);
    });
  });

  describe("POST /action client-error mapping", () => {
    it("resolve without decision returns 400 decision_required", async () => {
      const { app } = buildApp({ db, bus, queueRepo, withDispatcher: false });
      const created = await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "x" });
      const res = await app.request("/api/mission-control/action", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "human@kernel" },
        body: JSON.stringify({
          verb: "resolve",
          qitemId: created.qitemId,
          decision: "   ",
        }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("decision_required");
    });

    it("resolve against a non-leg-1-parked qitem returns 409 qitem_not_leg1_parked", async () => {
      const { app } = buildApp({ db, bus, queueRepo, withDispatcher: false });
      const created = await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "x" });
      const res = await app.request("/api/mission-control/action", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "human@kernel" },
        body: JSON.stringify({
          verb: "resolve",
          qitemId: created.qitemId,
          decision: "approved",
        }),
      });
      expect(res.status).toBe(409);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("qitem_not_leg1_parked");
    });
  });

  describe("GET /audit", () => {
    it("serves each row's acted-at as the text the store holds, in its own position (workspaces-pocg.15)", async () => {
      const { app, actionLog } = buildApp({ db, bus, queueRepo, withDispatcher: false });
      const created = await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "x" });
      const entry = actionLog.record({ actionVerb: "approve", qitemId: created.qitemId, actorSession: "alice@r", actedAt: parseInstant("2026-05-04T05:00:00.000Z") });
      db.prepare("UPDATE mission_control_actions SET acted_at = ? WHERE action_id = ?").run("2026-05-04 05:00:00", entry.actionId);
      const res = await app.request("/api/mission-control/audit");
      expect(res.status).toBe(200);
      const [row] = objectsOf(objectOf(await res.json(), "audit page")["rows"], "rows");
      expect(must(row)["actedAt"]).toBe("2026-05-04 05:00:00");
      expect(Object.keys(must(row))).toEqual(Object.keys(entry));
    });

    it("returns rows + pagination metadata", async () => {
      const { app, actionLog } = buildApp({ db, bus, queueRepo, withDispatcher: false });
      // Seed an action.
      const created = await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "x" });
      actionLog.record({
        actionVerb: "approve",
        qitemId: created.qitemId,
        actorSession: "alice@r",
        actedAt: parseInstant("2026-05-04T05:00:00.000Z"),
      });
      const res = await app.request("/api/mission-control/audit");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { rows: unknown[]; hasMore: boolean; nextBeforeId: string | null };
      expect(body.rows).toHaveLength(1);
      expect(body.hasMore).toBe(false);
    });

    it("filter by qitem_id", async () => {
      const { app, actionLog } = buildApp({ db, bus, queueRepo, withDispatcher: false });
      const a = await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "a" });
      const b = await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "b" });
      actionLog.record({ actionVerb: "approve", qitemId: a.qitemId, actorSession: "x@r", actedAt: parseInstant("2026-05-04T05:00:00.000Z") });
      actionLog.record({ actionVerb: "approve", qitemId: b.qitemId, actorSession: "x@r", actedAt: parseInstant("2026-05-04T05:01:00.000Z") });
      const res = await app.request(`/api/mission-control/audit?qitem_id=${a.qitemId}`);
      const body = (await res.json()) as { rows: { qitemId: string }[] };
      expect(body.rows).toHaveLength(1);
      expect(must(body.rows[0]).qitemId).toBe(a.qitemId);
    });

    it("returns 400 on unknown action_verb (audit-browse rejects with structured error)", async () => {
      const { app } = buildApp({ db, bus, queueRepo, withDispatcher: false });
      const res = await app.request("/api/mission-control/audit?action_verb=totally-bogus");
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; message: string; actionVerb: string; supported: string[] };
      expect(body.error).toBe("verb_unknown");
      expect(body.message).toContain("unknown action_verb 'totally-bogus'");
      expect(body.actionVerb).toBe("totally-bogus");
      expect(Array.isArray(body.supported)).toBe(true);
    });

    it("audit GET is read-only: POST returns 404 (route not registered for POST)", async () => {
      const { app } = buildApp({ db, bus, queueRepo, withDispatcher: false });
      const res = await app.request("/api/mission-control/audit", { method: "POST" });
      expect(res.status).toBe(404);
    });
  });

  describe("POST /notifications/test", () => {
    it("returns 503 when dispatcher not configured", async () => {
      const { app } = buildApp({ db, bus, queueRepo, withDispatcher: false });
      const res = await app.request("/api/mission-control/notifications/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      expect(res.status).toBe(503);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("notifications_unconfigured");
    });

    it("returns 200 + dispatches synthetic notification when dispatcher wired", async () => {
      const { app, adapter } = buildApp({
        db,
        bus,
        queueRepo,
        withDispatcher: true,
      });
      const res = await app.request("/api/mission-control/notifications/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { ok: boolean; mechanism: string };
      expect(body.ok).toBe(true);
      expect(body.mechanism).toBe("fake");
      expect(must(adapter).calls).toHaveLength(1);
    });
  });

  describe("Route-order discipline", () => {
    it("GET /destinations returns phone-friendly handoff candidates from queue-observed sessions", async () => {
      const { app } = buildApp({ db, bus, queueRepo, withDispatcher: false });
      await queueRepo.create({
        sourceSession: "velocity.qa@openrig-velocity",
        destinationSession: "human-operator@kernel",
        body: "x",
        tier: "human-gate",
        summary: "test summary (FR-4 human-routed fixture)",
        evidenceRef: "proof/test-evidence.md",
      });

      const res = await app.request("/api/mission-control/destinations");
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        destinations: { sessionName: string; source: string; label: string }[];
      };
      expect(body.destinations.some((d) => d.sessionName === "velocity.qa@openrig-velocity")).toBe(true);
      expect(body.destinations.some((d) => d.sessionName === "human-operator@kernel")).toBe(true);
      expect(body.destinations.every((d) => d.label.length > 0)).toBe(true);
    });

    it("/audit literal path does NOT shadow /views/:view-name", async () => {
      const { app } = buildApp({ db, bus, queueRepo, withDispatcher: false });
      const auditRes = await app.request("/api/mission-control/audit");
      const viewRes = await app.request("/api/mission-control/views/active-work");
      expect(auditRes.status).toBe(200);
      expect(viewRes.status).toBe(200);
      const auditBody = (await auditRes.json()) as { rows: unknown[] };
      const viewBody = (await viewRes.json()) as { viewName?: string };
      expect(auditBody.rows).toBeDefined();
      expect(viewBody.viewName).toBe("active-work");
    });

    it("/notifications/test literal does NOT shadow other POST routes", async () => {
      const { app } = buildApp({ db, bus, queueRepo, withDispatcher: false });
      const created = await queueRepo.create({ sourceSession: "s@r", destinationSession: "d@r", body: "x" });
      const actionRes = await app.request("/api/mission-control/action", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "h@r" },
        body: JSON.stringify({ verb: "approve", qitemId: created.qitemId }),
      });
      expect(actionRes.status).toBe(200);
    });
  });
});
