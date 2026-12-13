// OPR.0.4.3.02, carried by workspaces-06u5: the state-mutating session-admin POSTs (reconcile / clear-attention) and their sibling
// resume-token write and preview read were guarded by the terminal bearer (terminalAuthGuard). Since workspaces-06u5 (Jim, 2026-12-03:
// "Trust the tailnet"; "writes and reads need no token") the guard is the peer-trust gate createApp mounts on "*": an outside peer is
// refused 403 outside_tailnet before the handler runs, and a trusted peer reaches it with no token. These rows mount that real gate in
// front of the real routes and hand each request a socket. They replace the 401 / wrong-bearer / correct-bearer / null-token rows.

import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import { sessionAdminRoutes } from "../src/routes/sessions.js";
import { peerTrustGateMiddleware } from "../src/middleware/peer-trust-gate.js";

const THIS_HOST_TAILNET = "100.64.7.8";
const socket = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress, localAddress: THIS_HOST_TAILNET } }, outgoing: {} });
const OUTSIDE = socket("192.168.1.20");
const TRUSTED = [["this host", socket(THIS_HOST_TAILNET)], ["another tailnet host", socket("100.64.0.9")]] as const;

// Minimal per-route dep stubs: just enough for each handler to reach a deterministic ok:true (200) once the gate admits the request.
function stubDeps(calls: string[]) {
  return {
    sessionReconciler: { reconcileSession: () => { calls.push("reconcile"); return Promise.resolve({ ok: true, sessionName: "dev1-impl@test-rig", projectionDrift: [], continuity: "unverified" }); } },
    podInstantiator: {}, // presence-checked only
    seatAttentionReconciler: { clearAttention: () => { calls.push("clear-attention"); return Promise.resolve({ ok: true, from: "attention_required", clearedBy: "evidence" }); } },
    rigLifecycleService: { unclaimSession: () => Promise.resolve({ ok: true, sessionName: "dev1-impl@test-rig", logicalId: "dev1.impl", rigId: "rig-1" }) },
  };
}

function mountApp() {
  const calls: string[] = [];
  const deps = stubDeps(calls);
  const app: Hono<{ Variables: Record<string, unknown> }> = new Hono();
  app.use("*", peerTrustGateMiddleware());
  app.use("*", async (c, next) => {
    c.set("sessionReconciler", deps.sessionReconciler);
    c.set("podInstantiator", deps.podInstantiator);
    c.set("seatAttentionReconciler", deps.seatAttentionReconciler);
    c.set("rigLifecycleService", deps.rigLifecycleService);
    await next();
  });
  app.route("/api/sessions", sessionAdminRoutes);
  return { app, calls };
}

const post = (app: Hono<{ Variables: Record<string, unknown> }>, path: string, env: object, headers: Record<string, string> = {}) =>
  app.request(path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({}) }, env);

const ROUTES = [
  { name: "reconcile", path: "/api/sessions/dev1-impl%40test-rig/reconcile" },
  { name: "clear-attention", path: "/api/sessions/dev1-impl%40test-rig/clear-attention" },
];

describe("session-admin mutations behind the peer-trust gate (OPR.0.4.3.02, workspaces-06u5)", () => {
  for (const route of ROUTES) {
    describe(`POST .../${route.name}`, () => {
      it("an outside peer is refused 403 outside_tailnet, with or without a bearer, and the handler never runs", async () => {
        const { app, calls } = mountApp();
        for (const headers of [{}, { Authorization: "Bearer anything" }] as Record<string, string>[]) {
          const res = await post(app, route.path, OUTSIDE, headers);
          expect(res.status).toBe(403);
          expect(await res.json()).toMatchObject({ error: "outside_tailnet" });
        }
        expect(calls).toEqual([]);
      });
      it.each(TRUSTED)("%s is admitted with no Authorization and the handler runs", async (_name, env) => {
        const { app, calls } = mountApp();
        expect((await post(app, route.path, env)).status).toBe(200);
        expect(calls).toEqual([route.name]);
      });
    });
  }

  describe("the sibling resume-token write and preview read", () => {
    it("an outside peer is refused 403 on both", async () => {
      const { app } = mountApp();
      expect((await post(app, "/api/sessions/dev1-impl%40test-rig/resume-token", OUTSIDE)).status).toBe(403);
      expect((await app.request("/api/sessions/dev1-impl%40test-rig/preview", {}, OUTSIDE)).status).toBe(403);
    });
    it("a trusted peer passes the gate on both (the handler answers, not the gate)", async () => {
      const { app } = mountApp();
      const write = await post(app, "/api/sessions/dev1-impl%40test-rig/resume-token", TRUSTED[1][1]);
      const read = await app.request("/api/sessions/dev1-impl%40test-rig/preview", {}, TRUSTED[1][1]);
      for (const res of [write, read]) {
        expect(res.status).not.toBe(401);
        expect(JSON.stringify(await res.json().catch(() => ({})))).not.toContain("outside_tailnet");
      }
    });
  });
});
