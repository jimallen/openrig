import { fakeTransportProtection } from "./helpers/wire-daemon-client.js";
// workspaces-x29a (follow-up of workspaces-cmkn): the refusals cmkn's census did not reach. rig broadcast sends the terminal
// token through send.ts's transportBroadcastOptions (it names no token helper itself), rig transcript calls a terminal-guarded
// route, and every http --host verb renders a remote daemon's refusal through one helper, emitRemoteHttpFailure. Each row runs
// the verb through the real DaemonClient into the daemon's real auth middleware with a token it does not accept, so the body is
// the producer's own, and asserts the `what to do:` line follows the verb's own refusal line. --json is unchanged.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { DaemonClient } from "../src/client.js";
import { broadcastCommand } from "../src/commands/broadcast.js";
import { captureCommand } from "../src/commands/capture.js";
import { sendCommand, type SendDeps } from "../src/commands/send.js";
import { transcriptCommand } from "../src/commands/transcript.js";
import { emitRemoteHttpFailure } from "../src/cross-host-cli-helpers.js";
import { authBearerTokenMiddleware } from "../../daemon/src/middleware/auth-bearer-token.js";
import type { StatusDeps } from "../src/commands/status.js";

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return { ...actual, getDaemonStatus: vi.fn(() => Promise.resolve({ state: "running", healthy: true, pid: 1, port: 7433 })), getDaemonUrl: vi.fn(() => "http://fixture") };
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); process.exitCode = undefined; });

const DAEMON_TOKEN = "synthetic-x29a-daemon-token";
const CLI_TOKEN = "synthetic-x29a-other-token";
const BEARER_ENV = "X29A_SYNTHETIC_REMOTE_BEARER";

/** Every route sits behind the daemon's terminal auth middleware; `seen` records each request's path and status. The same
 *  fixture answers this host's daemon and the --host one (the client factory ignores the URL). */
function daemon() {
  const app = new Hono();
  app.use("*", authBearerTokenMiddleware({ expectedToken: DAEMON_TOKEN, credential: "terminal" }));
  app.all("*", (c) => c.json({ ok: true }));
  const seen: Array<{ path: string; status: number }> = [];
  const bodies: unknown[] = [];
  const href = (url: string | URL | Request): string => (typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
  const client = new DaemonClient("http://fixture", { ...fakeTransportProtection, fetchImpl: async (url, init) => {
    const response = await app.request(new Request(href(url), init));
    seen.push({ path: new URL(href(url)).pathname, status: response.status });
    bodies.push(await response.clone().json());
    return response;
  } });
  const deps: StatusDeps = { lifecycleDeps: {} as StatusDeps["lifecycleDeps"], clientFactory: () => client };
  const hostRegistryLoader = () => ({ ok: true as const, registry: { hosts: [{ id: "sparky", transport: "http" as const, url: "http://sparky:7433", bearer_env: BEARER_ENV }] } });
  return { app, seen, bodies, deps, hostRegistryLoader };
}

let HINT = "";
let BODY: Record<string, unknown> = {};
beforeAll(async () => {
  const response = await daemon().app.request(new Request("http://fixture/api/transport/send", { method: "POST", headers: { Authorization: `Bearer ${CLI_TOKEN}` } }));
  BODY = await response.json() as Record<string, unknown>;
  expect(response.status).toBe(401);
  expect(typeof BODY["what_to_do"]).toBe("string");
  HINT = `what to do: ${String(BODY["what_to_do"]).trim()}`;
});

async function run(parse: () => Promise<unknown>): Promise<{ stderr: string[]; stdout: string[]; exitCode: typeof process.exitCode }> {
  vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", CLI_TOKEN);
  vi.stubEnv(BEARER_ENV, CLI_TOKEN);
  const stderr: string[] = []; const stdout: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { stderr.push(a.map(String).join(" ")); });
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { stdout.push(a.map(String).join(" ")); });
  await parse();
  return { stderr, stdout, exitCode: process.exitCode };
}

/** The hint is printed exactly once, directly under the one line that starts with `first`. */
function expectHintUnder(stderr: string[], first: string): void {
  const at = stderr.map((line, i) => (line.startsWith(first) ? i : -1)).filter((i) => i >= 0);
  expect(at, `no single stderr line starts with ${first}; stderr: ${JSON.stringify(stderr)}`).toHaveLength(1);
  expect(stderr[at[0]! + 1]).toBe(HINT);
  expect(stderr.filter((line) => line === HINT)).toHaveLength(1);
}

describe("workspaces-x29a: refusals on this host's daemon that cmkn's census did not reach", () => {
  it("rig broadcast --rig: 'unauthorized', then the hint", async () => {
    const d = daemon();
    const out = await run(() => broadcastCommand(d.deps).parseAsync(["node", "broadcast", "--rig", "my-rig", "hello"]));
    expect(d.seen).toContainEqual({ path: "/api/transport/broadcast", status: 401 });
    expectHintUnder(out.stderr, "unauthorized");
    expect(out.exitCode).toBe(1);
  });

  it("rig transcript: 'unauthorized', then the hint", async () => {
    const d = daemon();
    const out = await run(() => transcriptCommand(d.deps).parseAsync(["node", "transcript", "dev@my-rig", "--tail", "5"]));
    expect(d.seen).toContainEqual({ path: "/api/transcripts/dev%40my-rig/tail", status: 401 });
    expectHintUnder(out.stderr, "unauthorized");
    expect(out.exitCode).toBe(1);
  });
  it.each([
    ["broadcast", ["node", "broadcast", "--rig", "my-rig", "hello", "--json"]],
    ["transcript", ["node", "transcript", "dev@my-rig", "--tail", "5", "--json"]],
  ])("rig %s --json is unchanged: the body the daemon sent, and no hint line", async (verb, argv) => {
    const d = daemon();
    const command = verb === "broadcast" ? broadcastCommand(d.deps) : transcriptCommand(d.deps);
    const out = await run(() => command.parseAsync(argv));
    expect(d.seen.map((s) => s.status)).toEqual([401]);
    expect(out.stdout.map((line) => JSON.parse(line) as unknown)).toEqual(verb === "broadcast" ? d.bodies.map((body) => Object.assign({}, body, { withheld_reason: "not-eligible-destination" })) : d.bodies);
    expect(out.stderr.filter((line) => line.startsWith("what to do:"))).toEqual([]);
  });
});

describe("workspaces-x29a: an http --host refusal prints the remote daemon's hint under the cross-host line (emitRemoteHttpFailure)", () => {
  const CROSS = "cross-host (host=sparky";
  it("rig capture --host", async () => {
    const d = daemon();
    const out = await run(() => captureCommand({ ...d.deps, hostRegistryLoader: d.hostRegistryLoader }).parseAsync(["node", "capture", "dev@rig", "--host", "sparky"]));
    expect(d.seen).toContainEqual({ path: "/api/transport/capture", status: 401 });
    expectHintUnder(out.stderr, CROSS);
    expect(out.exitCode).toBe(1);
  });

  it("rig transcript --host", async () => {
    const d = daemon();
    const out = await run(() => transcriptCommand({ ...d.deps, hostRegistryLoader: d.hostRegistryLoader }).parseAsync(["node", "transcript", "dev@rig", "--host", "sparky", "--tail", "5"]));
    expect(d.seen).toContainEqual({ path: "/api/transcripts/dev%40rig/tail", status: 401 });
    expectHintUnder(out.stderr, CROSS);
    expect(out.exitCode).toBe(1);
  });

  it("rig broadcast --host", async () => {
    const d = daemon();
    const out = await run(() => broadcastCommand({ ...d.deps, hostRegistryLoader: d.hostRegistryLoader }).parseAsync(["node", "broadcast", "--host", "sparky", "--rig", "my-rig", "hello"]));
    expect(d.seen).toContainEqual({ path: "/api/transport/broadcast", status: 401 });
    expectHintUnder(out.stderr, CROSS);
    expect(out.exitCode).toBe(1);
  });

  it("rig send --host --force (the direct remote send)", async () => {
    const d = daemon();
    const deps: SendDeps = { ...d.deps, hostRegistryLoader: d.hostRegistryLoader };
    const out = await run(() => sendCommand(deps).parseAsync(["node", "send", "dev@rig", "hello", "--host", "sparky", "--force"]));
    expect(d.seen).toContainEqual({ path: "/api/transport/send", status: 401 });
    expectHintUnder(out.stderr, CROSS);
    expect(out.exitCode).toBe(1);
  });

  it("the hint sits between the cross-host line and the caller's own hint line", async () => {
    const out = await run(() => { emitRemoteHttpFailure("sparky", "sparky", { failedStep: "permission-gate", error: "HTTP 401", data: BODY }, false, "caller hint"); return Promise.resolve(); });
    expect(out.stderr).toEqual([`cross-host (host=sparky, sparky): http permission-gate: HTTP 401 — unauthorized`, HINT, "hint: caller hint"]);
  });

  it("--json is unchanged: the envelope carries no hint and nothing goes to stderr", async () => {
    const out = await run(() => { emitRemoteHttpFailure("sparky", "sparky", { failedStep: "permission-gate", error: "HTTP 401", data: BODY }, true); return Promise.resolve(); });
    expect(out.stderr).toEqual([]);
    expect(out.stdout.map((line) => JSON.parse(line) as unknown)).toEqual([
      { ok: false, cross_host: { host: "sparky", target: "sparky", transport: "http" }, failedStep: "permission-gate", error: "HTTP 401 — unauthorized" },
    ]);
  });

  it("a remote body without what_to_do prints no hint", async () => {
    const out = await run(() => { emitRemoteHttpFailure("sparky", "sparky", { failedStep: "remote-command-failed", error: "HTTP 500", data: { error: "boom" } }, false); return Promise.resolve(); });
    expect(out.stderr).toEqual([`cross-host (host=sparky, sparky): http remote-command-failed: HTTP 500 — boom`]);
  });
});
