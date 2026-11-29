// workspaces-ulss (cause 3): `rig seat cancel-message` from a seat on stu answered 401 "Terminal auth failed: missing Authorization header"
// while `rig send` and `rig capture` from the same seat worked (exec-cos@eztrack, 2026-11-22). The CLI attaches the daemon's terminal token
// per call (terminalAuthHeaders); seat.ts's shared guardRequest never did, so every verb it routes to a terminal-guarded route sent none.
// The same rule's census (every CLI call to a terminal-guarded route) found one more: `rig ask`, whose route takes terminalAuthGuard.
//
// Each row runs the command through the real DaemonClient into the daemon's real guarded router, so a missing header is the daemon's own
// 401, not a mock's opinion; and a negative control shows the router refuses a request with no token.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { DaemonClient } from "../src/client.js";
import { seatCommand } from "../src/commands/seat.js";
import { askCommand } from "../src/commands/ask.js";
import { transportRoutes } from "../../daemon/src/routes/transport.js";
import { askRoutes } from "../../daemon/src/routes/ask.js";
import type { StatusDeps } from "../src/commands/status.js";

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return { ...actual, getDaemonStatus: vi.fn(() => Promise.resolve({ state: "running", healthy: true, pid: 1, port: 7433 })), getDaemonUrl: vi.fn(() => "http://fixture") };
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); process.exitCode = undefined; });

// These tests inject an in-memory transport; its protector is a fake, never a network boundary.
const fakeProtection = { connectionOwnership: { ownedByCurrentUser: () => true }, protectFetch: (transport: typeof fetch) => transport };
const TOKEN = "synthetic-ulss-terminal-test-value";

/** The daemon's guarded routers behind a real DaemonClient; `seen` records each request's path, status and whether it carried a token. */
function daemon() {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("terminalBearerToken" as never, TOKEN as never);
    c.set("askService" as never, { ask: () => Promise.resolve({ question: "q", rig: { name: "my-rig", status: "running", nodeCount: 1, runningCount: 1, uptime: "1h" }, evidence: { backend: "rg", excerpts: [] }, insufficient: true }) } as never);
    await next();
  });
  app.route("/api/transport", transportRoutes({ bearerToken: TOKEN }));
  app.route("/api/ask", askRoutes);
  // /api/seat takes no token (daemon server.ts mounts seatRoutes unguarded): a stand-in that answers as it would.
  app.all("/api/seat/*", (c) => c.json({ ok: true }));
  const seen: Array<{ path: string; status: number; authorized: boolean }> = [];
  const href = (url: string | URL | Request): string => (typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
  const client = new DaemonClient("http://fixture", { ...fakeProtection, fetchImpl: async (url, init) => {
    const response = await app.request(new Request(href(url), init));
    seen.push({ path: new URL(href(url)).pathname, status: response.status, authorized: new Headers(init?.headers).has("Authorization") });
    return response;
  }, homeAddresses: { tailnetAddress: null, recordedHost: "fixture", port: 80 } }); // the daemon this home records (http://fixture: port 80)
  const deps: StatusDeps = { lifecycleDeps: {} as StatusDeps["lifecycleDeps"], clientFactory: () => client };
  return { client, seen, deps };
}

describe("workspaces-ulss: seat verbs on terminal-guarded routes send the daemon's terminal token", () => {
  const quiet = () => { vi.spyOn(console, "log").mockImplementation(() => {}); vi.spyOn(console, "error").mockImplementation(() => {}); };

  it.each([
    ["cancel-message", ["seat", "cancel-message", "dev@my-rig", "m1", "--reason", "stale"], "/api/transport/cancel-message/dev%40my-rig/m1"],
    ["cancel-redeliveries", ["seat", "cancel-redeliveries", "dev@my-rig", "--reason", "stale"], "/api/transport/cancel-redeliveries/dev%40my-rig"],
    ["retire-unsettled-send", ["seat", "retire-unsettled-send", "dev@my-rig", "m1", "--reason", "looked"], "/api/transport/retire-unsettled/dev%40my-rig/m1"],
  ])("rig seat %s carries the token and passes the guard", async (_verb, argv, path) => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    quiet();
    const d = daemon();
    await seatCommand(d.deps).parseAsync(["node", ...argv]);
    expect(d.seen).toHaveLength(1);
    expect(d.seen[0]).toMatchObject({ path, authorized: true });
    expect(d.seen[0]!.status).not.toBe(401);
  });

  // workspaces-1tob (CoS ruling 2026-11-27) supersedes the earlier verify-sec nit "the token goes only where it is required": a client of
  // this home's daemon sends the home token on every request, so no verb restates which routes the daemon guards. A read on /api/seat
  // takes none, and the token it now carries reaches the same daemon that already gets it on every write.
  it("rig seat held-messages, a read on a route that takes no token, carries the home token too (workspaces-1tob)", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    quiet();
    const d = daemon();
    await seatCommand(d.deps).parseAsync(["node", "seat", "held-messages", "dev@my-rig"]);
    expect(d.seen).toHaveLength(1);
    expect(d.seen[0]).toMatchObject({ path: "/api/seat/held-messages/dev%40my-rig", authorized: true });
  });

  // workspaces-annq review F1: beyond loopback every write needs a token the daemon holds (the global write gate), so a write on
  // /api/seat, though its route takes no token of its own, carries the home's terminal token.
  it.each([
    ["set-typing-guard", ["seat", "set-typing-guard", "dev@my-rig", "--enabled", "true", "--reason", "drafting"], "/api/seat/set-typing-guard/dev%40my-rig"],
    ["retire-held-message", ["seat", "retire-held-message", "dev@my-rig", "h1", "--reason", "read"], "/api/seat/retire-held-message/dev%40my-rig/h1"],
  ])("rig seat %s, a write, carries the terminal token for the tailnet write gate", async (_verb, argv, path) => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    quiet();
    const d = daemon();
    await seatCommand(d.deps).parseAsync(["node", ...argv]);
    expect(d.seen).toHaveLength(1);
    expect(d.seen[0]).toMatchObject({ path, authorized: true });
  });

  it("rig ask carries the token and passes the guard", async () => {
    vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
    quiet();
    const d = daemon();
    await askCommand(d.deps).parseAsync(["node", "ask", "my-rig", "what happened?"]);
    expect(d.seen).toHaveLength(1);
    expect(d.seen[0]).toMatchObject({ path: "/api/ask", authorized: true });
    expect(d.seen[0]!.status).not.toBe(401);
  });

  it("negative control: the same routers refuse a request with no token", async () => {
    const d = daemon();
    expect((await d.client.post("/api/transport/cancel-message/dev%40my-rig/m1", { reason: "x" })).status).toBe(401);
    expect((await d.client.post("/api/ask", { rig: "my-rig", question: "q" })).status).toBe(401);
  });
});
