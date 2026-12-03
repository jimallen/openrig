import { describe, expect, it } from "vitest";
import { daemonEndpoint, NO_TAILNET_ADDRESS_REASON } from "../src/domain/daemon-endpoint.js";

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
