// OPR.0.4.0.22 FR-1 CLI — rig seat set-resume-token. Token is read from STDIN
// only (never argv), carried to the route, and never echoed. Since workspaces-06u5 the route is gated by the peer's socket address, so
// the request carries no Authorization, whatever a leftover OPENRIG_TERMINAL_BEARER_TOKEN holds.

import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
import { seatCommand, type SeatDeps } from "../src/commands/seat.js";
import { wireDaemonClient } from "./helpers/wire-daemon-client.js";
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

const TERMINAL = "synthetic-resume-route-terminal-value";
afterEach(() => { vi.unstubAllEnvs(); });

function makeDeps(opts: {
  stdin: string;
  response?: { status: number; data: Record<string, unknown> };
  postCalls: PostCall[];
}): SeatDeps & { readStdin?: () => Promise<string> } {
  const response = opts.response ?? { status: 200, data: { ok: true, resumeType: "claude_id", provenance: "operator", redacted: true } };
  // A real client of this home's daemon; postCalls is what left it.
  vi.stubEnv("OPENRIG_TERMINAL_BEARER_TOKEN", TERMINAL);
  const { client } = wireDaemonClient("http://localhost:7433", (r) => {
    opts.postCalls.push({ path: r.path, body: r.body, authorization: r.authorization });
    return response;
  });
  return {
    lifecycleDeps: {} as SeatDeps["lifecycleDeps"],
    clientFactory: () => client,
    readStdin: () => Promise.resolve(opts.stdin),
  };
}

describe("rig seat set-resume-token", () => {
  let logs: string[];
  let errors: string[];

  beforeEach(() => {
    logs = [];
    errors = [];
    vi.spyOn(console, "log").mockImplementation((...a) => logs.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a) => errors.push(a.join(" ")));
    process.exitCode = undefined;
  });

  it("reads the token from stdin, posts it in the body with no Authorization, and never echoes it", async () => {
    const postCalls: PostCall[] = [];
    const deps = makeDeps({ stdin: "claude-stdin-tok-789\n", postCalls });
    await seatCommand(deps).parseAsync(["node", "rig", "set-resume-token", "dev-impl@my-rig", "--token-stdin", "--reason", "founder re-authed"]);

    expect(postCalls.length).toBe(1);
    const firstCall = must(postCalls[0], "first post call");
    expect(firstCall.path).toBe("/api/sessions/dev-impl%40my-rig/resume-token");
    expect(firstCall.body).toEqual({ token: "claude-stdin-" + "tok-789", reason: "founder re-authed" });
    // No token left the client (workspaces-06u5), the leftover variable included.
    expect(firstCall.authorization).toBeNull();
    // The token never appears in stdout.
    expect(logs.join("\n")).not.toContain("claude-stdin-tok-789");
    expect(logs.join("\n")).toContain("Token redacted");
    expect(process.exitCode).toBeUndefined();
  });

  it("refuses without --token-stdin (no positional/argv token path) and does NOT call the daemon", async () => {
    const postCalls: PostCall[] = [];
    const deps = makeDeps({ stdin: "unused", postCalls });
    await seatCommand(deps).parseAsync(["node", "rig", "set-resume-token", "dev-impl@my-rig", "--reason", "x"]);
    expect(process.exitCode).toBe(2);
    expect(postCalls.length).toBe(0);
    expect(errors.join(" ")).toMatch(/--token-stdin/);
  });

  it("errors when stdin is empty", async () => {
    const postCalls: PostCall[] = [];
    const deps = makeDeps({ stdin: "   \n", postCalls });
    await seatCommand(deps).parseAsync(["node", "rig", "set-resume-token", "dev-impl@my-rig", "--token-stdin", "--reason", "x"]);
    expect(process.exitCode).toBe(2);
    expect(postCalls.length).toBe(0);
  });

  it("surfaces a daemon rejection (422) without echoing the token", async () => {
    const postCalls: PostCall[] = [];
    const deps = makeDeps({
      stdin: "bad tok",
      response: { status: 422, data: { error: "invalid_token", message: "Resume token contains disallowed characters (allowed: letters, digits, '.', '_', '-')." } },
      postCalls,
    });
    await seatCommand(deps).parseAsync(["node", "rig", "set-resume-token", "dev-impl@my-rig", "--token-stdin", "--reason", "x"]);
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("disallowed characters");
    expect(errors.join("\n")).not.toContain("bad tok");
  });

  // workspaces-dnec: a token another seat holds is refused by the daemon unless the operator overrides it.
  it("--allow-held-by-other-seat sends allowHeldByOtherSeat: true with the reason", async () => {
    const postCalls: PostCall[] = [];
    const deps = makeDeps({ stdin: "held-tok-1\n", postCalls });
    await seatCommand(deps).parseAsync(["node", "rig", "set-resume-token", "dev-impl@my-rig", "--token-stdin", "--reason", "moving it", "--allow-held-by-other-seat"]);
    expect(postCalls.map((call) => call.body)).toEqual([{ token: "held-" + "tok-1", reason: "moving it", allowHeldByOtherSeat: true }]);
    expect(process.exitCode).toBeUndefined();
  });

  it("the daemon's held-elsewhere refusal (409) is printed in its words, exit 1, the token never echoed", async () => {
    const postCalls: PostCall[] = [];
    const message = "Resume token not set: another seat already holds it (dev-qa@my-rig), in a rig that is not archived.";
    const deps = makeDeps({ stdin: "held-tok-2", response: { status: 409, data: { error: "resume_token_held_elsewhere", holders: ["dev-qa@my-rig"], message } }, postCalls });
    await seatCommand(deps).parseAsync(["node", "rig", "set-resume-token", "dev-impl@my-rig", "--token-stdin", "--reason", "x"]);
    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain(message);
    expect(`${errors.join("\n")}${logs.join("\n")}`).not.toContain("held-tok-2");
  });
});
