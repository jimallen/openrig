// OPR.0.4.3.02 — CLI half of the session-admin mutation auth guard.
// The CLI callers of the newly-guarded mutating routes must send the
// terminal bearer (as `rig seat set-resume-token` does), else
// `rig reconcile-session` / `rig seat clear-attention` would 401 against a
// non-loopback daemon — the exact mode this slice protects. Since
// workspaces-1tob DaemonClient sends it itself, so each row reads what left a
// real client. Mirrors seat-set-resume-token.test.ts. Since workspaces-06u5 (Jim, 2026-12-03: "writes and reads need no token") the
// daemon gates these routes by the peer's socket address, so the callers send no token at all, whatever a leftover variable holds.

import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
import { wireDaemonClient } from "./helpers/wire-daemon-client.js";
import { reconcileSessionCommand } from "../src/commands/reconcile-session.js";
import { seatCommand } from "../src/commands/seat.js";
import type { StatusDeps } from "../src/commands/status.js";
import { must } from "./helpers/must.js";

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return {
    ...actual,
    getDaemonStatus: vi.fn(() => Promise.resolve({ state: "running", healthy: true, pid: 1, port: 7433 })),
    getDaemonUrl: vi.fn(() => "http://localhost:7433"),
  };
});

interface PostCall { path: string; body: unknown; authorization: string | null; }

const TOKEN = "synthetic-session-admin-terminal-value";
afterEach(() => { vi.unstubAllEnvs(); });

function makeDeps(response: { status: number; data: Record<string, unknown> }, postCalls: PostCall[]): StatusDeps {
  vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TOKEN);
  const { client } = wireDaemonClient("http://localhost:7433", (r) => {
    postCalls.push({ path: r.path, body: r.body, authorization: r.authorization });
    return response;
  });
  return { lifecycleDeps: {} as StatusDeps["lifecycleDeps"], clientFactory: () => client };
}

describe("session-admin CLI callers send no token (OPR.0.4.3.02, workspaces-06u5)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => { /* noop */ });
    vi.spyOn(console, "error").mockImplementation(() => { /* noop */ });
    process.exitCode = undefined;
  });

  it("rig reconcile-session posts to its route with no Authorization", async () => {
    const postCalls: PostCall[] = [];
    const deps = makeDeps({ status: 200, data: { ok: true, result: {} } }, postCalls);
    await reconcileSessionCommand(deps).parseAsync(["node", "rig", "dev-impl@my-rig", "--no-launch", "--json"]);

    expect(postCalls.length).toBe(1);
    const call = must(postCalls[0], "post call");
    expect(call.path).toBe("/api/sessions/dev-impl%40my-rig/reconcile");
    expect(call.authorization).toBeNull();
  });

  it("rig seat clear-attention posts to its route with no Authorization", async () => {
    const postCalls: PostCall[] = [];
    const deps = makeDeps({ status: 200, data: { from: "attention_required", clearedBy: "evidence" } }, postCalls);
    await seatCommand(deps).parseAsync(["node", "rig", "clear-attention", "dev-impl@my-rig", "--json"]);

    expect(postCalls.length).toBe(1);
    const call = must(postCalls[0], "post call");
    expect(call.path).toBe("/api/sessions/dev-impl%40my-rig/clear-attention");
    expect(call.authorization).toBeNull();
  });
});
