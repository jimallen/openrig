// workspaces-egy6.2: the Hono edge of the slow-operation request recorder. The recorder's own behaviour is proved in slow-op-recorder.test.ts, which imports no HTTP framework.
import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { createSlowOpRequestMiddleware } from "../src/middleware/slow-op-request.js";

describe("the slow-operation request middleware", () => {
  // The request-timing MIDDLEWARE CONTRACT, hermetic + deterministic. The prior "real server" form
  // ran the full daemon (event-loop monitor + a globalThis.fetch monkey-patch), which is structurally
  // ambient-fragile under the concurrent-workspace gate: it intermittently returned 200 for an unmatched
  // route (a full-daemon/global-mutation concurrency artifact — NOT the middleware, which is
  // measurement-only). This tests the extracted seam directly, with an INJECTED clock so durations are
  // deterministic (the injectable-clock discipline, third instance after P6-C + VM-005). The "real server
  // actually uses this middleware" enable-path moves to the startup-wiring pin (startup-wiring-pins.test).
  it("composes request timing across health and unmatched routes (hermetic middleware contract)", async () => {
    const requests: { site: string; durationMs: number }[] = [];
    const recorder = { recordRequest(site: string, durationMs: number): void { requests.push({ site, durationMs }); } };
    let clock = 1000;
    const monoClock = { nowMs: (): number => (clock += 5) }; // each nowMs() advances 5ms → one 5ms tick brackets each request

    const app = new Hono();
    app.use("*", createSlowOpRequestMiddleware(recorder, monoClock));
    app.get("/healthz", (c) => c.json({ status: "ok" }));
    // no /definitely-missing route → deterministic 404 (Hono default), never a load-dependent 200

    expect((await app.request("/healthz?probe=1")).status).toBe(200);
    expect((await app.request("/definitely-missing?token=must-not-appear")).status).toBe(404);
    expect(requests.map((request) => request.site)).toEqual(["GET /healthz", "GET /definitely-missing"]);
    // Deterministic durations under the injected clock (start + end = one 5ms tick), no real timer.
    expect(requests.map((request) => request.durationMs)).toEqual([5, 5]);
    // The observer records site + duration only — the query param never leaks.
    expect(JSON.stringify(requests)).not.toContain("must-not-appear");
  });

  // A throwing observer must NEVER replace the route's real status/body (it is isolated in a finally).
  // Hermetic + deterministic — same contract, no full-daemon boot.
  it("isolates a throwing request observer so the route keeps its exact successful status and body (hermetic)", async () => {
    const recorder = { recordRequest(): void { throw new Error("request observer sink failed"); } };
    const app = new Hono();
    app.use("*", createSlowOpRequestMiddleware(recorder, { nowMs: () => 0 }));
    app.get("/healthz", (c) => c.json({ status: "ok" }));

    const res = await app.request("/healthz");
    expect(res.status).toBe(200); // the throw is swallowed at the boundary, not surfaced as a 500
    expect(await res.json()).toMatchObject({ status: "ok" });
    // an unmatched route keeps its exact 404 even though the observer throws on it too
    expect((await app.request("/definitely-missing")).status).toBe(404);
  });
});
