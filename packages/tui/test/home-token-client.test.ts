import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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

it("uses a loopback TUI connection without inspecting ownership", async () => {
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
    const inspect = vi.fn(() => own);
    const client = homeTokenDaemonClient(`http://127.0.0.1:${address.port}`, (base) => homeTerminalHeaderSource(base, HOME), undefined,
      (transport) => verifiedHomeFetch(transport, { ownedByCurrentUser: inspect }));
    await client.openTerminal("rig:acme");
    own = true;
    await client.openTerminal("rig:acme");
    expect(seen).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);
    expect(inspect).not.toHaveBeenCalled();
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

it("uses an injected loopback transport without a socket protector", async () => {
  const r = recording();
  vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
  const client = homeTokenDaemonClient("http://127.0.0.1:7433", (base) => homeTerminalHeaderSource(base, HOME), r.fetchImpl);
  expect((await client.openTerminal("rig:acme")).ok).toBe(true);
  expect(r.seen.map((row) => row.auth)).toEqual([`Bearer ${TOKEN}`]);
});

it("refuses the write if the protected transport is unavailable", async () => {
  const r = recording();
  vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
  const client = homeTokenDaemonClient("http://100.64.7.8:7433", (base) => homeTerminalHeaderSource(base, HOME), r.fetchImpl);
  await expect(client.openTerminal("rig:acme")).rejects.toMatchObject({ code: "ERR_CREDENTIAL_OWNER_UNVERIFIED", reason: "inspection-unavailable" });
  expect(r.seen).toEqual([]);
});

it("names a missing home token on a rejected TUI write", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "clkz-tui-"));
  try {
    vi.stubEnv("OPENRIG_HOME", home);
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", undefined);
    const transport: typeof fetch = () => Promise.resolve(new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: { "content-type": "application/json" } }));
    const client = homeTokenDaemonClient("http://100.64.7.8:7433", (base) => homeTerminalHeaderSource(base, HOME), transport, (fake) => fake);
    const expected = `token-file-missing: ${path.join(home, "terminal-token")} (source: OPENRIG_HOME)`;
    await expect(client.openTerminal("rig:acme")).rejects.toThrow(expected);
    await expect(client.startupRequest("/fixture", {})).rejects.toThrow(expected);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

it("keeps missing-token details with each concurrent rejected TUI write", async () => {
  let index = 0;
  let missing: { tokenPath: string; source: string } | undefined;
  const source = Object.assign(() => { index++; missing = { tokenPath: `/fixture/token-${index}`, source: `source-${index}` }; return {}; }, {
    takeMissing: () => { const value = missing; missing = undefined; return value; },
  });
  const replies: Array<(response: Response) => void> = [];
  const transport: typeof fetch = () => new Promise<Response>((resolve) => { replies.push(resolve); });
  const client = homeTokenDaemonClient("http://127.0.0.1:7433", () => source, transport, (fake) => fake);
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
