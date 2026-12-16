import { describe, it, expect, vi } from "vitest";
import http from "node:http";
import { waitForKernelReady } from "../src/daemon-lifecycle.js";
import { realDeps } from "../src/commands/daemon.js";

describe("waitForKernelReady deadline bounds", () => {
  // workspaces-06u5 (Jim, 2026-12-03: "writes and reads need no token"): the daemon answers its full health to a trusted peer by socket address, so the probe reads it with no token.
  it("reads the owned daemon's full health through the lifecycle probe, with no token", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "test-health-leftover");
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(req.headers.authorization === undefined ? { status: "ok", pid: 42 } : { status: "ok" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as { port: number }).port;
      const response = await realDeps().fetch(`http://127.0.0.1:${String(port)}/healthz`);
      expect(await response.json?.()).toMatchObject({ pid: 42 });
    } finally { server.close(); vi.unstubAllEnvs(); }
  });

  it("reads the kernel status from the owned daemon with no token", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "test-kernel-leftover");
    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== undefined) { res.writeHead(401).end(); return; }
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ kernel_state: "ready" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as { port: number }).port;
      expect((await waitForKernelReady(`http://127.0.0.1:${String(port)}`, 3000, 20)).ok).toBe(true);
    } finally {
      server.close();
      vi.unstubAllEnvs();
    }
  });

  it.each(
    [false, true].flatMap((after503) => [false, true].map((readyInBody) => ({ after503, readyInBody }))),
  )("stops at guided HTTP 200 after503=$after503 readyInBody=$readyInBody", async ({ after503, readyInBody }) => {
      let requests = 0;
      const refusal = { error: "outside_tailnet", what_to_do: "Resolve kernel peer trust.", ...(readyInBody ? { kernel_state: "ready" } : {}) };
      const server = http.createServer((_req, res) => {
        requests += 1;
        if (after503 && requests === 1) res.writeHead(503, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "offline" }));
        else if (requests === (after503 ? 2 : 1)) res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(refusal));
        else res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ kernel_state: "ready" }));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const port = (server.address() as { port: number }).port;
        const result = await waitForKernelReady(`http://127.0.0.1:${String(port)}`, 700, 10);
        expect(result.refusalBody).toEqual(refusal);
        expect(result.ok).toBe(false);
        expect(requests).toBe(after503 ? 2 : 1);
      } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => { resolve(); })); }
    });

  it.each([
    ["unguided 503", 503, JSON.stringify({ error: "offline" })],
    ["malformed 200", 200, "{"],
    ["ready 200", 200, JSON.stringify({ kernel_state: "ready" })],
    ["booting 200", 200, JSON.stringify({ kernel_state: "booting" })],
  ])("retains guidance and stops before a later %s", async (_label, status, responseBody) => {
    let requests = 0;
    const refusal = { error: "outside_tailnet", what_to_do: "Resolve kernel peer trust." };
    const server = http.createServer((_req, res) => {
      requests += 1;
      if (requests === 1) res.writeHead(403, { "Content-Type": "application/json" }).end(JSON.stringify(refusal));
      else res.writeHead(status, { "Content-Type": "application/json" }).end(responseBody);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as { port: number }).port;
      const result = await waitForKernelReady(`http://127.0.0.1:${String(port)}`, 220, 10);
      expect(result.refusalBody).toEqual(refusal);
      expect(result.ok).toBe(false);
      expect(requests).toBe(1);
    } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => { resolve(); })); }
  });

  it.each(["ready", "booting"])("retries an unguided error and reads a later %s response", async (state) => {
    let requests = 0;
    const server = http.createServer((_req, res) => {
      requests += 1;
      if (requests === 1) res.writeHead(503, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "offline" }));
      else res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ kernel_state: state }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as { port: number }).port;
      const result = await waitForKernelReady(`http://127.0.0.1:${String(port)}`, 300, 10);
      expect(requests).toBeGreaterThan(1);
      expect(result.kernelState).toBe(state);
      expect(result.ok).toBe(state === "ready");
      expect(result.refusalBody).toBeUndefined();
    } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => { resolve(); })); }
  });

  it("bounds slow headers to the wait deadline", async () => {
    const server = http.createServer((_req, res) => {
      // Delay sending headers beyond the client wait deadline
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ kernel_state: "ready", variant: "fixture" }));
      }, 400);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${String(port)}`;

    const start = Date.now();
    const result = await waitForKernelReady(baseUrl, 150, 20);
    const elapsed = Date.now() - start;

    server.close();

    expect(result.ok).toBe(false);
    expect(elapsed).toBeLessThan(350);
  });

  it("bounds delayed body chunk reads to the wait deadline", async () => {
    const server = http.createServer((_req, res) => {
      // Send headers and partial body immediately, delay the rest beyond the deadline
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write('{"kernel_state":"');
      setTimeout(() => {
        res.end('ready","variant":"fixture"}');
      }, 400);
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${String(port)}`;

    const start = Date.now();
    const result = await waitForKernelReady(baseUrl, 150, 20);
    const elapsed = Date.now() - start;

    server.close();

    expect(result.ok).toBe(false);
    expect(elapsed).toBeLessThan(350);
  });

  it("resolves promptly when kernel reports ready within deadline", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ kernel_state: "ready", variant: "fast" }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${String(port)}`;

    const result = await waitForKernelReady(baseUrl, 500, 20);
    server.close();

    expect(result.ok).toBe(true);
    expect(result.kernelState).toBe("ready");
    expect(result.variant).toBe("fast");
  });
});
