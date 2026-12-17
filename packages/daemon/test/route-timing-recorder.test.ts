import { describe, it, expect } from "vitest";
import {
  RouteTimingRecorder,
  expensiveRouteLabel,
} from "../src/domain/route-timing-recorder.js";
import { must } from "./helpers/must.js";

describe("expensiveRouteLabel", () => {
  it("labels the four expensive topology routes", () => {
    expect(expensiveRouteLabel("GET", "/api/ps")).toBe("GET /api/ps");
    expect(expensiveRouteLabel("GET", "/api/rigs/summary")).toBe("GET /api/rigs/summary");
    expect(expensiveRouteLabel("GET", "/api/rigs/abc-123/graph")).toBe("GET /api/rigs/:id/graph");
    expect(expensiveRouteLabel("GET", "/api/rigs/abc-123/nodes")).toBe("GET /api/rigs/:id/nodes");
  });

  it("returns null for cheap routes, sub-paths, and non-GET verbs", () => {
    expect(expensiveRouteLabel("GET", "/healthz")).toBeNull();
    expect(expensiveRouteLabel("GET", "/api/rigs")).toBe("GET /api/rigs");
    expect(expensiveRouteLabel("GET", "/api/rigs/abc-123")).toBeNull();
    expect(expensiveRouteLabel("GET", "/api/rigs/abc/nodes/deep")).toBeNull();
    expect(expensiveRouteLabel("POST", "/api/ps")).toBeNull();
  });
});

describe("RouteTimingRecorder rolling last / max / count", () => {
  it("tracks last, max, and count per label", () => {
    const r = new RouteTimingRecorder();
    r.record("GET /api/ps", 10);
    r.record("GET /api/ps", 30);
    r.record("GET /api/ps", 20);
    expect(r.snapshot()["GET /api/ps"]).toEqual({ lastMs: 20, maxMs: 30, count: 3 });
  });

  it("snapshot returns an isolated copy (mutation-safe)", () => {
    const r = new RouteTimingRecorder();
    r.record("GET /api/ps", 5);
    const snap = r.snapshot();
    must(snap["GET /api/ps"]).maxMs = 999;
    expect(must(r.snapshot()["GET /api/ps"]).maxMs).toBe(5);
  });
});
