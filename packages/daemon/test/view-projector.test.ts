import { SqliteCustomViews } from "../src/adapters/sqlite-custom-views.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { viewsRoutes } from "../src/routes/views.js";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { queueTransitionsSchema } from "../src/db/migrations/025_queue_transitions.js";
import { viewsCustomSchema } from "../src/db/migrations/030_views_custom.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import {
  ViewProjector,
  ViewProjectorError,
  BUILT_IN_VIEW_NAMES,
} from "../src/domain/view-projector.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { storedTimeOf } from "../src/domain/time-values.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";

describe("ViewProjector (PL-004 Phase B; L5 read-only projections)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let queueRepo: QueueRepository;
  let projector: ViewProjector;

  beforeEach(async () => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, viewsCustomSchema]);
    bus = new EventBus(new SqliteRigEventLog(db));
    queueRepo = new QueueRepository(bus, sqliteQueuePorts(db));
    projector = new ViewProjector(new SqliteCustomViews(db), sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, bus);
    // Seed live qitems for the views to project over.
    await queueRepo.create({
      sourceSession: "alice@product-lab",
      destinationSession: "planning@product-lab",
      body: "design new feature",
      priority: "routine",
      tier: "deep",
      nudge: false,
    });
    await queueRepo.create({
      sourceSession: "alice@product-lab",
      destinationSession: "planning@product-lab",
      body: "fix critical bug",
      priority: "critical",
      tier: "fast",
      nudge: false,
    });
    const blocked = await queueRepo.create({
      sourceSession: "alice@product-lab",
      destinationSession: "delivery@product-lab",
      body: "blocked work",
      nudge: false,
    });
    queueRepo.update({
      qitemId: blocked.qitemId,
      actorSession: "delivery@product-lab",
      state: "blocked",
      transitionNote: "blocked on dep",
    });
    // Fixture rig (should be excluded by default).
    await queueRepo.create({
      sourceSession: "alice@test-rig",
      destinationSession: "bob@test-rig",
      body: "fixture work",
      nudge: false,
    });
  });

  afterEach(() => {
    db.close();
    delete process.env.OPENRIG_VIEW_INCLUDE_FIXTURES;
  });

  it("BUILT_IN_VIEW_NAMES includes all 8 expected names", () => {
    expect([...BUILT_IN_VIEW_NAMES]).toEqual([
      "recently-active",
      "founder",
      "pod-load",
      "escalations",
      "held",
      "activity",
      "pickup",
      "execution",
    ]);
  });

  it.each(["recently-active", "founder", "escalations", "held", "activity", "pickup"] as const)(
    "%s chooses the right row when stored instants use different spellings", (view) => {
      db.prepare("UPDATE queue_items SET ts_updated = '2000-01-01T00:00:00.000Z'").run();
      db.prepare("UPDATE queue_transitions SET ts = '2000-01-01T00:00:00.000Z'").run();
      const insert = db.prepare(`INSERT INTO queue_items
        (qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, tier, body, closure_reason, claimed_at)
        VALUES (?, ?, ?, 'alice@product-lab', 'planning@product-lab', 'blocked', 'critical', 'fast', 'ordering', 'escalation', ?)`);
      for (const [id, time] of [["qi-earlier", "2026-11-24T11:00:00.000Z"], ["qi-later", "2026-11-24 12:00:00"]]) {
        insert.run(id, time, time, time);
        db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, actor_session) VALUES (?, ?, 'blocked', 'planning@product-lab')").run(id, time);
      }
      expect(projector.show(view, { limit: 1 }).rows[0]?.qitem_id).toBe(view === "pickup" ? "qi-earlier" : "qi-later");
    },
  );

  it("uses injected pickup Queue facts and preserves the public row and receipt", () => {
    const items = sqliteQueuePorts(db).items;
    vi.spyOn(items, "pickupQueueItemsForView").mockReturnValue([{ qitemId: mintQitemId("injected"), sourceSession: "a@r", destinationSession: "b@r", state: "in-progress", claimedAt: storedTimeOf("bad claim"), lastHeartbeat: null, updatedAt: storedTimeOf("raw update") }]);
    const view = new ViewProjector(new SqliteCustomViews(db), sqliteQueuePorts(db).transitions, items, bus).show("pickup");
    expect(view.rows[0]).toMatchObject({ qitem_id: "injected", source_session: "a@r", destination_session: "b@r", state: "in-progress", claimed_at: "bad claim", last_heartbeat: null, ts_updated: "raw update", pickup_state: "stalled-after-claim" });
    expect(String(view.rows[0]?.pickup_evidence)).toContain("bad claim");
  });
  it("uses injected pod-load Queue facts", () => {
    const items = sqliteQueuePorts(db).items;
    vi.spyOn(items, "podLoadForView").mockReturnValue([{ pod: "injected@r", activeCount: 7 }]);
    const view = new ViewProjector(new SqliteCustomViews(db), sqliteQueuePorts(db).transitions, items, bus).show("pod-load");
    expect(view.rows).toEqual([{ pod: "injected@r", active_count: 7 }]);
  });
  it.each(["pickupQueueItemsForView", "podLoadForView"] as const)("propagates %s errors", (method) => {
    const items = sqliteQueuePorts(db).items;
    vi.spyOn(items, method).mockImplementation(() => { throw new Error("view query unavailable"); });
    expect(() => new ViewProjector(new SqliteCustomViews(db), sqliteQueuePorts(db).transitions, items, bus).show(method === "pickupQueueItemsForView" ? "pickup" : "pod-load")).toThrow("view query unavailable");
  });

  it("uses injected recently-active Queue facts", () => {
    const items = sqliteQueuePorts(db).items;
    vi.spyOn(items, "recentQueueItemsForView").mockReturnValue([{ qitemId: mintQitemId("injected"), sourceSession: "a@r", destinationSession: "b@r", state: "pending", priority: "routine", tier: null, updatedAt: storedTimeOf("raw time"), body: "body" }]);
    const view = new ViewProjector(new SqliteCustomViews(db), sqliteQueuePorts(db).transitions, items, bus).show("recently-active", { rig: "r", limit: 3 });
    expect(view.rows).toEqual([{ qitem_id: "injected", source_session: "a@r", destination_session: "b@r", state: "pending", priority: "routine", tier: null, ts_updated: "raw time", body: "body" }]);
  });
  it("uses injected founder Queue facts", () => {
    const items = sqliteQueuePorts(db).items;
    vi.spyOn(items, "founderQueueItemsForView").mockReturnValue([{ qitemId: mintQitemId("injected"), sourceSession: "a@r", destinationSession: "b@r", state: "pending", priority: "critical", tier: null, updatedAt: storedTimeOf("raw time") }]);
    const view = new ViewProjector(new SqliteCustomViews(db), sqliteQueuePorts(db).transitions, items, bus).show("founder");
    expect(view.rows[0]?.qitem_id).toBe("injected"); expect(view.rows[0]?.ts_updated).toBe("raw time");
  });
  it("uses injected escalation Queue facts", () => {
    const items = sqliteQueuePorts(db).items;
    vi.spyOn(items, "escalationQueueItemsForView").mockReturnValue([{ qitemId: mintQitemId("injected"), sourceSession: "a@r", destinationSession: "b@r", state: "done", closureReason: "escalation", closureTarget: "next", updatedAt: storedTimeOf("raw time") }]);
    const view = new ViewProjector(new SqliteCustomViews(db), sqliteQueuePorts(db).transitions, items, bus).show("escalations");
    expect(view.rows[0]?.qitem_id).toBe("injected"); expect(view.rows[0]?.closure_target).toBe("next");
  });
  it("uses injected held Queue facts", () => {
    const items = sqliteQueuePorts(db).items;
    vi.spyOn(items, "heldQueueItemsForView").mockReturnValue([{ qitemId: mintQitemId("injected"), sourceSession: "a@r", destinationSession: "b@r", state: "blocked", blockedOn: null, updatedAt: storedTimeOf("raw time"), body: "body" }]);
    const view = new ViewProjector(new SqliteCustomViews(db), sqliteQueuePorts(db).transitions, items, bus).show("held");
    expect(view.rows[0]?.qitem_id).toBe("injected"); expect(view.rows[0]?.blocked_on).toBeNull();
  });
  it("propagates built-in Queue port failures", () => {
    const items = sqliteQueuePorts(db).items;
    vi.spyOn(items, "recentQueueItemsForView").mockImplementation(() => { throw new Error("view query unavailable"); });
    expect(() => new ViewProjector(new SqliteCustomViews(db), sqliteQueuePorts(db).transitions, items, bus).show("recently-active")).toThrow("view query unavailable");
  });

  it("show recently-active returns active-state qitems by ts_updated DESC, fixtures excluded", () => {
    const result = projector.show("recently-active");
    expect(result.viewName).toBe("recently-active");
    expect(result.rowCount).toBe(3); // 3 product-lab qitems; fixture excluded
    expect(result.rows.every((r) => !String(r.destination_session).includes("@test-"))).toBe(true);
  });

  it("show founder returns critical-priority OR fast/critical-tier qitems", () => {
    const result = projector.show("founder");
    expect(result.rowCount).toBe(1); // only the critical/fast qitem
    expect(result.rows[0]!.priority).toBe("critical");
  });

  it("show pod-load groups counts by destination_session", () => {
    const result = projector.show("pod-load");
    expect(result.rowCount).toBe(2); // planning@... and delivery@...
    const podMap = new Map<string, number>(result.rows.map((r) => [String(r.pod), Number(r.active_count)]));
    expect(podMap.get("planning@product-lab")).toBe(2);
    expect(podMap.get("delivery@product-lab")).toBe(1);
  });

  it("show held returns blocked qitems", () => {
    const result = projector.show("held");
    expect(result.rowCount).toBe(1);
    expect(result.rows[0]!.state).toBe("blocked");
  });

  it("show escalations returns qitems with closure_reason='escalation'", () => {
    // No escalations in fixture; should return 0.
    const result = projector.show("escalations");
    expect(result.rowCount).toBe(0);
  });

  it("show activity returns recent transitions joined to active qitems", () => {
    const result = projector.show("activity");
    expect(result.rowCount).toBeGreaterThan(0);
    // Each row has a transition_id (from queue_transitions).
    expect(result.rows[0]).toHaveProperty("transition_id");
  });

  it("activity asks the transition port and names a failed read without exposing its details", () => {
    const calls: unknown[] = [];
    const transitions = new Proxy(sqliteQueuePorts(db).transitions, {
      get(target, key, receiver) {
        if (key === "activityForView") return (opts: unknown) => { calls.push(opts); return [{ transitionId: 7, qitemId: "injected", ts: { at: null, text: "bad time" }, state: "blocked", actorSession: "a@r", transitionNote: null, destinationSession: "b@r", sourceSession: "a@r" }]; };
        const value: unknown = Reflect.get(target, key, receiver); return value;
      },
    });
    const projected = new ViewProjector(new SqliteCustomViews(db), transitions, sqliteQueuePorts(db).items, bus, { includeFixtures: true }).show("activity", { rig: "r%_", limit: 3 });
    expect(calls).toEqual([{ rig: "r%_", includeFixtures: true, limit: 3 }]);
    expect(projected.rows).toEqual([{ transition_id: 7, qitem_id: "injected", ts: "bad time", state: "blocked", actor_session: "a@r", transition_note: null, destination_session: "b@r", source_session: "a@r" }]);
    const failed = new Proxy(transitions, { get(target, key, receiver) { if (key === "activityForView") return () => { throw new Error("private /path sqlite detail"); }; const value: unknown = Reflect.get(target, key, receiver); return value; } });
    expect(new ViewProjector(new SqliteCustomViews(db), failed, sqliteQueuePorts(db).items, bus).show("activity")).toMatchObject({ rows: [], rowCount: 0, transitionsUnreadable: "the transition history could not be read" });
  });

  it("activity distinguishes an absent transition table from a broken one", () => {
    db.exec("DROP TABLE queue_transitions");
    const absent = new ViewProjector(new SqliteCustomViews(db), sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, bus).show("activity");
    expect(absent.rows).toEqual([]);
    expect(absent.transitionsUnreadable).toBeUndefined();
    db.exec("CREATE TABLE queue_transitions (transition_id INTEGER)");
    const broken = new ViewProjector(new SqliteCustomViews(db), sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, bus).show("activity");
    expect(broken.rows).toEqual([]);
    expect(broken.transitionsUnreadable).toBe("the transition history could not be read");
  });

  it("includeFixtures (OPENRIG_VIEW_INCLUDE_FIXTURES=1 at the composition root) includes fixture rigs, and the process environment alone does not", () => {
    process.env.OPENRIG_VIEW_INCLUDE_FIXTURES = "1";
    expect(projector.show("recently-active").rowCount).toBe(3); // control: the environment is not read by the domain
    projector = new ViewProjector(new SqliteCustomViews(db), sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, bus, { includeFixtures: true });
    const result = projector.show("recently-active");
    expect(result.rowCount).toBe(4); // including the fixture qitem
  });

  it("show with --rig filter narrows by session-suffix match", () => {
    const result = projector.show("recently-active", { rig: "product-lab" });
    expect(result.rowCount).toBe(3); // all 3 product-lab qitems
  });

  it.each(["dev_team", "dev%team", "dev\\team"])("HTTP rig filter treats %s as a literal session suffix, in recently-active and activity", async (rig) => {
    const exact = [];
    for (const [sourceSession, destinationSession] of [
      [`alice@${rig}`, "bob@elsewhere"],
      ["alice@elsewhere", `bob@${rig}`],
    ] as const) {
      exact.push((await queueRepo.create({ sourceSession, destinationSession, body: "exact rig", nudge: false })).qitemId);
    }
    await queueRepo.create({ sourceSession: "alice@devXteam", destinationSession: "bob@dev-other-team", body: "different rig", nudge: false });
    const app = new Hono<{ Variables: Record<string, unknown> }>();
    app.use("*", async (c, next) => {
      c.set("viewProjector", projector);
      c.set("eventBus", bus);
      await next();
    });
    app.route("/api/views", viewsRoutes());
    // activity has its own rig clause over the transitions join; each row here is one created transition.
    for (const lens of ["recently-active", "activity"]) {
      const response = await app.request(`/api/views/${lens}?rig=${encodeURIComponent(rig)}`);
      expect(response.status).toBe(200);
      const result = (await response.json()) as { rows: Array<{ qitem_id: string }>; rowCount: number };
      expect(result.rows.map((row: { qitem_id: string }) => row.qitem_id).sort()).toEqual(exact.sort());
      expect(result.rowCount).toBe(2);
    }
  });

  it("show <unknown-view> throws view_not_found", () => {
    expect(() => projector.show("nonexistent-view")).toThrow(ViewProjectorError);
  });

  it("registerCustomView accepts arbitrary SQL + lookup works via show", async () => {
    const view = projector.registerCustomView({
      viewName: "all-pending",
      definition: "SELECT qitem_id, destination_session FROM queue_items WHERE state = 'pending'",
      registeredBySession: "operator@rig",
    });
    expect(view.viewId).toMatch(/^[0-9A-Z]{26}$/);
    const result = await projector.show("all-pending");
    expect(result.viewName).toBe("all-pending");
    expect(result.rowCount).toBeGreaterThan(0);
  });

  it("registerCustomView rejects reserved built-in name", () => {
    try {
      projector.registerCustomView({
        viewName: "recently-active",
        definition: "SELECT 1",
        registeredBySession: "operator@rig",
      });
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ViewProjectorError);
      expect((err as ViewProjectorError).code).toBe("view_name_reserved");
    }
  });

  it("registerCustomView re-registration updates definition (not duplicate)", () => {
    const first = projector.registerCustomView({
      viewName: "my-view",
      definition: "SELECT 1 as a",
      registeredBySession: "operator@rig",
    });
    const second = projector.registerCustomView({
      viewName: "my-view",
      definition: "SELECT 2 as b",
      registeredBySession: "operator@rig",
    });
    expect(second.viewId).toBe(first.viewId);
    expect(second.definition).toContain("SELECT 2");
    expect(projector.listCustomViews()).toHaveLength(1);
  });

  it("list returns built-in view names + custom view records", () => {
    projector.registerCustomView({
      viewName: "my-view",
      definition: "SELECT 1",
      registeredBySession: "operator@rig",
    });
    const result = projector.list();
    expect(result.builtIn).toEqual([
      "recently-active",
      "founder",
      "pod-load",
      "escalations",
      "held",
      "activity",
      "pickup",
      "execution",
    ]);
    expect(result.custom).toHaveLength(1);
    expect(result.custom[0]!.viewName).toBe("my-view");
  });

  it("notifyViewChanged persists view.changed for the enclosing drain without direct delivery", () => {
    const captured: unknown[] = [];
    bus.subscribe((e) => captured.push(e));
    projector.notifyViewChanged("recently-active", "queue.created");
    expect(captured).toEqual([]);
    expect(bus.replayAll(0).at(-1)).toMatchObject({
      type: "view.changed",
      viewName: "recently-active",
      cause: "queue.created",
    });
  });
});
