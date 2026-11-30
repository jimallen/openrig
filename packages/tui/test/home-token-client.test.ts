// workspaces-glpc (CoS threat line, 2026-11-27): the home terminal token is never sent to an address that is not loopback, this host's
// tailnet address, or the host the home daemon.json records, from any CLI or TUI path. The TUI handed its client the CLI's
// terminalAuthHeaders for every request, whatever --url or OPENRIG_URL named. Now the CLI's rule decides for the address the client
// resolved: these rows drive the real CLI rule (homeTerminalHeaderSource) through the TUI's client.
import { afterEach, describe, expect, it, vi } from "vitest";
import { homeTokenDaemonClient } from "../src/daemon-client.js";
import { homeTerminalHeaderSource } from "../../cli/src/client.js";

afterEach(() => { vi.unstubAllEnvs(); });

const TOKEN = "synthetic-glpc-tui-value";
const HOME = { tailnetAddress: "100.64.7.8", recordedHost: null, port: 7433 };

function recording() {
  const seen: Array<{ url: string; auth: string | null }> = [];
  const fetchImpl = ((url: string, init?: RequestInit) => {
    seen.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
    return Promise.resolve(new Response(JSON.stringify({ provider: "herdr", ok: true, opened: ["a@r"], absent: [], degraded: [], pages: 1 }), { status: 200, headers: { "content-type": "application/json" } }));
  }) as typeof fetch;
  return { seen, fetchImpl };
}

describe("workspaces-glpc: the TUI's client sends the home token only to an address this home's daemon serves", () => {
  it.each([
    ["--url naming another daemon", "http://203.0.113.9:7433", undefined, null],
    ["OPENRIG_URL naming another daemon", undefined, "http://100.64.9.9:7433", null],
    ["--url at loopback", "http://127.0.0.1:7433", undefined, `Bearer ${TOKEN}`],
    ["OPENRIG_URL at this host's tailnet address", undefined, "http://100.64.7.8:7433", `Bearer ${TOKEN}`],
    ["OPENRIG_URL at this host's tailnet address, another port", undefined, "http://100.64.7.8:7434", null],
  ])("%s", async (_case, url, envUrl, expected) => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    if (envUrl) vi.stubEnv("OPENRIG_URL", envUrl);
    const resolved: string[] = [];
    const r = recording();
    const client = homeTokenDaemonClient(url, (base) => { resolved.push(base); return homeTerminalHeaderSource(base, HOME); }, r.fetchImpl, (fake) => fake);
    await client.openTerminal("rig:acme");
    expect(resolved).toEqual([url ?? envUrl]);
    expect(r.seen.map((s) => s.auth)).toEqual([expected]);
  });
});

it("checks the established TUI connection before sending the home token", async () => {
  const { createServer } = await import("node:http");
  const { verifiedHomeFetch } = await import("../../cli/src/verified-home-fetch.js");
  const seen: Array<string | undefined> = [];
  const server = createServer((request, response) => {
    seen.push(request.headers.authorization);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, opened: ["a@r"], absent: [], degraded: [], pages: 1 }));
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    let own = false;
    const client = homeTokenDaemonClient(`http://127.0.0.1:${address.port}`, (base) => homeTerminalHeaderSource(base, HOME), undefined,
      (transport) => verifiedHomeFetch(transport, { ownedByCurrentUser: () => own }));
    await expect(client.openTerminal("rig:acme")).rejects.toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED" });
    own = true;
    await client.openTerminal("rig:acme");
    expect(seen).toEqual([`Bearer ${TOKEN}`]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

it("refuses the write if the protected transport is unavailable", async () => {
  const r = recording();
  vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
  const client = homeTokenDaemonClient("http://127.0.0.1:7433", (base) => homeTerminalHeaderSource(base, HOME), r.fetchImpl);
  await expect(client.openTerminal("rig:acme")).rejects.toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED", reason: "inspection-unavailable" });
  expect(r.seen).toEqual([]);
});
