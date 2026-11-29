// workspaces-annq review F1 (Jim, 2026-11-26: "stay on tailnet, reads open by design, tokens gate writes"): on a listener that is not
// loopback every write needs a token this daemon holds, and none held refuses it; reads stay open. workspaces-lxf5 (option C): loopback
// writes need the token too. The peer is the connection's remote address, given here as the request env @hono/node-server hands every
// request it accepted (env.incoming).
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

const TERMINAL = "tok-" + "a".repeat(16);
const OPERATOR = "op-" + "b".repeat(16);
const TAILNET_PEER = "100.64.0.9";

const peer = (address: string | undefined) => ({ incoming: { socket: { remoteAddress: address } }, outgoing: {} });
const json = { "content-type": "application/json" };

describe("the tailnet write gate (createApp)", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => db.close());

  const app = (tokens: { terminalBearerToken: string | null; missionControlBearerToken: string | null }) => createTestApp(db, tokens).app;
  const write = (a: ReturnType<typeof app>, path: string, from: string | undefined, token?: string) =>
    a.request(path, { method: "POST", headers: token ? { ...json, authorization: `Bearer ${token}` } : json, body: "{}" }, peer(from));

  it("refuses an unguarded write from the tailnet with no token, or the wrong one; the terminal token passes", async () => {
    const a = app({ terminalBearerToken: TERMINAL, missionControlBearerToken: null });
    const refused = await write(a, "/api/queue/create", TAILNET_PEER);
    expect(refused.status).toBe(401);
    expect(await refused.json()).toMatchObject({ error: "unauthorized", what_failed: "missing Authorization header" });
    expect((await write(a, "/api/queue/create", TAILNET_PEER, "not-a-token")).status).toBe(401);
    expect((await write(a, "/api/queue/create", TAILNET_PEER, TERMINAL)).status).not.toBe(401);
  });

  it("passes the operator token for an unguarded write when one is configured", async () => {
    const a = app({ terminalBearerToken: TERMINAL, missionControlBearerToken: OPERATOR });
    expect((await write(a, "/api/queue/create", TAILNET_PEER, OPERATOR)).status).not.toBe(401);
  });

  // workspaces-lxf5 (option C) reversed annq's loopback exemption: the same write from loopback needs the token too
  // (loopback-write-gate.test.ts holds the loopback rows).
  it("control: the same write from loopback passes with the terminal token and is refused without it", async () => {
    const a = app({ terminalBearerToken: TERMINAL, missionControlBearerToken: null });
    for (const address of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
      expect((await write(a, "/api/queue/create", address, TERMINAL)).status).not.toBe(401);
      expect((await write(a, "/api/queue/create", address)).status).toBe(401);
    }
  });

  it("refuses a write over a connection whose remote address cannot be read (fail closed)", async () => {
    const a = app({ terminalBearerToken: TERMINAL, missionControlBearerToken: null });
    expect((await write(a, "/api/queue/create", undefined)).status).toBe(401);
  });

  it("a daemon holding no token refuses every write, from the tailnet and from loopback, whatever it presents", async () => {
    const a = app({ terminalBearerToken: null, missionControlBearerToken: null });
    const refused = await write(a, "/api/queue/create", TAILNET_PEER, TERMINAL);
    expect(refused.status).toBe(401);
    expect(await refused.json()).toMatchObject({ what_failed: "this daemon holds no token, so writes are refused" });
    expect((await write(a, "/api/queue/create", "127.0.0.1")).status).toBe(401);
  });

  it("reads require a bearer from the tailnet", async () => {
    const a = app({ terminalBearerToken: TERMINAL, missionControlBearerToken: null });
    expect((await a.request("/api/rigs", {}, peer(TAILNET_PEER))).status).toBe(401);
    expect((await a.request("/api/rigs", { headers: { authorization: `Bearer ${TERMINAL}` } }, peer(TAILNET_PEER))).status).toBe(200);
  });

  it("an operator write from the tailnet with no operator token configured is refused, even with the terminal token", async () => {
    const a = app({ terminalBearerToken: TERMINAL, missionControlBearerToken: null });
    const refused = await write(a, "/api/mission-control/action", TAILNET_PEER, TERMINAL);
    expect(refused.status).toBe(401);
    expect(await refused.json()).toMatchObject({ what_failed: "this daemon holds no operator token, so its operator routes are refused beyond loopback" });
    expect((await write(a, "/api/mission-control/action", TAILNET_PEER)).status).toBe(401);
    // control: from loopback, with the terminal token the write gate asks for since workspaces-lxf5, the operator route (no operator
    // token configured) still passes its own guard, as before.
    expect((await write(a, "/api/mission-control/action", "127.0.0.1", TERMINAL)).status).not.toBe(401);
  });

  it("the pairing request stays reachable from another host with no token (its own refusal answers, not the gate)", async () => {
    const a = app({ terminalBearerToken: TERMINAL, missionControlBearerToken: null });
    const res = await write(a, "/api/hosts/pair-request", TAILNET_PEER);
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "pair_target_no_bearer" });
  });
});
