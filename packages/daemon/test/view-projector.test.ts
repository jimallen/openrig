import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
import { composeViewProjector, SqliteCustomViews } from "../src/adapters/sqlite-custom-views.js";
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
import { sqliteQueuePorts, composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import {
  ViewProjector,
  ViewProjectorError,
  BUILT_IN_VIEW_NAMES,
} from "../src/domain/view-projector.js";
import type { ExecutionViewDeps } from "../src/domain/execution-view.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { parseInstant, storedTimeOf } from "../src/domain/time-values.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { must } from "./helpers/must.js";

describe("ViewProjector (PL-004 Phase B; L5 read-only projections)", () => {
  let db: Database.Database;
  let bus: EventBus;
  let queueRepo: ComposedQueueRepository;
  let projector: ViewProjector;

  beforeEach(async () => {
    db = createDb();
    migrate(db, [coreSchema, eventsSchema, queueItemsSchema, queueTransitionsSchema, viewsCustomSchema]);
    bus = new EventBus(new SqliteRigEventLog(db));
    queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock });
    projector = composeViewProjector(db, sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, { clock: systemClock });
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
    delete process.env["OPENRIG_VIEW_INCLUDE_FIXTURES"];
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
      expect(projector.show(view, { limit: 1 }).rows[0]?.["qitem_id"]).toBe(view === "pickup" ? "qi-earlier" : "qi-later");
    },
  );

  it("uses injected pickup Queue facts and preserves the public row and receipt", () => {
    const items = sqliteQueuePorts(db).items;
    vi.spyOn(items, "pickupQueueItemsForView").mockReturnValue([{ qitemId: mintQitemId("injected"), sourceSession: "a@r", destinationSession: "b@r", state: "in-progress", claimedAt: storedTimeOf("bad claim"), lastHeartbeat: null, updatedAt: storedTimeOf("raw update") }]);
    const view = composeViewProjector(db, sqliteQueuePorts(db).transitions, items, { clock: systemClock }).show("pickup");
    expect(view.rows[0]).toMatchObject({ qitem_id: "injected", source_session: "a@r", destination_session: "b@r", state: "in-progress", claimed_at: "bad claim", last_heartbeat: null, ts_updated: "raw update", pickup_state: "stalled-after-claim" });
    expect(String(view.rows[0]?.["pickup_evidence"])).toContain("bad claim");
  });
  it("does not mistake the claim transition for progress in the pickup view", () => {
    const items = sqliteQueuePorts(db).items;
    vi.spyOn(items, "pickupQueueItemsForView").mockReturnValue([{ qitemId: mintQitemId("claim-skew"), sourceSession: "a@r", destinationSession: "b@r", state: "in-progress", claimedAt: storedTimeOf("2026-08-29T21:50:00.000Z"), lastHeartbeat: null, updatedAt: storedTimeOf("2026-08-29T21:50:00.000Z") }]);
    const transitions = sqliteQueuePorts(db).transitions;
    vi.spyOn(transitions, "motionAfterClaim").mockReturnValue(0);
    vi.spyOn(transitions, "lastMeaningfulOf").mockReturnValue({ id: 1, at: storedTimeOf("2026-08-29T21:50:00.002Z") });
    const isClaim = vi.spyOn(transitions, "isClaimTransition").mockReturnValueOnce(true).mockReturnValueOnce(false);
    const view = composeViewProjector(db, transitions, items, { clock: { now: () => parseInstant("2026-08-29T22:00:00.000Z") } });
    expect(view.show("pickup").rows[0]?.["pickup_state"]).toBe("stalled-after-claim");
    expect(view.show("pickup").rows[0]?.["pickup_state"]).toBe("working");
    expect(isClaim).toHaveBeenCalledTimes(2);
  });
  it("uses injected pod-load Queue facts", () => {
    const items = sqliteQueuePorts(db).items;
    vi.spyOn(items, "podLoadForView").mockReturnValue([{ pod: "injected@r", activeCount: 7 }]);
    const view = composeViewProjector(db, sqliteQueuePorts(db).transitions, items, { clock: systemClock }).show("pod-load");
    expect(view.rows).toEqual([{ pod: "injected@r", active_count: 7 }]);
  });
  it.each(["pickupQueueItemsForView", "podLoadForView"] as const)("propagates %s errors", (method) => {
    const items = sqliteQueuePorts(db).items;
    vi.spyOn(items, method).mockImplementation(() => { throw new Error("view query unavailable"); });
    expect(() => composeViewProjector(db, sqliteQueuePorts(db).transitions, items, { clock: systemClock }).show(method === "pickupQueueItemsForView" ? "pickup" : "pod-load")).toThrow("view query unavailable");
  });

  it("uses injected recently-active Queue facts", () => {
    const items = sqliteQueuePorts(db).items;
    vi.spyOn(items, "recentQueueItemsForView").mockReturnValue([{ qitemId: mintQitemId("injected"), sourceSession: "a@r", destinationSession: "b@r", state: "pending", priority: "routine", tier: null, updatedAt: storedTimeOf("raw time"), body: "body" }]);
    const view = composeViewProjector(db, sqliteQueuePorts(db).transitions, items, { clock: systemClock }).show("recently-active", { rig: "r", limit: 3 });
    expect(view.rows).toEqual([{ qitem_id: "injected", source_session: "a@r", destination_session: "b@r", state: "pending", priority: "routine", tier: null, ts_updated: "raw time", body: "body" }]);
  });
  it("uses injected founder Queue facts", () => {
    const items = sqliteQueuePorts(db).items;
    vi.spyOn(items, "founderQueueItemsForView").mockReturnValue([{ qitemId: mintQitemId("injected"), sourceSession: "a@r", destinationSession: "b@r", state: "pending", priority: "critical", tier: null, updatedAt: storedTimeOf("raw time") }]);
    const view = composeViewProjector(db, sqliteQueuePorts(db).transitions, items, { clock: systemClock }).show("founder");
    expect(view.rows[0]?.["qitem_id"]).toBe("injected"); expect(view.rows[0]?.["ts_updated"]).toBe("raw time");
  });
  it("uses injected escalation Queue facts", () => {
    const items = sqliteQueuePorts(db).items;
    vi.spyOn(items, "escalationQueueItemsForView").mockReturnValue([{ qitemId: mintQitemId("injected"), sourceSession: "a@r", destinationSession: "b@r", state: "done", closureReason: "escalation", closureTarget: "next", updatedAt: storedTimeOf("raw time") }]);
    const view = composeViewProjector(db, sqliteQueuePorts(db).transitions, items, { clock: systemClock }).show("escalations");
    expect(view.rows[0]?.["qitem_id"]).toBe("injected"); expect(view.rows[0]?.["closure_target"]).toBe("next");
  });
  it("uses injected held Queue facts", () => {
    const items = sqliteQueuePorts(db).items;
    vi.spyOn(items, "heldQueueItemsForView").mockReturnValue([{ qitemId: mintQitemId("injected"), sourceSession: "a@r", destinationSession: "b@r", state: "blocked", blockedOn: null, updatedAt: storedTimeOf("raw time"), body: "body" }]);
    const view = composeViewProjector(db, sqliteQueuePorts(db).transitions, items, { clock: systemClock }).show("held");
    expect(view.rows[0]?.["qitem_id"]).toBe("injected"); expect(view.rows[0]?.["blocked_on"]).toBeNull();
  });
  it("propagates built-in Queue port failures", () => {
    const items = sqliteQueuePorts(db).items;
    vi.spyOn(items, "recentQueueItemsForView").mockImplementation(() => { throw new Error("view query unavailable"); });
    expect(() => composeViewProjector(db, sqliteQueuePorts(db).transitions, items, { clock: systemClock }).show("recently-active")).toThrow("view query unavailable");
  });

  it("show recently-active returns active-state qitems by ts_updated DESC, fixtures excluded", () => {
    const result = projector.show("recently-active");
    expect(result.viewName).toBe("recently-active");
    expect(result.rowCount).toBe(3); // 3 product-lab qitems; fixture excluded
    expect(result.rows.every((r) => !String(r["destination_session"]).includes("@test-"))).toBe(true);
  });

  it("show founder returns critical-priority OR fast/critical-tier qitems", () => {
    const result = projector.show("founder");
    expect(result.rowCount).toBe(1); // only the critical/fast qitem
    expect(must(result.rows[0])["priority"]).toBe("critical");
  });

  it("show pod-load groups counts by destination_session", () => {
    const result = projector.show("pod-load");
    expect(result.rowCount).toBe(2); // planning@... and delivery@...
    const podMap: Map<string, number> = new Map(result.rows.map((r) => [String(r["pod"]), Number(r["active_count"])]));
    expect(podMap.get("planning@product-lab")).toBe(2);
    expect(podMap.get("delivery@product-lab")).toBe(1);
  });

  it("show held returns blocked qitems", () => {
    const result = projector.show("held");
    expect(result.rowCount).toBe(1);
    expect(must(result.rows[0])["state"]).toBe("blocked");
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
    const projected = composeViewProjector(db, transitions, sqliteQueuePorts(db).items, { includeFixtures: true, clock: systemClock }).show("activity", { rig: "r%_", limit: 3 });
    expect(calls).toEqual([{ rig: "r%_", includeFixtures: true, limit: 3 }]);
    expect(projected.rows).toEqual([{ transition_id: 7, qitem_id: "injected", ts: "bad time", state: "blocked", actor_session: "a@r", transition_note: null, destination_session: "b@r", source_session: "a@r" }]);
    const failed = new Proxy(transitions, { get(target, key, receiver) { if (key === "activityForView") return () => { throw new Error("private /path sqlite detail"); }; const value: unknown = Reflect.get(target, key, receiver); return value; } });
    expect(composeViewProjector(db, failed, sqliteQueuePorts(db).items, { clock: systemClock }).show("activity")).toMatchObject({ rows: [], rowCount: 0, transitionsUnreadable: "the transition history could not be read" });
  });

  it("activity distinguishes an absent transition table from a broken one", () => {
    db.exec("DROP TABLE queue_transitions");
    const absent = composeViewProjector(db, sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, { clock: systemClock }).show("activity");
    expect(absent.rows).toEqual([]);
    expect(absent.transitionsUnreadable).toBeUndefined();
    db.exec("CREATE TABLE queue_transitions (transition_id INTEGER)");
    const broken = composeViewProjector(db, sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, { clock: systemClock }).show("activity");
    expect(broken.rows).toEqual([]);
    expect(broken.transitionsUnreadable).toBe("the transition history could not be read");
  });

  it("includeFixtures (OPENRIG_VIEW_INCLUDE_FIXTURES=1 at the composition root) includes fixture rigs, and the process environment alone does not", () => {
    process.env["OPENRIG_VIEW_INCLUDE_FIXTURES"] = "1";
    expect(projector.show("recently-active").rowCount).toBe(3); // control: the environment is not read by the domain
    projector = composeViewProjector(db, sqliteQueuePorts(db).transitions, sqliteQueuePorts(db).items, { includeFixtures: true, clock: systemClock });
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
    const app: Hono<{ Variables: Record<string, unknown> }> = new Hono();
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
      const result = (await response.json()) as { rows: { qitem_id: string }[]; rowCount: number };
      expect(result.rows.map((row: { qitem_id: string }) => row.qitem_id).sort()).toEqual(exact.sort());
      expect(result.rowCount).toBe(2);
    }
  });

  it("show <unknown-view> throws view_not_found", () => {
    expect(() => projector.show("nonexistent-view")).toThrow(ViewProjectorError);
  });

  it("registerCustomView accepts a SELECT + lookup works via show", async () => {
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

  it("a commented read-only CTE remains a usable custom view", async () => {
    projector.registerCustomView({
      viewName: "cte",
      definition: "/* view definition */ WITH rows AS (SELECT 1 AS value) SELECT value FROM rows",
      registeredBySession: "operator@rig",
    });
    expect((await projector.show("cte")).rows).toEqual([{ value: 1 }]);
  });

  it.each([
    ["delete", "DELETE FROM custom_view_probe RETURNING id -- limit"],
    ["cte delete", "WITH rows AS (SELECT 1) DELETE FROM custom_view_probe RETURNING id -- limit"],
    ["update", "UPDATE custom_view_probe SET id = 2 RETURNING id -- limit"],
    ["insert", "INSERT INTO custom_view_probe VALUES (2) RETURNING id -- limit"],
    ["schema", "CREATE TABLE custom_view_extra (id INTEGER)"],
    ["pragma write", "PRAGMA user_version = 7"],
    ["pragma optimize", "/* ordinary comment */ PRAGMA optimize"],
    ["attach", "ATTACH DATABASE ':memory:' AS custom_view_attached"],
    ["chained", "SELECT id FROM custom_view_probe; DELETE FROM custom_view_probe"],
  ])("registration refuses %s definitions", (_name, definition) => {
    db.exec("CREATE TABLE custom_view_probe (id INTEGER)");
    db.prepare("INSERT INTO custom_view_probe VALUES (1)").run();
    let failure: unknown;
    try { projector.registerCustomView({ viewName: "unsafe", definition, registeredBySession: "operator@rig" }); }
    catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(ViewProjectorError);
    expect((failure as ViewProjectorError).code).toBe(_name === "chained" ? "view_definition_invalid" : "view_definition_not_read_only");
    expect(projector.getCustomView("unsafe")).toBeNull();
    expect(db.prepare("SELECT id FROM custom_view_probe").all()).toEqual([{ id: 1 }]);
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 0 });
    expect(db.prepare("PRAGMA database_list").all()).not.toContainEqual(expect.objectContaining({ name: "custom_view_attached" }));
  });

  it.each([
    ["delete", "DELETE FROM custom_view_probe RETURNING id -- limit"],
    ["cte delete", "WITH rows AS (SELECT 1) DELETE FROM custom_view_probe RETURNING id -- limit"],
    ["schema", "DROP TABLE custom_view_probe -- limit"],
    ["pragma write", "PRAGMA user_version = 7 -- limit"],
    ["pragma optimize", "/* ordinary comment */ PRAGMA optimize"],
    ["attach", "ATTACH DATABASE ':memory:' AS custom_view_attached -- limit"],
    ["chained", "SELECT id FROM custom_view_probe; DELETE FROM custom_view_probe"],
  ])("a stored %s definition cannot execute", async (name, definition) => {
    db.exec("CREATE TABLE custom_view_probe (id INTEGER)");
    db.prepare("INSERT INTO custom_view_probe VALUES (1)").run();
    db.prepare("INSERT INTO views_custom (view_id, view_name, definition, registered_by_session, registered_at) VALUES (?, ?, ?, ?, ?)")
      .run("legacy-unsafe", "legacy-unsafe", definition, "operator@rig", "2026-12-15T00:00:00.000Z");
    let failure: unknown;
    try { await projector.show("legacy-unsafe"); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(ViewProjectorError);
    expect((failure as ViewProjectorError).code).toBe(name === "chained" ? "view_definition_invalid" : "view_definition_not_read_only");
    expect(db.prepare("SELECT id FROM custom_view_probe").all()).toEqual([{ id: 1 }]);
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 0 });
    expect(db.prepare("PRAGMA database_list").all()).not.toContainEqual(expect.objectContaining({ name: "custom_view_attached" }));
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
    expect(must(result.custom[0]).viewName).toBe("my-view");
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

  it("R49c: pickup view coerces non-string destinationSession before querying seatActivity", () => {
    const seenSessions: unknown[] = [];
    const customItems = sqliteQueuePorts(db).items;
    const rawValues: unknown[] = [123, true, { x: 1 }, null, undefined, "dev@rig"];
    const fakeItems = {
      ...customItems,
      pickupQueueItemsForView: () => rawValues.map((val, i) => ({
        qitemId: mintQitemId(`qitem-r49c-${String(i)}`),
        sourceSession: "exec@rig",
        destinationSession: val as string,
        state: "in-progress",
        claimedAt: storedTimeOf("2026-05-03T08:00:00.000Z"),
        lastHeartbeat: null,
        updatedAt: storedTimeOf("2026-05-03T08:00:00.000Z"),
      })),
    };
    const p = new ViewProjector(
      new SqliteCustomViews(db),
      sqliteQueuePorts(db).transitions,
      fakeItems,
      { persistViewChanged: () => { return; } }, { clock: systemClock },
    );
    p.setExecutionDeps(stubOf<ExecutionViewDeps>({ clock: queueClock(() => new Date()),
      seatActivity: {
        getSeatStateBySession: (session: string) => { seenSessions.push(session); return null; },
      },
    }));
    p.show("pickup");
    expect(seenSessions).toEqual(["123", "true", "[object Object]", "null", "undefined", "dev@rig"]);
  });
});
