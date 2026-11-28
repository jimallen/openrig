// workspaces-annq review F2 (CoS ruling 2026-11-26): the tailnet write gate reads the daemon's one list of read-only POST routes
// (domain/read-only-post-routes.ts). The open reads answer a tokenless tailnet peer, as they did before the gate (verify-sec probe:
// POST /api/agents/validate 200 at de90a1509, 401 at aba3bfd3b); the credential read (wake-resolve, which can return a resume token)
// stays behind the token. Every row runs through the real middleware stack (createApp), for a tokenless tailnet peer and for loopback.
// workspaces-lxf5 (option C): loopback is no longer trusted, so the credential read is gated from loopback too (verify-sec2 F1); an
// open read stays open from loopback.
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CREDENTIAL_READ_POST_ROUTES, OPEN_READ_POST_ROUTES, READ_ONLY_POST_ROUTES, readOnlyPostRoute } from "../src/domain/read-only-post-routes.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

const TERMINAL = "tok-" + "a".repeat(16);
const TAILNET_PEER = "100.64.0.9";
const peer = (address: string) => ({ incoming: { socket: { remoteAddress: address } }, outgoing: {} });
const json = { "content-type": "application/json" };

/** One row per listed route: what the gate does with it. The census below fails when a route is added to either list without a row. */
const ROWS: Record<string, "open" | "gated"> = {
  "/api/agents/validate": "open",
  "/api/rigs/import/validate": "open",
  "/api/specs/review/rig": "open",
  "/api/specs/review/agent": "open",
  "/api/workspace/validate": "open",
  "/api/workspace/doctor": "open",
  "/api/wake-resolve": "gated",
};

describe("the read-only POST routes through the tailnet write gate (createApp)", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => db.close());
  const app = () => createTestApp(db, { terminalBearerToken: TERMINAL, missionControlBearerToken: null }).app;
  const post = (a: ReturnType<typeof app>, path: string, from: string, token?: string) =>
    a.request(path, { method: "POST", headers: token ? { ...json, authorization: `Bearer ${token}` } : json, body: "{}" }, peer(from));

  it("census: the rows are exactly the two lists, and the lists are the whole read-only set", () => {
    expect(Object.entries(ROWS).filter(([, kind]) => kind === "open").map(([route]) => route).sort()).toEqual([...OPEN_READ_POST_ROUTES].sort());
    expect(Object.entries(ROWS).filter(([, kind]) => kind === "gated").map(([route]) => route).sort()).toEqual([...CREDENTIAL_READ_POST_ROUTES].sort());
    expect([...READ_ONLY_POST_ROUTES].sort()).toEqual(Object.keys(ROWS).sort());
  });

  for (const [route, kind] of Object.entries(ROWS)) {
    it(`${route} (${kind}): a tokenless tailnet or loopback peer is ${kind === "open" ? "answered" : "refused"}; the terminal token is answered`, async () => {
      const a = app();
      const remote = await post(a, route, TAILNET_PEER);
      if (kind === "open") expect(remote.status).not.toBe(401);
      else {
        expect(remote.status).toBe(401);
        expect(await remote.json()).toMatchObject({ error: "unauthorized", what_failed: "missing Authorization header" });
        expect((await post(a, route, TAILNET_PEER, "not-a-token")).status).toBe(401);
        expect((await post(a, route, TAILNET_PEER, TERMINAL)).status).not.toBe(401);
      }
      // the route exists (not the router's 404); from loopback an open read passes with no token, a credential read needs the bearer.
      expect(remote.status).not.toBe(404);
      const local = await post(a, route, "127.0.0.1");
      if (kind === "open") expect(local.status).not.toBe(401);
      else {
        expect(local.status).toBe(401);
        expect(await local.json()).toMatchObject({ error: "unauthorized", what_failed: "missing Authorization header" });
        const authorised = await post(a, route, "127.0.0.1", TERMINAL);
        expect(authorised.status).not.toBe(401);
        expect(authorised.status).not.toBe(404);
      }
      expect(local.status).not.toBe(404);
    });
  }

  it("the same-origin web UI on the tailnet address is answered on an open read, through the browser boundary", async () => {
    const origin = `http://${TAILNET_PEER}:7433`;
    const ui = createTestApp(db, { terminalBearerToken: TERMINAL, missionControlBearerToken: null, appDeps: { webUiEnabled: true } }).app;
    const res = await ui.request(`${origin}/api/agents/validate`, {
      method: "POST", headers: { "content-type": "text/plain", host: `${TAILNET_PEER}:7433`, origin, "sec-fetch-site": "same-origin" }, body: "name: x\n",
    }, peer(TAILNET_PEER));
    expect(res.status).toBe(200);
  });

  it("control: a write beside them is still refused for a tokenless tailnet peer", async () => {
    expect((await post(app(), "/api/queue/create", TAILNET_PEER)).status).toBe(401);
  });
});

describe("readOnlyPostRoute (the pure list)", () => {
  it("names each route's kind; any other path, a prefix or a longer path, is no read", () => {
    for (const route of OPEN_READ_POST_ROUTES) expect(readOnlyPostRoute(route)).toBe("open-read");
    expect(readOnlyPostRoute("/api/wake-resolve")).toBe("credential-read");
    for (const route of ["/api/agents", "/api/agents/validate/x", "/api/queue/create", "/api/wake-resolve/x", ""]) expect(readOnlyPostRoute(route)).toBeNull();
  });
});
