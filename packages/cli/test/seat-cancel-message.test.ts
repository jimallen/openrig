import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { terminalAuthHeaders } from "../src/client.js";
import { createProgram } from "../src/index.js";
import type { StatusDeps } from "../src/commands/status.js";

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return {
    ...actual,
    getDaemonStatus: vi.fn(async () => ({ state: "running", healthy: true, pid: 1, port: 7433 })),
    getDaemonUrl: vi.fn(() => "http://localhost:7433"),
  };
});

/** `rig seat cancel-message` ends a message nothing can deliver. */
interface Call { method: string; path: string; body?: unknown }
let out: string[];
let calls: Call[];

async function run(argv: string[], reply: { status: number; data: unknown }): Promise<void> {
  const deps: StatusDeps = {
    lifecycleDeps: {} as StatusDeps["lifecycleDeps"],
    clientFactory: () => ({
      homeTerminalHeaders: () => terminalAuthHeaders(), // a client of this home's daemon (workspaces-glpc)
      get: vi.fn(async (path: string) => { calls.push({ method: "GET", path }); return reply; }),
      post: vi.fn(async (path: string, body: unknown) => { calls.push({ method: "POST", path, body }); return reply; }),
    }) as unknown as ReturnType<StatusDeps["clientFactory"]>,
  };
  const program = createProgram({ queueDeps: deps, workflowDeps: deps, watchdogDeps: deps, seatDeps: deps });
  program.exitOverride();
  await program.parseAsync(["node", "rig", ...argv]);
}

beforeEach(() => {
  out = []; calls = [];
  vi.spyOn(console, "log").mockImplementation((...a) => { out.push(a.join(" ")); });
  vi.spyOn(console, "error").mockImplementation((...a) => { out.push(a.join(" ")); });
  process.exitCode = undefined;
});
afterEach(() => { vi.restoreAllMocks(); process.exitCode = undefined; });

describe("rig seat cancel-message", () => {
  it("posts the seat and id in the path and the reason in the body", async () => {
    await run(["seat", "cancel-message", "dev@my-rig", "seat-msg-1", "--reason", "will never pass a gate"], { status: 200, data: { ok: true, id: "seat-msg-1" } });
    expect(calls).toEqual([{ method: "POST", path: "/api/transport/cancel-message/dev%40my-rig/seat-msg-1", body: { reason: "will never pass a gate" } }]);
    expect(process.exitCode).toBeUndefined();
  });

  it("shows a refusal with the daemon's words and a non-zero exit", async () => {
    await run(["seat", "cancel-message", "dev@my-rig", "seat-msg-1", "--reason", "x"], { status: 409, data: { error: "Message seat-msg-1 is not open; nothing was changed." } });
    expect(out.join("\n")).toContain("is not open");
    expect(process.exitCode).toBe(1);
  });

  it("requires a reason: nothing is posted without one", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit);
    await expect(run(["seat", "cancel-message", "dev@my-rig", "seat-msg-1"], { status: 200, data: {} })).rejects.toThrow(/exit 1/);
    expect(calls).toEqual([]);
    exit.mockRestore();
    stderr.mockRestore();
  });
});

describe("workspaces-ulss: rig seat cancel-redeliveries", () => {
  it("posts the seat in the path and the reason in the body, and prints the daemon's answer", async () => {
    await run(["seat", "cancel-redeliveries", "dev@my-rig", "--reason", "stale after a failed launch"], { status: 200, data: { ok: true, seat: "dev@my-rig", cancelled: ["a.relaunch-1", "b.relaunch-1"] } });
    expect(calls).toEqual([{ method: "POST", path: "/api/transport/cancel-redeliveries/dev%40my-rig", body: { reason: "stale after a failed launch" } }]);
    expect(out.join("\n")).toContain("a.relaunch-1");
    expect(process.exitCode).toBeUndefined();
  });

  it("shows a refusal with the daemon's words and a non-zero exit", async () => {
    await run(["seat", "cancel-redeliveries", "dev@my-rig", "--reason", "x"], { status: 403, data: { error: "stranger@other is not a seat of dev@my-rig's rig and is not the operator seat" } });
    expect(out.join("\n")).toContain("is not a seat of dev@my-rig's rig");
    expect(process.exitCode).toBe(1);
  });

  it("requires a reason: nothing is posted without one", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit);
    await expect(run(["seat", "cancel-redeliveries", "dev@my-rig"], { status: 200, data: {} })).rejects.toThrow(/exit 1/);
    expect(calls).toEqual([]);
    exit.mockRestore();
    stderr.mockRestore();
  });
});

describe("rig seat read-message", () => {
  it("is gone: a long message reaches its seat through the gate hook, so there is nothing to read", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit);
    await expect(run(["seat", "read-message", "dev@my-rig", "m1"], { status: 200, data: {} })).rejects.toThrow(/exit 1/);
    expect(calls).toEqual([]);
    exit.mockRestore();
    stderr.mockRestore();
  });
});
