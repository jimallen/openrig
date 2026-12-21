import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import { activityRoutes } from "../src/routes/activity.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import type { EventBus } from "../src/domain/event-bus.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";
import { occupantGeneration } from "../src/domain/occupant-generation.js";

// OPR.0.5.5.19 AM-R18 — the push substrate: the oracle EMITS arbitrated state changes
// onto the event bus. Change-notification only — the payload carries identity + seq,
// never a second activity derivation; the view rehydrates from /api/ps (the desk-accepted
// shape). The TUI reads these from the durable GET /api/events (events-route.test.ts);
// workspaces-2ml retired the activity-only relay GET /api/activity/events, pinned gone below.

const SEAT = "node-ev-1";
const SESSION = "dev50-qa@v-openrig-build";

function makeSvc(emit: ReturnType<typeof vi.fn<EventBus["emit"]>>, clock: { now: number }) {
  const svc = new SeatActivityService({
    tmux: { readPaneLastActivity: () => Promise.resolve(null) },
    defaultWindowSeconds: 3,
    clock: { now: () => c1InstantOf((() => new Date(clock.now))()) },
    eventBus: stubOf<EventBus>({ emit }),
  });
  svc.declareRungInventory({ seatNodeId: mintNodeId(SEAT), sessionName: mintSessionName(SESSION) }, {
    adapterId: "claude-code-adapter", runtime: "claude-code",
    rungs: [{ rung: "lifecycle-hooks", lifecycleCoverage: "full", initialTrust: "authoritative" }],
  });
  return svc;
}

describe("S19 AM-R18 — the oracle emits arbitrated state changes", () => {
  it("a transition emits seat.activity_changed with seat identity + monotonic seq (notification, not derivation)", () => {
    const emit = vi.fn<EventBus["emit"]>();
    const clock = { now: 7_000_000 };
    const svc = makeSvc(emit, clock);
    svc.reportEvidence({
      seatNodeId: mintNodeId(SEAT), sessionName: SESSION, rung: "lifecycle-hooks", sourceId: "claude-code:hooks",
      seq: 1, observedAt: new Date(clock.now).toISOString(), activity: "working",
    });
    const calls = emit.mock.calls.map((c) => c[0] as { type: string; seatNodeId?: string; seq?: number });
    const changed = calls.filter((e) => e.type === "seat.activity_changed");
    expect(changed).toHaveLength(1);
    expect(must(changed[0]).seatNodeId).toBe(SEAT);
    expect(must(changed[0]).seq).toBe(1);
  });

  it("a NON-transition (same state re-reported) emits nothing — pushes fire on change only", () => {
    const emit = vi.fn();
    const clock = { now: 7_000_000 };
    const svc = makeSvc(emit, clock);
    svc.reportEvidence({ seatNodeId: mintNodeId(SEAT), sessionName: SESSION, rung: "lifecycle-hooks", sourceId: "claude-code:hooks", seq: 1, observedAt: new Date(clock.now).toISOString(), activity: "working" });
    emit.mockClear();
    svc.reportEvidence({ seatNodeId: mintNodeId(SEAT), sessionName: SESSION, rung: "lifecycle-hooks", sourceId: "claude-code:hooks", seq: 2, observedAt: new Date(clock.now).toISOString(), activity: "working" });
    expect(emit.mock.calls.filter((c) => (c[0] as { type: string }).type === "seat.activity_changed")).toHaveLength(0);
  });

  it("an occupant swap emits the change event too (the swap is a visible push)", () => {
    const emit = vi.fn();
    const clock = { now: 7_000_000 };
    const svc = makeSvc(emit, clock);
    svc.reportEvidence({ seatNodeId: mintNodeId(SEAT), sessionName: SESSION, rung: "lifecycle-hooks", sourceId: "claude-code:hooks", seq: 1, observedAt: new Date(clock.now).toISOString(), activity: "working" });
    emit.mockClear();
    svc.declareOccupantSwap(mintNodeId(SEAT), occupantGeneration("gen-next"));
    expect(emit.mock.calls.some((c) => (c[0] as { type: string }).type === "seat.activity_changed")).toBe(true);
  });
});

// workspaces-2ml: the TUI listens to the daemon's durable /api/events stream since workspaces-di2 (which carries these
// activity notifications with every other change, seq ids and Last-Event-ID replay), so the activity-only relay is retired.
// The rows that pinned its delivery live on in events-route.test.ts, against /api/events.
describe("workspaces-2ml: the activity relay GET /api/activity/events is retired", () => {
  it("is not served, and opens no subscription on the bus", async () => {
    const subscribers: Set<(e: unknown) => void> = new Set();
    const bus = { subscribe: (cb: (e: unknown) => void) => { subscribers.add(cb); return () => { subscribers.delete(cb); }; } };
    const app: Hono<{ Variables: { eventBus: typeof bus } }> = new Hono();
    app.use("*", async (c, next) => { c.set("eventBus", bus); await next(); });
    app.route("/api/activity", activityRoutes);
    const res = await app.request("/api/activity/events");
    expect(res.status).toBe(404);
    expect(subscribers.size).toBe(0);
  });
});
