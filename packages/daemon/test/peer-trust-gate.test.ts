// workspaces-06u5 (Jim, 2026-12-03, "Trust the tailnet"; "writes and reads need no token"): the one gate every request passes. The domain rule
// (requestPeerOf) names the peer from the socket alone; the adapter (peerTrustGateMiddleware) refuses an outside peer for every request,
// read included, and asks nothing else of a trusted one. Replaces the token gate's suites (auth-bearer-token, read-token-gate,
// terminal-auth-check, 98yn-review-fix, 98yn-loopback-access): the properties they held that still stand are carried here.
import http from "node:http";
import type { NetworkInterfaceInfo } from "node:os";
import { serve } from "@hono/node-server";
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SqlitePendingRenewal } from "../src/adapters/sqlite-pending-renewal.js";
import { isAnotherHost, isTrustedPeer, requestPeerOf, type PeerConnection, type RequestPeer } from "../src/domain/network/remote-write-policy.js";
import { isLoopbackAddress } from "../src/domain/network/loopback-address.js";
import { isTailnetAddress } from "../src/domain/network/tailnet-address.js";
import { findTailscaleIpInInterfaces, peerTrustGateMiddleware, PROXY_MARKS } from "../src/middleware/peer-trust-gate.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

const RULES = { isLoopback: isLoopbackAddress, isTailnet: isTailnetAddress };
const conn = (remoteAddress: string | undefined, localAddress: string | undefined, proxyMarked = false): PeerConnection => ({ remoteAddress, localAddress, proxyMarked });
const socket = (remoteAddress: string, localAddress: string) => ({ incoming: { socket: { remoteAddress, localAddress } }, outgoing: {} });

const THIS_HOST_TAILNET = "100.64.7.8";
const THIS_HOST = socket(THIS_HOST_TAILNET, THIS_HOST_TAILNET);
const ANOTHER_TAILNET_HOST = socket("100.64.0.9", THIS_HOST_TAILNET);
const TEST_LOOPBACK = socket("127.0.0.1", "127.0.0.1");
const LAN = socket("192.168.1.20", THIS_HOST_TAILNET);

describe("the loopback rule the peer rule reads", () => {
  it.each([["127.0.0.1", true], ["127.4.5.6", true], ["::1", true], ["[::1]", true], ["::ffff:127.0.0.1", true], ["localhost", true],
    ["0.0.0.0", false], ["::", false], ["100.64.1.2", false], ["192.168.1.9", false], ["sparky.lan", false], ["", false]])("%j is loopback: %s", (address, want) => {
    expect(isLoopbackAddress(address)).toBe(want);
  });
});

describe("requestPeerOf (the pure rule)", () => {
  it.each<[string, PeerConnection | null, RequestPeer]>([
    ["no listener carried it", null, "in-process"],
    ["loopback on the loopback test listener", conn("127.0.0.1", "127.0.0.1"), "this-host"],
    ["::1 on the loopback test listener", conn("::1", "::1"), "this-host"],
    ["IPv4-mapped loopback on the loopback test listener", conn("::ffff:127.0.0.1", "::ffff:127.0.0.1"), "this-host"],
    ["this host dialing its own tailnet address (v4)", conn("100.76.25.39", "100.76.25.39"), "this-host"],
    ["this host dialing its own tailnet address (v6, case aside)", conn("FD7A:115C:A1E0::936:1928", "fd7a:115c:a1e0::936:1928"), "this-host"],
    ["this host, IPv4-mapped on a dual-stack socket", conn("::ffff:100.76.25.39", "100.76.25.39"), "this-host"],
    ["another tailnet host (v4)", conn("100.64.0.9", "100.76.25.39"), "tailnet"],
    ["another tailnet host (v6)", conn("fd7a:115c:a1e0::1", "fd7a:115c:a1e0::936:1928"), "tailnet"],
    ["a LAN address on the tailnet listener", conn("192.168.1.20", "100.76.25.39"), "outside"],
    ["a public address on the tailnet listener", conn("203.0.113.45", "100.76.25.39"), "outside"],
    ["loopback arriving on the tailnet listener", conn("127.0.0.1", "100.76.25.39"), "outside"],
    ["a tailnet address arriving on the loopback listener", conn("100.64.0.9", "127.0.0.1"), "outside"],
    ["any peer on a wildcard listener", conn("100.64.0.9", "0.0.0.0"), "outside"],
    ["any peer on a LAN listener", conn("100.64.0.9", "192.168.1.5"), "outside"],
    ["no remote address", conn(undefined, "100.76.25.39"), "outside"],
    ["no listener address", conn("100.64.0.9", undefined), "outside"],
    ["an empty remote address", conn("", "100.76.25.39"), "outside"],
    ["a proxy mark on this host's own connection", conn("100.76.25.39", "100.76.25.39", true), "outside"],
    ["a proxy mark on the loopback test listener", conn("127.0.0.1", "127.0.0.1", true), "outside"],
  ])("%s → %s", (_name, connection, peer) => {
    expect(requestPeerOf(connection, RULES)).toBe(peer);
  });

  it("only outside is untrusted; another host is tailnet or outside", () => {
    expect((["in-process", "this-host", "tailnet", "outside"] as const).map(isTrustedPeer)).toEqual([true, true, true, false]);
    expect((["in-process", "this-host", "tailnet", "outside"] as const).map(isAnotherHost)).toEqual([false, false, true, true]);
  });
});

describe("peerTrustGateMiddleware (the adapter)", () => {
  function app() {
    const a = new Hono();
    a.use("*", peerTrustGateMiddleware());
    a.get("/api/read", (c) => c.text("read"));
    a.post("/api/write", (c) => c.text("written"));
    a.get("/api/terminal-auth-check", (c) => c.body(null, 204));
    a.get("/healthz", (c) => c.text("ok"));
    return a;
  }

  it("a trusted peer reads and writes with no token; an in-process call passes", async () => {
    for (const peer of [THIS_HOST, ANOTHER_TAILNET_HOST, TEST_LOOPBACK]) {
      expect((await app().request("/api/read", {}, peer)).status).toBe(200);
      expect((await app().request("/api/write", { method: "POST" }, peer)).status).toBe(200);
    }
    expect((await app().request("/api/write", { method: "POST" })).status).toBe(200);
  });

  it("an outside peer is refused a write, a read and /healthz alike, with the named refusal", async () => {
    for (const [path, init] of [["/api/write", { method: "POST" }], ["/api/read", {}], ["/healthz", {}]] as const) {
      const res = await app().request(path, init, LAN);
      expect(res.status, path).toBe(403);
      expect(await res.json(), path).toMatchObject({ error: "outside_tailnet" });
    }
  });

  it("an Authorization header admits nothing: there is no token", async () => {
    const res = await app().request("/api/write", { method: "POST", headers: { authorization: "Bearer anything" } }, LAN);
    expect(res.status).toBe(403);
  });

  it.each(PROXY_MARKS)("%s makes even this host's own request outside (D5)", async (mark) => {
    for (const peer of [THIS_HOST, TEST_LOOPBACK]) {
      expect((await app().request("/api/write", { method: "POST", headers: { [mark]: "proxy" } }, peer)).status).toBe(403);
      expect((await app().request("/api/read", { headers: { [mark]: "proxy" } }, peer)).status).toBe(403);
    }
  });

  it("an empty proxy mark is still a mark, and a forwarded header cannot claim this host for a tailnet peer", async () => {
    expect((await app().request("/api/write", { method: "POST", headers: { "X-Forwarded-For": "" } }, THIS_HOST)).status).toBe(403);
    expect((await app().request("/api/write", { method: "POST", headers: { "X-Forwarded-For": THIS_HOST_TAILNET } }, ANOTHER_TAILNET_HOST)).status).toBe(403);
    expect((await app().request("/api/write", { method: "POST", headers: { "X-Forwarded-For": "100.64.0.9" } }, LAN)).status).toBe(403);
  });

  it("a socket that cannot be read is outside (fail closed)", async () => {
    const unreadable = { incoming: { get socket(): never { throw new Error("socket gone"); } }, outgoing: {} };
    expect((await app().request("/api/read", {}, unreadable)).status).toBe(403);
    expect((await app().request("/api/read", {}, { incoming: {}, outgoing: {} })).status).toBe(403);
  });

  it("/api/terminal-auth-check: no-store always; a trusted peer passes, an outside one gets a bare 403", async () => {
    const ok = await app().request("/api/terminal-auth-check", {}, ANOTHER_TAILNET_HOST);
    expect(ok.status).toBe(204);
    expect(ok.headers.get("Cache-Control")).toBe("no-store");
    const refused = await app().request("/api/terminal-auth-check", {}, LAN);
    expect(refused.status).toBe(403);
    expect(refused.headers.get("Cache-Control")).toBe("no-store");
    expect(await refused.text()).toBe("");
  });

  it("a real loopback reverse proxy is refused while a direct request passes (the loopback test listener)", async () => {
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
      const direct = await fetch(`http://127.0.0.1:${String(daemonAddress.port)}/api/write`, { method: "POST" });
      expect(direct.status).toBe(200); await direct.body?.cancel();
      const forwarded = await fetch(`http://127.0.0.1:${String(proxyAddress.port)}/api/write`, { method: "POST" });
      expect(forwarded.status).toBe(403); await forwarded.body?.cancel();
    } finally {
      await Promise.all([new Promise<void>((resolve) => proxy.close(() => { resolve(); })), new Promise<void>((resolve) => daemon.close(() => { resolve(); }))]);
    }
  });
});

describe("the gate on the real app", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => db.close());

  const queued = () => (db.prepare("SELECT count(*) AS n FROM queue_items").get() as { n: number }).n;
  const create = (app: Hono, peer: object) => app.request("/api/queue/create", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ sourceSession: "owner@rig", destinationSession: "other@rig", body: "06u5", nudge: false }),
  }, peer);

  it("an outside write commits nothing; a tailnet peer's tokenless write commits", async () => {
    const { app } = createTestApp(db);
    expect((await create(app, LAN)).status).toBe(403);
    expect(queued()).toBe(0);
    expect((await create(app, ANOTHER_TAILNET_HOST)).status).toBe(201);
    expect(queued()).toBe(1);
  });

  it("an outside read is refused; a trusted peer's tokenless read answers", async () => {
    const { app } = createTestApp(db);
    expect((await app.request("/api/rigs", {}, LAN)).status).toBe(403);
    expect((await app.request("/api/rigs", {}, THIS_HOST)).status).toBe(200);
  });

  it("06u5 N2: the gate covers the whole app, not only /api: /healthz and the UI root are refused from outside", async () => {
    const { app } = createTestApp(db);
    expect((await app.request("/healthz", {}, LAN)).status).toBe(403);
    expect((await app.request("/", {}, LAN)).status).toBe(403);
    expect((await app.request("/healthz", {}, THIS_HOST)).status).toBe(200);
    expect((await app.request("/", {}, THIS_HOST)).status).not.toBe(403);
  });

  it("opt-in seat credential enforcement still applies to a trusted peer", async () => {
    const { app } = createTestApp(db, { seatCredentialEnforce: new Set(["queue.claim"]) });
    const response = await app.request("/api/queue/q-missing/claim", { method: "POST", headers: { "content-type": "application/json", "X-OpenRig-Session": "worker@rig" }, body: "{}" }, THIS_HOST);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: "seat_credential_required" });
  });

  it("31qf.3: a renewal cancel from outside changes nothing; from this host it cancels", async () => {
    const store = new SqlitePendingRenewal(db);
    store.create({ id: "renew-guard", seat: "dev@rig", requestedAt: "2026-12-02T10:00:00.000Z", expiresAt: "2026-12-03T10:00:00.000Z", source: "rebuild", reason: "refresh", requestedBy: "lead@rig", state: "pending" });
    const { app } = createTestApp(db, { pendingRenewals: store });
    const cancel = (peer: object) => app.request("/api/seat/renewals/renew-guard/cancel", { method: "POST" }, peer);
    expect((await cancel(LAN)).status).toBe(403);
    expect(store.list()[0]).toMatchObject({ state: "pending" });
    expect((await cancel(THIS_HOST)).status).toBe(200);
    expect(store.list()[0]).toMatchObject({ state: "cancelled" });
  });

  it("31qf.3: an outside handover is refused, deferred or immediate", async () => {
    const { app } = createTestApp(db);
    for (const whenIdle of [false, true]) {
      const response = await app.request("/api/seat/handover/dev%40rig", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: "refresh", whenIdle }) }, LAN);
      expect(response.status).toBe(403);
    }
  });
});

describe("findTailscaleIpInInterfaces (HG-5)", () => {
  function iface(opts: Partial<NetworkInterfaceInfo> & { address: string }): NetworkInterfaceInfo {
    const family = opts.family ?? "IPv4";
    const base = { address: opts.address, netmask: opts.netmask ?? "255.255.255.0", mac: opts.mac ?? "00:00:00:00:00:00", internal: opts.internal ?? false, cidr: opts.cidr ?? null };
    return family === "IPv6" ? { ...base, family, scopeid: 0 } : { ...base, family };
  }

  it("returns the tailscale IPv4 when a CGNAT-range interface is present", () => {
    expect(findTailscaleIpInInterfaces({ lo0: [iface({ address: "127.0.0.1", internal: true })], en0: [iface({ address: "192.168.1.5" })], utun4: [iface({ address: "100.95.124.51" })] })).toBe("100.95.124.51");
  });

  it("returns the tailscale ULA IPv6 when only the IPv6 tailnet address is present", () => {
    expect(findTailscaleIpInInterfaces({ utun4: [iface({ address: "fd7a:115c:a1e0::1", family: "IPv6" })] })).toBe("fd7a:115c:a1e0::1");
  });

  it("returns null when no interface is in the tailnet range", () => {
    expect(findTailscaleIpInInterfaces({ lo0: [iface({ address: "127.0.0.1", internal: true })], en0: [iface({ address: "192.168.1.5" })] })).toBeNull();
  });

  it("skips internal interfaces even if the address looks CGNAT-shaped, and ignores undefined entries", () => {
    expect(findTailscaleIpInInterfaces({ lo0: [iface({ address: "100.95.124.51", internal: true })] })).toBeNull();
    expect(findTailscaleIpInInterfaces({ ghost: undefined })).toBeNull();
  });
});
