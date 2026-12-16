// workspaces-ulss (cause 3): `rig seat cancel-message` from a seat on stu answered 401 "Terminal auth failed: missing Authorization header"
// while `rig send` and `rig capture` from the same seat worked (exec-cos@eztrack, 2026-11-22): seat.ts's shared guardRequest sent no token.
// workspaces-06u5 (Jim, 2026-12-03: "writes and reads need no token"): the daemon holds no token and its routers check none, so the
// property that stands is that every one of these verbs reaches the daemon's real router and is answered by it, never refused for want of
// a credential. Each row runs the command through the real DaemonClient into the daemon's real router.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono, type ContextVariableMap } from "hono";
import type {} from "../../daemon/src/routes/app-context.js";
import { stubOf } from "../../daemon/test/helpers/tmux-stub.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";
import { must } from "./helpers/must.js";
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

/** The daemon's real routers behind a real DaemonClient; `seen` records each request's path and status. */
function daemon() {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("askService", stubOf<NonNullable<ContextVariableMap["askService"]>>({ ask: () => Promise.resolve({ question: "q", rig: { name: "my-rig", status: "running", nodeCount: 1, runningCount: 1, uptime: "1h" }, evidence: { backend: "rg", excerpts: [] }, insufficient: true }) }));
    await next();
  });
  app.route("/api/transport", transportRoutes());
  app.route("/api/ask", askRoutes);
  // /api/seat: a stand-in that answers as seatRoutes would.
  app.all("/api/seat/*", (c) => c.json({ ok: true }));
  const seen: { path: string; status: number }[] = [];
  const href = (url: string | URL | Request): string => (typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
  const client = new DaemonClient("http://fixture", { ...fakeProtection, fetchImpl: async (url, init) => {
    const response = await app.request(new Request(href(url), init));
    seen.push({ path: new URL(href(url)).pathname, status: response.status });
    return response;
  }, homeAddresses: { tailnetAddress: null, recordedHost: "fixture", port: 80 } }); // the daemon this home records (http://fixture: port 80)
  const deps: StatusDeps = { lifecycleDeps: asLifecycleDeps({}), clientFactory: () => client };
  return { client, seen, deps };
}

describe("workspaces-ulss, 06u5: seat verbs and rig ask reach the daemon's real routers with no token", () => {
  const quiet = () => { vi.spyOn(console, "log").mockImplementation(() => { /* noop */ }); vi.spyOn(console, "error").mockImplementation(() => { /* noop */ }); };

  it.each([
    ["cancel-message", ["seat", "cancel-message", "dev@my-rig", "m1", "--reason", "stale"], "/api/transport/cancel-message/dev%40my-rig/m1"],
    ["cancel-redeliveries", ["seat", "cancel-redeliveries", "dev@my-rig", "--reason", "stale"], "/api/transport/cancel-redeliveries/dev%40my-rig"],
    ["retire-unsettled-send", ["seat", "retire-unsettled-send", "dev@my-rig", "m1", "--reason", "looked"], "/api/transport/retire-unsettled/dev%40my-rig/m1"],
  ])("rig seat %s reaches its route and is not refused", async (_verb, argv, path) => {
    quiet();
    const d = daemon();
    await seatCommand(d.deps).parseAsync(["node", ...argv]);
    expect(d.seen).toHaveLength(1);
    const first = must(d.seen[0], "seen request");
    expect(first).toMatchObject({ path });
    expect(first.status).not.toBe(401);
    expect(first.status).not.toBe(403);
  });

  it("rig seat held-messages, a read, reaches its route", async () => {
    quiet();
    const d = daemon();
    await seatCommand(d.deps).parseAsync(["node", "seat", "held-messages", "dev@my-rig"]);
    expect(d.seen).toHaveLength(1);
    expect(d.seen[0]).toMatchObject({ path: "/api/seat/held-messages/dev%40my-rig" });
  });

  it.each([
    ["set-typing-guard", ["seat", "set-typing-guard", "dev@my-rig", "--enabled", "true", "--reason", "drafting"], "/api/seat/set-typing-guard/dev%40my-rig"],
    ["retire-held-message", ["seat", "retire-held-message", "dev@my-rig", "h1", "--reason", "read"], "/api/seat/retire-held-message/dev%40my-rig/h1"],
  ])("rig seat %s, a write, reaches its route", async (_verb, argv, path) => {
    quiet();
    const d = daemon();
    await seatCommand(d.deps).parseAsync(["node", ...argv]);
    expect(d.seen).toHaveLength(1);
    expect(d.seen[0]).toMatchObject({ path });
  });

  it("rig ask reaches its route and is not refused", async () => {
    quiet();
    const d = daemon();
    await askCommand(d.deps).parseAsync(["node", "ask", "my-rig", "what happened?"]);
    expect(d.seen).toHaveLength(1);
    const first = must(d.seen[0], "seen request");
    expect(first).toMatchObject({ path: "/api/ask" });
    expect(first.status).not.toBe(401);
    expect(first.status).not.toBe(403);
  });

  it("the routers answer a request that carries no Authorization header at all", async () => {
    const d = daemon();
    for (const path of ["/api/transport/cancel-message/dev%40my-rig/m1", "/api/ask"]) {
      const status = (await d.client.post(path, path === "/api/ask" ? { rig: "my-rig", question: "q" } : { reason: "x" })).status;
      expect(status, path).not.toBe(401);
      expect(status, path).not.toBe(403);
    }
  });
});
