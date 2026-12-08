import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { createProgram } from "../src/index.js";
import type { StatusDeps } from "../src/commands/status.js";

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return {
    ...actual,
    getDaemonStatus: vi.fn(() => Promise.resolve({ state: "running", healthy: true, pid: 1, port: 7433 })),
    getDaemonUrl: vi.fn(() => "http://localhost:7433"),
  };
});

/**
 * workspaces-4lga: the daemon shows an outbox or inbox listing's bodies only to the seat it is about, and marks every other
 * row `bodyWithheld: { shownOnlyTo }`. These pins run the real commands against a stubbed daemon: stdout is the daemon's JSON
 * byte for byte (the marker included), and stderr says ONCE per listing that bodies were withheld and who sees them.
 */

interface Reply { status: number; data: unknown }

let out: string[];
let err: string[];

/** Exact key first, then a key ending in `*` that is a prefix of the request. */
function reply(routes: Record<string, Reply>, method: string, path: string): Reply {
  const exact = routes[`${method} ${path}`];
  if (exact) return exact;
  const wild = Object.keys(routes).find((k) => k.endsWith("*") && `${method} ${path}`.startsWith(k.slice(0, -1)));
  return (wild ? routes[wild] : undefined) ?? { status: 404, data: { error: `unrouted ${method} ${path}` } };
}

function deps(routes: Record<string, Reply>): StatusDeps {
  return {
    lifecycleDeps: {} as StatusDeps["lifecycleDeps"],
    clientFactory: () => asDaemonClient({
      get: vi.fn((path: string) => Promise.resolve(reply(routes, "GET", path))),
      post: vi.fn((path: string) => Promise.resolve(reply(routes, "POST", path))),
    }),
  };
}

async function run(argv: string[], routes: Record<string, Reply>): Promise<void> {
  const d = deps(routes);
  const program = createProgram({ queueDeps: d, workflowDeps: d, watchdogDeps: d, seatDeps: d });
  program.exitOverride();
  await program.parseAsync(["node", "rig", ...argv]);
}

beforeEach(() => {
  out = []; err = [];
  vi.stubEnv("OPENRIG_SESSION_NAME", "");
  vi.spyOn(console, "log").mockImplementation((...a) => { out.push(a.join(" ")); });
  vi.spyOn(console, "error").mockImplementation((...a) => { err.push(a.join(" ")); });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { err.push(String(chunk)); return true; });
  process.exitCode = undefined;
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); process.exitCode = undefined; });

const withheld = (id: string, key: "inboxId" | "outboxId") => ({ [key]: id, tags: null, bodyWithheld: { shownOnlyTo: "owner@r" } });
const notices = () => err.filter((line) => line.includes("withheld"));

describe("workspaces-4lga: a listing with withheld bodies says so, once", () => {
  it("outbox-list: one notice for several withheld rows, naming the seat; stdout unchanged", async () => {
    const body = [withheld("out-1", "outboxId"), withheld("out-2", "outboxId")];
    await run(["queue", "outbox-list", "owner@r", "--json"], { "GET /api/queue/outbox/list*": { status: 200, data: body } });
    expect(out.join("\n")).toBe(JSON.stringify(body));
    expect(notices()).toEqual([
      "The bodies of 2 outbox entries were withheld: bodies are shown only to owner@r. Run the command as that seat (its OPENRIG_SESSION_NAME) to read them.",
    ]);
  });

  it("inbox-pending: the notice also comes without --json, and says one entry", async () => {
    const body = [withheld("in-1", "inboxId")];
    await run(["queue", "inbox-pending", "owner@r"], { "GET /api/queue/inbox/pending*": { status: 200, data: body } });
    expect(out.join("\n")).toBe(JSON.stringify(body, null, 2));
    expect(notices()).toEqual([
      "The body of 1 inbox entry was withheld: bodies are shown only to owner@r. Run the command as that seat (its OPENRIG_SESSION_NAME) to read them.",
    ]);
  });

  it("a listing whose bodies came back says nothing (negative control)", async () => {
    const body = [{ outboxId: "out-1", body: "hello", tags: null }];
    await run(["queue", "outbox-list", "owner@r", "--json"], { "GET /api/queue/outbox/list*": { status: 200, data: body } });
    expect(err.join("")).toBe("");
  });

  it("an error response says nothing about bodies", async () => {
    await run(["queue", "outbox-list", "owner@r", "--json"], { "GET /api/queue/outbox/list*": { status: 400, data: [withheld("out-1", "outboxId")] } });
    expect(notices()).toEqual([]);
  });
});

describe("workspaces-jxjk: seat held-messages and retire-held-message say so when a held body was withheld", () => {
  it("held-messages: one notice for several withheld rows, naming the seat; stdout unchanged", async () => {
    const body = { items: [withheld("held-1", "outboxId"), withheld("held-2", "outboxId")], total: 2, limit: 100, offset: 0, truncated: false, unreadableHeld: [] };
    await run(["seat", "held-messages", "owner@r", "--json"], { "GET /api/seat/held-messages/*": { status: 200, data: body } });
    expect(out.join("\n")).toBe(JSON.stringify(body));
    expect(notices()).toEqual(["The bodies of 2 held outbox entries were withheld: bodies are shown only to owner@r. Run the command as that seat (its OPENRIG_SESSION_NAME) to read them."]);
  });

  it("held-messages --id: the one entry's withheld body is named", async () => {
    const body = { entry: withheld("held-1", "outboxId") };
    await run(["seat", "held-messages", "owner@r", "--id", "held-1"], { "GET /api/seat/held-messages/*": { status: 200, data: body } });
    expect(notices()).toEqual(["The body of 1 held outbox entry was withheld: bodies are shown only to owner@r. Run the command as that seat (its OPENRIG_SESSION_NAME) to read them."]);
  });

  it("retire-held-message: the retired entry's withheld body is named", async () => {
    const body = { entry: withheld("held-1", "outboxId"), effect: "Retired from active quota" };
    await run(["seat", "retire-held-message", "owner@r", "held-1", "--reason", "read"], { "POST /api/seat/retire-held-message/*": { status: 200, data: body } });
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toContain("shown only to owner@r");
  });

  it("a held listing whose bodies came back says nothing (negative control)", async () => {
    const body = { items: [{ outboxId: "held-1", body: "text" }], total: 1, unreadableHeld: [] };
    await run(["seat", "held-messages", "owner@r", "--json"], { "GET /api/seat/held-messages/*": { status: 200, data: body } });
    expect(notices()).toEqual([]);
  });
});
