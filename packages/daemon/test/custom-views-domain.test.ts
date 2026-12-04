import { describe, expect, it, vi } from "vitest";
import { FakeCustomViews } from "./helpers/fake-custom-views.js";
import type { QueueTransitions } from "../src/domain/queue-transition-log.js";
import type { EventBus } from "../src/domain/event-bus.js";
import { ViewProjector } from "../src/domain/view-projector.js";

describe("custom views without a database in the projector", () => {
  it("registers, updates, lists and evaluates a custom view through its port", () => {
    const views = new FakeCustomViews();
    const clock = () => new Date("2001-02-03T04:05:06.000Z");
    const items = { sharesConnectionWith: () => true, pickupQueueItemsForView: vi.fn(), podLoadForView: vi.fn(),
      recentQueueItemsForView: vi.fn(), founderQueueItemsForView: vi.fn(), escalationQueueItemsForView: vi.fn(), heldQueueItemsForView: vi.fn() };
    const projector = new ViewProjector(views, {} as QueueTransitions, items, {} as EventBus, { now: clock });
    const first = projector.registerCustomView({ viewName: "mine", definition: "SELECT 42 AS answer", registeredBySession: "operator@rig" });
    const updated = projector.registerCustomView({ viewName: "mine", definition: "SELECT 42 AS answer", registeredBySession: "next@rig" });
    expect(updated).toMatchObject({ viewId: first.viewId, registeredBySession: "next@rig" });
    expect(projector.list().custom).toEqual([updated]);
    expect(projector.show("mine", { limit: 7 })).toMatchObject({ rows: [{ answer: 42 }], rowCount: 1 });
    expect(views.executed).toEqual([{ definition: "SELECT 42 AS answer", limit: 7 }]);
    expect(projector.getCustomView("mine")?.lastEvaluatedAt).toBe("2001-02-03T04:05:06.000Z");
  });

  it("names query errors through the projector without recording an evaluation", () => {
    const views = new FakeCustomViews();
    const items = { sharesConnectionWith: () => true, pickupQueueItemsForView: vi.fn(), podLoadForView: vi.fn(),
      recentQueueItemsForView: vi.fn(), founderQueueItemsForView: vi.fn(), escalationQueueItemsForView: vi.fn(), heldQueueItemsForView: vi.fn() };
    const projector = new ViewProjector(views, {} as QueueTransitions, items, {} as EventBus);
    const view = projector.registerCustomView({ viewName: "broken", definition: "invalid SQL", registeredBySession: "operator@rig" });
    expect(() => projector.show("broken")).toThrow("custom view 'broken' query failed");
    expect(views.getById(view.viewId)?.lastEvaluatedAt).toBeNull();
  });
});
