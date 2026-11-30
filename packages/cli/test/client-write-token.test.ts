import { missingTokenForRefusal, printRefusalHint } from "../src/daemon-refusal.js";
// workspaces-annq review F1: beyond loopback the daemon refuses any request but GET and HEAD that carries no token it holds. A client of
// this home's own daemon therefore sends the home's terminal token on every such request that names no Authorization of its own; a
// hosts.yaml remote (remoteDaemonClient) never gets this home's token, since its caller sets that host's bearer.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonClient, homeDaemonAddresses, remoteDaemonClient } from "../src/client.js";
import { tailnetAddressAmong } from "@openrig/daemon/terminal-token-destination";

// These tests inject an in-memory transport; its protector is a fake, never a network boundary.
const fakeProtection = { connectionOwnership: { ownedByCurrentUser: () => true }, protectFetch: (transport: typeof fetch) => transport };
const TOKEN = "synthetic-annq-terminal-test-value";
/** This home's daemon serves 100.64.7.8 (this host's tailnet address, for these rows). */
const HOME_TAILNET = { tailnetAddress: "100.64.7.8", recordedHost: null, port: 7433 };
afterEach(() => { vi.unstubAllEnvs(); });

function recording(): { seen: Array<{ method: string; authorization: string | null }>; fetchImpl: typeof fetch } {
  const seen: Array<{ method: string; authorization: string | null }> = [];
  const fetchImpl = ((_url: string | URL | Request, init?: RequestInit) => {
    seen.push({ method: init?.method ?? "GET", authorization: new Headers(init?.headers).get("authorization") });
    return Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
  }) as typeof fetch;
  return { seen, fetchImpl };
}

// workspaces-1tob (CoS ruling 2026-11-27): and on reads. The daemon's terminal-guarded routes refuse a GET without the token, and a call
// site that had to ask for it on each guarded read forgot (workspaces-omm9), so the client sends it on every method.
describe("workspaces-annq F1 with workspaces-1tob: the home's client sends its terminal token on every request", () => {
  it("POST, PUT, DELETE and GET all carry the terminal token", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    const { seen, fetchImpl } = recording();
    const client = new DaemonClient("http://100.64.7.8:7433", { ...fakeProtection, fetchImpl, homeAddresses: HOME_TAILNET });
    await client.post("/api/queue/create", {});
    await client.put("/api/rig-mode/bindings/rig/x", {});
    await client.delete("/api/rigs/r1");
    await client.get("/api/rigs");
    expect(seen).toEqual([
      { method: "POST", authorization: `Bearer ${TOKEN}` },
      { method: "PUT", authorization: `Bearer ${TOKEN}` },
      { method: "DELETE", authorization: `Bearer ${TOKEN}` },
      { method: "GET", authorization: `Bearer ${TOKEN}` },
    ]);
  });

  it("never replaces an Authorization the caller set (the operator bearer)", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    const { seen, fetchImpl } = recording();
    const client = new DaemonClient("http://100.64.7.8:7433", { ...fakeProtection, fetchImpl, homeAddresses: HOME_TAILNET });
    await client.post("/api/mission-control/action", {}, { headers: { authorization: "Bearer operator-value" } });
    expect(seen).toEqual([{ method: "POST", authorization: "Bearer operator-value" }]);
  });

  it("never replaces an Authorization the caller set on a GET either (workspaces-1tob)", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    const { seen, fetchImpl } = recording();
    const client = new DaemonClient("http://100.64.7.8:7433", { ...fakeProtection, fetchImpl, homeAddresses: HOME_TAILNET });
    await client.get("/api/transcripts/s/tail", { headers: { authorization: "Bearer caller-value" } });
    expect(seen).toEqual([{ method: "GET", authorization: "Bearer caller-value" }]);
  });

  it("a GET to an address this home's daemon does not serve carries no token (workspaces-1tob)", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    const { seen, fetchImpl } = recording();
    await new DaemonClient("http://203.0.113.9:7433", { ...fakeProtection, fetchImpl, homeAddresses: HOME_TAILNET }).get("/api/transcripts/s/tail");
    await new DaemonClient("http://100.64.7.8:7434", { ...fakeProtection, fetchImpl, homeAddresses: HOME_TAILNET }).get("/api/transcripts/s/tail");
    expect(seen).toEqual([{ method: "GET", authorization: null }, { method: "GET", authorization: null }]);
  });

  it("a hosts.yaml remote client never carries this home's terminal token", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    const { seen, fetchImpl } = recording();
    const client = remoteDaemonClient((url) => new DaemonClient(url, { fetchImpl }), "http://100.64.9.9:7433", "self-host");
    await client.post("/api/queue/create", {});
    expect(seen).toEqual([{ method: "POST", authorization: null }]);
  });

  it("with no token file an eligible home write is sent without authorization", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "annq-client-"));
    try {
      vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "");
      vi.stubEnv("OPENRIG_HOME", home);
      const { seen, fetchImpl } = recording();
      await new DaemonClient("http://100.64.7.8:7433", { ...fakeProtection, fetchImpl, homeAddresses: HOME_TAILNET }).post("/api/queue/create", {});
      expect(seen).toEqual([{ method: "POST", authorization: null }]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

it("a 401 after a missing-token write names the file and its source", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "annq-missing-"));
  try {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "");
    vi.stubEnv("OPENRIG_HOME", home);
    const fetchImpl = vi.fn(() => Promise.resolve(new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 })));
    const result = await new DaemonClient("http://100.64.7.8:7433", { ...fakeProtection, fetchImpl, homeAddresses: HOME_TAILNET }).post("/api/queue/create", {});
    expect(result.data).toEqual({ error: "unauthorized", withheld_reason: "token-file-missing", withheld_token_path: path.join(home, "terminal-token"), withheld_token_source: "OPENRIG_HOME" });
    expect(missingTokenForRefusal(result.data as object)).toEqual({ tokenPath: path.join(home, "terminal-token"), source: "OPENRIG_HOME" });
    const scalarTransport = vi.fn(() => Promise.resolve(new Response(JSON.stringify("denied"), { status: 401 })));
    const scalar = await new DaemonClient("http://100.64.7.8:7433", { ...fakeProtection, fetchImpl: scalarTransport, homeAddresses: HOME_TAILNET }).post("/api/queue/create", {});
    expect(scalar.data).toEqual({ error: "denied", withheld_reason: "token-file-missing", withheld_token_path: path.join(home, "terminal-token"), withheld_token_source: "OPENRIG_HOME" });

    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      printRefusalHint(result.data);
      expect(stderr).toHaveBeenCalledWith(`token-file-missing: ${path.join(home, "terminal-token")} (source: OPENRIG_HOME)`);
    } finally { stderr.mockRestore(); }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

// workspaces-annq (CoS ruling, 2026-11-27): the home's terminal token goes only to an address this home's daemon serves: loopback, this
// host's tailnet address, or the host its daemon.json records. A direct OPENRIG_URL or an explicit DaemonClient(url) naming any other host
// gets no token, so it never leaves the box; a write there gets that daemon's 401, which points at hosts.yaml target credentials.
describe("workspaces-annq: the home's terminal token goes only to an address this home's daemon serves", () => {
  const home = { tailnetAddress: "100.64.7.8", recordedHost: null, port: 7433 };
  async function sent(url: string, homeAddresses: { tailnetAddress: string | null; recordedHost: string | null; port: number | null } = home): Promise<string | null> {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    const { seen, fetchImpl } = recording();
    await new DaemonClient(url, { ...fakeProtection, fetchImpl, homeAddresses }).post("/api/queue/create", {});
    return seen[0]!.authorization;
  }

  it("an unrelated host named directly (OPENRIG_URL) gets no token", async () => {
    vi.stubEnv("OPENRIG_URL", "http://203.0.113.9:7433");
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    const { seen, fetchImpl } = recording();
    await new DaemonClient(undefined, { ...fakeProtection, fetchImpl, homeAddresses: home }).post("/api/queue/create", {});
    expect(seen).toEqual([{ method: "POST", authorization: null }]);
  });

  it("an unrelated host by name, or another tailnet host, gets no token", async () => {
    expect(await sent("http://daemon.example.org:7433")).toBeNull();
    expect(await sent("http://100.64.9.9:7433")).toBeNull();
    expect(await sent("http://[fd7a:115c:a1e0::9]:7433")).toBeNull();
  });

  it("loopback gets it: 127.0.0.0/8, ::1 and localhost", async () => {
    expect(await sent("http://127.0.0.1:7433")).toBe(`Bearer ${TOKEN}`);
    expect(await sent("http://127.8.0.1:7433")).toBe(`Bearer ${TOKEN}`);
    expect(await sent("http://[::1]:7433")).toBe(`Bearer ${TOKEN}`);
    expect(await sent("http://localhost:7433")).toBe(`Bearer ${TOKEN}`);
  });

  it("this host's tailnet address gets it; with no tailnet address, no tailnet host does", async () => {
    expect(await sent("http://100.64.7.8:7433")).toBe(`Bearer ${TOKEN}`);
    expect(await sent("http://100.64.7.8:7433", { tailnetAddress: null, recordedHost: null, port: 7433 })).toBeNull();
    expect(await sent("http://[fd7a:115c:a1e0::7]:7433", { tailnetAddress: "fd7a:115c:a1e0::7", recordedHost: null, port: 7433 })).toBe(`Bearer ${TOKEN}`);
  });

  it("the host this home's daemon.json records gets it (an explicit bind)", async () => {
    expect(await sent("http://192.0.2.4:7444", { tailnetAddress: null, recordedHost: "192.0.2.4", port: 7444 })).toBe(`Bearer ${TOKEN}`);
    expect(await sent("http://192.0.2.5:7444", { tailnetAddress: null, recordedHost: "192.0.2.4", port: 7444 })).toBeNull();
  });

  // verify-sec annq r2 P1: the token went to a home host at a port its daemon does not serve.
  it("a home host at a port this home's daemon does not serve gets no token, by DaemonClient(url) and by OPENRIG_URL", async () => {
    const recorded = { tailnetAddress: "100.64.7.8", recordedHost: "192.0.2.4", port: 7444 };
    expect(await sent("http://100.64.7.8:7434", recorded)).toBeNull();
    expect(await sent("http://192.0.2.4:7445", recorded)).toBeNull();
    expect(await sent("http://100.64.7.8:7444", recorded)).toBe(`Bearer ${TOKEN}`);
    vi.stubEnv("OPENRIG_URL", "http://192.0.2.4:7445");
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    const { seen, fetchImpl } = recording();
    await new DaemonClient(undefined, { ...fakeProtection, fetchImpl, homeAddresses: recorded }).post("/api/queue/create", {});
    expect(seen).toEqual([{ method: "POST", authorization: null }]);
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
