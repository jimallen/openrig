// workspaces-annq review F2 (CoS ruling 2026-11-26): the daemon's one list of read-only POST routes (domain/read-only-post-routes.ts).
// workspaces-06u5: the daemon's gate no longer reads the list (reads and writes need no token; the peer-trust gate decides by the socket
// alone), so every listed route answers a tailnet peer with no token and refuses an outside one, the credential read included. The CLI
// still reads the list (a listed POST that loses its response did not write). Every row runs through the real middleware stack.
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CREDENTIAL_READ_POST_ROUTES, OPEN_READ_POST_ROUTES, READ_ONLY_POST_ROUTES, readOnlyPostRoute } from "../src/domain/read-only-post-routes.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

const TAILNET_PEER = "100.64.0.9";
const peer = (address: string) => ({ incoming: { socket: { remoteAddress: address, localAddress: "100.64.7.8" } }, outgoing: {} });
const json = { "content-type": "application/json" };

/** One row per listed route: its kind. The census below fails when a route is added to either list without a row. */
const ROWS: Record<string, "open" | "credential"> = {
  "/api/agents/validate": "open",
  "/api/rigs/import/validate": "open",
  "/api/specs/review/rig": "open",
  "/api/specs/review/agent": "open",
  "/api/workspace/validate": "open",
  "/api/workspace/doctor": "open",
  "/api/wake-resolve": "credential",
};

describe("the read-only POST routes through the peer-trust gate (createApp)", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => db.close());
  const app = () => createTestApp(db).app;
  const post = (a: ReturnType<typeof app>, path: string, from: string) =>
    a.request(path, { method: "POST", headers: json, body: "{}" }, peer(from));

  it("census: the rows are exactly the two lists, and the lists are the whole read-only set", () => {
    expect(Object.entries(ROWS).filter(([, kind]) => kind === "open").map(([route]) => route).sort()).toEqual([...OPEN_READ_POST_ROUTES].sort());
    expect(Object.entries(ROWS).filter(([, kind]) => kind === "credential").map(([route]) => route).sort()).toEqual([...CREDENTIAL_READ_POST_ROUTES].sort());
    expect([...READ_ONLY_POST_ROUTES].sort()).toEqual(Object.keys(ROWS).sort());
  });

  for (const [route, kind] of Object.entries(ROWS)) {
    it(`${route} (${kind}): a tailnet peer reaches the handler with no token; an outside peer is refused`, async () => {
      const a = app();
      const tailnet = await post(a, route, TAILNET_PEER);
      expect(tailnet.status).not.toBe(401);
      expect(tailnet.status).not.toBe(403);
      expect(tailnet.status).not.toBe(404);
      const outside = await post(a, route, "192.168.1.20");
      expect(outside.status).toBe(403);
      expect(await outside.json()).toMatchObject({ error: "outside_tailnet" });
    });
  }

  it("the same-origin web UI on the tailnet makes a tokenless read", async () => {
    const origin = `http://100.64.7.8:7433`;
    const ui = createTestApp(db, { appDeps: { webUiEnabled: true } }).app;
    const res = await ui.request(`${origin}/api/agents/validate`, {
      method: "POST", headers: { "content-type": "text/plain", host: "100.64.7.8:7433", origin, "sec-fetch-site": "same-origin" }, body: "name: x\n",
    }, peer(TAILNET_PEER));
    expect(res.status).not.toBe(401);
    expect(res.status).not.toBe(403);
  });
});

describe("readOnlyPostRoute (the pure list)", () => {
  it("names each route's kind; any other path, a prefix or a longer path, is no read", () => {
    for (const route of OPEN_READ_POST_ROUTES) expect(readOnlyPostRoute(route)).toBe("open-read");
    expect(readOnlyPostRoute("/api/wake-resolve")).toBe("credential-read");
    for (const route of ["/api/agents", "/api/agents/validate/x", "/api/queue/create", "/api/wake-resolve/x", ""]) expect(readOnlyPostRoute(route)).toBeNull();
  });
});
