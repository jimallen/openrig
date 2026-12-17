// The real TUI daemon client read path, over real HTTP, carries the browser boundary's
// refusal sentence (previously it reported only the status).
import { afterAll, beforeAll, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Hono } from "hono";
import { DaemonClient } from "../src/daemon-client.js";
import { browserBoundary } from "../../daemon/src/middleware/browser-boundary.js";
import { nodeMonotonicClock } from "../../daemon/src/adapters/node-monotonic-clock.js";

let server: http.Server;
let port = 0;
beforeAll(async () => {
  const daemon = new Hono();
  daemon.use("/api/*", browserBoundary({ webUiEnabled: false, warn: () => { /* noop */ }, clock: nodeMonotonicClock }));
  daemon.all("/api/*", (c) => c.json({ ok: true }));
  const body = await (await daemon.request("/api/health", { headers: { Host: "unlisted.example:7433" } })).text();
  server = http.createServer((_q, r) => { r.writeHead(403, { "content-type": "application/json" }); r.end(body); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => { r(); }));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => { await new Promise<void>((r) => server.close(() => { r(); })); });

it("a refused read names the remedy", async () => {
  const client = new DaemonClient({ baseUrl: `http://127.0.0.1:${String(port)}` });
  const message = await client.healthFindings(5).then(() => "", (e: unknown) => (e instanceof Error ? e.message : String(e)));
  expect(message).toContain("403");
  expect(message).toContain("OPENRIG_ALLOWED_HOSTS");
});
