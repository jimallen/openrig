import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
// workspaces-glpc (CoS threat line, 2026-11-27): the home terminal token is never sent to an address that is not loopback, this host's
// tailnet address, or the host the home daemon.json records, from any CLI or TUI path. The TUI handed its client the CLI's
// terminalAuthHeaders for every request, whatever --url or OPENRIG_URL named. Now the CLI's rule decides for the address the client
// resolved: these rows drive the real CLI rule through the TUI's client. workspaces-8m9u: that rule is now the CLI DaemonClient's
// homeFetch (the one chokepoint), which the TUI's client sends every request through.
import { afterEach, describe, expect, it, vi } from "vitest";
import { homeTokenDaemonClient, type HomeTokenTransport } from "../src/daemon-client.js";
import { DaemonClient as CliDaemonClient, missingHomeTokenOf } from "../../cli/src/client.js";

afterEach(() => { vi.unstubAllEnvs(); });

const TOKEN = "synthetic-glpc-tui-value";
const HOME = { tailnetAddress: "100.64.7.8", recordedHost: null, port: 7433 };
// An in-memory transport's protector is a fake, never a network boundary (as the CLI's home-token-sites rows use it).
const fakeProtection = { connectionOwnership: { ownedByCurrentUser: () => true }, protectFetch: (transport: typeof fetch) => transport };

/** The CLI's chokepoint for the TUI, as main.ts builds it, over the given CLI client options. */
function cliHome(options: ConstructorParameters<typeof CliDaemonClient>[1], resolved?: string[]): HomeTokenTransport {
  return {
    fetchFor: (base) => { resolved?.push(base); return new CliDaemonClient(base, { homeAddresses: HOME, ...options }).homeFetch(); },
    missingTokenOf: missingHomeTokenOf,
  };
}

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
    const client = homeTokenDaemonClient(url, cliHome({ ...fakeProtection, fetchImpl: r.fetchImpl }, resolved));
    await client.openTerminal("rig:acme");
    expect(resolved).toEqual([url ?? envUrl]);
    expect(r.seen.map((s) => s.auth)).toEqual([expected]);
  });
});

it("uses a loopback TUI connection without inspecting ownership", async () => {
  const { createServer } = await import("node:http");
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
    const inspect = vi.fn(() => own);
    const client = homeTokenDaemonClient(`http://127.0.0.1:${address.port}`, cliHome({ connectionOwnership: { ownedByCurrentUser: inspect } }));
    await client.openTerminal("rig:acme");
    own = true;
    await client.openTerminal("rig:acme");
    expect(seen).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);
    expect(inspect).not.toHaveBeenCalled();
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

// workspaces-8m9u review F1 (CoS ruling, 2026-12-02): an injected loopback transport without a socket protector is never handed the
// home token; the verified transport opens its own socket, here to a private listener on a free port.
it("never hands the home token to an injected loopback transport without a socket protector: the verified socket carries it", async () => {
  const { createServer } = await import("node:http");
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
    const r = recording();
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    const client = homeTokenDaemonClient(`http://127.0.0.1:${address.port}`, cliHome({ fetchImpl: r.fetchImpl }));
    expect((await client.openTerminal("rig:acme")).ok).toBe(true);
    expect(seen).toEqual([`Bearer ${TOKEN}`]);
    expect(r.seen).toEqual([]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

it("refuses the write if the protected transport is unavailable", async () => {
  const r = recording();
  vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
  const client = homeTokenDaemonClient("http://100.64.7.8:7433", cliHome({ fetchImpl: r.fetchImpl }));
  await expect(client.openTerminal("rig:acme")).rejects.toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED", reason: "inspection-unavailable" });
  expect(r.seen).toEqual([]);
});

it("names a missing home token on a rejected TUI write", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "clkz-tui-"));
  try {
    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", undefined);
    const transport: typeof fetch = () => Promise.resolve(new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: { "content-type": "application/json" } }));
    const client = homeTokenDaemonClient("http://100.64.7.8:7433", cliHome({ ...fakeProtection, fetchImpl: transport }));
    const expected = `token-file-missing: ${path.join(home, "terminal-token")} (source: OPENRIG_HOME)`;
    await expect(client.openTerminal("rig:acme")).rejects.toThrow(expected);
    await expect(client.startupRequest("/fixture", {})).rejects.toThrow(expected);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

it("keeps missing-token details with each concurrent rejected TUI write", async () => {
  // Each response carries the missing-token detail of its own request (the CLI keys it by response), so concurrent writes keep theirs.
  let index = 0;
  const missingByResponse = new Map<Response, { tokenPath: string; source: string }>();
  const replies: Array<(response: Response) => void> = [];
  const home: HomeTokenTransport = {
    fetchFor: () => () => {
      const n = ++index;
      return new Promise<Response>((resolve) => { replies.push((response) => { missingByResponse.set(response, { tokenPath: `/fixture/token-${n}`, source: `source-${n}` }); resolve(response); }); });
    },
    missingTokenOf: (response) => missingByResponse.get(response),
  };
  const client = homeTokenDaemonClient("http://127.0.0.1:7433", home);
  const first = client.openTerminal("rig:first");
  const second = client.openTerminal("rig:second");
  expect(replies).toHaveLength(2);
  replies[1]!(new Response('{"error":"unauthorized"}', { status: 401 }));
  replies[0]!(new Response('{"error":"unauthorized"}', { status: 401 }));
  await Promise.all([
    expect(first).rejects.toThrow("token-file-missing: /fixture/token-1 (source: source-1)"),
    expect(second).rejects.toThrow("token-file-missing: /fixture/token-2 (source: source-2)"),
  ]);
});

it("workspaces-8m9u: without the CLI's chokepoint the TUI's client sends no token (fail closed)", async () => {
  const r = recording();
  vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
  const client = homeTokenDaemonClient("http://127.0.0.1:7433", null, r.fetchImpl);
  expect((await client.openTerminal("rig:acme")).ok).toBe(true);
  expect(r.seen.map((row) => row.auth)).toEqual([null]);
});
