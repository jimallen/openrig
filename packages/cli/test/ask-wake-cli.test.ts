import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Command } from "commander";
import { askCommand, type AskCommandDeps } from "../src/commands/ask.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import type { WakeRunner } from "../src/ask-wake.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";
import { stubChildProcess } from "./helpers/stub-child-process.js";


// workspaces-o9o.181: these rows exercise the configured-daemon fallback. The hermetic fixture home is not the default
// home, and a non-default home never falls back to the built-in daemon address, so the port is configured explicitly here.
beforeEach(() => { vi.stubEnv("OPENRIG_PORT", "7433"); });
afterEach(() => { vi.unstubAllEnvs(); });

async function captureLogs(fn: () => Promise<void>): Promise<{ logs: string[]; exitCode: number | undefined }> {
  const logs: string[] = [];
  const ol = console.log, oe = console.error;
  const prev = process.exitCode;
  process.exitCode = undefined;
  console.log = (...a: unknown[]) => logs.push(a.join(" "));
  console.error = (...a: unknown[]) => logs.push(a.join(" "));
  try { await fn(); } finally { console.log = ol; console.error = oe; }
  const exitCode = process.exitCode;
  process.exitCode = prev;
  return { logs, exitCode };
}

function mockLifecycleDeps(): LifecycleDeps {
  return { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
    spawn: vi.fn(() => stubChildProcess({ pid: 1, unref: vi.fn() })),
    fetch: vi.fn(() => Promise.resolve({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn(() => null),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn(() => false),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
  };
}

// Raw-token wakes never touch the daemon — inert lifecycle/client are fine.
function tokenDeps(runner: WakeRunner): AskCommandDeps {
  return {
    lifecycleDeps: asLifecycleDeps({}),
    clientFactory: () => asDaemonClient({ post: vi.fn() }),
    wakeRunner: runner,
    wakeFileLocator: () => null,
  };
}

// Seat wakes resolve via the daemon first: running status + a post() that returns
// the WakeResolution.
function seatDeps(runner: WakeRunner, resolution: unknown, httpStatus = 200): { deps: AskCommandDeps; post: ReturnType<typeof vi.fn> } {
  const post = vi.fn(() => Promise.resolve({ status: httpStatus, data: resolution }));
  return {
    deps: {
      lifecycleDeps: {
        ...mockLifecycleDeps(),
        exists: vi.fn((p: string) => p === STATE_FILE),
        readFile: vi.fn((p: string) =>
          p === STATE_FILE ? JSON.stringify({ pid: 1, port: 5000, db: "t", startedAt: "2026-01-01T00:00:00Z" }) : null,
        ),
        fetch: vi.fn(() => Promise.resolve({ ok: true })),
      },
      clientFactory: () => asDaemonClient({ post }),
      wakeRunner: runner,
      wakeFileLocator: () => null,
    },
    post,
  };
}

function makeCmd(deps: AskCommandDeps): Command {
  const prog = new Command();
  prog.exitOverride();
  prog.addCommand(askCommand(deps));
  return prog;
}

describe("rig ask --wake (L3 CLI)", () => {
  it.each([false, true])("hwzc: keeps seat-resolution 403 refusal guidance and error token (json=%s)", async (json) => {
    const runner: WakeRunner = vi.fn(() => Promise.resolve({ stdout: "", stderr: "", code: 0, timedOut: false }));
    const body = { error: "outside_tailnet", what_to_do: "Connect the violet observatory." };
    const result = await captureLogs(async () => {
      await makeCmd(seatDeps(runner, body, 403).deps).parseAsync(["node", "rig", "ask", "my-rig", "question", "--wake", "dev-qa@my-rig", ...(json ? ["--json"] : [])]);
    });
    expect(result.exitCode).not.toBe(0);
    expect(runner).not.toHaveBeenCalled();
    if (json) expect(JSON.parse(result.logs[0]!) as Record<string, unknown>).toMatchObject({ ok: false, ...body });
    expect(result.logs.join("\n")).toContain(body.error);
    expect(result.logs.join("\n")).toContain(body.what_to_do);
  });
  it("hwzc: keeps existing wake-resolution error for unguided 503", async () => {
    const runner: WakeRunner = vi.fn(() => Promise.resolve({ stdout: "", stderr: "", code: 0, timedOut: false }));
    const result = await captureLogs(() => makeCmd(seatDeps(runner, { error: "unavailable" }, 503).deps)
      .parseAsync(["node", "rig", "ask", "my-rig", "question", "--wake", "dev-qa@my-rig", "--json"]).then(() => {}));
    expect(result.logs.join("\n")).toBe("Failed to resolve seat (HTTP 503). Check daemon status with: rig status");
    expect(result.exitCode).toBe(2);
    expect(runner).not.toHaveBeenCalled();
  });
  // B8-1b missed-site fix (census belt catch, 2026-08-07): the seat-resolve
  // precheck must route through the ONE chokepoint (daemonStatusGuard), not a
  // hand-rolled literal render — the epistemic 3-part lands, the wake-specific
  // raw-token tip survives as a supplementary line.
  it("seat-form --wake with the daemon DOWN renders the chokepoint 3-part + the raw-token tip", async () => {
    // hermetic: a leaked OPENRIG_URL/PORT routes getDaemonStatus at the LIVE daemon
    const saved: Record<string, string | undefined> = {};
    for (const k of ["OPENRIG_URL", "OPENRIG_PORT", "RIGGED_URL", "RIGGED_PORT"]) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    const runner: WakeRunner = vi.fn(() => Promise.resolve({ stdout: "", stderr: "", code: 0, timedOut: false }));
    // positive-down: the default-port probe must REFUSE (ok:true would fake a live daemon)
    const refused = vi.fn(() => {
      const e = new Error("connect ECONNREFUSED 127.0.0.1:7433") as Error & { code: string };
      e.code = "ECONNREFUSED";
      return Promise.reject(e);
    });
    const downDeps: AskCommandDeps = {
      lifecycleDeps: { ...mockLifecycleDeps(), exists: vi.fn(() => false), readFile: vi.fn(() => null), fetch: refused },
      clientFactory: () => asDaemonClient({ post: vi.fn() }),
      wakeRunner: runner,
      wakeFileLocator: () => null,
    };
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd(downDeps).parseAsync(["node", "rig", "ask", "my-rig", "q", "--wake", "dev-qa@my-rig"]);
    });
    const out = logs.join("\n");
    expect(exitCode).toBe(1);
    expect(out).toMatch(/rig daemon start/); // the shared guard's action line
    expect(out).toMatch(/Error: /); // 3-part structure, not the old single-line literal
    expect(out).toMatch(/raw session token.*--wake/i); // the site-specific tip survives
    expect(runner).not.toHaveBeenCalled();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("wakes by raw token and prints the snapshot answer (checked-not-believed)", async () => {
    const runner: WakeRunner = vi.fn(() => Promise.resolve({ stdout: "the gateway plan is A2 first", stderr: "", code: 0, timedOut: false }));
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd(tokenDeps(runner)).parseAsync(["node", "rig", "ask", "my-rig", "summarize", "--wake", "3f2a-abc"]);
    });
    const out = logs.join("\n");
    expect(runner).toHaveBeenCalled();
    expect(out).toMatch(/snapshot answer.*checked, not believed/i);
    expect(out).toContain("the gateway plan is A2 first");
    expect(exitCode).toBeUndefined();
  });

  it("reports a wake timeout honestly with a non-zero exit — never a silent hang", async () => {
    const runner: WakeRunner = vi.fn(() => Promise.resolve({ stdout: "", stderr: "", code: null, timedOut: true }));
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd(tokenDeps(runner)).parseAsync(["node", "rig", "ask", "my-rig", "q", "--wake", "tok", "--wake-timeout", "5"]);
    });
    const out = logs.join("\n");
    expect(out).toMatch(/did not return|bounded timeout/i);
    expect(exitCode).toBe(2);
  });

  it("rejects a non-numeric --wake-timeout before waking, instead of crashing in execFile", async () => {
    // NaN reached execFile's timeout option, which throws ERR_OUT_OF_RANGE (a stack trace, no JSON).
    const runner: WakeRunner = vi.fn(() => Promise.resolve({ stdout: "x", stderr: "", code: 0, timedOut: false }));
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd(tokenDeps(runner)).parseAsync(["node", "rig", "ask", "my-rig", "q", "--wake", "tok", "--wake-timeout", "abc"]);
    });
    expect(runner).not.toHaveBeenCalled();
    expect(logs.join("\n")).toContain("--wake-timeout must be a number of seconds from 1 to 2147483; got 'abc'");
    expect(exitCode).toBe(1);
  });

  it.each([
    ["1e308", "overflows to Infinity ms, which execFile rejects"],
    ["2147484", "exceeds 2^31-1 ms, which a Node timer runs after 1ms"],
  ])("rejects --wake-timeout %s before resolving a seat (%s)", async (value) => {
    const runner = vi.fn<WakeRunner>(() => Promise.resolve({ stdout: "x", stderr: "", code: 0, timedOut: false }));
    const { deps, post } = seatDeps(runner, { resolved: true, token: "t", runtime: "claude", sessionId: 1 });
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "ask", "my-rig", "q", "--wake", "dev@my-rig", "--wake-timeout", value]);
    });
    expect(post).not.toHaveBeenCalled();
    expect(runner).not.toHaveBeenCalled();
    expect(logs.join("\n")).toContain(`--wake-timeout must be a number of seconds from 1 to 2147483; got '${value}'`);
    expect(exitCode).toBe(1);
  });

  it("accepts the largest --wake-timeout a Node timer can honour", async () => {
    const runner = vi.fn<WakeRunner>(() => Promise.resolve({ stdout: "x", stderr: "", code: 0, timedOut: false }));
    await captureLogs(async () => {
      await makeCmd(tokenDeps(runner)).parseAsync(["node", "rig", "ask", "my-rig", "q", "--wake", "tok", "--wake-timeout", "2147483"]);
    });
    const call = runner.mock.calls[0]!;
    expect(call[2].timeoutMs).toBe(2_147_483_000);
  });

  it("passes a whole-millisecond timeout for fractional --wake-timeout seconds", async () => {
    // execFile also rejects a fractional timeout: 1.0005s must not become 1000.5ms.
    const runner = vi.fn<WakeRunner>(() => Promise.resolve({ stdout: "x", stderr: "", code: 0, timedOut: false }));
    await captureLogs(async () => {
      await makeCmd(tokenDeps(runner)).parseAsync(["node", "rig", "ask", "my-rig", "q", "--wake", "tok", "--wake-timeout", "1.0005"]);
    });
    const call = runner.mock.calls[0]!;
    expect(Number.isInteger(call[2].timeoutMs)).toBe(true);
  });

  it("renders a FAILED wake honestly (exit N + stderr), non-zero exit — never a fake success", async () => {
    const runner: WakeRunner = vi.fn(() => Promise.resolve({ stdout: "", stderr: "resume: invalid session token", code: 1, timedOut: false }));
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd(tokenDeps(runner)).parseAsync(["node", "rig", "ask", "my-rig", "q", "--wake", "bad"]);
    });
    const out = logs.join("\n");
    expect(out).toMatch(/wake failed.*exit 1/i);
    expect(out).not.toMatch(/no answer returned/i);
    expect(exitCode).toBe(2);
  });

  it("resolves a SEAT target via the daemon, then wakes with the resolved token+runtime", async () => {
    const runner = vi.fn<WakeRunner>(() => Promise.resolve({ stdout: "resolved-and-woke", stderr: "", code: 0, timedOut: false }));
    const { deps } = seatDeps(runner, { resolved: true, token: "resolved-tok", runtime: "codex", sessionId: 7 });
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "ask", "my-rig", "q", "--wake", "dev-planner@my-rig"]);
    });
    const out = logs.join("\n");
    // resolved runtime (codex) and token used; answer rendered
    expect(runner).toHaveBeenCalled();
    const call = runner.mock.calls[0]!;
    expect(call[0]).toBe("codex");
    expect(call[1]).toContain("resolved-tok");
    expect(out).toContain("resolved-and-woke");
    expect(exitCode).toBeUndefined();
  });

  it("renders the teaching REFUSAL for an unresolvable seat (lists tenures), exit 2, no wake", async () => {
    const runner: WakeRunner = vi.fn(() => Promise.resolve({ stdout: "x", stderr: "", code: 0, timedOut: false }));
    const { deps } = seatDeps(runner, {
      resolved: false,
      reason: "Generation 5 does not exist for seat 'dev-planner@my-rig' — only 2 tenure(s) recorded.",
      known: [
        { generation: 1, sessionId: 20, tokenPresent: true, createdAt: "2026-08-06" },
        { generation: 2, sessionId: 10, tokenPresent: false, createdAt: "2026-08-05" },
      ],
    });
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "ask", "my-rig", "q", "--wake", "dev-planner@my-rig@5"]);
    });
    const out = logs.join("\n");
    expect(runner).not.toHaveBeenCalled(); // never a guessed wake
    expect(out).toMatch(/only 2 tenure/i);
    expect(out).toMatch(/gen 1: session 20/);
    expect(out).toMatch(/no resume token/); // gen 2 flagged token-absent
    expect(exitCode).toBe(2);
  });
});
