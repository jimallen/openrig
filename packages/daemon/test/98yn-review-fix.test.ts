import { Hono } from "hono";
import { serve } from "@hono/node-server";
import http from "node:http";
import { describe, expect, it } from "vitest";
import { authBearerTokenMiddleware, remoteWriteGateMiddleware } from "../src/middleware/auth-bearer-token.js";
import { terminalAuthMiddleware } from "../src/routes/terminal-ws.js";

const terminal = "terminal-test-token";
const operator = "operator-test-token";
const peer = { incoming: { socket: { remoteAddress: "127.0.0.1" } }, outgoing: {} };
const proxyMarks = ["X-Forwarded-For", "X-Forwarded-Host", "Forwarded", "Via", "Tailscale-User-Login", "Tailscale-Funnel-Request", "X-Real-IP", "X-Forwarded-Proto", "X-Forwarded-Port", "X-Forwarded-Server", "True-Client-IP", "CF-Connecting-IP", "X-Original-Forwarded-For"] as const;

function app(operatorToken: string | null = operator) {
  const a = new Hono();
  a.use("/api/*", remoteWriteGateMiddleware({ tokens: [terminal, operatorToken] }));
  a.post("/api/write", (c) => c.text("written"));
  a.get("/api/terminal", terminalAuthMiddleware({ bearerToken: terminal }), (c) => c.text("terminal"));
  a.post("/api/operator", authBearerTokenMiddleware({ expectedToken: operatorToken, credential: "operator" }), (c) => c.text("operator"));
  return a;
}

describe("loopback reverse-proxy and operator boundary", () => {
  it.each(proxyMarks)("%s makes a loopback proxy request remote", async (mark) => {
    const a = app();
    const headers = { [mark]: "proxy" };
    expect((await a.request("/api/write", { method: "POST", headers }, peer)).status).toBe(401);
    expect((await a.request("/api/terminal", { headers }, peer)).status).toBe(401);
    expect((await a.request("/api/write", { method: "POST", headers: { ...headers, Authorization: `Bearer ${terminal}` } }, peer)).status).toBe(200);
  });

  it("a present but empty proxy mark is still remote, and a remote peer cannot spoof loopback", async () => {
    const a = app();
    expect((await a.request("/api/write", { method: "POST", headers: { "X-Forwarded-For": "" } }, peer)).status).toBe(401);
    const remote = { incoming: { socket: { remoteAddress: "100.64.0.9" } }, outgoing: {} };
    expect((await a.request("/api/write", { method: "POST", headers: { "X-Forwarded-For": "127.0.0.1" } }, remote)).status).toBe(401);
  });

  it("refuses a real loopback proxy while allowing a direct request", async () => {
    const daemon = serve({ fetch: app().fetch, hostname: "127.0.0.1", port: 0 });
    const proxy = http.createServer((request, response) => {
      const address = daemon.address();
      if (!address || typeof address === "string") { response.writeHead(500).end(); return; }
      const forward = http.request({ hostname: "127.0.0.1", port: address.port, path: request.url, method: request.method,
        headers: { ...request.headers, "x-forwarded-for": "100.64.0.9" } }, (upstream) => {
        response.writeHead(upstream.statusCode ?? 500, upstream.headers); upstream.pipe(response);
      });
      forward.on("error", () => response.writeHead(502).end());
      request.pipe(forward);
    });
    try {
      await new Promise<void>((resolve) => { if (daemon.listening) resolve(); else daemon.once("listening", resolve); });
      await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
      const daemonAddress = daemon.address(), proxyAddress = proxy.address();
      if (!daemonAddress || typeof daemonAddress === "string" || !proxyAddress || typeof proxyAddress === "string") throw new Error("expected TCP listeners");
      const direct = await fetch(`http://127.0.0.1:${daemonAddress.port}/api/write`, { method: "POST" });
      expect(direct.status).toBe(200); await direct.body?.cancel();
      const forwarded = await fetch(`http://127.0.0.1:${proxyAddress.port}/api/write`, { method: "POST" });
      expect(forwarded.status).toBe(401); await forwarded.body?.cancel();
      const authorized = await fetch(`http://127.0.0.1:${proxyAddress.port}/api/write`, { method: "POST", headers: { authorization: `Bearer ${terminal}` } });
      expect(authorized.status).toBe(200); await authorized.body?.cancel();
    } finally {
      await Promise.all([new Promise<void>((resolve) => proxy.close(() => resolve())), new Promise<void>((resolve) => daemon.close(() => resolve()))]);
    }
  });

  it("a direct loopback request still passes the terminal gate without a token", async () => {
    const a = app();
    expect((await a.request("/api/write", { method: "POST" }, peer)).status).toBe(200);
    expect((await a.request("/api/terminal", {}, peer)).status).toBe(200);
  });

  it("a configured operator token is required on loopback, independently of the terminal token", async () => {
    const a = app();
    expect((await a.request("/api/operator", { method: "POST" }, peer)).status).toBe(401);
    expect((await a.request("/api/operator", { method: "POST", headers: { Authorization: "Bearer wrong" } }, peer)).status).toBe(401);
    expect((await a.request("/api/operator", { method: "POST", headers: { Authorization: `Bearer ${terminal}` } }, peer)).status).toBe(401);
    expect((await a.request("/api/operator", { method: "POST", headers: { Authorization: `Bearer ${operator}` } }, peer)).status).toBe(200);
    expect((await app(null).request("/api/operator", { method: "POST" }, peer)).status).toBe(200);
  });
});
