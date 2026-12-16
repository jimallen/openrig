// workspaces-glpc, workspaces-8m9u, carried by workspaces-06u5 (Jim, 2026-12-03: "writes and reads need no token"): the TUI's client
// sends every request through the CLI DaemonClient's homeFetch for the address the client resolved (--url, then OPENRIG_URL, then the
// default), and since workspaces-06u5 no request carries a token, whatever a leftover OPENRIG_TERMINAL_BEARER_TOKEN holds and whichever
// address it names. These rows drive the real CLI client through the TUI's. The missing-token rows (token-file-missing on a rejected
// write) are gone with the token; the "refuses the write if the protected transport is unavailable" row now asserts the write goes out
// with no Authorization, since there is no credential for a protector to guard.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cliHomeTokenTransport, defaultDaemonUrl, homeTokenDaemonClient, NO_TAILNET_DAEMON_URL, type HomeTokenTransport } from "../src/daemon-client.js";
import { DaemonClient as CliDaemonClient } from "../../cli/src/client.js";

afterEach(() => { vi.unstubAllEnvs(); });

const LEFTOVER = "synthetic-06u5-leftover-tui-value";
const HOME = { tailnetAddress: "100.64.7.8", recordedHost: null, port: 7433 };
// An in-memory transport's protector is a fake, never a network boundary.
const fakeProtection = { connectionOwnership: { ownedByCurrentUser: () => true }, protectFetch: (transport: typeof fetch) => transport };

/** The CLI's chokepoint for the TUI, as main.ts builds it, over the given CLI client options. */
function cliHome(options: ConstructorParameters<typeof CliDaemonClient>[1], resolved?: string[]): HomeTokenTransport {
  return { fetchFor: (base) => { resolved?.push(base); return new CliDaemonClient(base, { homeAddresses: HOME, ...options }).homeFetch(); } };
}

function recording() {
  const seen: { url: string; auth: string | null }[] = [];
  const fetchImpl: typeof fetch = (url, init) => {
    seen.push({ url: url instanceof Request ? url.url : url.toString(), auth: new Headers(init?.headers).get("authorization") });
    return Promise.resolve(new Response(JSON.stringify({ provider: "herdr", ok: true, opened: ["a@r"], absent: [], degraded: [], pages: 1 }), { status: 200, headers: { "content-type": "application/json" } }));
  };
  return { seen, fetchImpl };
}

describe("workspaces-06u5: the TUI's client resolves its address and sends no token to it", () => {
  it.each([
    ["--url naming another daemon", "http://203.0.113.9:7433", undefined],
    ["OPENRIG_URL naming another daemon", undefined, "http://100.64.9.9:7433"],
    ["--url at loopback", "http://127.0.0.1:7433", undefined],
    ["OPENRIG_URL at this host's tailnet address", undefined, "http://100.64.7.8:7433"],
    ["OPENRIG_URL at this host's tailnet address, another port", undefined, "http://100.64.7.8:7434"],
  ])("%s", async (_case, url, envUrl) => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", LEFTOVER);
    if (envUrl) vi.stubEnv("OPENRIG_URL", envUrl);
    const resolved: string[] = [];
    const r = recording();
    const client = homeTokenDaemonClient(url, cliHome({ ...fakeProtection, fetchImpl: r.fetchImpl }, resolved));
    await client.openTerminal("rig:acme");
    expect(resolved).toEqual([url ?? envUrl]);
    expect(r.seen.map((s) => [new URL(s.url).origin, s.auth])).toEqual([[url ?? envUrl, null]]);
  });
});

it("uses a loopback TUI connection without inspecting ownership, and sends no Authorization on it", async () => {
  const { createServer } = await import("node:http");
  const seen: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    seen.push(request.headers.authorization);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, opened: ["a@r"], absent: [], degraded: [], pages: 1 }));
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", LEFTOVER);
    const inspect = vi.fn(() => true);
    const client = homeTokenDaemonClient(`http://127.0.0.1:${String(address.port)}`, cliHome({ connectionOwnership: { ownedByCurrentUser: inspect } }));
    await client.openTerminal("rig:acme");
    await client.openTerminal("rig:acme");
    expect(seen).toEqual([undefined, undefined]);
    expect(inspect).not.toHaveBeenCalled();
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => { if (error) reject(error); else resolve(); }));
  }
});

it("a write to this host's tailnet address through an injected transport goes out with no Authorization (no credential to protect)", async () => {
  const r = recording();
  vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", LEFTOVER);
  const client = homeTokenDaemonClient("http://100.64.7.8:7433", cliHome({ fetchImpl: r.fetchImpl }));
  expect((await client.openTerminal("rig:acme")).ok).toBe(true);
  expect(r.seen.map((row) => row.auth)).toEqual([null]);
});

it("workspaces-8m9u: without the CLI's chokepoint the TUI's client sends no token", async () => {
  const r = recording();
  vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", LEFTOVER);
  const client = homeTokenDaemonClient("http://127.0.0.1:7433", null, r.fetchImpl);
  expect((await client.openTerminal("rig:acme")).ok).toBe(true);
  expect(r.seen.map((row) => row.auth)).toEqual([null]);
});

// workspaces-06u5: the daemon listens only on this host's tailnet address, so a TUI given no address never falls back to loopback. It asks
// the CLI's home resolver (the one every rig command uses); without a CLI it takes this host's tailnet endpoint, and with no tailnet
// address an address that names that, never one a loopback refusal would answer.
describe("workspaces-06u5: the TUI's address when none is given", () => {
  const TAILNET_IF = [{ address: "127.0.0.1", internal: true }, { address: "192.168.1.4", internal: false }, { address: "100.64.7.8", internal: false }];

  it("without a CLI: this host's tailnet address on the default port", () => {
    expect(defaultDaemonUrl(TAILNET_IF)).toBe("http://100.64.7.8:7433");
  });

  it("without a CLI and with no tailnet address: the no-tailnet address, never loopback", () => {
    expect(defaultDaemonUrl([{ address: "127.0.0.1", internal: true }, { address: "192.168.1.4", internal: false }])).toBe(NO_TAILNET_DAEMON_URL);
  });

  it("with the CLI: the CLI resolver's address, when neither --url nor OPENRIG_URL names one", () => {
    vi.stubEnv("OPENRIG_URL", undefined);
    const resolved: string[] = [];
    const home: HomeTokenTransport = { fetchFor: (base) => { resolved.push(base); return recording().fetchImpl; }, homeUrl: () => "http://100.64.5.5:7444" };
    const client = homeTokenDaemonClient(undefined, home);
    expect(client.baseUrl).toBe("http://100.64.5.5:7444");
    expect(resolved).toEqual(["http://100.64.5.5:7444"]);
  });

  it.each([
    ["--url", "http://100.64.9.9:7433", undefined],
    ["OPENRIG_URL", undefined, "http://100.64.9.8:7433"],
  ])("%s still wins over the CLI resolver", (_case, url, envUrl) => {
    vi.stubEnv("OPENRIG_URL", envUrl);
    const home: HomeTokenTransport = { fetchFor: () => recording().fetchImpl, homeUrl: () => "http://100.64.5.5:7444" };
    expect(homeTokenDaemonClient(url, home).baseUrl).toBe(url ?? envUrl);
  });

  it("the CLI's chokepoint reports the CLI client's own home address", async () => {
    class ResolvingClient { readonly baseUrl: string; constructor(base?: string) { this.baseUrl = base ?? "http://100.64.5.6:7433"; } homeFetch(): typeof fetch { return recording().fetchImpl; } }
    const home = await cliHomeTokenTransport("/opt/cli/dist/bin-wrapper.js", () => Promise.resolve({ DaemonClient: ResolvingClient }));
    expect(home.homeUrl?.()).toBe("http://100.64.5.6:7433");
  });
});
