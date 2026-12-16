// workspaces-8m9u (one token chokepoint; threat line, CoS 2026-12-02T08:11Z), carried by workspaces-06u5 (Jim, 2026-12-03: "writes and
// reads need no token"): there is no home terminal token any more, and no cli/tui src reads one or builds its header. The chokepoint
// itself stays: DaemonClient.homeFetch. Every request whose Response its caller reads itself (doctor's host rows,
// the health and kernel probes, the chatroom and workflow streams, the TUI's client) goes through DaemonClient.homeFetch; the separate
// header source (homeTerminalHeaderSource / homeTerminalHeaderDecision) is retired. DaemonClient still keeps an Authorization its
// caller supplies, unchanged and only to a connection it can verify (it was the operator bearer's rule, ruling Q2 = C,
// workspaces-aiyf); no cli/tui src supplies one since workspaces-06u5, and the rows below pin the guard for any caller that does.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/client.js";
import { must } from "./helpers/must.js";

afterEach(() => { vi.unstubAllEnvs(); });

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
// Built at runtime, split at a separator, so no tracked line holds a credential-shaped literal (scripts/test-credential-literals).
const TOKEN = ["synthetic-8m9u", "home-terminal-value"].join("-");
const HOME = { tailnetAddress: "100.64.7.8", recordedHost: "192.0.2.4", port: 7444 };

/** Every code line of every file git lists under packages/cli/src and packages/tui/src (a census, not a list of sites). */
function srcLines(): { files: string[]; lines: { file: string; line: number; text: string }[] } {
  const files = execFileSync("git", ["ls-files", "--", "packages/cli/src", "packages/tui/src"], { cwd: REPO, encoding: "utf8" })
    .split("\n").filter((f) => /\.(ts|tsx)$/.test(f));
  const lines = files.flatMap((file) => fs.readFileSync(path.join(REPO, file), "utf8").split("\n").map((text, i) => ({ file, line: i + 1, text })));
  return { files, lines };
}

describe("workspaces-8m9u census: one home-token chokepoint", () => {
  it("workspaces-8m9u: no cli/tui src outside client.ts names the retired home-token header source", () => {
    const { files, lines } = srcLines();
    const retired = lines.filter((l) => /\bhomeTerminalHeader(Source|Decision)\b/.test(l.text));
    const homeFetchUsers = [...new Set(lines.filter((l) => l.text.includes('.homeFetch()')).map((l) => l.file))].sort();
    console.log(`8m9u census: ${String(files.length)} cli+tui src files; ${String(retired.length)} lines name the retired header source; homeFetch used in ${String(homeFetchUsers.length)} files`);
    // Positive controls: the population is real, and the census sees the chokepoint and the callers that moved onto it.
    expect(files.length).toBeGreaterThan(200);
    expect(retired.map((l) => `${l.file}:${String(l.line)}: ${l.text.trim()}`)).toEqual([]);
    expect(lines.some((l) => l.file === "packages/cli/src/client.ts" && /^\s*homeFetch\(\): HomeFetch \{/.test(l.text))).toBe(true);
    expect(homeFetchUsers).toEqual([
      "packages/cli/src/commands/chatroom.ts", "packages/cli/src/commands/daemon.ts", "packages/cli/src/commands/doctor.ts",
      "packages/cli/src/commands/host.ts", "packages/cli/src/commands/workflow-follow.ts", "packages/cli/src/daemon-lifecycle.ts",
      "packages/cli/src/node-launchd-daemon.ts", "packages/tui/src/daemon-client.ts",
    ]);
  });

  // Ruling Q1 = A, carried by workspaces-06u5: no cli/tui src builds a home-token header, client.ts included. The other token kinds
  // are named exceptions, each with the destination rule it has now (none is the home terminal token). The seat's activity-hook token
  // (startup-proof.ts) is gone with the token (D3), the operator bearer (--bearer / OPENRIG_AUTH_BEARER_TOKEN on queue resolve,
  // rig policy set/unset and spec-source set) with the operator gate (C3d), and a hosts.yaml remote's bearer (host-registry.ts,
  // ps.ts) with host bearers (D4: a host is reached by its URL alone).
  const EXCEPTIONS: Record<string, string> = {
    "packages/cli/src/commands/project-jev.ts": "the TypeSafe API key, sent only to the fixed Jev endpoint",
  };
  it("every Bearer header built in cli/tui src is one of the named exceptions, and client.ts builds none (the population is printed)", () => {
    const { files, lines } = srcLines();
    const bearer = lines.filter((l) => /Bearer \$\{|["'`]Bearer ["'`]\s*\+/.test(l.text) && !/^\s*(\/\/|\*|\/\*)/.test(l.text));
    const kind = (file: string) => file === "packages/cli/src/client.ts" ? "client" : file in EXCEPTIONS ? "exception" : "unclassified";
    const count = (k: string) => bearer.filter((l) => kind(l.file) === k).length;
    console.log(`8m9u bearer census: ${String(files.length)} cli+tui src files, ${String(bearer.length)} lines build a Bearer header: client ${String(count("client"))}, exception ${String(count("exception"))}, unclassified ${String(count("unclassified"))}`);
    expect(files.length).toBeGreaterThan(200);
    expect(count("exception")).toBeGreaterThan(0); // positive control: the census sees the exceptions' headers
    expect(bearer.filter((l) => kind(l.file) === "client").map((l) => `${l.file}:${String(l.line)}: ${l.text.trim()}`)).toEqual([]);
    // Tight: every named exception still builds one (a stale entry fails), and nothing else does.
    expect([...new Set(bearer.filter((l) => kind(l.file) === "exception").map((l) => l.file))].sort()).toEqual(Object.keys(EXCEPTIONS).sort());
    expect(bearer.filter((l) => kind(l.file) === "unclassified").map((l) => `${l.file}:${String(l.line)}: ${l.text.trim()}`)).toEqual([]);
  });

  // Review F2 (CoS ruling, 2026-12-02): the census keys on where the home token comes from, not on how a header is spelled. Only
  // client.ts may read its variable, its file or its reader; a header built any other way from any of them is caught here.
  it("workspaces-06u5: no cli/tui src reads the home token, client.ts included: its variable, its file name or its reader", () => {
    const { files, lines } = srcLines();
    // A read of the variable: an env access (env.X, env["X"]), the name as a whole string literal (an env lookup by name), or a
    // destructuring of it; a message that only names it reads nothing. The reader, its policy, and the token file's own name.
    const VAR = "(OPENRIG|RIGGED)_TERMINAL_BEARER_TOKEN";
    const SOURCE = new RegExp([
      `\\benv\\s*(\\.\\s*|\\[\\s*["'\`])${VAR}\\b`, `["'\`]${VAR}["'\`]`, `\\{[^}]*\\b${VAR}\\b[^}]*\\}\\s*=`,
      "\\bresolveTerminalToken\\b", "\\bterminalAuthHeaders\\b", "\\bTERMINAL_TOKEN_POLICY\\b", "[\"'`/]terminal-token[\"'`]",
    ].join("|"));
    const hits = lines.filter((l) => SOURCE.test(l.text) && !/^\s*(\/\/|\*|\/\*)/.test(l.text));
    console.log(`06u5 token-source census: ${String(files.length)} cli+tui src files (${String(lines.length)} lines); ${String(hits.length)} code lines name the home token's source`);
    expect(files.length).toBeGreaterThan(200);
    // Positive control for the instrument: each form it must catch, as base's client.ts spelled them, is caught.
    for (const form of ['const token = process.env.OPENRIG_TERMINAL_BEARER_TOKEN;', 'readOpenRigEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "RIGGED_TERMINAL_BEARER_TOKEN")',
      'const { OPENRIG_TERMINAL_BEARER_TOKEN } = env;', "resolveTerminalToken(home)", 'path.join(home, "terminal-token")']) {
      expect(SOURCE.test(form), form).toBe(true);
    }
    expect(hits.map((l) => `${l.file}:${String(l.line)}: ${l.text.trim()}`)).toEqual([]);
  });
});

/** A real HTTP server on loopback recording each request's path and Authorization. */
async function server(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const seen: { path: string; auth: string | undefined }[] = [];
  const srv = createServer((req, res) => { seen.push({ path: req.url ?? "", auth: req.headers.authorization }); handler(req, res); });
  await new Promise<void>((resolve, reject) => srv.once("error", reject).listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${String((srv.address() as AddressInfo).port)}`;
  return { url, seen, close: () => new Promise<void>((resolve) => { srv.closeAllConnections(); srv.close(() => { resolve(); }); }) };
}

describe("workspaces-8m9u: DaemonClient.homeFetch on the wire", () => {
  it("refuses a URL on another origin than its client's, before anything is sent", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    const sent = vi.fn<typeof fetch>(() => Promise.resolve(new Response("{}")));
    const homeFetch = new DaemonClient("http://127.0.0.1:7433", { homeAddresses: HOME, fetchImpl: sent }).homeFetch();
    await expect(homeFetch("http://203.0.113.9:7433/healthz")).rejects.toThrow("is not this client's daemon");
    await expect(homeFetch("http://127.0.0.1:7434/healthz")).rejects.toThrow("nothing was sent");
    expect(sent).not.toHaveBeenCalled();
  });

  it("sends no token on loopback, whatever a leftover variable holds, and follows a redirect to another origin with none", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    const other = await server((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
    const home = await server((_req, res) => { res.writeHead(302, { location: `${other.url}/landed` }); res.end(); });
    try {
      const res = await new DaemonClient(home.url).homeFetch()(`${home.url}/healthz`);
      expect(res.status).toBe(200);
      expect(home.seen).toEqual([{ path: "/healthz", auth: undefined }]);
      expect(other.seen).toEqual([{ path: "/landed", auth: undefined }]);
    } finally { await home.close(); await other.close(); }
  });

  it("returns a stream's Response before its body ends, the body unread", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    const streamControl: { finish?: () => void } = {};
    const stream = await server((_req, res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.write("data: first\n\n"); streamControl.finish = () => res.end("data: last\n\n"); });
    try {
      const res = await new DaemonClient(stream.url).homeFetch()(`${stream.url}/api/workflow/sse`, { headers: { Accept: "text/event-stream" } });
      expect(res.ok).toBe(true);
      expect(stream.seen).toEqual([{ path: "/api/workflow/sse", auth: undefined }]);
      const reader = must(res.body, "res.body").getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: first\n\n");
      must(streamControl.finish, "stream finish callback")();
      let rest = "";
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) rest += new TextDecoder().decode(chunk.value);
      expect(rest).toBe("data: last\n\n");
    } finally { await stream.close(); }
  });

  // Review F1 (CoS ruling, 2026-12-02), carried by workspaces-06u5: with no token, an injected transport with no ownership check is the
  // transport the request goes through, and it carries no Authorization.
  it("an injected transport with no ownership check carries the request, with no Authorization", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    const srv = await server((_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
    const injected = vi.fn<typeof fetch>((input, init) => fetch(input, init));
    try {
      const res = await new DaemonClient(srv.url, { fetchImpl: injected }).homeFetch()(`${srv.url}/healthz`);
      expect(res.status).toBe(200);
      expect(srv.seen).toEqual([{ path: "/healthz", auth: undefined }]);
      expect(injected).toHaveBeenCalledTimes(1);
    } finally { await srv.close(); }
  });

  it("with an injected ownership check, sends through the caller's protector, never the bare transport, with no Authorization", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    const bare = vi.fn<typeof fetch>(() => Promise.resolve(new Response("{}")));
    const protectedAuth: (string | null)[] = [];
    const client = new DaemonClient("http://127.0.0.1:7433", { fetchImpl: bare, connectionOwnership: { ownedByCurrentUser: () => true },
      protectFetch: () => (_u, init) => { protectedAuth.push(new Headers(init?.headers).get("authorization")); return Promise.resolve(new Response("{}")); } });
    await client.homeFetch()("http://127.0.0.1:7433/healthz");
    expect(protectedAuth).toEqual([null]);
    expect(bare).not.toHaveBeenCalled();
  });

  it("keeps a caller-supplied Authorization unchanged, and adds nothing to it", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    const srv = await server((_req, res) => { res.writeHead(200); res.end("{}"); });
    try {
      await new DaemonClient(srv.url).homeFetch()(`${srv.url}/healthz`, { headers: { Authorization: "Bearer operator-8m9u" } });
      expect(srv.seen).toEqual([{ path: "/healthz", auth: "Bearer operator-8m9u" }]);
    } finally { await srv.close(); }
  });
});

describe("workspaces-8m9u: a caller-supplied Authorization keeps its rule (ruling Q2 = C, workspaces-aiyf)", () => {
  it("DaemonClient sends a caller-supplied Authorization to a verified daemon this home does not serve, and nothing on the next request", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    const seen: (string | null)[] = [];
    const client = new DaemonClient("http://203.0.113.9:7444", { homeAddresses: HOME,
      connectionOwnership: { ownedByCurrentUser: () => true }, protectFetch: (transport) => transport,
      fetchImpl: (_u, init) => { seen.push(new Headers(init?.headers).get("authorization")); return Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "application/json" } })); } });
    await client.post("/api/mission-control/action", { verb: "resolve" }, { headers: { Authorization: "Bearer operator-8m9u" } });
    await client.get("/api/rigs");
    expect(seen).toEqual(["Bearer operator-8m9u", null]);
  });
});
