// workspaces-annq (CoS ruling, 2026-11-27), carried to the seat credential by workspaces-06u5 (renamed workspaces-p4o6): the destination rule (seatCredentialMaySendTo)
// decides which addresses this home's daemon serves: loopback, this host's tailnet address, or the host its daemon.json records, each at
// the port that daemon serves. Since workspaces-06u5 the client sends no terminal token (client-sends-no-token.test.ts); the one
// credential the rule still gates is the seat credential (workspaces-8en0), so these rows drive it with that credential. A direct
// OPENRIG_URL or an explicit DaemonClient(url) naming any other address gets none, so it never leaves the box.
// These tests inject an in-memory transport; its protector is a fake, never a network boundary.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SEAT_CREDENTIAL_ENV, SEAT_CREDENTIAL_HEADER } from "@openrig/daemon/seat-credential";
import { tailnetAddressAmong } from "@openrig/daemon/daemon-endpoint";
import { DaemonClient, homeDaemonAddresses } from "../src/client.js";
import { must } from "./helpers/must.js";

const fakeProtection = { connectionOwnership: { ownedByCurrentUser: () => true }, protectFetch: (transport: typeof fetch) => transport };
const CREDENTIAL = "synthetic-annq-seat-credential-value";
interface HomeAddresses { tailnetAddress: string | null; recordedHost: string | null; port: number | null }
afterEach(() => { vi.unstubAllEnvs(); });

function recording(): { seen: { method: string; credential: string | null }[]; fetchImpl: typeof fetch } {
  const seen: { method: string; credential: string | null }[] = [];
  const fetchImpl: typeof fetch = (_url, init) => {
    seen.push({ method: init?.method ?? "GET", credential: new Headers(init?.headers).get(SEAT_CREDENTIAL_HEADER) });
    return Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
  };
  return { seen, fetchImpl };
}

describe("workspaces-annq: the seat credential goes only to an address this home's daemon serves", () => {
  const home: HomeAddresses = { tailnetAddress: "100.64.7.8", recordedHost: null, port: 7433 };
  async function sent(url: string, homeAddresses: HomeAddresses = home): Promise<string | null> {
    vi.stubEnv(SEAT_CREDENTIAL_ENV, CREDENTIAL);
    const { seen, fetchImpl } = recording();
    await new DaemonClient(url, { ...fakeProtection, fetchImpl, homeAddresses }).post("/api/queue/create", {});
    return must(seen[0], "captured request").credential;
  }

  it("an unrelated host named directly (OPENRIG_URL) gets none", async () => {
    vi.stubEnv("OPENRIG_URL", "http://203.0.113.9:7433");
    vi.stubEnv(SEAT_CREDENTIAL_ENV, CREDENTIAL);
    const { seen, fetchImpl } = recording();
    await new DaemonClient(undefined, { ...fakeProtection, fetchImpl, homeAddresses: home }).post("/api/queue/create", {});
    expect(seen).toEqual([{ method: "POST", credential: null }]);
  });

  it("an unrelated host by name, or another tailnet host, gets none", async () => {
    expect(await sent("http://daemon.example.org:7433")).toBeNull();
    expect(await sent("http://100.64.9.9:7433")).toBeNull();
    expect(await sent("http://[fd7a:115c:a1e0::9]:7433")).toBeNull();
  });

  it("loopback gets it: 127.0.0.0/8, ::1 and localhost", async () => {
    expect(await sent("http://127.0.0.1:7433")).toBe(CREDENTIAL);
    expect(await sent("http://127.8.0.1:7433")).toBe(CREDENTIAL);
    expect(await sent("http://[::1]:7433")).toBe(CREDENTIAL);
    expect(await sent("http://localhost:7433")).toBe(CREDENTIAL);
  });

  it("this host's tailnet address gets it; with no tailnet address, no tailnet host does", async () => {
    expect(await sent("http://100.64.7.8:7433")).toBe(CREDENTIAL);
    expect(await sent("http://100.64.7.8:7433", { tailnetAddress: null, recordedHost: null, port: 7433 })).toBeNull();
    expect(await sent("http://[fd7a:115c:a1e0::7]:7433", { tailnetAddress: "fd7a:115c:a1e0::7", recordedHost: null, port: 7433 })).toBe(CREDENTIAL);
  });

  it("the host this home's daemon.json records gets it (an explicit bind)", async () => {
    expect(await sent("http://192.0.2.4:7444", { tailnetAddress: null, recordedHost: "192.0.2.4", port: 7444 })).toBe(CREDENTIAL);
    expect(await sent("http://192.0.2.5:7444", { tailnetAddress: null, recordedHost: "192.0.2.4", port: 7444 })).toBeNull();
  });

  // verify-sec annq r2 P1: a credential went to a home host at a port its daemon does not serve.
  it("a home host at a port this home's daemon does not serve gets none, by DaemonClient(url) and by OPENRIG_URL", async () => {
    const recorded: HomeAddresses = { tailnetAddress: "100.64.7.8", recordedHost: "192.0.2.4", port: 7444 };
    expect(await sent("http://100.64.7.8:7434", recorded)).toBeNull();
    expect(await sent("http://192.0.2.4:7445", recorded)).toBeNull();
    expect(await sent("http://100.64.7.8:7444", recorded)).toBe(CREDENTIAL);
    vi.stubEnv("OPENRIG_URL", "http://192.0.2.4:7445");
    vi.stubEnv(SEAT_CREDENTIAL_ENV, CREDENTIAL);
    const { seen, fetchImpl } = recording();
    await new DaemonClient(undefined, { ...fakeProtection, fetchImpl, homeAddresses: recorded }).post("/api/queue/create", {});
    expect(seen).toEqual([{ method: "POST", credential: null }]);
  });
});

describe("workspaces-annq: the production reader of this home's addresses", () => {
  it("reads the host this home's daemon.json records, and this host's tailnet address from its interfaces", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "annq-home-addresses-"));
    try {
      fs.writeFileSync(path.join(home, "daemon.json"), JSON.stringify({ pid: 4242, port: 7444, host: "192.0.2.4", db: "x", startedAt: "t" }), { mode: 0o600 });
      vi.stubEnv("OPENRIG_HOME", home);
      expect(homeDaemonAddresses()).toEqual({
        tailnetAddress: tailnetAddressAmong(Object.values(os.networkInterfaces()).flatMap((a) => a ?? [])),
        recordedHost: "192.0.2.4",
        port: 7444,
      });
      fs.writeFileSync(path.join(home, "daemon.json"), JSON.stringify({ pid: 4242, port: 7444, db: "x", startedAt: "t" }), { mode: 0o600 });
      expect(homeDaemonAddresses().recordedHost).toBe("127.0.0.1"); // a default bind records no host: the client reads loopback
      fs.writeFileSync(path.join(home, "daemon.json"), JSON.stringify({ pid: 4242, port: 80, host: "192.0.2.4", db: "x", startedAt: "t" }), { mode: 0o600 });
      expect(homeDaemonAddresses()).toMatchObject({ recordedHost: "192.0.2.4", port: 80 }); // http://192.0.2.4:80 parses with no port: still 80
      fs.rmSync(path.join(home, "daemon.json"));
      expect(homeDaemonAddresses()).toMatchObject({ recordedHost: null, port: null }); // no daemon.json: no recorded endpoint
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
