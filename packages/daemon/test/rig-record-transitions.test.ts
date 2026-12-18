import { systemClock } from "../src/adapters/system-clock.js";
import { composeSimulatorLifecycle } from "../src/adapters/sqlite-simulator-lifecycle-composition.js";
// workspaces-pocg.8 F3: the lifecycle transitions of a rig record, pinned through the three entry points that run them BEFORE they move into the
// domain. The delete sequence (read the seats, persist rig.deleted + delete the rig in one transaction, notify subscribers, erase the removed seats'
// simulators) is written at three sites: DELETE /api/rigs/:id, the teardown orchestrator's --delete, and the lifecycle service's release --delete.
// Each must produce the same events, in the same order, with the same notification. Archive and unarchive are written once, in the route.
import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SimulatorLifecycle } from "../src/domain/simulator-lifecycle.js";
import { Reconciler } from "../src/domain/reconciler.js";
import type { PersistedEvent } from "../src/domain/rig-event-types.js";
import { DeliveryGuardError } from "../src/domain/seat-delivery-guard.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
describe("rig record transitions (workspaces-pocg.8 F3 characterization)", () => {
  let db: ReturnType<typeof createFullTestDb>;
  let order: string[];
  let sim: SimulatorLifecycle;
  let setup: ReturnType<typeof createTestApp>;

  beforeEach(() => {
    db = createFullTestDb();
    order = [];
    sim = composeSimulatorLifecycle({ clock: systemClock, db, eventBus: new EventBus(new SqliteRigEventLog(db)) });
    setup = createTestApp(db, { simulatorLifecycle: sim });
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); });

  /** a rig with two seats; every step of a transition is recorded in `order`, and the notifications are collected */
  function watch(rigId: string) {
    const real = sim.seatsForRemoval.bind(sim);
    vi.spyOn(sim, "seatsForRemoval").mockImplementation((id, nodeId) => {
      order.push(`seats-read:${setup.rigRepo.getRig(mintRigId(rigId)) ? "rig-present" : "rig-gone"}`);
      return real(id, nodeId);
    });
    vi.spyOn(sim, "eraseForRemovedSeats").mockImplementation((seats, reason) => {
      order.push(`erase:${reason}:${String(seats.length)}`);
      return Promise.resolve({ status: "ok", outcomes: [] });
    });
    const notified: PersistedEvent[] = [];
    setup.eventBus.subscribe((event) => {
      notified.push(event);
      order.push(`notify:${event.type}:${setup.rigRepo.getRig(mintRigId(rigId)) ? "rig-present" : "rig-gone"}`);
    });
    return notified;
  }
  function seededRig(name = "doomed") {
    const rig = setup.rigRepo.createRig(name);
    setup.rigRepo.addNode(rig.id, mintLogicalId("dev.one"), { runtime: "codex" });
    setup.rigRepo.addNode(rig.id, mintLogicalId("dev.two"), { runtime: "codex" });
    return rig;
  }
  const eventRows = (type: string) => db.prepare("SELECT seq, type, rig_id, created_at, payload FROM events WHERE type = ? ORDER BY seq").all(type) as
    { seq: number; type: string; rig_id: string; created_at: string; payload: string }[];

  const DELETE_SITES: [string, (rigId: string) => Promise<void>][] = [
    ["DELETE /api/rigs/:id", async (rigId) => { expect((await setup.app.request(`/api/rigs/${rigId}`, { method: "DELETE" })).status).toBe(204); }],
    ["the teardown orchestrator with delete", async (rigId) => { expect((await setup.teardownOrchestrator.teardown(mintRigId(rigId), { delete: true })).deleted).toBe(true); }],
    ["the lifecycle service's release with delete", async (rigId) => { expect(await setup.rigLifecycleService.releaseRig(mintRigId(rigId), { delete: true })).toMatchObject({ ok: true, deleted: true }); }],
  ];

  describe.each(DELETE_SITES)("deleting a rig: %s", (_site, run) => {
    it("reads the seats while the rig is still there, persists ONE rig.deleted event, notifies after the rig is gone, then erases the simulators", async () => {
      const rig = seededRig();
      const notified = watch(rig.id);
      await run(rig.id);
      expect(setup.rigRepo.getRig(rig.id)).toBeNull();
      expect(order).toEqual(["seats-read:rig-present", "notify:rig.deleted:rig-gone", "erase:rig_deleted:2"]);
      const rows = eventRows("rig.deleted");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ rig_id: rig.id, type: "rig.deleted" });
      expect(JSON.parse(must(rows[0]).payload)).toEqual({ type: "rig.deleted", rigId: rig.id });
      expect(notified).toEqual([{ type: "rig.deleted", rigId: rig.id, seq: must(rows[0]).seq, createdAt: must(rows[0]).created_at }]);
    });

    it("is one transaction: when the event cannot be written the rig stays, nothing is notified and no simulator is erased", async () => {
      const rig = seededRig();
      const notified = watch(rig.id);
      db.exec("DROP TABLE events");
      db.exec("CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, rig_id TEXT, node_id TEXT, type TEXT NOT NULL CHECK (type != 'rig.deleted'), payload TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
      await run(rig.id).catch(() => undefined);
      expect(setup.rigRepo.getRig(rig.id)).not.toBeNull();
      expect(notified).toEqual([]);
      expect(order.filter((step) => step.startsWith("erase") || step.startsWith("notify"))).toEqual([]);
    });
  });

  describe("the delete route under the seat delivery guard", () => {
    it("runs the whole delete as the guard's lifecycle for the rig's seats, and answers 204", async () => {
      const rig = seededRig("guarded");
      const nodeIds = must(setup.rigRepo.getRig(rig.id)).nodes.map((node) => node.id).sort();
      const guard = composeSeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
      setup.tmuxAdapter.deliveryGuard = guard;
      const leased: string[][] = [];
      vi.spyOn(guard, "lifecycle").mockImplementation((ids, fn) => { leased.push([...ids].sort()); return fn(); });
      expect((await setup.app.request(`/api/rigs/${rig.id}`, { method: "DELETE" })).status).toBe(204);
      expect(leased).toEqual([nodeIds]);
      expect(setup.rigRepo.getRig(rig.id)).toBeNull();
      expect(eventRows("rig.deleted")).toHaveLength(1);
    });
    it("a refusal from the guard is its own typed response, not a 500, and the rig stays", async () => {
      const rig = seededRig("refused");
      const guard = composeSeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
      setup.tmuxAdapter.deliveryGuard = guard;
      vi.spyOn(guard, "lifecycle").mockRejectedValue(new DeliveryGuardError("seat_busy", "a message is in flight"));
      const res = await setup.app.request(`/api/rigs/${rig.id}`, { method: "DELETE" });
      expect({ status: res.status, body: await res.json() }).toEqual({ status: 409, body: { ok: false, code: "seat_busy", error: "a message is in flight" } });
      expect(setup.rigRepo.getRig(rig.id)).not.toBeNull();
    });
    // verify-qa F1 (2026-11-23): the base reads the seats BEFORE the guard wait; reading them inside the guard erased a seat added during the wait.
    it("fixes the set of seats to erase BEFORE it waits for the guard: a seat added during the wait keeps its simulator", async () => {
      const rig = seededRig("racing");
      watch(rig.id);
      const guard = composeSeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
      setup.tmuxAdapter.deliveryGuard = guard;
      let added = false;
      vi.spyOn(guard, "lifecycle").mockImplementation((_ids, fn) => {
        order.push("guard-entered");
        if (!added) {
          added = true;
          setup.rigRepo.addNode(rig.id, mintLogicalId("dev.added-during-the-wait"), { runtime: "codex" });
        }
        return fn();
      });
      expect((await setup.app.request(`/api/rigs/${rig.id}`, { method: "DELETE" })).status).toBe(204);
      // workspaces-jjsga F265: DELETE re-reads nodes after the guard wait and acquires the newly added seat too,
      // while OF-208 still erases only the 2 seats read before the wait.
      expect(order.filter((step) => !step.startsWith("notify:"))).toEqual(["seats-read:rig-present", "guard-entered", "guard-entered", "erase:rig_deleted:2"]);
    });
    // verify-qa F2: a failed seat read is outside the route's try at the base, so it is the app's own 500, not the route's JSON.
    it.each([["with a seat delivery guard", true], ["without one", false]])("a failed read of the seats is the app's own plain 500, not 'delete failed' (%s)", async (_label, withGuard) => {
      const rig = seededRig("unreadable");
      if (withGuard) setup.tmuxAdapter.deliveryGuard = composeSeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
      vi.spyOn(sim, "seatsForRemoval").mockImplementation(() => { throw new Error("seat read failed"); });
      const erase = vi.spyOn(sim, "eraseForRemovedSeats");
      const res = await setup.app.request(`/api/rigs/${rig.id}`, { method: "DELETE" });
      expect({ status: res.status, type: res.headers.get("content-type"), body: await res.text() }).toEqual({ status: 500, type: "text/plain; charset=UTF-8", body: "Internal Server Error" });
      expect(setup.rigRepo.getRig(rig.id)).not.toBeNull();
      expect(erase).not.toHaveBeenCalled();
    });
    it("any other failure is 500 'delete failed'", async () => {
      const rig = seededRig("broken");
      db.exec("DROP TABLE events");
      db.exec("CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, rig_id TEXT, node_id TEXT, type TEXT NOT NULL CHECK (type != 'rig.deleted'), payload TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
      const res = await setup.app.request(`/api/rigs/${rig.id}`, { method: "DELETE" });
      expect({ status: res.status, body: await res.json() }).toEqual({ status: 500, body: { error: "delete failed" } });
    });
  });

  describe("deleting a rig that is not there", () => {
    it("the route answers 204 and writes and notifies nothing", async () => {
      const notified = watch("nope");
      expect((await setup.app.request("/api/rigs/nope", { method: "DELETE" })).status).toBe(204);
      expect(eventRows("rig.deleted")).toEqual([]);
      expect(notified).toEqual([]);
      expect(order).toEqual([]);
    });
  });

  describe("archiving", () => {
    const archive = (rigId: string, body: unknown = {}) => setup.app.request(`/api/rigs/${rigId}/archive`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const show = async (r: Response) => ({ status: r.status, body: await r.json() });

    it("a rig that is not there is 404 'rig not found'", async () => {
      expect(await show(await archive("nope"))).toEqual({ status: 404, body: { error: "rig not found" } });
    });

    it("commits the rig.archived event with the flag, reconciles, THEN notifies; archived is false and nothing more is written the second time", async () => {
      const rig = seededRig("to-archive");
      const notified = watch(rig.id);
      vi.spyOn(Reconciler.prototype, "reconcileArchivedRigs").mockImplementation(() => { order.push("reconcile"); return Promise.resolve({ checked: 0, detached: 0, errors: [] }); });
      expect(await show(await archive(rig.id))).toEqual({ status: 200, body: { ok: true, rigId: rig.id, archived: true } });
      expect(order).toEqual(["reconcile", "notify:rig.archived:rig-present"]);
      expect(eventRows("rig.archived")).toHaveLength(1);
      expect(notified).toEqual([{ type: "rig.archived", rigId: rig.id, seq: must(eventRows("rig.archived")[0]).seq, createdAt: must(eventRows("rig.archived")[0]).created_at }]);
      expect(setup.rigRepo.getRigSummaries({ archivedOnly: true }).map((r) => r.id)).toContain(rig.id);
      order.length = 0;
      expect(await show(await archive(rig.id))).toEqual({ status: 200, body: { ok: true, rigId: rig.id, archived: false } });
      expect(order).toEqual([]);
      expect(eventRows("rig.archived")).toHaveLength(1);
    });

    it("force is only an exact true: an unreadable body, 'true' and 1 do not force a running rig", async () => {
      const rig = setup.rigRepo.createRig("forced-rig");
      const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.live"), { runtime: "codex" });
      const session = setup.sessionRegistry.registerSession(node.id, mintSessionName("dev-live@forced-rig"));
      forceSessionStatus(setup.sessionRegistry, session.id, "running");
      seedSeatBinding(setup.sessionRegistry, node.id, { tmuxSession: session.sessionName, tmuxPane: "%1", attachmentType: "tmux" });
      expect((await setup.app.request(`/api/rigs/${rig.id}/archive`, { method: "POST", body: "not json" })).status).toBe(409);
      expect((await archive(rig.id, { force: "true" })).status).toBe(409);
      expect((await archive(rig.id, { force: 1 })).status).toBe(409);
      expect((await archive(rig.id, { force: true })).status).toBe(200);
    });

    it("a rig with a running seat is refused with the fact, the consequence and the action, and nothing is written; force archives it", async () => {
      const rig = setup.rigRepo.createRig("busy-rig");
      const node = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.live"), { runtime: "codex" });
      const session = setup.sessionRegistry.registerSession(node.id, mintSessionName("dev-live@busy-rig"));
      forceSessionStatus(setup.sessionRegistry, session.id, "running");
      seedSeatBinding(setup.sessionRegistry, node.id, { tmuxSession: session.sessionName, tmuxPane: "%1", attachmentType: "tmux" });
      const notified = watch(rig.id);
      const refused = await show(await archive(rig.id));
      expect(refused.status).toBe(409);
      expect(refused.body).toEqual({ error: {
        fact: "Rig 'busy-rig' is running (it has live sessions).",
        consequence: "Archiving it would hide a rig with running seats from the default view.",
        action: `Stop it first ('rig down ${rig.id}'), or re-run with --force to archive anyway.`,
      } });
      expect(eventRows("rig.archived")).toEqual([]);
      expect(notified).toEqual([]);
      expect(setup.rigRepo.getRigSummaries({ archivedOnly: true })).toEqual([]);
      expect((await archive(rig.id, { force: true })).status).toBe(200);
      expect(eventRows("rig.archived")).toHaveLength(1);
    });

    it("a failed best-effort reconcile does not fail the archive", async () => {
      const rig = seededRig("reconcile-fails");
      vi.spyOn(Reconciler.prototype, "reconcileArchivedRigs").mockRejectedValue(new Error("probe exploded"));
      expect(await show(await archive(rig.id))).toEqual({ status: 200, body: { ok: true, rigId: rig.id, archived: true } });
    });

    it("a notification that throws after the commit is 500 'archive failed', and the archive stays committed", async () => {
      const rig = seededRig("notify-fails");
      vi.spyOn(setup.eventBus, "notifySubscribers").mockImplementation(() => { throw new Error("fanout broke"); });
      expect(await show(await archive(rig.id))).toEqual({ status: 500, body: { error: "archive failed" } });
      expect(eventRows("rig.archived")).toHaveLength(1);
      expect(setup.rigRepo.getRigSummaries({ archivedOnly: true }).map((r) => r.id)).toContain(rig.id);
    });
  });

  describe("unarchiving", () => {
    const post = (verb: string, rigId: string) => setup.app.request(`/api/rigs/${rigId}/${verb}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const show = async (r: Response) => ({ status: r.status, body: await r.json() });

    it("a rig that is not there is 404 'rig not found'", async () => {
      expect(await show(await post("unarchive", "nope"))).toEqual({ status: 404, body: { error: "rig not found" } });
    });

    it("restores the rig with ONE rig.unarchived event and one notification; unarchived is false and nothing more is written when it was not archived", async () => {
      const rig = seededRig("back-again");
      await post("archive", rig.id);
      const notified = watch(rig.id);
      expect(await show(await post("unarchive", rig.id))).toEqual({ status: 200, body: { ok: true, rigId: rig.id, unarchived: true } });
      expect(eventRows("rig.unarchived")).toHaveLength(1);
      expect(notified).toEqual([{ type: "rig.unarchived", rigId: rig.id, seq: must(eventRows("rig.unarchived")[0]).seq, createdAt: must(eventRows("rig.unarchived")[0]).created_at }]);
      expect(setup.rigRepo.getRigSummaries({ archivedOnly: true })).toEqual([]);
      expect(await show(await post("unarchive", rig.id))).toEqual({ status: 200, body: { ok: true, rigId: rig.id, unarchived: false } });
      expect(eventRows("rig.unarchived")).toHaveLength(1);
    });
  });
});
