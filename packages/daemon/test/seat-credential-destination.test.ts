// workspaces-annq (CoS ruling, 2026-11-27: "fail closed"), workspaces-p4o6: this home's client sends a seat's launch credential only to an address this home's
// daemon serves: loopback, this host's tailnet address, or the host its daemon.json records. The pure rule, and the tailnet rule it reads
// (the gate adapter, middleware/peer-trust-gate.ts, delegates to it).
import { describe, expect, it } from "vitest";
import { seatCredentialMaySendTo, type HomeDaemonAddresses } from "../src/domain/seat-identity/seat-credential-destination.js";
import { isTailnetAddress, tailnetAddressAmong } from "../src/domain/network/tailnet-address.js";
import { findTailscaleIpInInterfaces } from "../src/middleware/peer-trust-gate.js";
import { must } from "./helpers/must.js";

const none: HomeDaemonAddresses = { tailnetAddress: null, recordedHost: null, port: null };

describe("seatCredentialMaySendTo: only an address this home's daemon serves", () => {
  it("loopback, in every form the daemon's loopback rule accepts", () => {
    for (const url of ["http://127.0.0.1:7433", "http://127.255.0.9:1", "http://[::1]:7433", "http://localhost:7433", "http://LOCALHOST:7433"]) {
      expect(seatCredentialMaySendTo(url, none), url).toBe(true);
    }
  });

  it("this host's tailnet address, IPv4 or IPv6 (brackets and case aside)", () => {
    expect(seatCredentialMaySendTo("http://100.64.7.8:7433", { ...none, tailnetAddress: "100.64.7.8", port: 7433 })).toBe(true);
    expect(seatCredentialMaySendTo("http://[FD7A:115C:A1E0::7]:7433", { ...none, tailnetAddress: "fd7a:115c:a1e0::7", port: 7433 })).toBe(true);
  });

  it("the host this home's daemon.json records (an explicit bind)", () => {
    expect(seatCredentialMaySendTo("http://192.0.2.4:7444", { ...none, recordedHost: "192.0.2.4", port: 7444 })).toBe(true);
    expect(seatCredentialMaySendTo("http://0.0.0.0:7444", { ...none, recordedHost: "0.0.0.0", port: 7444 })).toBe(true);
  });

  // workspaces-0su7 (p4o6 review nit M8): hostKey unwraps IPv4-mapped IPv6 addresses (::ffff:a.b.c.d, with or without brackets/case)
  // so a recorded or tailnet address in IPv4-mapped form matches its dotted-quad IPv4 URL, while non-matching or non-IPv4-dotted forms do not.
  it("unwraps IPv4-mapped IPv6 addresses in home addresses to match their IPv4 URL (workspaces-0su7)", () => {
    expect(seatCredentialMaySendTo("http://100.64.7.8:7433", { ...none, tailnetAddress: "::ffff:100.64.7.8", port: 7433 })).toBe(true);
    expect(seatCredentialMaySendTo("http://192.0.2.4:7444", { ...none, recordedHost: "[::FFFF:192.0.2.4]", port: 7444 })).toBe(true);
    expect(seatCredentialMaySendTo("http://100.64.7.9:7433", { ...none, tailnetAddress: "::ffff:100.64.7.8", port: 7433 })).toBe(false);
    expect(seatCredentialMaySendTo("http://100.64.7.8:7433", { ...none, tailnetAddress: "::ffff:6440:708", port: 7433 })).toBe(false);
  });

  it("any other host gets no token: another tailnet host, a LAN or public address, a hostname, the other daemon's tailnet", () => {
    const home: HomeDaemonAddresses = { tailnetAddress: "100.64.7.8", recordedHost: "192.0.2.4", port: 7433 };
    for (const url of ["http://100.64.9.9:7433", "http://[fd7a:115c:a1e0::9]:7433", "http://192.0.2.5:7433", "http://203.0.113.9:7433",
      "http://daemon.example.org:7433", "http://100.64.7.8.example.org:7433", "http://127.0.0.1.example.org:7433", "http://0.0.0.0:7433"]) {
      expect(seatCredentialMaySendTo(url, home), url).toBe(false);
    }
  });

  // verify-sec annq r2 P1 (2026-11-27): a host match alone sent the token to another service on a home host. Every listener of this
  // home's daemon shares the one port its daemon.json records, over plain http, so a home host is matched with that port and scheme.
  it("a home host at another port, or over https, gets no token: the served endpoint is the host and the recorded port", () => {
    const home: HomeDaemonAddresses = { tailnetAddress: "100.64.7.8", recordedHost: "192.0.2.4", port: 7444 };
    for (const url of ["http://100.64.7.8:7434", "http://100.64.7.8:7433", "http://100.64.7.8", "https://100.64.7.8:7444",
      "http://192.0.2.4:7445", "http://192.0.2.4", "https://192.0.2.4:7444", "http://[fd7a:115c:a1e0::7]:7445"]) {
      expect(seatCredentialMaySendTo(url, home), url).toBe(false);
    }
    expect(seatCredentialMaySendTo("http://100.64.7.8:7444", home)).toBe(true);
    expect(seatCredentialMaySendTo("http://192.0.2.4:7444", home)).toBe(true);
    expect(seatCredentialMaySendTo("http://192.0.2.4:80", { ...home, port: 80 })).toBe(true); // the default port, written or implied
    expect(seatCredentialMaySendTo("http://192.0.2.4", { ...home, port: 80 })).toBe(true);
  });

  it("with no recorded port (no daemon.json), no home host matches; loopback still does, at any port", () => {
    const unrecorded: HomeDaemonAddresses = { tailnetAddress: "100.64.7.8", recordedHost: "192.0.2.4", port: null };
    expect(seatCredentialMaySendTo("http://100.64.7.8:7433", unrecorded)).toBe(false);
    expect(seatCredentialMaySendTo("http://192.0.2.4:7433", unrecorded)).toBe(false);
    expect(seatCredentialMaySendTo("http://127.0.0.1:7433", unrecorded)).toBe(true);
    expect(seatCredentialMaySendTo("http://127.0.0.1:9", { ...unrecorded, port: 7433 })).toBe(true);
  });

  it("with no tailnet address and nothing recorded, only loopback", () => {
    expect(seatCredentialMaySendTo("http://100.64.7.8:7433", none)).toBe(false);
    expect(seatCredentialMaySendTo("http://127.0.0.1:7433", none)).toBe(true);
  });

  it("an unparseable URL, or one with no host, gets no token; an empty recorded host matches nothing", () => {
    expect(seatCredentialMaySendTo("not a url", none)).toBe(false);
    expect(seatCredentialMaySendTo("file:///tmp/x", { ...none, recordedHost: "" })).toBe(false);
    expect(seatCredentialMaySendTo("http://no-daemon-for-this-openrig-home.invalid", none)).toBe(false);
    // The URL parser writes an IPv4-mapped loopback as [::ffff:7f00:1], which the loopback rule does not read as loopback: refused, not sent.
    expect(new URL("http://[::ffff:127.0.0.1]:7433").hostname).toBe("[::ffff:7f00:1]");
    expect(seatCredentialMaySendTo("http://[::ffff:127.0.0.1]:7433", none)).toBe(false);
  });
});

describe("the tailnet rule, one copy: the middleware delegates to the domain", () => {
  it("CGNAT 100.64.0.0/10 and fd7a:115c:a1e0::/48, nothing else", () => {
    for (const a of ["100.64.0.1", "100.127.255.255", "fd7a:115c:a1e0::1", "[fd7a:115c:a1e0::1]", " 100.100.1.1 "]) {
      expect(isTailnetAddress(a), a).toBe(true);
    }
    for (const a of ["100.63.255.255", "100.128.0.1", "10.0.0.1", "fd7a:115c:a1e1::1", "host.ts.net", "", null, undefined]) {
      expect(isTailnetAddress(a), String(a)).toBe(false);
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
    const asInterfaces = { lo: [{ ...must(addrs[0]), family: "IPv4" as const, netmask: "255.0.0.0", mac: "00:00:00:00:00:00", cidr: null }],
      tailscale0: addrs.slice(1).map((a) => ({ ...a, family: "IPv4" as const, netmask: "255.255.255.255", mac: "00:00:00:00:00:00", cidr: null })) };
    expect(findTailscaleIpInInterfaces(asInterfaces)).toBe("100.64.7.8");
  });
});
