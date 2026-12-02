import { SqlitePendingRenewal } from "../src/adapters/sqlite-pending-renewal.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { transportRoutes } from "../src/routes/transport.js";
import { terminalAuthMiddleware } from "../src/routes/terminal-ws.js";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

const peer = (address: string) => ({ incoming: { socket: { remoteAddress: address } }, outgoing: {} });
const token = "tok-" + "c".repeat(16);

describe("loopback access with the tailnet boundary", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => db.close());

  it("permits tokenless transport and terminal routes only from loopback", async () => {
    const app = new Hono<{ Variables: { sessionTransport: { resolveSessions: () => Promise<{ ok: boolean; sessions: Array<{ sessionName: string }> }>; send: () => Promise<{ ok: boolean; sessionName: string }> } } }>();
    app.use("*", async (c, next) => {
      c.set("sessionTransport", { resolveSessions: () => Promise.resolve({ ok: true, sessions: [{ sessionName: "seat" }] }),
        send: () => Promise.resolve({ ok: true, sessionName: "seat" }) });
      await next();
    });
    app.route("/transport", transportRoutes({ bearerToken: token }));
    app.get("/terminal", terminalAuthMiddleware({ bearerToken: token }), (c) => c.text("ready"));
    const send = (address: string) => app.request("/transport/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session: "seat", text: "hello" }) }, peer(address));
    for (const address of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
      expect((await send(address)).status).toBe(200);
      expect((await app.request("/terminal", {}, peer(address))).status).toBe(200);
    }
    expect((await send("100.64.0.9")).status).toBe(401);
    expect((await app.request("/terminal", {}, peer("100.64.0.9"))).status).toBe(401);
  });

  it("allows a loopback body actor to claim a queue item without a bearer", async () => {
    const { app } = createTestApp(db, { terminalBearerToken: token });
    const create = await app.request("/api/queue/create", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceSession: "owner@rig", destinationSession: "worker@rig", body: "claim me", nudge: false }) }, peer("127.0.0.1"));
    expect(create.status).toBe(201);
    const item = await create.json() as { qitemId: string };
    const claim = await app.request(`/api/queue/${item.qitemId}/claim`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ destinationSession: "worker@rig" }) }, peer("127.0.0.1"));
    expect(claim.status).toBe(200);
    expect((await claim.json() as { state: string }).state).toBe("in-progress");
  });

  it("requires the configured operator token on every operator route even on loopback", async () => {
    const operator = "operator-test-token";
    const { app } = createTestApp(db, { terminalBearerToken: token, missionControlBearerToken: operator });
    const routes = [
      ["POST", "/api/mission-control/action"], ["POST", "/api/mission-control/notifications/test"],
      ["POST", "/api/hosts/add"], ["POST", "/api/hosts/pair"], ["GET", "/api/hosts/pair/missing"],
      ["PUT", "/api/rig-mode/bindings/global"], ["DELETE", "/api/rig-mode/bindings/global"], ["POST", "/api/rigs/missing/spec-source"],
    ] as const;
    for (const [method, path] of routes) {
      const request = (bearer?: string) => app.request(path, { method, headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, ...(method === "GET" ? {} : { body: "{}" }) }, peer("127.0.0.1"));
      expect((await request()).status, path).toBe(401);
      expect((await request(token)).status, path).toBe(401);
      expect((await request(operator)).status, path).not.toBe(401);
    }
  });

  it("retains opt-in seat credential enforcement on loopback", async () => {
    const { app } = createTestApp(db, { terminalBearerToken: token, seatCredentialEnforce: new Set(["queue.claim"]) });
    const response = await app.request("/api/queue/q-missing/claim", { method: "POST", headers: { "content-type": "application/json", "X-OpenRig-Session": "worker@rig" }, body: "{}" }, peer("127.0.0.1"));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: "seat_credential_required" });
  });

  it("31qf.3 cancellation uses the guarded write boundary", async () => {
    const store = new SqlitePendingRenewal(db);
    store.create({ id: "renew-guard", seat: "dev@rig", requestedAt: "2026-12-02T10:00:00.000Z", expiresAt: "2026-12-03T10:00:00.000Z", source: "rebuild", reason: "refresh", requestedBy: "lead@rig", state: "pending" });
    const { app } = createTestApp(db, { terminalBearerToken: token, pendingRenewals: store });
    const cancel = (address: string) => app.request("/api/seat/renewals/renew-guard/cancel", { method: "POST" }, peer(address));
    expect((await cancel("100.64.0.9")).status).toBe(401);
    expect(store.list()[0]).toMatchObject({ state: "pending" });
    expect((await cancel("127.0.0.1")).status).toBe(200);
    expect(store.list()[0]).toMatchObject({ state: "cancelled" });
  });

  it("31qf.3 gives deferred handover no more authority than immediate handover", async () => {
    const { app } = createTestApp(db, { terminalBearerToken: token });
    for (const whenIdle of [false, true]) {
      const response = await app.request("/api/seat/handover/dev%40rig", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: "refresh", whenIdle }) }, peer("100.64.0.9"));
      expect(response.status).toBe(401);
    }
  });

  it("commits a tokenless loopback queue write while a remote tokenless write remains refused", async () => {
    const { app } = createTestApp(db, { terminalBearerToken: token });
    const request = (address: string) => app.request("/api/queue/create", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ sourceSession: "owner@rig", destinationSession: "other@rig", body: "98yn", nudge: false }),
    }, peer(address));
    const remote = await request("100.64.0.9");
    expect(remote.status).toBe(401);
    expect((db.prepare("SELECT count(*) AS n FROM queue_items").get() as { n: number }).n).toBe(0);
    const local = await request("127.0.0.1");
    expect(local.status).toBe(201);
    expect((db.prepare("SELECT count(*) AS n FROM queue_items").get() as { n: number }).n).toBe(1);
  });
});
