// F1/F2 controls on actual Node listeners. F1 drives the production createAppWithWebSocket and its
// registered terminal route with raw socket requests, so duplicate and empty header forms reach the
// adapters exactly as sent. F2 checks the refusal log's emitted content.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import net from "node:net";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import type Database from "better-sqlite3";
import { browserBoundary } from "../src/middleware/browser-boundary.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import type { NodeListenerOptions } from "../src/adapters/node-websocket.js";
import { createFullTestDb, createTestApp, mockTmuxAdapter, mockTmuxAdapterMembers } from "./helpers/test-app.js";
import { stubOf } from "./helpers/tmux-stub.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { must } from "./helpers/must.js";

type Server = ReturnType<typeof serve>;
const listen = (fetch: Hono["fetch"], options?: NodeListenerOptions) => new Promise<{ server: Server; port: number }>((resolve) => {
  const server = serve({ fetch, port: 0, hostname: "127.0.0.1", ...options }, (info) => { resolve({ server, port: info.port }); });
});
const close = (s: Server) => new Promise<void>((r) => s.close(() => { r(); }));

/** Send raw request lines and return the status line. */
function rawRequest(port: number, requestLine: string, headerLines: string[]): Promise<string> {
  return new Promise((resolve) => {
    const sock = net.connect(port, "127.0.0.1", () => sock.write(`${requestLine}\r\n${headerLines.join("\r\n")}\r\n\r\n`));
    let data = "";
    const done = () => { resolve(data.split("\r\n")[0] ?? ""); };
    sock.on("data", (d) => { data += d.toString("utf8"); if (data.includes("\r\n")) { sock.destroy(); } });
    sock.on("close", done);
    sock.on("error", done);
    setTimeout(() => sock.destroy(), 1500);
  });
}
const UPGRADE = ["Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13", `Sec-WebSocket-Key: ${Buffer.from("bb-ws-key-123456").toString("base64")}`];
const settle = () => new Promise((r) => setTimeout(r, 120));

describe("F1: production createAppWithWebSocket + registered terminal route, raw header forms", () => {
  let db: Database.Database;
  let server: Server;
  let port = 0;
  let hasSessionCalls = 0;
  const decisions: string[] = [];

  beforeAll(async () => {
    db = createFullTestDb();
    const ok = () => Promise.resolve({ ok: true as const });
    const tmux = stubOf<TmuxAdapter>({
      ...mockTmuxAdapterMembers(),
      hasSession: () => { hasSessionCalls++; return Promise.resolve(true); },
      setWindowOption: ok, startPipePane: ok, stopPipePane: ok, sendKeys: ok, sendText: ok, resizeWindow: ok,
    });
    const built = createTestApp(db, {
      tmux,
      withWebSocket: true,
      appDeps: { webUiEnabled: true, browserBoundaryObserver: (d) => decisions.push(d.code ?? d.outcome) },
    });
    ({ server, port } = await listen(built.app.fetch, must(built.listenerOptions)()));
  });
  afterAll(async () => { await close(server); db.close(); });

  async function upgradeCase(headers: string[]) {
    const d0 = decisions.length, h0 = hasSessionCalls;
    const status = await rawRequest(port, "GET /api/terminal/seat-1 HTTP/1.1", [...headers, ...UPGRADE]);
    await settle();
    return { status, decisions: decisions.slice(d0), routeEffects: hasSessionCalls - h0 };
  }

  it("positive control: own UI origin upgrades once, one allow decision, route effect present", async () => {
    const r = await upgradeCase([`Host: 127.0.0.1:${String(port)}`, `Origin: http://127.0.0.1:${String(port)}`]);
    console.log("F1-UPGRADE own", JSON.stringify(r));
    expect(r.status).toContain("101");
    expect(r.decisions).toEqual(["allow"]);
    expect(r.routeEffects).toBeGreaterThan(0);
  });

  it("foreign origin control: 403, one refusal, zero route effects", async () => {
    const r = await upgradeCase([`Host: 127.0.0.1:${String(port)}`, "Origin: http://evil.example"]);
    console.log("F1-UPGRADE foreign", JSON.stringify(r));
    expect(r.status).toContain("403");
    expect(r.decisions).toEqual(["browser_origin_refused"]);
    expect(r.routeEffects).toBe(0);
  });

  for (const [name, headers, code] of [
    ["duplicate Host", (p: number) => [`Host: 127.0.0.1:${String(p)}`, "Host: evil.example", `Origin: http://127.0.0.1:${String(p)}`], "untrusted_host"],
    ["empty Host", (p: number) => ["Host: ", `Origin: http://127.0.0.1:${String(p)}`], "untrusted_host"],
    ["empty Host, no Origin", () => ["Host: "], "untrusted_host"],
    ["empty Origin", (p: number) => [`Host: 127.0.0.1:${String(p)}`, "Origin: "], "browser_origin_refused"],
    ["duplicate Origin", (p: number) => [`Host: 127.0.0.1:${String(p)}`, `Origin: http://127.0.0.1:${String(p)}`, "Origin: http://evil.example"], "browser_origin_refused"],
  ] as const) {
    it(`${name}: refused on the upgrade path with one decision and zero route effects`, async () => {
      const r = await upgradeCase(headers(port));
      console.log(`F1-UPGRADE ${name}`, JSON.stringify(r));
      // workspaces-o9o.125 (verify-sec): @hono/node-server 2 answers an upgrade whose Host it cannot turn into a URL (empty,
      // malformed) with its own 400 before the app runs. The listener's createServer sends such an upgrade through the app
      // first, so the boundary decides it, as it does over plain HTTP.
      expect(r.status).toContain("403");
      expect(r.decisions).toEqual([code]);
      expect(r.routeEffects).toBe(0);
    });
  }

  // workspaces-o9o.125: Hosts the boundary reads as well formed but the URL standard rejects ("1.2.3.4.5"), or that are malformed
  // ("a b", "x@y"), never reach the adapter's own 400 or 500: the boundary decides them.
  for (const host of ["1.2.3.4.5", "a b", "x@y"]) {
    it(`Host ${JSON.stringify(host)}: the boundary refuses the upgrade (403 untrusted_host), once, and nothing runs`, async () => {
      const r = await upgradeCase([`Host: ${host}`, `Origin: http://127.0.0.1:${String(port)}`]);
      expect(r.status).toContain("403");
      expect(r.decisions).toEqual(["untrusted_host"]);
      expect(r.routeEffects).toBe(0);
    });
  }

  // Measured residual (workspaces-o9o.125): an IPv6 literal the URL standard rewrites ([::ffff:127.0.0.1] becomes [::ffff:7f00:1])
  // is one the boundary accepts, so it is not diverted; the adapter refuses it 400 before the app. No refusal is missed and
  // nothing opens; only the boundary's "allow" is never reached.
  it("an IPv6 Host the URL standard rewrites: the adapter refuses it (400), nothing opens, no decision", async () => {
    const r = await upgradeCase([`Host: [::ffff:127.0.0.1]:${String(port)}`, `Origin: http://127.0.0.1:${String(port)}`]);
    expect(r.status).toContain("400");
    expect(r.decisions).toEqual([]);
    expect(r.routeEffects).toBe(0);
  });

  it("the same shapes over plain HTTP are refused as well", async () => {
    for (const headers of [
      [`Host: 127.0.0.1:${String(port)}`, "Host: evil.example"],
      ["Host: "],
      [`Host: 127.0.0.1:${String(port)}`, "Origin: "],
    ]) {
      const status = await rawRequest(port, "GET /api/ps HTTP/1.1", [...headers, "Connection: close"]);
      console.log("F1-HTTP", JSON.stringify(headers), status);
      expect(status).toContain(" 403 ");
    }
  });

  it("genuinely absent Host (HTTP/1.0, non-browser) is still admitted", async () => {
    const status = await rawRequest(port, "GET /api/ps HTTP/1.0", []);
    expect(status).toContain("200");
  });
});

// workspaces-o9o.125: the terminal WebSocket on @hono/node-server 2's own upgradeWebSocket, through the production
// createAppWithWebSocket and its listenerOptions. workspaces-06u5: the daemon holds no token, so a trusted peer's upgrade opens with
// none (a leftover ?token= query is ignored). The boundary (Host, Origin) still answers first.
describe("o9o.125: the production terminal WebSocket on @hono/node-server 2", () => {
  const ok = () => Promise.resolve({ ok: true });
  const tmux = () => Object.assign(mockTmuxAdapter(), {
    hasSession: () => { effects++; return Promise.resolve(true); },
    setWindowOption: ok, startPipePane: ok, stopPipePane: ok, sendKeys: ok, sendText: ok, resizeWindow: ok,
  });
  let effects = 0;
  const seen: string[] = [];
  const built: { server: Server; port: number; db: Database.Database }[] = [];
  async function start() {
    const db = createFullTestDb();
    const app = createTestApp(db, {
      tmux: tmux(), withWebSocket: true,
      appDeps: { webUiEnabled: true, browserBoundaryObserver: (d) => seen.push(d.code ?? d.outcome) },
    });
    const { server, port } = await listen(app.app.fetch, must(app.listenerOptions)());
    built.push({ server, port, db });
    return port;
  }
  let daemon = 0;
  beforeAll(async () => { daemon = await start(); });
  afterAll(async () => { for (const b of built) { await close(b.server); b.db.close(); } });

  async function upgrade(port: number, path: string, headers: string[]) {
    const e0 = effects;
    const status = await rawRequest(port, `GET ${path} HTTP/1.1`, [...headers, ...UPGRADE]);
    await settle();
    return { status, effects: effects - e0 };
  }
  const own = (port: number) => [`Host: 127.0.0.1:${String(port)}`, `Origin: http://127.0.0.1:${String(port)}`];

  it("a trusted peer's upgrade opens with no token, and a leftover ?token= query is ignored", async () => {
    const none = await upgrade(daemon, "/api/terminal/seat-1", own(daemon));
    const leftover = await upgrade(daemon, `/api/terminal/seat-1?token=${"tok-" + "d".repeat(24)}`, own(daemon));
    console.log("O9O125-NOTOKEN", JSON.stringify({ none, leftover }));
    expect(none.status).toContain("101");
    expect(none.effects).toBeGreaterThan(0);
    expect(leftover.status).toContain("101");
    expect(leftover.effects).toBeGreaterThan(0);
  });

  it("the boundary answers first: an unknown Origin or Host is refused 403, and nothing opens", async () => {
    const s0 = seen.length;
    const origin = await upgrade(daemon, "/api/terminal/seat-1", [`Host: 127.0.0.1:${String(daemon)}`, "Origin: http://evil.example"]);
    const host = await upgrade(daemon, "/api/terminal/seat-1", [`Host: EVIL.EXAMPLE.:${String(daemon)}`]);
    expect(origin.status).toContain("403");
    expect(host.status).toContain("403");
    expect(origin.effects + host.effects).toBe(0);
    expect(seen.slice(s0)).toEqual(["browser_origin_refused", "untrusted_host"]);
  });
});

describe("F2: refusal log content on an actual listener", () => {
  const lines: string[] = [];
  let server: Server;
  let port = 0;
  beforeAll(async () => {
    const app = new Hono();
    app.use("/api/*", browserBoundary({ webUiEnabled: false, warn: (l) => lines.push(l), clock: nodeMonotonicClock }));
    app.all("/api/*", (c) => c.json({ ok: true }));
    ({ server, port } = await listen(app.fetch));
  });
  afterAll(async () => { await close(server); });

  it("an encoded control character in the path is replaced in the log; a long path is bounded; the query never appears", async () => {
    await rawRequest(port, "GET /api/a%1Bb?token=SECRET HTTP/1.1", ["Host: evil-1.example", "Connection: close"]);
    await rawRequest(port, `GET /api/${"x".repeat(9000)} HTTP/1.1`, ["Host: evil-2.example", "Connection: close"]);
    console.log("F2-LOG", JSON.stringify(lines.map((l) => ({ length: l.length, hasEsc: l.includes("\u001b"), head: l.slice(0, 120) }))));
    expect(lines).toHaveLength(2);
    expect(lines[0]).not.toContain("\u001b");
    expect(lines[0]).toContain("/api/a?b");
    expect(lines[0]).not.toContain("SECRET");
    expect(must(lines[1]).length).toBeLessThan(400);
  });
});
