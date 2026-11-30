// workspaces-cmkn: a terminal-class verb whose request the daemon refuses (401) printed only the body's `error`
// ("unauthorized") in human output, while the body carries `what_to_do`, the hosts.yaml credentials hint; --json showed it.
// After annq and glpc the home token is withheld from an address this home's daemon does not serve, so this refusal is what
// a user sees there. Each row runs the verb through the real DaemonClient into the daemon's real auth middleware, the CLI holding a
// home token that glpc withholds from this fixture address (not one this home's daemon serves), so the daemon sees no Authorization
// header and the body is the producer's own; each row asserts the hint follows the verb's own line.
// Scope (CoS, 2026-11-27, option B): the terminal-class verbs; the operator-class paths are a follow-up bead.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { DaemonClient } from "../src/client.js";
import { askCommand } from "../src/commands/ask.js";
import { captureCommand } from "../src/commands/capture.js";
import { compactCommand } from "../src/commands/compact.js";
import { reconcileSessionCommand } from "../src/commands/reconcile-session.js";
import { seatCommand } from "../src/commands/seat.js";
import { sendCommand, type SendDeps } from "../src/commands/send.js";
import { walkCommand, type WalkDeps } from "../src/commands/walk.js";
import { authBearerTokenMiddleware } from "../../daemon/src/middleware/auth-bearer-token.js";
import type { StatusDeps } from "../src/commands/status.js";
import { refusalHintLine } from "../src/daemon-refusal.js";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return { ...actual, getDaemonStatus: vi.fn(() => Promise.resolve({ state: "running", healthy: true, pid: 1, port: 7433 })), getDaemonUrl: vi.fn(() => "http://fixture") };
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); process.exitCode = undefined; });

const DAEMON_TOKEN = "synthetic-cmkn-daemon-token";
const CLI_TOKEN = "synthetic-cmkn-other-token";

/** Every route sits behind the daemon's terminal auth middleware; `seen` records each request's path and status. */
function daemon() {
  const app = new Hono();
  app.use("*", authBearerTokenMiddleware({ expectedToken: DAEMON_TOKEN, credential: "terminal" }));
  app.all("*", (c) => c.json({ ok: true }));
  const seen: Array<{ path: string; status: number }> = [];
  const href = (url: string | URL | Request): string => (typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
  const client = new DaemonClient("http://fixture", { fetchImpl: async (url, init) => {
    const response = await app.request(new Request(href(url), init));
    seen.push({ path: new URL(href(url)).pathname, status: response.status });
    return response;
  } });
  const deps: StatusDeps = { lifecycleDeps: {} as StatusDeps["lifecycleDeps"], clientFactory: () => client };
  return { app, seen, deps };
}

/** The hint line the daemon's own 401 body produces, read from the producer rather than copied into the test. The request carries no
 *  Authorization header because that is what the CLI sends here: glpc withholds the home token from a non-home address. */
let HINT = "";
let BODY: Record<string, unknown> = {};
beforeAll(async () => {
  const response = await daemon().app.request(new Request("http://fixture/api/transport/send", { method: "POST" }));
  BODY = await response.json() as Record<string, unknown>;
  expect(response.status).toBe(401);
  expect(typeof BODY["what_to_do"]).toBe("string");
  HINT = `what to do: ${String(BODY["what_to_do"]).trim()}`;
});

async function run(parse: () => Promise<unknown>): Promise<{ stderr: string[]; stdout: string[]; exitCode: typeof process.exitCode }> {
  vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", CLI_TOKEN);
  const stderr: string[] = []; const stdout: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { stderr.push(a.map(String).join(" ")); });
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { stdout.push(a.map(String).join(" ")); });
  await parse();
  return { stderr, stdout, exitCode: process.exitCode };
}

/** The hint is printed exactly once per refusal line, directly under the line that starts with `first`. */
function expectHintUnder(stderr: string[], first: string | RegExp, times = 1): void {
  const starts = (line: string) => typeof first === "string" ? line.startsWith(first) : first.test(line);
  const at = stderr.map((line, i) => (starts(line) ? i : -1)).filter((i) => i >= 0);
  expect(at, `no stderr line starts with ${String(first)}; stderr: ${JSON.stringify(stderr)}`).toHaveLength(times);
  for (const i of at) expect(stderr[i + 1]).toBe(HINT);
  expect(stderr.filter((line) => line === HINT)).toHaveLength(times);
}

describe("workspaces-cmkn: a refused terminal-class verb prints the daemon's what_to_do under its own line", () => {
  it("rig send (one seat): 'unauthorized', then the hint", async () => {
    const d = daemon();
    const out = await run(() => sendCommand(d.deps).parseAsync(["node", "send", "dev@my-rig", "hello"]));
    expect(d.seen.map((s) => s.status)).toContain(401);
    expectHintUnder(out.stderr, "unauthorized");
    expect(out.exitCode).toBe(1);
  });

  it("rig send --rig (fan-out): 'unauthorized', then the hint", async () => {
    const d = daemon();
    const out = await run(() => sendCommand(d.deps).parseAsync(["node", "send", "--rig", "my-rig", "hello"]));
    expect(d.seen.map((s) => s.status)).toContain(401);
    expectHintUnder(out.stderr, "unauthorized");
    expect(out.exitCode).toBe(1);
  });

  it("rig send --host <http host>: this host's daemon refuses the held send; 'unauthorized', then the hint", async () => {
    const d = daemon();
    const deps: SendDeps = { ...d.deps, hostRegistryLoader: () => ({ ok: true as const, registry: { hosts: [{ id: "sparky", transport: "http" as const, url: "http://sparky:7433" }] } }) };
    const out = await run(() => sendCommand(deps).parseAsync(["node", "send", "dev@rig", "hello", "--host", "sparky"]));
    expect(d.seen).toContainEqual({ path: "/api/messages/send-far", status: 401 });
    expectHintUnder(out.stderr, "unauthorized");
    expect(out.exitCode).toBe(1);
  });

  it("rig send --json is unchanged: the body as the daemon sent it, and no hint line", async () => {
    const d = daemon();
    const out = await run(() => sendCommand(d.deps).parseAsync(["node", "send", "dev@my-rig", "hello", "--json"]));
    expect(out.stdout.map((line) => JSON.parse(line) as unknown)).toEqual([{ ...BODY, withheld_reason: "not-eligible-destination" }]);
    expect(out.stderr.filter((line) => line.startsWith("what to do:"))).toEqual([]);
  });

  it("rig capture: 'unauthorized', then the hint", async () => {
    const d = daemon();
    const out = await run(() => captureCommand(d.deps).parseAsync(["node", "capture", "dev@my-rig"]));
    expect(d.seen).toContainEqual({ path: "/api/transport/capture", status: 401 });
    expectHintUnder(out.stderr, "unauthorized");
    expect(out.exitCode).toBe(1);
  });

  it("rig compact: 'unauthorized', then the hint", async () => {
    const d = daemon();
    const out = await run(() => compactCommand(d.deps).parseAsync(["node", "compact", "dev@my-rig"]));
    expect(d.seen).toContainEqual({ path: "/api/compaction/trigger", status: 401 });
    expectHintUnder(out.stderr, "unauthorized");
    expect(out.exitCode).toBe(1);
  });

  it("rig ask: its own 'Failed to query rig' line, then the hint", async () => {
    const d = daemon();
    const out = await run(() => askCommand(d.deps).parseAsync(["node", "ask", "my-rig", "what changed"]));
    expect(d.seen).toContainEqual({ path: "/api/ask", status: 401 });
    expectHintUnder(out.stderr, "Failed to query rig (HTTP 401)");
    expect(out.exitCode).toBe(2);
  });

  it("rig reconcile-session: the body's message, then the hint", async () => {
    const d = daemon();
    const out = await run(() => reconcileSessionCommand(d.deps).parseAsync(["node", "reconcile-session", "dev@my-rig"]));
    expect(d.seen).toContainEqual({ path: "/api/sessions/dev%40my-rig/reconcile", status: 401 });
    expectHintUnder(out.stderr, String(BODY["message"]).split(":")[0]!);
    expect(out.exitCode).toBe(1);
  });

  it("rig seat clear-attention: 'error: unauthorized', then the hint", async () => {
    const d = daemon();
    const out = await run(() => seatCommand(d.deps).parseAsync(["node", "seat", "clear-attention", "dev@my-rig"]));
    expect(d.seen).toContainEqual({ path: "/api/sessions/dev%40my-rig/clear-attention", status: 401 });
    expectHintUnder(out.stderr, "error: unauthorized");
    expect(out.exitCode).toBe(1);
  });

  it("rig seat pda-release: 'error: unauthorized', then the hint", async () => {
    const d = daemon();
    const out = await run(() => seatCommand(d.deps).parseAsync(["node", "seat", "pda-release", "dev@my-rig", "--reason", "retry"]));
    expect(d.seen).toContainEqual({ path: "/api/sessions/dev%40my-rig/pda-release", status: 401 });
    expectHintUnder(out.stderr, "error: unauthorized");
    expect(out.exitCode).toBe(1);
  });

  it("rig seat set-resume-token: the body's message, then the hint", async () => {
    const d = daemon();
    const out = await run(() => seatCommand({ ...d.deps, readStdin: () => Promise.resolve("synthetic-resume") }).parseAsync(["node", "seat", "set-resume-token", "dev@my-rig", "--token-stdin", "--reason", "checked"]));
    expect(d.seen).toContainEqual({ path: "/api/sessions/dev%40my-rig/resume-token", status: 401 });
    expectHintUnder(out.stderr, `error: ${String(BODY["message"]).split(":")[0]!}`);
    expect(out.exitCode).toBe(1);
  });

  it("rig walk: the refused record probe and the refused first send each print the hint under their own line", async () => {
    const d = daemon();
    const deps: WalkDeps = { ...d.deps, sleep: () => Promise.resolve(), fileExists: () => true, readFile: () => "piece one" };
    const out = await run(() => walkCommand(deps).parseAsync(["node", "walk", "dev@my-rig", "--through", "one.md", "--pace", "0ms"]));
    expect(d.seen.map((s) => s.status)).toEqual([401, 401]);
    const probe = out.stderr.findIndex((line) => line.startsWith("walk: consumption unverified for dev@my-rig"));
    expect(probe).toBeGreaterThanOrEqual(0);
    expect(out.stderr[probe + 1]).toBe(HINT);
    const abort = out.stderr.findIndex((line) => line.startsWith("walk aborted at piece 1/1"));
    expect(abort).toBeGreaterThanOrEqual(0);
    expect(out.stderr[abort + 1]).toBe(HINT);
    expect(out.stderr.filter((line) => line === HINT)).toHaveLength(2);
    expect(out.exitCode).toBe(1);
  });
});

describe("workspaces-cmkn: refusalHintLine reads the body's what_to_do and nothing else", () => {
  it.each([
    ["a body with what_to_do", { error: "unauthorized", what_to_do: "Do the thing." }, "what to do: Do the thing."],
    ["surrounding whitespace is trimmed", { what_to_do: "  Do the thing.\n" }, "what to do: Do the thing."],
    ["no what_to_do", { error: "unauthorized", message: "Terminal auth failed: x" }, null],
    ["an empty what_to_do", { what_to_do: "   " }, null],
    ["a non-string what_to_do", { what_to_do: 7 }, null],
    ["null", null, null],
    ["a string body", "unauthorized", null],
    ["undefined", undefined, null],
  ])("%s", (_label, body, expected) => {
    expect(refusalHintLine(body)).toBe(expected);
  });
});

describe("workspaces-cmkn/x29a census: every CLI and TUI src file that can be refused by the auth middleware prints the hint, or says why not", () => {
  // The positional predicate (widened by workspaces-x29a): a file that sends the terminal token, by a token helper as named at
  // release-7 and after workspaces-glpc (homeTerminalHeaders, homeTerminalHeaderSource) or by send.ts's exported wrapper
  // transportBroadcastOptions (how rig broadcast sends it; cmkn's census missed it), OR that names the path of a route behind
  // the auth middleware (the producer of what_to_do): the terminal-guarded and operator-guarded routes of daemon/src/routes at
  // release-7 (hosts pair-request is deliberately open, so /api/hosts/pair matches only exactly).
  const SENDS_TOKEN = /\b(terminalAuthHeaders|homeTerminalHeaders|homeTerminalHeaderSource|transportBroadcastOptions)\b/;
  const CALLS_GUARDED = /\/api\/(ask|host-readiness|terminal\/open|transcripts|transport|messages|compaction|startup)\b|\/api\/hosts\/(add|pair)(?![-.\w])|\/api\/mission-control\/(action|notifications\/test)\b|\/api\/rig-mode\/bindings\b|\/(spec-source|reconcile|clear-attention|pda-release|resume-token|generation-record)(?![-.\w])|\/nodes\/[^"'`\n]*\/preview\b/;
  const EXEMPT: Record<string, string> = {
    "packages/cli/src/commands/daemon.ts": "internal health probes return status to the daemon lifecycle",
    "packages/cli/src/commands/host.ts": "the local health probe supplies bind information or returns no binding",
    "packages/cli/src/commands/workflow-follow.ts": "stream refusal falls back to a snapshot that prints its response body",
    "packages/cli/src/daemon-lifecycle.ts": "kernel polling returns readiness state to the caller",
    "packages/cli/src/node-launchd-daemon.ts": "launchd polling returns an owned daemon state or times out",
    "packages/cli/src/client.ts": "defines the token helpers; it prints nothing",
    "packages/cli/src/commands/doctor.ts": "its host check's 401 is mapped by host-readiness.ts daemonHostRows to its own fix text",
    "packages/cli/src/host-readiness.ts": "daemonHostRows maps a 401 to its own fix text (rig doctor prints the row)",
    "packages/cli/src/commands/terminal.ts": "a refused open has no opened list, so human output prints the whole body (what_to_do included)",
    "packages/cli/src/mcp-server.ts": "a refused call returns the whole body to the agent as the tool result; no human stderr",
    "packages/tui/src/main.ts": "the TUI's startup read shows its own unavailable/unauthorized state; no stderr refusal line",
    "packages/tui/src/daemon-client.ts": "the TUI's client: a refusal becomes the TUI's own state, never a stderr line",
    "packages/cli/src/commands/queue.ts": "queue resolve (mission-control action) prints the whole body (printResult), what_to_do included",
    "packages/cli/src/commands/rig-mode.ts": "set prints its own 401 fix (pass --bearer or OPENRIG_AUTH_BEARER_TOKEN); remove prints the whole body",
    "packages/cli/src/commands/spec-source.ts": "set prints its own 401 fix (pass --bearer or OPENRIG_AUTH_BEARER_TOKEN)",
    "packages/cli/src/commands/restore-packet.ts": "a refused fetch throws with the whole body in its message (what_to_do included)",
  };
  it("classifies every file that sends the token or names a guarded route (the population is printed)", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const files = execFileSync("git", ["ls-files", "--", "packages/cli/src", "packages/tui/src"], { cwd: root, encoding: "utf8" })
      .split("\n").filter((f) => /\.(ts|tsx)$/.test(f));
    const text = (f: string) => fs.readFileSync(path.join(root, f), "utf8");
    const reached = files.filter((f) => SENDS_TOKEN.test(text(f)) || CALLS_GUARDED.test(text(f)));
    const adopted = reached.filter((f) => !(f in EXEMPT));
    const unprinted = adopted.filter((f) => !/\bprintRefusalHint\(/.test(text(f)));
    const staleExempt = Object.keys(EXEMPT).filter((f) => !reached.includes(f));
    console.log(`cmkn/x29a census: ${files.length} cli+tui src files, ${reached.length} send the token or name a guarded route: adopted ${adopted.length}, exempt ${reached.length - adopted.length}`);
    expect(files.length).toBeGreaterThan(100);
    expect(reached.length).toBeGreaterThan(Object.keys(EXEMPT).length);
    expect(staleExempt).toEqual([]);
    expect(unprinted).toEqual([]);
  });
});
