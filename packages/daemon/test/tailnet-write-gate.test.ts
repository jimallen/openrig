// workspaces-annq review F1, rewritten for workspaces-06u5 (Jim, 2026-12-03: "Trust the tailnet"; "writes and reads need no token"): on
// the real app every request from a tailnet peer (another host, or this host dialing its own tailnet address) reaches its route with no
// token, and every request from outside is refused before any route, read included. The peer is the connection's socket, given here as
// the request env @hono/node-server hands every request it accepted (env.incoming).
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

const LISTENER = "100.64.7.8";
const peer = (remoteAddress: string | undefined, localAddress: string | undefined = LISTENER) => ({ incoming: { socket: { remoteAddress, localAddress } }, outgoing: {} });
const json = { "content-type": "application/json" };

describe("the tailnet gate (createApp)", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => db.close());

  const app = () => createTestApp(db).app;
  const write = (path: string, from: ReturnType<typeof peer>, headers: Record<string, string> = {}) =>
    app().request(path, { method: "POST", headers: { ...json, ...headers }, body: "{}" }, from);

  it("a write from another tailnet host, or this host's own tailnet address, reaches the route with no token", async () => {
    for (const from of [peer("100.64.0.9"), peer(LISTENER), peer("fd7a:115c:a1e0::9", "fd7a:115c:a1e0::936:1928")]) {
      const res = await write("/api/queue/create", from);
      expect(res.status).not.toBe(401);
      expect(res.status).not.toBe(403);
    }
  });

  it("a write from outside the tailnet is refused, and a token does not admit it", async () => {
    for (const from of [peer("192.168.1.20"), peer("203.0.113.45")]) {
      const refused = await write("/api/queue/create", from);
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ error: "outside_tailnet" });
      expect((await write("/api/queue/create", from, { authorization: "Bearer anything" })).status).toBe(403);
    }
  });

  it("the loopback test listener's own peer passes (D2); loopback on the tailnet listener is outside", async () => {
    for (const address of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
      expect((await write("/api/queue/create", peer(address, address))).status).not.toBe(403);
      expect((await write("/api/queue/create", peer(address))).status).toBe(403);
    }
  });

  it("refuses a request over a connection whose remote address cannot be read (fail closed)", async () => {
    expect((await write("/api/queue/create", peer(undefined))).status).toBe(403);
    expect((await app().request("/api/rigs", {}, peer(undefined))).status).toBe(403);
  });

  it("reads need no token from the tailnet and are refused from outside", async () => {
    expect((await app().request("/api/rigs", {}, peer("100.64.0.9"))).status).toBe(200);
    expect((await app().request("/api/rigs", {}, peer("192.168.1.20"))).status).toBe(403);
  });

  it("an operator route from a tailnet peer needs no operator token (the operator token is gone)", async () => {
    const res = await write("/api/mission-control/action", peer("100.64.0.9"));
    expect(res.status).not.toBe(401);
    expect(res.status).not.toBe(403);
  });

  it("the pairing request is gone (D4)", async () => {
    expect((await write("/api/hosts/pair-request", peer("100.64.0.9"))).status).toBe(404);
  });
});
