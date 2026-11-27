// workspaces-annq (CoS ruling, 2026-11-27: "fail closed"): this home's client sends the home terminal token only to an address this home's
// daemon serves: loopback, this host's tailnet address, or the host its daemon.json records. The pure rule, and the tailnet rule it reads
// (moved from middleware/auth-bearer-token.ts, which now delegates).
import { describe, expect, it } from "vitest";
import { homeTokenMaySendTo, type HomeDaemonAddresses } from "../src/domain/terminal-token-policy.js";
import { isTailnetAddress, tailnetAddressAmong } from "../src/domain/tailnet-address.js";
import { findTailscaleIpInInterfaces, isTailscaleBind } from "../src/middleware/auth-bearer-token.js";

const none: HomeDaemonAddresses = { tailnetAddress: null, recordedHost: null };

describe("homeTokenMaySendTo: only an address this home's daemon serves", () => {
  it("loopback, in every form the daemon's loopback rule accepts", () => {
    for (const url of ["http://127.0.0.1:7433", "http://127.255.0.9:1", "http://[::1]:7433", "http://localhost:7433", "http://LOCALHOST:7433"]) {
      expect(homeTokenMaySendTo(url, none), url).toBe(true);
    }
  });

  it("this host's tailnet address, IPv4 or IPv6 (brackets and case aside)", () => {
    expect(homeTokenMaySendTo("http://100.64.7.8:7433", { ...none, tailnetAddress: "100.64.7.8" })).toBe(true);
    expect(homeTokenMaySendTo("http://[FD7A:115C:A1E0::7]:7433", { ...none, tailnetAddress: "fd7a:115c:a1e0::7" })).toBe(true);
  });

  it("the host this home's daemon.json records (an explicit bind)", () => {
    expect(homeTokenMaySendTo("http://192.0.2.4:7444", { ...none, recordedHost: "192.0.2.4" })).toBe(true);
    expect(homeTokenMaySendTo("http://0.0.0.0:7444", { ...none, recordedHost: "0.0.0.0" })).toBe(true);
  });

  it("any other host gets no token: another tailnet host, a LAN or public address, a hostname, the other daemon's tailnet", () => {
    const home: HomeDaemonAddresses = { tailnetAddress: "100.64.7.8", recordedHost: "192.0.2.4" };
    for (const url of ["http://100.64.9.9:7433", "http://[fd7a:115c:a1e0::9]:7433", "http://192.0.2.5:7433", "http://203.0.113.9:7433",
      "http://daemon.example.org:7433", "http://100.64.7.8.example.org:7433", "http://127.0.0.1.example.org:7433", "http://0.0.0.0:7433"]) {
      expect(homeTokenMaySendTo(url, home), url).toBe(false);
    }
  });

  it("with no tailnet address and nothing recorded, only loopback", () => {
    expect(homeTokenMaySendTo("http://100.64.7.8:7433", none)).toBe(false);
    expect(homeTokenMaySendTo("http://127.0.0.1:7433", none)).toBe(true);
  });

  it("an unparseable URL, or one with no host, gets no token; an empty recorded host matches nothing", () => {
    expect(homeTokenMaySendTo("not a url", none)).toBe(false);
    expect(homeTokenMaySendTo("file:///tmp/x", { ...none, recordedHost: "" })).toBe(false);
    expect(homeTokenMaySendTo("http://no-daemon-for-this-openrig-home.invalid", none)).toBe(false);
    // The URL parser writes an IPv4-mapped loopback as [::ffff:7f00:1], which the loopback rule does not read as loopback: refused, not sent.
    expect(new URL("http://[::ffff:127.0.0.1]:7433").hostname).toBe("[::ffff:7f00:1]");
    expect(homeTokenMaySendTo("http://[::ffff:127.0.0.1]:7433", none)).toBe(false);
  });
});

describe("the tailnet rule, one copy: the middleware delegates to the domain", () => {
  it("CGNAT 100.64.0.0/10 and fd7a:115c:a1e0::/48, nothing else", () => {
    for (const a of ["100.64.0.1", "100.127.255.255", "fd7a:115c:a1e0::1", "[fd7a:115c:a1e0::1]", " 100.100.1.1 "]) {
      expect(isTailnetAddress(a), a).toBe(true);
      expect(isTailscaleBind(a), a).toBe(true);
    }
    for (const a of ["100.63.255.255", "100.128.0.1", "10.0.0.1", "fd7a:115c:a1e1::1", "host.ts.net", "", null, undefined]) {
      expect(isTailnetAddress(a), String(a)).toBe(false);
      expect(isTailscaleBind(a), String(a)).toBe(false);
    }
  });

  it("the first non-internal tailnet address among a host's interfaces", () => {
    const addrs = [
      { address: "127.0.0.1", internal: true },
      { address: "100.64.1.1", internal: true },
      { address: "192.168.1.5", internal: false },
      { address: "100.64.7.8", internal: false },
      { address: "100.64.9.9", internal: false },
    ];
    expect(tailnetAddressAmong(addrs)).toBe("100.64.7.8");
    expect(tailnetAddressAmong(addrs.slice(0, 3))).toBeNull();
    const asInterfaces = { lo: [{ ...addrs[0]!, family: "IPv4" as const, netmask: "255.0.0.0", mac: "00:00:00:00:00:00", cidr: null }],
      tailscale0: addrs.slice(1).map((a) => ({ ...a, family: "IPv4" as const, netmask: "255.255.255.255", mac: "00:00:00:00:00:00", cidr: null })) };
    expect(findTailscaleIpInInterfaces(asInterfaces)).toBe("100.64.7.8");
  });
});
