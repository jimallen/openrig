import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { remoteWriteGateMiddleware } from "../src/middleware/auth-bearer-token.js";

const token = "terminal-credential";
const operator = "operator-credential";
const peer = (address: string) => ({ incoming: { socket: { remoteAddress: address } }, outgoing: {} });

function app() {
  const a = new Hono();
  a.use("/api/*", remoteWriteGateMiddleware({ tokens: [token, operator] }));
  a.get("/api/*", (c) => c.json({ reached: true }));
  return a;
}

describe("uxth: bearer required for listener reads", () => {
  it.each(["127.0.0.1", "::1", "100.64.0.9"])("refuses a tokenless or wrong-token read from %s", async (address) => {
    const a = app();
    expect((await a.request("/api/queue", {}, peer(address))).status).toBe(401);
    expect((await a.request("/api/queue", { headers: { authorization: "Bearer wrong" } }, peer(address))).status).toBe(401);
    for (const held of [token, operator]) {
      expect((await a.request("/api/queue", { headers: { authorization: `Bearer ${held}` } }, peer(address))).status).toBe(200);
    }
  });

  it("keeps only the single pairing poll open, not its descendants or lookalikes", async () => {
    const a = app();
    for (const address of ["127.0.0.1", "100.64.0.9"]) {
      expect((await a.request("/api/hosts/pair-request/abc", {}, peer(address))).status).toBe(200);
      expect((await a.request("/api/hosts/pair-request/abc/extra", {}, peer(address))).status).toBe(401);
      expect((await a.request("/api/hosts/pair-requested/abc", {}, peer(address))).status).toBe(401);
    }
  });

  it("accepts a held query credential only on a terminal WebSocket upgrade", async () => {
    const a = app();
    const remote = peer("100.64.0.9");
    expect((await a.request(`/api/terminal/dev@rig?token=${token}`, {}, remote)).status).toBe(401);
    expect((await a.request(`/api/queue?token=${token}`, { headers: { upgrade: "websocket" } }, remote)).status).toBe(401);
    expect((await a.request(`/api/terminal/dev@rig?token=wrong`, { headers: { upgrade: "websocket" } }, remote)).status).toBe(401);
    expect((await a.request(`/api/terminal/dev@rig?token=${token}`, { headers: { upgrade: "websocket" } }, remote)).status).toBe(200);
  });

  it("retains in-process reads", async () => {
    expect((await app().request("/api/queue")).status).toBe(200);
  });
});
