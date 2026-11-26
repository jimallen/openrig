// workspaces-annq review F1: beyond loopback the daemon refuses any request but GET and HEAD that carries no token it holds. A client of
// this home's own daemon therefore sends the home's terminal token on every such request that names no Authorization of its own; a
// hosts.yaml remote (remoteDaemonClient) never gets this home's token, since its caller sets that host's bearer.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonClient, remoteDaemonClient } from "../src/client.js";

const TOKEN = "synthetic-annq-terminal-test-value";
afterEach(() => { vi.unstubAllEnvs(); });

function recording(): { seen: Array<{ method: string; authorization: string | null }>; fetchImpl: typeof fetch } {
  const seen: Array<{ method: string; authorization: string | null }> = [];
  const fetchImpl = ((_url: string | URL | Request, init?: RequestInit) => {
    seen.push({ method: init?.method ?? "GET", authorization: new Headers(init?.headers).get("authorization") });
    return Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
  }) as typeof fetch;
  return { seen, fetchImpl };
}

describe("workspaces-annq F1: the home's client sends its terminal token on writes", () => {
  it("POST, PUT and DELETE carry the terminal token; GET does not", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    const { seen, fetchImpl } = recording();
    const client = new DaemonClient("http://100.64.7.8:7433", { fetchImpl });
    await client.post("/api/queue/create", {});
    await client.put("/api/rig-mode/bindings/rig/x", {});
    await client.delete("/api/rigs/r1");
    await client.get("/api/rigs");
    expect(seen).toEqual([
      { method: "POST", authorization: `Bearer ${TOKEN}` },
      { method: "PUT", authorization: `Bearer ${TOKEN}` },
      { method: "DELETE", authorization: `Bearer ${TOKEN}` },
      { method: "GET", authorization: null },
    ]);
  });

  it("never replaces an Authorization the caller set (the operator bearer)", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    const { seen, fetchImpl } = recording();
    const client = new DaemonClient("http://100.64.7.8:7433", { fetchImpl });
    await client.post("/api/mission-control/action", {}, { headers: { authorization: "Bearer operator-value" } });
    expect(seen).toEqual([{ method: "POST", authorization: "Bearer operator-value" }]);
  });

  it("a hosts.yaml remote client never carries this home's terminal token", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    const { seen, fetchImpl } = recording();
    const client = remoteDaemonClient((url) => new DaemonClient(url, { fetchImpl }), "http://100.64.9.9:7433", "self-host");
    await client.post("/api/queue/create", {});
    expect(seen).toEqual([{ method: "POST", authorization: null }]);
  });

  it("control: with no token in the environment and no token file, a write carries none", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "annq-client-"));
    try {
      vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "");
      vi.stubEnv("OPENRIG_HOME", home);
      const { seen, fetchImpl } = recording();
      await new DaemonClient("http://100.64.7.8:7433", { fetchImpl }).post("/api/queue/create", {});
      expect(seen).toEqual([{ method: "POST", authorization: null }]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
