import { Hono } from "hono";
import { upgradeWebSocket } from "@hono/node-server";
import { describe, expect, it } from "vitest";
import { remoteWriteGateMiddleware } from "../src/middleware/auth-bearer-token.js";
import { registerTerminalWs } from "../src/routes/terminal-ws.js";

const terminal = "terminal-test-token";
const operator = "operator-test-token";
const remote = { incoming: { socket: { remoteAddress: "100.64.0.8" } }, outgoing: {} };
const local = { incoming: { socket: { remoteAddress: "127.0.0.1" } }, outgoing: {} };
function app(terminalToken: string | null = terminal, operatorToken: string | null = operator) {
  const a = new Hono();
  a.use("/api/*", remoteWriteGateMiddleware({ tokens: [terminalToken, operatorToken] }));
  registerTerminalWs(a, upgradeWebSocket, { bearerToken: terminalToken });
  return a;
}

describe("terminal auth check uses the same listener and terminal guards as the upgrade", () => {
  it.each([
    ["remote missing", remote, undefined, 401],
    ["remote wrong", remote, "wrong", 401],
    ["remote operator", remote, operator, 401],
    ["remote terminal", remote, terminal, 204],
    ["direct loopback wrong", local, "wrong", 204],
  ])("%s", async (_name, peer, token, status) => {
    const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
    const check = await app().request("/api/terminal-auth-check", { headers }, peer);
    expect(check.status).toBe(status);
    expect(check.headers.get("Cache-Control")).toBe("no-store");
    const query = token ? `?token=${encodeURIComponent(token)}` : "";
    const upgrade = await app().request(`/api/terminal/seat${query}`, { headers: { Upgrade: "websocket" } }, peer);
    expect(upgrade.status === 401).toBe(status === 401);
  });
  it("a proxy mark on loopback requires the terminal token", async () => {
    expect((await app().request("/api/terminal-auth-check", { headers: { "X-Real-IP": "100.64.0.8", Authorization: "Bearer wrong" } }, local)).status).toBe(401);
    expect((await app().request("/api/terminal-auth-check", { headers: { "X-Real-IP": "100.64.0.8", Authorization: `Bearer ${terminal}` } }, local)).status).toBe(204);
  });
  it("does not report whether a terminal token exists to a refused remote caller", async () => {
    const a = await app().request("/api/terminal-auth-check", { headers: { Authorization: "Bearer wrong" } }, remote);
    const b = await app(null, null).request("/api/terminal-auth-check", { headers: { Authorization: "Bearer wrong" } }, remote);
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect([...a.headers]).toEqual([...b.headers]);
    expect(await a.text()).toBe(await b.text());
    expect(await (await app().request("/api/terminal-auth-check", { headers: { Authorization: `Bearer ${operator}` } }, remote)).text()).toBe("");
  });
});
