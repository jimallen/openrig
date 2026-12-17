// workspaces-egy6.2: the Hono edge of RouteTimingRecorder. The recorder's own behaviour is proved Hono-free in route-timing-recorder.test.ts.
import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import { RouteTimingRecorder } from "../src/domain/route-timing-recorder.js";
import { createRouteTimingMiddleware } from "../src/middleware/route-timing.js";
import { must } from "./helpers/must.js";

describe("createRouteTimingMiddleware records ONLY expensive routes", () => {
  it("records the expensive route and leaves the cheap route untimed", async () => {
    const recorder = new RouteTimingRecorder();
    const app = new Hono();
    app.use("*", createRouteTimingMiddleware(recorder));
    app.get("/api/ps", (c) => c.json({ ok: true }));
    app.get("/healthz", (c) => c.json({ status: "ok" }));

    await app.request("/api/ps");
    await app.request("/healthz");

    const snap = recorder.snapshot();
    expect(Object.keys(snap)).toEqual(["GET /api/ps"]);
    expect(must(snap["GET /api/ps"]).count).toBe(1);
    expect(must(snap["GET /api/ps"]).lastMs).toBeGreaterThanOrEqual(0);
  });
});
