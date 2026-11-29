// workspaces-lxf5 (option C; Jim, 2026-11-28: every daemon holds a token, and every loopback write presents it): another OS user on
// the same host reaches 127.0.0.1:<port> like any local process, so a loopback peer is no longer trusted for a write. A write, and a
// credential read (verify-sec2 F1), needs a bearer for a token the daemon holds from loopback too, as from the tailnet. In-process calls
// (no listener carried them) stay exempt, reads and the pairing request stay open, and the activity routes keep their own hook-token
// check in the handler. The peer is the request env @hono/node-server hands every request it accepted (env.incoming), as in
// tailnet-write-gate.test.ts.
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

const TERMINAL = "tok-" + "c".repeat(16);
const OPERATOR = "op-" + "d".repeat(16);
const HOOK = "hook-" + "e".repeat(16);
const LOOPBACK = ["127.0.0.1", "::1", "::ffff:127.0.0.1"] as const;
const TAILNET_PEER = "100.64.0.9";

const peer = (address: string) => ({ incoming: { socket: { remoteAddress: address } }, outgoing: {} });
const json = { "content-type": "application/json" };

describe("workspaces-lxf5: the write gate trusts no loopback peer", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => db.close());

  const app = (tokens: { terminalBearerToken: string | null; missionControlBearerToken?: string | null; activityHookToken?: string }) =>
    createTestApp(db, tokens).app;
  const post = (a: ReturnType<typeof app>, path: string, from: string | null, headers: Record<string, string> = {}) =>
    a.request(path, { method: "POST", headers: { ...json, ...headers }, body: "{}" }, from === null ? undefined : peer(from));
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  it("a loopback write with no bearer, or the wrong one, is refused by the gate; the terminal token passes", async () => {
    const a = app({ terminalBearerToken: TERMINAL });
    for (const address of LOOPBACK) {
      const refused = await post(a, "/api/queue/create", address);
      expect(refused.status).toBe(401);
      expect(await refused.json()).toMatchObject({ error: "unauthorized", what_failed: "missing Authorization header" });
      const wrong = await post(a, "/api/queue/create", address, bearer("not-a-token"));
      expect(wrong.status).toBe(401);
      expect(await wrong.json()).toMatchObject({ what_failed: "bearer token does not match a token this daemon holds" });
      expect((await post(a, "/api/queue/create", address, bearer(TERMINAL))).status).not.toBe(401);
    }
  });

  it("the operator token passes the gate from loopback when one is configured", async () => {
    const a = app({ terminalBearerToken: TERMINAL, missionControlBearerToken: OPERATOR });
    expect((await post(a, "/api/queue/create", "127.0.0.1", bearer(OPERATOR))).status).not.toBe(401);
  });

  it("a credential read (/api/wake-resolve) from loopback needs the bearer too (verify-sec2 F1)", async () => {
    const a = app({ terminalBearerToken: TERMINAL });
    const refused = await post(a, "/api/wake-resolve", "127.0.0.1");
    expect(refused.status).toBe(401);
    expect(await refused.json()).toMatchObject({ what_failed: "missing Authorization header" });
    expect((await post(a, "/api/wake-resolve", "127.0.0.1", bearer(TERMINAL))).status).not.toBe(401);
  });

  it("read-only POST and GET require a bearer; the pairing request stays open", async () => {
    const a = app({ terminalBearerToken: TERMINAL });
    const validate = await a.request("/api/agents/validate", { method: "POST", headers: { "content-type": "text/plain" }, body: "name: x" }, peer("127.0.0.1"));
    expect(validate.status).toBe(401);
    expect((await a.request("/api/rigs", {}, peer("127.0.0.1"))).status).toBe(401);
    expect((await a.request("/api/rigs", { headers: bearer(TERMINAL) }, peer("127.0.0.1"))).status).toBe(200);
    const pair = await post(a, "/api/hosts/pair-request", "127.0.0.1");
    expect(await pair.clone().text()).not.toContain("missing Authorization header");
  });

  it("an activity route from loopback reaches its own hook-token check: the gate does not ask it for the terminal token", async () => {
    const a = app({ terminalBearerToken: TERMINAL, activityHookToken: HOOK });
    const noHook = await post(a, "/api/activity/hooks", "127.0.0.1");
    expect(noHook.status).toBe(401);
    expect(await noHook.json()).toMatchObject({ code: "activity_hook_unauthorized" });
    const withHook = await post(a, "/api/activity/hooks", "127.0.0.1", { "x-openrig-activity-token": HOOK });
    expect(withHook.status).not.toBe(401);
  });

  it("control: an activity route from the tailnet still meets the gate first (unchanged)", async () => {
    const a = app({ terminalBearerToken: TERMINAL, activityHookToken: HOOK });
    const refused = await post(a, "/api/activity/hooks", TAILNET_PEER, { "x-openrig-activity-token": HOOK });
    expect(refused.status).toBe(401);
    expect(await refused.json()).toMatchObject({ error: "unauthorized", what_failed: "missing Authorization header" });
  });

  it("a daemon holding no token refuses every loopback write (fail closed)", async () => {
    const a = app({ terminalBearerToken: null });
    const refused = await post(a, "/api/queue/create", "127.0.0.1", bearer(TERMINAL));
    expect(refused.status).toBe(401);
    expect(await refused.json()).toMatchObject({ what_failed: "this daemon holds no token, so writes are refused" });
  });

  it("control: an in-process write (no listener carried it) needs no bearer", async () => {
    const a = app({ terminalBearerToken: TERMINAL });
    expect((await post(a, "/api/queue/create", null)).status).not.toBe(401);
  });
});
