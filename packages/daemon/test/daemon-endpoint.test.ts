import { describe, expect, it } from "vitest";
import { daemonEndpoint, endpointOfBindPlan, isOwnHostAddress, NO_TAILNET_ADDRESS_REASON } from "../src/domain/network/daemon-endpoint.js";
import { resolveBindPlan, type BindPlanInput } from "../src/domain/network/bind-plan.js";

// workspaces-06u5 slice 1 (the seam): the daemon listens only on this host's tailnet address (Jim, 2026-12-03), so every client on this
// host reaches it there. This resolver names that endpoint from the host's interface addresses, by the same rule the listener picks its
// address with (tailnetAddressAmong), and says why there is none when the host has no tailnet address (decision D6). No consumer yet.

const loopback = { address: "127.0.0.1", internal: true };
const lan = { address: "192.168.1.20", internal: false };
const tailnet = { address: "100.76.25.39", internal: false };
const tailnet6 = { address: "fd7a:115c:a1e0::1234", internal: false };

describe("daemonEndpoint (workspaces-06u5)", () => {
  it("a host with a tailnet address means its tailnet address on the configured port", () => {
    expect(daemonEndpoint({ interfaces: [loopback, lan, tailnet], port: 7433 })).toEqual({ kind: "tailnet", host: "100.76.25.39", port: 7433, url: "http://100.76.25.39:7433" });
  });

  it("the port is the configured one, not a default", () => {
    expect(daemonEndpoint({ interfaces: [tailnet], port: 7533 })).toEqual({ kind: "tailnet", host: "100.76.25.39", port: 7533, url: "http://100.76.25.39:7533" });
  });

  it("a tailnet IPv6 address is bracketed in the URL", () => {
    expect(daemonEndpoint({ interfaces: [loopback, tailnet6], port: 7433 })).toEqual({ kind: "tailnet", host: "fd7a:115c:a1e0::1234", port: 7433, url: "http://[fd7a:115c:a1e0::1234]:7433" });
  });

  it("the first tailnet address wins, as the listener's rule picks it", () => {
    expect(daemonEndpoint({ interfaces: [tailnet6, tailnet], port: 7433 })).toMatchObject({ kind: "tailnet", host: "fd7a:115c:a1e0::1234" });
  });

  it("a host with no tailnet address means no endpoint, and says why", () => {
    expect(daemonEndpoint({ interfaces: [loopback, lan], port: 7433 })).toEqual({ kind: "none", reason: NO_TAILNET_ADDRESS_REASON });
    expect(NO_TAILNET_ADDRESS_REASON).toContain("no tailnet address");
    expect(NO_TAILNET_ADDRESS_REASON).toContain("listens only on the tailnet");
  });

  it("loopback is never the endpoint, even as the only address", () => {
    expect(daemonEndpoint({ interfaces: [loopback], port: 7433 })).toEqual({ kind: "none", reason: NO_TAILNET_ADDRESS_REASON });
  });

  it("an internal tailnet-range address is not this host's tailnet address", () => {
    expect(daemonEndpoint({ interfaces: [{ address: "100.76.25.39", internal: true }], port: 7433 })).toEqual({ kind: "none", reason: NO_TAILNET_ADDRESS_REASON });
  });

  it.each([0, -1, 65536, 7433.5, Number.NaN])("a port that is not one (%s) is refused, not formatted", (port) => {
    expect(() => daemonEndpoint({ interfaces: [tailnet], port })).toThrow(/port/);
  });
});

// workspaces-06u5 C2: clients dial where the daemon's own bind plan puts the listener.
describe("endpointOfBindPlan (workspaces-06u5)", () => {
  const T4 = "100.76.25.39";
  const T6 = "fd7a:115c:a1e0::1234";
  const plan = (over: Partial<BindPlanInput>) => resolveBindPlan({ bindHostEnv: undefined, routingHostEnv: undefined, tailscaleIp: T4, hostTailnetAddresses: [T4, T6], testListenerEnv: undefined, defaultHome: true, ...over });

  it("a default plan with a tailnet address: that address, kind tailnet", () => {
    expect(endpointOfBindPlan(plan({}), 7433)).toEqual({ kind: "tailnet", host: T4, port: 7433, url: `http://${T4}:7433` });
  });

  it("an explicit IPv6 tailnet bind: bracketed URL, kind tailnet", () => {
    expect(endpointOfBindPlan(plan({ bindHostEnv: T6 }), 7533)).toEqual({ kind: "tailnet", host: T6, port: 7533, url: `http://[${T6}]:7533` });
  });

  it("a test home's loopback listener (D2): kind test, never tailnet", () => {
    expect(endpointOfBindPlan(plan({ testListenerEnv: "loopback", defaultHome: false }), 7433)).toEqual({ kind: "test", host: "127.0.0.1", port: 7433, url: "http://127.0.0.1:7433" });
  });

  it("a waiting default plan (no tailnet address, D6): none, with the no-tailnet reason", () => {
    expect(endpointOfBindPlan(plan({ tailscaleIp: null, hostTailnetAddresses: [] }), 7433)).toEqual({ kind: "none", reason: NO_TAILNET_ADDRESS_REASON });
  });

  it("a refused plan (D1: loopback bind): none, with the daemon's own refusal", () => {
    const refused = plan({ bindHostEnv: "127.0.0.1" });
    if (refused.ok) throw new Error("expected a refusal");
    expect(endpointOfBindPlan(refused, 7433)).toEqual({ kind: "none", reason: refused.reason });
  });

  it("port 0 (any free port) keeps the host", () => {
    expect(endpointOfBindPlan(plan({}), 0)).toMatchObject({ kind: "tailnet", host: T4, port: 0 });
  });

  it.each([-1, 65536, 7433.5, Number.NaN])("a port that is not one (%s) is refused", (port) => {
    expect(() => endpointOfBindPlan(plan({}), port)).toThrow(RangeError);
  });
});

describe("isOwnHostAddress (workspaces-06u5)", () => {
  const own = [{ address: "127.0.0.1" }, { address: "192.168.1.20" }, { address: "100.76.25.39" }, { address: "fd7a:115c:a1e0::1234" }];

  it.each([
    ["IPv4 loopback", "127.0.0.1"], ["another 127/8 address", "127.0.0.2"], ["localhost in any case", "LOCALHOST"],
    ["IPv6 loopback", "::1"], ["IPv6 loopback bracketed", "[::1]"], ["IPv6 loopback spelled out", "0:0:0:0:0:0:0:1"],
    ["this host's tailnet v4", "100.76.25.39"], ["this host's tailnet v6 upper-case", "FD7A:115C:A1E0::1234"],
    ["this host's tailnet v6 bracketed", "[fd7a:115c:a1e0::1234]"], ["this host's LAN address", "192.168.1.20"],
  ])("this host: %s", (_label, host) => {
    expect(isOwnHostAddress(host, own)).toBe(true);
  });

  it.each([
    ["another tailnet host", "100.95.124.51"], ["a hostname", "sparky"], ["a scoped link-local", "fe80::1%eth0"],
    ["the wildcard", "0.0.0.0"], ["empty", ""],
  ])("not this host: %s", (_label, host) => {
    expect(isOwnHostAddress(host, own)).toBe(false);
  });
});
