// workspaces-lxf5 asked every loopback write for a bearer the daemon held. workspaces-06u5 (Jim, 2026-12-03: "Trust the tailnet"; "writes
// and reads need no token") replaced it: the daemon holds no token, and the peer-trust gate trusts by socket address alone. A production
// daemon opens no loopback listener; only a test home's loopback test listener (decision D2) carries loopback connections, and on it a
// loopback peer is this host. A loopback remote address that arrived on a tailnet listener is outside, as is a socket whose listener
// address cannot be read. These rows drive the real route table (createTestApp) with the socket @hono/node-server hands every request it
// accepted (env.incoming). They replace the lxf5 rows: the no/wrong/valid bearer, operator token, hook token and pairing rows are gone
// with those mechanisms (the activity hook token is deleted, D3; pairing is deleted, D4).
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

const LOOPBACK = ["127.0.0.1", "::1", "::ffff:127.0.0.1"] as const;
const THIS_HOST_TAILNET = "100.64.7.8";

/** A connection from `remote`, accepted by a listener at `local` (undefined: the listener address could not be read). */
const peer = (remote: string, local: string | undefined) => ({ incoming: { socket: { remoteAddress: remote, localAddress: local } }, outgoing: {} });
const json = { "content-type": "application/json" };

describe("workspaces-06u5: loopback peers and the peer-trust gate on the real route table", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => db.close());

  const app = () => createTestApp(db).app;
  const post = (a: ReturnType<typeof app>, path: string, env: object | undefined, headers: Record<string, string> = {}) =>
    a.request(path, { method: "POST", headers: { ...json, ...headers }, body: "{}" }, env);
  const notGated = async (res: Response) => {
    expect(res.status).not.toBe(403);
    expect(await res.clone().text()).not.toContain("outside_tailnet");
  };

  it("on the loopback test listener, a loopback peer is this host: writes, credential reads and reads reach their handlers with no token", async () => {
    const a = app();
    for (const address of LOOPBACK) {
      const env = peer(address, address);
      await notGated(await post(a, "/api/queue/create", env));
      await notGated(await post(a, "/api/queue/create", env, { authorization: "Bearer stale-leftover" }));
      await notGated(await post(a, "/api/wake-resolve", env));
      expect((await a.request("/api/rigs", {}, env)).status).toBe(200);
    }
  });

  it("an activity hook from a loopback peer reaches its handler with no hook token (D3: the token is deleted)", async () => {
    const a = app();
    const res = await post(a, "/api/activity/hooks", peer("127.0.0.1", "127.0.0.1"));
    await notGated(res);
    expect(await res.clone().text()).not.toContain("activity_hook_unauthorized");
  });

  it("a loopback remote address on a tailnet listener is outside: refused 403 for a write and a read", async () => {
    const a = app();
    for (const address of LOOPBACK) {
      const env = peer(address, THIS_HOST_TAILNET);
      const write = await post(a, "/api/queue/create", env);
      expect(write.status).toBe(403);
      expect(await write.json()).toMatchObject({ error: "outside_tailnet" });
      expect((await a.request("/api/rigs", {}, env)).status).toBe(403);
    }
  });

  it("a loopback peer whose listener address cannot be read is outside (fail closed)", async () => {
    const a = app();
    expect((await post(a, "/api/queue/create", peer("127.0.0.1", undefined))).status).toBe(403);
    expect((await a.request("/api/rigs", {}, peer("127.0.0.1", undefined))).status).toBe(403);
  });

  it("control: an in-process write (no listener carried it) is not gated", async () => {
    await notGated(await post(app(), "/api/queue/create", undefined));
  });
});
