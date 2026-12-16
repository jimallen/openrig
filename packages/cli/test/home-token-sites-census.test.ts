// workspaces-glpc (CoS threat line, 2026-11-27): the home terminal token is never sent to an address that is not loopback, this host's
// tailnet address, or the host the home daemon.json records, from any CLI or TUI path. Since o9o.78 these sites passed the CLI's
// terminalAuthHeaders() as their own Authorization, which DaemonClient never replaces, so they sent the home token wherever the client
// pointed: a non-home OPENRIG_URL included. Each row runs the real command through a real DaemonClient and records what left it.
// Since workspaces-06u5 (Jim, 2026-12-03: "writes and reads need no token") there is no home token: the rows for the addresses this
// home's daemon serves, which used to carry it, now assert that nothing does, whatever a leftover OPENRIG_TERMINAL_BEARER_TOKEN holds.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonClient, remoteDaemonClient } from "../src/client.js";
import { askCommand } from "../src/commands/ask.js";
import { compactCommand } from "../src/commands/compact.js";
import type { StatusDeps } from "../src/commands/status.js";

const target = vi.hoisted(() => ({ url: "http://203.0.113.9:7433" }));
vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return { ...actual, getDaemonStatus: vi.fn(() => Promise.resolve({ state: "running", healthy: true, pid: 1, port: 7433 })), getDaemonUrl: vi.fn(() => target.url) };
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); process.exitCode = undefined; });

// These tests inject an in-memory transport; its protector is a fake, never a network boundary.
const fakeProtection = { connectionOwnership: { ownedByCurrentUser: () => true }, protectFetch: (transport: typeof fetch) => transport };
const TOKEN = "synthetic-glpc-home-terminal-value";
const HOME = { tailnetAddress: "100.64.7.8", recordedHost: "192.0.2.4", port: 7444 };
// Not loopback, not this host's tailnet address, not the recorded host, or a home host at a port its daemon does not serve.
const FOREIGN = ["http://203.0.113.9:7444", "http://100.64.9.9:7444", "http://daemon.example.org:7444", "http://192.0.2.4:7445"];
// Addresses this home's daemon serves.
const SERVED = ["http://127.0.0.1:7433", "http://100.64.7.8:7444", "http://192.0.2.4:7444"];

/** A real DaemonClient at the command's address; `seen` records each request's path, method and whether it carried any Authorization. */
function harness() {
  const seen: { path: string; method: string; token: boolean }[] = [];
  const clientFactory = (url: string) => new DaemonClient(url, {
    ...fakeProtection,
    homeAddresses: HOME,
    fetchImpl: (u, init) => {
      const href = typeof u === "string" ? u : u instanceof URL ? u.href : u.url;
      seen.push({ path: new URL(href).pathname, method: (init?.method ?? "GET").toUpperCase(), token: new Headers(init?.headers).has("authorization") });
      return Promise.resolve(new Response(JSON.stringify({ question: "q", rig: { name: "r", status: "running", nodeCount: 1, runningCount: 1, uptime: "1h" }, evidence: { backend: "rg", excerpts: [] }, insufficient: true, preparation: null, stage: "compact-sent" }), { status: 200, headers: { "content-type": "application/json" } }));
    },
  });
  const deps: StatusDeps = { lifecycleDeps: {} as StatusDeps["lifecycleDeps"], clientFactory };
  return { seen, deps };
}

function quiet(): void {
  vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
  vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
}

describe("workspaces-glpc, workspaces-06u5: an explicit home-token site sends no token, to a foreign address or a served one", () => {
  it.each(FOREIGN)("rig ask to %s sends no home token", async (url) => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    target.url = url;
    quiet();
    const h = harness();
    await askCommand(h.deps).parseAsync(["node", "ask", "my-rig", "what happened?"]);
    expect(h.seen.filter((r) => r.path === "/api/ask")).toEqual([{ path: "/api/ask", method: "POST", token: false }]);
  });

  it.each(SERVED)("rig ask to %s, an address this home's daemon serves, sends no token either", async (url) => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    target.url = url;
    quiet();
    const h = harness();
    await askCommand(h.deps).parseAsync(["node", "ask", "my-rig", "what happened?"]);
    expect(h.seen.filter((r) => r.path === "/api/ask")).toEqual([{ path: "/api/ask", method: "POST", token: false }]);
  });

  it.each(FOREIGN)("rig compact --state (a GET) to %s sends no home token", async (url) => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    target.url = url;
    quiet();
    const h = harness();
    await compactCommand(h.deps).parseAsync(["node", "rig", "writer@demo", "--state"]);
    expect(h.seen).toEqual([{ path: "/api/compaction/state", method: "GET", token: false }]);
  });

  it.each(SERVED)("rig compact --state to %s sends no token either", async (url) => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    target.url = url;
    quiet();
    const h = harness();
    await compactCommand(h.deps).parseAsync(["node", "rig", "writer@demo", "--state"]);
    expect(h.seen).toEqual([{ path: "/api/compaction/state", method: "GET", token: false }]);
  });
});

// workspaces-8m9u: the header source these rows pinned (doctor's host-rows fetch, the TUI's client) is retired; those callers now ask
// DaemonClient.homeFetch, the one chokepoint. The same tables, read off the wire it sends.
describe("workspaces-glpc, workspaces-8m9u: DaemonClient.homeFetch (doctor's host rows, the probes and streams, the TUI's client)", () => {
  function onWire(url: string) {
    const auths: (string | null)[] = [];
    const client = new DaemonClient(url, { ...fakeProtection, homeAddresses: HOME,
      fetchImpl: (_u, init) => { auths.push(new Headers(init?.headers).get("authorization")); return Promise.resolve(new Response("{}", { status: 200 })); } });
    return { auths, homeFetch: client.homeFetch() };
  }

  it.each(FOREIGN)("for %s it sends no token", async (url) => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    const wire = onWire(url);
    await wire.homeFetch(`${url}/healthz`);
    await wire.homeFetch(`${url}/api/doctor/host`, { method: "POST", body: "{}" });
    expect(wire.auths).toEqual([null, null]);
  });

  it.each(SERVED)("for %s it sends no token either, before or after the leftover variable changes", async (url) => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    const wire = onWire(url);
    await wire.homeFetch(`${url}/healthz`);
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", "rotated-glpc-value");
    await wire.homeFetch(`${url}/api/doctor/host`, { method: "POST", body: "{}" });
    expect(wire.auths).toEqual([null, null]);
  });
});

// workspaces-1tob (CoS ruling 2026-11-27): DaemonClient sends the home token itself, on every method, so the rows read the wire.
describe("workspaces-glpc with workspaces-1tob: a hosts.yaml remote client never carries the home token", () => {
  function recordingAt(url: string, remote: boolean) {
    const seen: { method: string; auth: string | null }[] = [];
    const fetchImpl: typeof fetch = (_u, init) => {
      seen.push({ method: init?.method ?? "GET", auth: new Headers(init?.headers).get("authorization") });
      return Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
    };
    const client = remote ? remoteDaemonClient((u) => new DaemonClient(u, { ...fakeProtection, homeAddresses: HOME, fetchImpl }), url) : new DaemonClient(url, { ...fakeProtection, homeAddresses: HOME, fetchImpl });
    return { seen, client };
  }

  it("neither a local client nor a hosts.yaml remote client carries a token at an address this home serves", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    const local = recordingAt("http://127.0.0.1:7433", false);
    await local.client.get("/api/transcripts/s/tail");
    await local.client.post("/api/transport/capture", {});
    expect(local.seen).toEqual([{ method: "GET", auth: null }, { method: "POST", auth: null }]);
    const remote = recordingAt("http://127.0.0.1:7433", true);
    await remote.client.get("/api/transcripts/s/tail");
    await remote.client.post("/api/transport/capture", {});
    expect(remote.seen).toEqual([{ method: "GET", auth: null }, { method: "POST", auth: null }]);
  });

  it("the remote host's own bearer, set by its caller, passes through unchanged on a GET and a POST", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    const remote = recordingAt("http://100.64.9.9:7433", true);
    const headers = { Authorization: "Bearer synthetic-remote-host-bearer" };
    await remote.client.get("/api/transcripts/s/tail", { headers });
    await remote.client.post("/api/transport/capture", {}, { headers });
    expect(remote.seen).toEqual([
      { method: "GET", auth: "Bearer synthetic-remote-host-bearer" },
      { method: "POST", auth: "Bearer synthetic-remote-host-bearer" },
    ]);
  });
});

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const CLI_HELPER_HOME = "packages/cli/src/client.ts";
const UI_HELPER_HOME = "packages/ui/src/components/mission-control/missionControlAuth.ts";

/** Every code line in every package's src that names `terminalAuthHeaders`, from git's own file list (a census, not a list of sites). */
function census(): { files: number; hits: { file: string; line: number; text: string }[] } {
  const files = execFileSync("git", ["ls-files", "--", "packages/*/src/**"], { cwd: REPO, encoding: "utf8" }).split("\n").filter(Boolean);
  const hits: { file: string; line: number; text: string }[] = [];
  for (const file of files) {
    if (!/\.(ts|tsx|js|mjs|cjs)$/.test(file)) continue;
    const lines = fs.readFileSync(path.join(REPO, file), "utf8").split("\n");
    lines.forEach((text, i) => { if (/\bterminalAuthHeaders\b/.test(text)) hits.push({ file, line: i + 1, text: text.trim() }); });
  }
  return { files: files.length, hits };
}

/** Which helper a line names: the UI's own (its module, or a file that imports it from there), or the CLI's. */
function classify(hit: { file: string; text: string }, uiImporters: ReadonlySet<string>): "cli-helper-home" | "ui-own-helper" | "comment" | "cli-helper-outside-home" {
  if (/^(\/\/|\/\*|\*)/.test(hit.text)) return "comment";
  if (hit.file === CLI_HELPER_HOME) return "cli-helper-home";
  if (hit.file === UI_HELPER_HOME || uiImporters.has(hit.file)) return "ui-own-helper";
  return "cli-helper-outside-home";
}

describe("workspaces-glpc census, carried by workspaces-06u5: the CLI's terminalAuthHeaders is gone, across every package's src", () => {
  it("no package src calls or defines the CLI's helper, client.ts included (every match is classified; the population is printed)", () => {
    const { files, hits } = census();
    const uiImporters = new Set(hits.filter((h) => h.file.startsWith("packages/ui/src/") && /from\s+["'][^"']*missionControlAuth(\.js)?["']/.test(h.text)).map((h) => h.file));
    const classes = hits.map((h) => ({ ...h, kind: classify(h, uiImporters) }));
    const count = (k: string) => classes.filter((c) => c.kind === k).length;
    console.log(`glpc census: ${String(files)} src files under packages/*/src, ${String(hits.length)} lines name terminalAuthHeaders: `
      + `cli-helper-home ${String(count("cli-helper-home"))}, ui-own-helper ${String(count("ui-own-helper"))}, comment ${String(count("comment"))}, `
      + `cli-helper-outside-home ${String(count("cli-helper-outside-home"))}`);
    // Positive controls: the population is real, and the classifier sorts base's definition and a stray call as code, not comment.
    expect(files).toBeGreaterThan(1000);
    expect(classify({ file: CLI_HELPER_HOME, text: "export function terminalAuthHeaders(): Record<string, string> {" }, new Set())).toBe("cli-helper-home");
    expect(classify({ file: "packages/cli/src/commands/ask.ts", text: "headers: terminalAuthHeaders()," }, new Set())).toBe("cli-helper-outside-home");
    expect(classes.filter((c) => c.kind === "cli-helper-home" || c.kind === "cli-helper-outside-home").map((c) => `${c.file}:${String(c.line)}: ${c.text}`)).toEqual([]);
  });
});
