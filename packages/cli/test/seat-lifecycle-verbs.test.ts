// S5 (OPR.0.5.4.7) — CLI surface for rig seat set-model / stop / clean: required
// options, route paths + bodies posted, human output, refusal printing, --json
// pass-through with non-zero exit.
import { describe, it, expect, vi, afterEach } from "vitest";
import { stubChildProcess } from "./helpers/stub-child-process.js";
import { asDaemonClient } from "./helpers/mock-daemon-client.js";
import { Command } from "commander";
import { seatCommand } from "../src/commands/seat.js";
import { STATE_FILE, type LifecycleDeps } from "../src/daemon-lifecycle.js";
import type { StatusDeps } from "../src/commands/status.js";
import { must } from "./helpers/must.js";

function mockLifecycleDeps(): LifecycleDeps {
  return { fetchListenerHealth: () => Promise.reject(new Error("unexpected listener health probe")),
    spawn: vi.fn(() => stubChildProcess({ pid: 1, unref: vi.fn() })),
    fetch: vi.fn(() => Promise.resolve({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn((p: string) => {
      if (p === STATE_FILE) {
        return JSON.stringify({ pid: 123, port: 7433, db: "test.sqlite", startedAt: "2026-04-20T00:00:00Z" });
      }
      return null;
    }),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn((p: string) => p === STATE_FILE),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
  };
}

function makeDeps(response: { status: number; data: unknown }, calls: { path: string; body: unknown }[]): StatusDeps {
  return {
    lifecycleDeps: mockLifecycleDeps(),
    clientFactory: () => asDaemonClient({
      get: vi.fn((path: string) => { calls.push({ path, body: undefined }); return Promise.resolve(response); }),
      post: vi.fn((path: string, body: unknown) => { calls.push({ path, body }); return Promise.resolve(response); }),
    }),
  };
}

function applyExitOverride(cmd: Command): void {
  cmd.exitOverride();
  for (const sub of cmd.commands) applyExitOverride(sub);
}

function makeCommand(deps: StatusDeps): Command {
  const program = new Command();
  program.addCommand(seatCommand(deps));
  applyExitOverride(program);
  return program;
}

async function captureLogs(fn: () => Promise<unknown>): Promise<{ logs: string[]; errors: string[]; exitCode: number | undefined }> {
  const logs: string[] = [];
  const errors: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  const originalExitCode = process.exitCode;
  process.exitCode = undefined;
  vi.spyOn(console, "log").mockImplementation((...args) => logs.push(args.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...args) => errors.push(args.join(" ")));
  try {
    await fn();
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
  const exitCode = process.exitCode;
  process.exitCode = originalExitCode;
  return { logs, errors, exitCode };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("#729 startup warnings", () => {
  it.each([[200, false], [200, true], [409, false], [409, true]] as const)("seat launch retains warnings and HTTP %s (json=%s)", async (status, json) => {
    const warning = "Startup submission unverified: capture unavailable";
    const calls: { path: string; body: unknown }[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => { /* noop */ });
    const deps = makeDeps({ status, data: { ok: status === 200, message: "Identity needs attention", warnings: [warning] } }, calls);
    const { logs, exitCode } = await captureLogs(() => makeCommand(deps).parseAsync([
      "node", "rig", "seat", "launch", "dev@fixture", "--fresh", "--reason", "requested", ...(json ? ["--json"] : []),
    ]));
    expect(exitCode).toBe(status === 200 ? undefined : 1);
    if (json) {
      expect(logs).toHaveLength(1);
      expect(JSON.parse(must(logs[0], "json output"))).toMatchObject({ warnings: [warning] });
      expect(warn).not.toHaveBeenCalled();
    } else expect(warn).toHaveBeenCalledWith(`Warning: ${warning}`);
    expect(calls).toHaveLength(1);
  });
});

describe("workspaces-o9o.7: seat launch --hand-over-since", () => {
  const ready = (handOver: Record<string, unknown>) => ({ ok: true, seat: { logicalId: "dev.impl", rigName: "fixture" }, sessionName: "dev@fixture", generation: "g2",
    startupPolicyHash: "h", supersededSessionIds: [], handOver });
  it("sends the operator's check time and says it was used", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const deps = makeDeps({ status: 200, data: ready({ since: "2026-11-15T23:06:06.000Z", sinceSource: "hand_over_since", carried: [{ id: "a.relaunch-1", original: "a", gateRecordedAt: "t" }], reissued: [], notHandedOver: [] }) }, calls);
    const { logs } = await captureLogs(() => makeCommand(deps).parseAsync([
      "node", "rig", "seat", "launch", "dev@fixture", "--fresh", "--stop", "--hand-over-since", "2026-11-15T23:06:06Z", "--reason", "relaunch after check",
    ]));
    expect(calls).toEqual([{ path: "/api/seat/launch/dev%40fixture", body: { fresh: true, reason: "relaunch after check", stop: true, operator: undefined, handOverSince: "2026-11-15T23:06:06Z" } }]);
    expect(logs.join("\n")).toContain("taken since 2026-11-15T23:06:06.000Z, --hand-over-since): 1 re-delivered, 0 sent again.");
  });
  it("with no --hand-over-since, sends none and tells the operator the default reaches back only to the launch", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const deps = makeDeps({ status: 200, data: ready({ since: "2026-11-15T23:06:10.000Z", sinceSource: "launch_began", carried: [], reissued: ["b"], notHandedOver: ["c"] }) }, calls);
    const { logs } = await captureLogs(() => makeCommand(deps).parseAsync([
      "node", "rig", "seat", "launch", "dev@fixture", "--fresh", "--stop", "--reason", "relaunch",
    ]));
    expect(calls).toEqual([{ path: "/api/seat/launch/dev%40fixture", body: { fresh: true, reason: "relaunch", stop: true, operator: undefined } }]);
    const out = logs.join("\n");
    expect(out).toContain("taken since 2026-11-15T23:06:10.000Z, when this launch began; pass --hand-over-since <your check's time> to reach further back): 0 re-delivered, 1 sent again.");
    expect(out).toContain("Not handed over (this seat has no message pump): c.");
  });
});

describe("workspaces-o9o.8: seat launch --despite, the handover file, and seat lease", () => {
  const ready = (extra: Record<string, unknown>) => ({ ok: true, seat: { logicalId: "dev.impl", rigName: "fixture" }, sessionName: "dev@fixture", generation: "g2",
    startupPolicyHash: "h", supersededSessionIds: [], ...extra });
  it("sends each --despite, and prints the handover file the since-time came from and the pointer sent", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const deps = makeDeps({ status: 200, data: ready({
      handOver: { since: "2026-11-16T09:00:00.000Z", sinceSource: "handover_file", handoverFile: "/seat/HANDOVER.md", carried: [], reissued: [], notHandedOver: [] },
      handoverPointer: { path: "/seat/HANDOVER.md", sent: true },
    }) }, calls);
    const { logs } = await captureLogs(() => makeCommand(deps).parseAsync([
      "node", "rig", "seat", "launch", "dev@fixture", "--fresh", "--stop", "--despite", "lease", "--despite", "children", "--reason", "abandoned build",
    ]));
    expect(calls).toEqual([{ path: "/api/seat/launch/dev%40fixture", body: { fresh: true, reason: "abandoned build", stop: true, operator: undefined, despite: ["lease", "children"] } }]);
    const out = logs.join("\n");
    expect(out).toContain("taken since 2026-11-16T09:00:00.000Z, when /seat/HANDOVER.md was last written)");
    expect(out).toContain("The fresh occupant was told its predecessor's handover is at /seat/HANDOVER.md.");
  });
  // workspaces-o9o.94: the explicit time wins over an older handover file, and the CLI says which since it used and which file it did not.
  it("prints the --hand-over-since it used and names the older handover file it did not use", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const deps = makeDeps({ status: 200, data: ready({
      handOver: { since: "2026-11-17T13:30:00.000Z", sinceSource: "hand_over_since", handoverFile: "/seat/HANDOVER.md", handoverFileWrittenAt: "2026-11-15T21:00:45.000Z",
        carried: [], reissued: [], notHandedOver: [] },
    }) }, calls);
    const { logs } = await captureLogs(() => makeCommand(deps).parseAsync([
      "node", "rig", "seat", "launch", "dev@fixture", "--fresh", "--stop", "--hand-over-since", "2026-11-17T13:30:00Z", "--reason", "relaunch",
    ]));
    const out = logs.join("\n");
    expect(out).toContain("taken since 2026-11-17T13:30:00.000Z, --hand-over-since; /seat/HANDOVER.md, last written at 2026-11-15T21:00:45.000Z, was not used)");
  });
  it("a launch that fails after the handover still prints the since it used and the handover file it did not use", async () => {
    // workspaces-o9o.94 review (verify-sec): the handover has already happened when the fresh launch fails, and the
    // daemon's failure answer carries it, so the operator must see it then too.
    const calls: { path: string; body: unknown }[] = [];
    const data = { ok: false, code: "launch_failed", message: "tmux could not start the session",
      handOver: { since: "2026-11-17T13:30:00.000Z", sinceSource: "hand_over_since", handoverFile: "/seat/HANDOVER.md", handoverFileWrittenAt: "2026-11-15T21:00:45.000Z",
        carried: [{ id: "m1" }], reissued: [], notHandedOver: [] } };
    const { logs, errors, exitCode } = await captureLogs(() => makeCommand(makeDeps({ status: 500, data }, calls)).parseAsync([
      "node", "rig", "seat", "launch", "dev@fixture", "--fresh", "--stop", "--hand-over-since", "2026-11-17T13:30:00Z", "--reason", "relaunch",
    ]).then(() => { /* noop */ }));
    expect(exitCode).toBe(2);
    const out = [...logs, ...errors].join("\n");
    expect(out).toContain("tmux could not start the session");
    expect(out).toContain("taken since 2026-11-17T13:30:00.000Z, --hand-over-since; /seat/HANDOVER.md, last written at 2026-11-15T21:00:45.000Z, was not used): 1 re-delivered, 0 sent again.");
  });
  // workspaces-ulss: a handover file more than a day before the launch did not set the since-time; the CLI names it, how many messages
  // its window held that were not carried, and the command that carries them, on a failed launch as on a successful one.
  it("names a handover file too old to set the since-time, how many it left, and the command that carries them", async () => {
    const command = `rig seat launch 'dev.impl@fixture' --fresh --stop --hand-over-since 2026-11-17T21:45:38.000Z --reason "<why>"`;
    const data = { ok: false, code: "startup_failed", message: "the harness did not start",
      handOver: { since: "2026-11-21T20:00:00.000Z", sinceSource: "launch_began", handoverFile: "/seat/HANDOVER.md", handoverFileWrittenAt: "2026-11-17T21:45:38.000Z",
        carried: [], reissued: [], notHandedOver: [],
        staleHandoverFile: { path: "/seat/HANDOVER.md", writtenAt: "2026-11-17T21:45:38.000Z", wouldCarry: 75, command } } };
    const { logs, errors } = await captureLogs(() => makeCommand(makeDeps({ status: 500, data }, [])).parseAsync([
      "node", "rig", "seat", "launch", "dev@fixture", "--fresh", "--stop", "--reason", "relaunch",
    ]).then(() => { /* noop */ }));
    const out = [...logs, ...errors].join("\n");
    expect(out).toContain("taken since 2026-11-21T20:00:00.000Z, when this launch began; pass --hand-over-since <your check's time> to reach further back): 0 re-delivered, 0 sent again.");
    expect(out).toContain(`Not used: /seat/HANDOVER.md was last written at 2026-11-17T21:45:38.000Z, more than a day before this launch. 75 messages the old occupant took since then were not re-delivered; to re-deliver them (this relaunches the seat again): ${command}`);
  });
  it("a launch refused before anything was stopped prints no handover", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const data = { ok: false, code: "relaunch_check_held", message: "Fresh launch refused before anything was stopped." };
    const { logs, errors } = await captureLogs(() => makeCommand(makeDeps({ status: 409, data }, calls)).parseAsync([
      "node", "rig", "seat", "launch", "dev@fixture", "--fresh", "--stop", "--reason", "relaunch",
    ]).then(() => { /* noop */ }));
    expect([...logs, ...errors].join("\n")).not.toContain("handed to the fresh occupant");
  });
  it("a refused launch exits 1 and prints what holds the seat and how to launch anyway", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const data = { ok: false, code: "relaunch_check_held", message: "Fresh launch refused before anything was stopped: dev@fixture holds a lease: ui-test-host (pid 9001).",
      guidance: "Let the work finish, or launch anyway with --despite lease (the --reason is recorded)." };
    const { logs, errors, exitCode } = await captureLogs(() => makeCommand(makeDeps({ status: 409, data }, calls)).parseAsync([
      "node", "rig", "seat", "launch", "dev@fixture", "--fresh", "--stop", "--reason", "relaunch",
    ]).then(() => { /* noop */ }));
    expect(exitCode).toBe(1);
    const out = [...logs, ...errors].join("\n");
    expect(out).toContain("ui-test-host (pid 9001)");
    expect(out).toContain("--despite lease");
  });
  it("lease registers with a pid and releases without one", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const deps = makeDeps({ status: 200, data: { ok: true, seat: "dev@fixture", holder: "ui-test-host", lease: { holder: "ui-test-host", pid: 9001 } } }, calls);
    await captureLogs(() => makeCommand(deps).parseAsync(["node", "rig", "seat", "lease", "dev@fixture", "--holder", "ui-test-host", "--pid", "9001", "--reason", "UI tests"]));
    await captureLogs(() => makeCommand(deps).parseAsync(["node", "rig", "seat", "lease", "dev@fixture", "--holder", "ui-test-host", "--release"]));
    expect(calls).toEqual([
      { path: "/api/seat/lease/dev%40fixture", body: { holder: "ui-test-host", pid: 9001, reason: "UI tests" } },
      { path: "/api/seat/lease/dev%40fixture", body: { holder: "ui-test-host", release: true } },
    ]);
  });
  it("lease without a usable --pid is refused before the daemon is asked", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const { exitCode } = await captureLogs(() => makeCommand(makeDeps({ status: 200, data: {} }, calls)).parseAsync([
      "node", "rig", "seat", "lease", "dev@fixture", "--holder", "ui-test-host", "--pid", "soon",
    ]).then(() => { /* noop */ }));
    expect(exitCode).toBe(1);
    expect(calls).toEqual([]);
  });
});

describe("default-path rig seat continue", () => {
  it.each([false, true])("names CLI inspection for an ambiguous continuation refusal (json=%s)", async json => {
    const data = { ok: false, code: "continuation_unavailable", message: "No verified pending fresh-context delivery exists for this occupant. Refresh to inspect its actual state." };
    const original = structuredClone(data);
    const calls: { path: string; body: unknown }[] = [];
    const { logs, errors, exitCode } = await captureLogs(() => makeCommand(makeDeps({ status: 409, data }, calls)).parseAsync([
      "node", "rig", "seat", "continue", "dev@fixture", ...(json ? ["--json"] : []),
    ]).then(() => { /* noop */ }));
    expect(exitCode).toBe(1);
    expect(calls).toEqual([{ path: "/api/seat/continue/dev%40fixture", body: {} }]);
    expect(data).toEqual(original);
    if (json) {
      expect(logs).toHaveLength(1);
      expect(JSON.parse(must(logs[0], "json output"))).toEqual(original);
      expect(errors).toEqual([]);
    } else {
      expect(errors.join("\n")).toContain("No verified pending fresh-context delivery exists");
      expect(errors.join("\n")).toContain("unknown whether context was already delivered or was never pending");
      expect(errors.join("\n")).toContain("rig seat status 'dev@fixture'");
      expect(errors.join("\n")).not.toContain("Refresh");
    }
  });
  it.each([[200, false], [200, true], [409, false], [409, true]] as const)("preserves response and warnings (HTTP %s, json=%s)", async (status, json) => {
    const data = { ok: status === 200, message: "Configured context delivered to the existing fresh conversation.", warnings: ["Submission unverified"] };
    const calls: { path: string; body: unknown }[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => { /* noop */ });
    const { logs, exitCode } = await captureLogs(() => makeCommand(makeDeps({ status, data }, calls)).parseAsync([
      "node", "rig", "seat", "continue", "dev@fixture", ...(json ? ["--json"] : []),
    ]).then(() => { /* noop */ }));
    expect(calls).toEqual([{ path: "/api/seat/continue/dev%40fixture", body: {} }]);
    expect(exitCode).toBe(status === 200 ? undefined : 1);
    if (json) {
      expect(logs).toHaveLength(1);
      expect(JSON.parse(must(logs[0], "json output"))).toEqual(data);
      expect(warn).not.toHaveBeenCalled();
    } else {
      expect(warn).toHaveBeenCalledWith("Warning: Submission unverified");
      if (status === 200) expect(logs).toEqual([data.message]);
    }
  });
});

describe("rig seat set-permissions", () => {
  it("posts the explicit operator with the existing mode and reason", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const deps = makeDeps({ status: 200, data: { ok: true, changed: true, to: { mode: "floor" }, effect: "Future managed launches only." } }, calls);
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-permissions", "dev-impl@seat-rig",
        "--mode", "floor", "--reason", "future launch choice", "--operator", "human@example.test"]);
    });
    expect(calls).toEqual([{ path: "/api/seat/set-permissions/dev-impl%40seat-rig",
      body: { mode: "floor", reason: "future launch choice", operator: "human@example.test" } }]);
    expect(logs.join("\n")).toContain("Permission mode: floor");
    expect(exitCode).toBeUndefined();
  });
});

describe("rig seat set-model", () => {
  it("posts model/reason/operator to /api/seat/set-model/<seat> and prints the from->to summary", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const deps = makeDeps({
      status: 200,
      data: { ok: true, seat: { logicalId: "dev.impl", rigName: "seat-rig" }, from: "fable", to: "claude-fable-5", changed: true },
    }, calls);
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-model", "dev-impl@seat-rig", "--model", "claude-fable-5", "--reason", "alias migration", "--operator", "op@rig"]);
    });
    const call = must(calls[0], "set-model call");
    expect(call.path).toBe("/api/seat/set-model/dev-impl%40seat-rig");
    expect(call.body).toEqual({ model: "claude-fable-5", reason: "alias migration", operator: "op@rig" });
    expect(exitCode).toBeUndefined();
    expect(logs.join("\n")).toContain("fable -> claude-fable-5");
  });

  it("requires --model and --reason (commander rejects before any request)", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const deps = makeDeps({ status: 200, data: {} }, calls);
    await expect(
      makeCommand(deps).parseAsync(["node", "rig", "seat", "set-model", "dev-impl@seat-rig", "--reason", "x"]),
    ).rejects.toThrow(/--model/);
    await expect(
      makeCommand(deps).parseAsync(["node", "rig", "seat", "set-model", "dev-impl@seat-rig", "--model", "m"]),
    ).rejects.toThrow(/--reason/);
    expect(calls).toHaveLength(0);
  });

  it("prints the daemon's refusal (message + guidance) and exits 1 on 4xx", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const deps = makeDeps({
      status: 409,
      data: { ok: false, code: "seat_ambiguous", message: 'Seat "dev.impl" matched multiple nodes', guidance: "List seats with: rig ps --nodes", matches: [{ rig_name: "a", logical_id: "dev.impl", current_occupant: null }] },
    }, calls);
    const { errors, exitCode } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-model", "dev.impl", "--model", "m", "--reason", "x"]);
    });
    expect(exitCode).toBe(1);
    expect(errors.join("\n")).toContain("matched multiple nodes");
    expect(errors.join("\n")).toContain("rig ps --nodes");
  });
});

describe("rig seat set-effort", () => {
  const seat = { logicalId: "dev.impl", rigName: "seat-rig" };

  it("posts effort/reason to /api/seat/set-effort/<seat> and keeps saved, emitted and observed apart", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const deps = makeDeps({
      status: 200,
      data: {
        ok: true, seat, runtime: "claude-code", requested: "high", changed: true, running: "yes", emitted: "not_yet", observed: "not_observed",
        saved: { choice: "high", authored: "medium", effective: "high", source: "seat_choice" },
        effect: "Saved for the seat's next managed continuation. The running process is unchanged; nothing was restarted.",
      },
    }, calls);
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-effort", "dev-impl@seat-rig", "--effort", "high", "--reason", "long refactor"]);
    });
    const call = must(calls[0], "set-effort call");
    expect(call.path).toBe("/api/seat/set-effort/dev-impl%40seat-rig");
    expect(call.body).toEqual({ effort: "high", reason: "long refactor" });
    expect(exitCode).toBeUndefined();
    const out = logs.join("\n");
    expect(out).toContain("Effort for dev.impl@seat-rig: high (this seat's choice).");
    expect(out).toContain("next managed continuation");
    expect(out).toContain("Seat running now. Emitted at launch: not yet. Native effort: not observed.");
  });

  it("--clear posts clear and names what the seat falls back to", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const deps = makeDeps({
      status: 200,
      data: {
        ok: true, seat, runtime: "codex", requested: null, changed: true, running: "unknown", runningDetail: "probe failed", emitted: "not_yet", observed: "not_observed",
        saved: { choice: null, authored: null, effective: null, source: "runtime_default" },
        effect: "Cleared: the next managed continuation uses no effort flag (the runtime's own default). The running process is unchanged; nothing was restarted.",
      },
    }, calls);
    const { logs } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-effort", "dev.impl", "--clear", "--reason", "back"]);
    });
    expect(must(calls[0], "set-effort --clear call").body).toEqual({ clear: true, reason: "back" });
    expect(logs.join("\n")).toContain("no effort flag (runtime default)");
    expect(logs.join("\n")).toContain("running state unknown (probe failed)");
  });

  it("requires exactly one of --effort or --clear, before any request", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const deps = makeDeps({ status: 200, data: {} }, calls);
    for (const extra of [[], ["--effort", "high", "--clear"]]) {
      const { errors, exitCode } = await captureLogs(async () => {
        await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-effort", "dev.impl", "--reason", "x", ...extra]);
      });
      expect(exitCode).toBe(1);
      expect(errors.join("\n")).toContain("exactly one of --effort <level> or --clear");
    }
    expect(calls).toHaveLength(0);
  });
});

describe("rig seat set-claude-home", () => {
  const seat = { logicalId: "build.impl", rigName: "eztrack" };

  it("posts dir/reason to /api/seat/set-claude-home/<seat>, prints the stored home and each home finding", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const deps = makeDeps({
      status: 200,
      data: {
        ok: true, seat, from: null, to: "/Users/jim/.claude-cel", changed: true, running: "yes",
        findings: ["/Users/jim/.claude-cel/settings.json does not set skipDangerousModePermissionPrompt: …"],
        effect: "Saved: the seat's next launch, resume, restore or handover successor runs with CLAUDE_CONFIG_DIR=/Users/jim/.claude-cel.",
      },
    }, calls);
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-claude-home", "build-impl@eztrack", "--dir", "~/.claude-cel", "--reason", "cel account"]);
    });
    const call = must(calls[0], "set-claude-home call");
    expect(call.path).toBe("/api/seat/set-claude-home/build-impl%40eztrack");
    expect(call.body).toEqual({ dir: "~/.claude-cel", reason: "cel account" });
    expect(exitCode).toBeUndefined();
    const out = logs.join("\n");
    expect(out).toContain("Claude home for build.impl@eztrack: /Users/jim/.claude-cel.");
    expect(out).toContain("CLAUDE_CONFIG_DIR=/Users/jim/.claude-cel");
    expect(out).toContain("Home check: /Users/jim/.claude-cel/settings.json does not set skipDangerousModePermissionPrompt");
  });

  it("--clear posts clear and names the daemon's own home", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const deps = makeDeps({ status: 200, data: { ok: true, seat, from: "/h/cel", to: null, changed: true, running: "no", runningDetail: "no session recorded", findings: [], effect: "Cleared." } }, calls);
    const { logs } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-claude-home", "build.impl", "--clear", "--reason", "back"]);
    });
    expect(must(calls[0], "set-claude-home --clear call").body).toEqual({ clear: true, reason: "back" });
    expect(logs.join("\n")).toContain("Claude home for build.impl@eztrack: the daemon's own Claude home.");
  });

  it("requires exactly one of --dir or --clear, before any request", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const deps = makeDeps({ status: 200, data: {} }, calls);
    for (const extra of [[], ["--dir", "/x", "--clear"]]) {
      const { errors, exitCode } = await captureLogs(async () => {
        await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-claude-home", "build.impl", "--reason", "x", ...extra]);
      });
      expect(exitCode).toBe(1);
      expect(errors.join("\n")).toContain("exactly one of --dir <path> or --clear");
    }
    expect(calls).toHaveLength(0);
  });
});

describe("rig seat set-mcp", () => {
  const seat = { logicalId: "verify.ops", rigName: "eztrack" };

  it("posts server/state/reason/operator to /api/seat/set-mcp/<seat> and prints what is switched on", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const deps = makeDeps({ status: 200, data: {
      ok: true, seat, server: "lsp", from: "off", to: "on", changed: true, declaredIn: "/rel/rig.yaml", switchedOn: ["lsp"],
      effect: "Saved for this seat's next managed launch, resume, restore or restart; the running process is unchanged and nothing was restarted.",
    } }, calls);
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-mcp", "verify-ops@eztrack", "lsp", "on", "--reason", "mcpls pilot", "--operator", "jim@host"]);
    });
    expect(calls).toEqual([{ path: "/api/seat/set-mcp/verify-ops%40eztrack", body: { server: "lsp", state: "on", reason: "mcpls pilot", operator: "jim@host" } }]);
    expect(exitCode).toBeUndefined();
    expect(logs.join("\n")).toContain("MCP server lsp for verify.ops@eztrack: on (declared in /rel/rig.yaml).");
    expect(logs.join("\n")).toContain("Switched on for this seat: lsp.");
  });

  it("--spec sends the file as an absolute path, and only with on", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const deps = makeDeps({ status: 200, data: { ok: true, seat, server: "lsp", from: "off", to: "on", changed: true, declaredIn: "/x", switchedOn: ["lsp"], effect: "Saved." } }, calls);
    await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-mcp", "verify-ops@eztrack", "lsp", "on", "--reason", "x", "--operator", "o@h", "--spec", "rigs/rig.yaml"]);
    });
    expect(must(calls[0], "set-mcp call").body).toEqual({ server: "lsp", state: "on", reason: "x", operator: "o@h", specFile: `${process.cwd()}/rigs/rig.yaml` });
    const { errors, exitCode } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "set-mcp", "verify-ops@eztrack", "lsp", "off", "--reason", "x", "--spec", "rigs/rig.yaml"]);
    });
    expect(exitCode).toBe(1);
    expect(errors.join("\n")).toContain("--spec applies only to on.");
    expect(calls).toHaveLength(1);
  });

  it("prints the daemon's unsandboxed-server warning", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const warning = 'Codex MCP server "lsp" runs outside Codex\'s sandbox with your full user rights (this seat\'s launch posture is floor, not full_bypass); it can do what this seat\'s own commands cannot.';
    const { logs } = await captureLogs(async () => {
      await makeCommand(makeDeps({ status: 200, data: { ok: true, seat, server: "lsp", from: "off", to: "on", changed: true, declaredIn: "/r.yaml", switchedOn: ["lsp"], effect: "Saved.", warning } }, calls))
        .parseAsync(["node", "rig", "seat", "set-mcp", "verify-ops@eztrack", "lsp", "on", "--reason", "x", "--operator", "o@h"]);
    });
    expect(logs).toContain(`Warning: ${warning}`);
  });

  it("refuses a state other than on or off before any request", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const { errors, exitCode } = await captureLogs(async () => {
      await makeCommand(makeDeps({ status: 200, data: {} }, calls)).parseAsync(["node", "rig", "seat", "set-mcp", "verify-ops@eztrack", "lsp", "yes", "--reason", "x"]);
    });
    expect(exitCode).toBe(1);
    expect(errors.join("\n")).toContain("State must be on or off.");
    expect(calls).toHaveLength(0);
  });
});

describe("rig seat effort", () => {
  const seat = { logicalId: "dev.impl", rigName: "seat-rig" };

  it("reads /api/seat/effort/<seat> and prints the four values apart, with NOT VERIFIED where native can't be seen", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const deps = makeDeps({
      status: 200,
      data: {
        ok: true, seat, runtime: "codex",
        requested: { value: "high", at: "2026-10-13 05:50:00", reason: "long refactor", operator: null },
        saved: { choice: "high", authored: "medium", effective: "high", source: "seat_choice" },
        emitted: { state: "observed", value: "medium", pid: 200, startedAt: null, matchesSaved: false },
        observed: { state: "not_verified", detail: "The session has recorded no turn with an effort since this process started." },
        precedence: { decided: false, detail: "Precedence is the founder's open decision." },
        summary: "Saved: high (seat choice). Launch sent: medium.",
      },
    }, calls);
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "effort", "dev-impl@seat-rig"]);
    });
    expect(must(calls[0], "effort call").path).toBe("/api/seat/effort/dev-impl%40seat-rig");
    expect(exitCode).toBeUndefined();
    const out = logs.join("\n");
    expect(out).toContain('Requested: high at 2026-10-13 05:50:00 ("long refactor")');
    expect(out).toContain("Saved:     high (this seat's choice)");
    expect(out).toContain("Launch:    medium (process 200)");
    expect(out).toContain("Native:    NOT VERIFIED: The session has recorded no turn");
    expect(out).toContain("Note: Precedence is the founder's open decision.");
  });

  it("prints a refusal and exits non-zero", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const deps = makeDeps({ status: 409, data: { ok: false, code: "effort_unsupported_runtime", message: "Seat runs pi." } }, calls);
    const { exitCode } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "effort", "dev.pi"]);
    });
    expect(exitCode).toBe(1);
  });
});

describe("rig seat stop", () => {
  it("posts reason to /api/seat/stop/<seat> and prints the stopped summary", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const deps = makeDeps({
      status: 200,
      data: { ok: true, seat: { logicalId: "dev.impl", rigName: "seat-rig" }, sessionName: "dev-impl@seat-rig", sessionId: "S1" },
    }, calls);
    const { logs } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "stop", "dev-impl@seat-rig", "--reason", "wave boundary"]);
    });
    const call = must(calls[0], "stop call");
    expect(call.path).toBe("/api/seat/stop/dev-impl%40seat-rig");
    expect(call.body).toEqual({ reason: "wave boundary", operator: undefined });
    expect(logs.join("\n")).toContain("Stopped dev-impl@seat-rig");
    expect(logs.join("\n")).toContain("siblings untouched");
  });

  const stopReply = (data: Record<string, unknown>) => ({
    status: 200,
    data: { ok: true, seat: { logicalId: "dev.impl", rigName: "seat-rig" }, sessionName: "dev-impl-v2@seat-rig", sessionId: "S2", ...data },
  });
  const runStop = async (data: Record<string, unknown>) => {
    const { logs } = await captureLogs(async () => {
      await makeCommand(makeDeps(stopReply(data), [])).parseAsync(["node", "rig", "seat", "stop", "dev-impl@seat-rig", "--reason", "x"]);
    });
    return logs.join("\n");
  };

  it("OF-54 F2: when only older sessions were ended it says so, claims no binding was cleared, and points at rig seat clean", async () => {
    const text = await runStop({
      latestSessionStopped: false,
      olderSessionsEnded: [{ sessionId: "S1", sessionName: "dev-impl@seat-rig", killed: true, staleCleanup: false }],
    });
    expect(text).toContain("latest session dev-impl-v2@seat-rig was already gone from tmux, so nothing was stopped there");
    expect(text).not.toContain("Stopped dev-impl-v2@seat-rig");
    expect(text).toContain("Also ended older live session dev-impl@seat-rig (its tmux session was killed).");
    expect(text).toContain("The latest session's record and the seat's binding were left as they were. Run rig seat clean");
    expect(text).not.toContain("binding cleared");
    expect(text).not.toContain("Relaunch via the normal launch surface");
  });

  it("OF-54 F5: a stale older session is reported as cleanup with no stop recorded", async () => {
    const text = await runStop({
      latestSessionStopped: false,
      olderSessionsEnded: [{ sessionId: "S1", sessionName: "dev-impl@seat-rig", killed: false, staleCleanup: true }],
    });
    expect(text).toContain("Marked older session dev-impl@seat-rig exited as stale cleanup");
    expect(text).toContain("nothing was killed and no stop was recorded");
    expect(text).not.toContain("Also ended older live session");
  });

  it("an older session ended by the latest session's kill is named as such, and the latest line still says binding cleared", async () => {
    const text = await runStop({
      latestSessionStopped: true,
      olderSessionsEnded: [{ sessionId: "S1", sessionName: "dev-impl-v2@seat-rig", killed: false, staleCleanup: false }],
    });
    expect(text).toContain("Stopped dev-impl-v2@seat-rig");
    expect(text).toContain("Also ended older live session dev-impl-v2@seat-rig (it shares the stopped latest session's tmux session).");
    expect(text).toContain("Session marked exited, binding cleared");
  });

  it("--json passes the refusal through verbatim and exits 1", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const refusal = { ok: false, code: "session_not_live", message: "not alive", guidance: "rig seat clean" };
    const deps = makeDeps({ status: 409, data: refusal }, calls);
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "stop", "dev-impl@seat-rig", "--reason", "x", "--json"]);
    });
    expect(exitCode).toBe(1);
    expect(JSON.parse(logs.join(""))).toEqual(refusal);
  });
});

describe("rig seat clean", () => {
  it("posts reason to /api/seat/clean/<seat> and prints the actions summary", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const deps = makeDeps({
      status: 200,
      data: { ok: true, seat: { logicalId: "dev.impl", rigName: "seat-rig" }, actions: { sessionsExited: ["dev-impl@seat-rig"], bindingCleared: true } },
    }, calls);
    const { logs } = await captureLogs(async () => {
      await makeCommand(deps).parseAsync(["node", "rig", "seat", "clean", "dev-impl@seat-rig", "--reason", "clean exit observed"]);
    });
    expect(must(calls[0], "clean call").path).toBe("/api/seat/clean/dev-impl%40seat-rig");
    expect(logs.join("\n")).toContain("Sessions marked exited: dev-impl@seat-rig");
    expect(logs.join("\n")).toContain("binding cleared: yes");
    expect(logs.join("\n")).toContain("launchable again");
  });
});

describe("fresh launch preview", () => {
  it.each([true, false, null].flatMap(launchable => [false, true].map(json => ({ launchable, json }))))("renders a read-only plan and its exit status: %j", async ({ launchable, json }) => {
    const data = { ok: true, planOnly: true, complete: launchable !== null, launchable,
      sessionName: "dev@fixture", currentOccupant: launchable === null ? "unknown" : "present",
      startup: { projectionCount: 2, fileCount: 1, actionCount: 0 },
      stopRequired: launchable === null ? null : true, wouldStop: launchable === null ? null : launchable,
      blockers: launchable === false ? [{ code: "session_live", message: "Needs --stop" }] : [], warnings: [],
      siblings: [{ logicalId: "qa", effect: "unchanged" }] };
    const calls: { path: string; body: unknown }[] = [];
    const deps = makeDeps({ status: 200, data }, calls);
    const output = await captureLogs(() => makeCommand(deps).parseAsync([
      "node", "rig", "seat", "launch", "dev@fixture", "--fresh", "--plan", ...(json ? ["--json"] : []),
    ]).then(() => undefined));
    expect(calls).toEqual([{ path: "/api/seat/launch-plan/dev%40fixture", body: { fresh: true, reason: undefined, stop: false, operator: undefined } }]);
    expect(output.exitCode).toBeUndefined();
    if (json) expect(JSON.parse(output.logs.join("\n"))).toEqual(data);
    else {
      expect(output.logs.join("\n")).toContain("no changes made");
      expect(output.logs.join("\n")).toContain("launchable:");
      expect(output.logs.join("\n")).toContain("2 projections, 1 files, 0 actions");
      expect(output.logs.join("\n")).toContain("Sibling qa: unchanged");
      expect(output.logs.join("\n")).not.toContain("Fresh occupant ready");
    }
    expect(deps.lifecycleDeps.writeFile).not.toHaveBeenCalled();
    expect(deps.lifecycleDeps.spawn).not.toHaveBeenCalled();
  });

  it("fails closed on an older daemon without ever posting to the launch endpoint", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const deps = makeDeps({ status: 404, data: { error: "Not Found" } }, calls);
    const output = await captureLogs(() => makeCommand(deps).parseAsync([
      "node", "rig", "seat", "launch", "dev@fixture", "--fresh", "--plan", "--stop", "--reason", "optional preview reason", "--json",
    ]).then(() => undefined));
    expect(output.exitCode).toBe(1);
    expect(calls).toHaveLength(1);
    expect(must(calls[0], "the first call").path).toBe("/api/seat/launch-plan/dev%40fixture");
  });

  it("requires a reason for execution before contacting the daemon", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const output = await captureLogs(() => makeCommand(makeDeps({ status: 200, data: {} }, calls)).parseAsync([
      "node", "rig", "seat", "launch", "dev@fixture", "--fresh", "--json",
    ]).then(() => undefined));
    expect(output.exitCode).toBe(1);
    expect(JSON.parse(output.logs.join("\n"))).toMatchObject({ code: "missing_reason" });
    expect(calls).toEqual([]);
  });

  // OF-32: --startup-from chooses the spec as it is now (default) or the files saved at first launch.
  it.each([["--plan"], ["--reason", "keep persona"]] as const)("--startup-from stored reaches the daemon (%s)", async (...mode) => {
    const calls: { path: string; body: unknown }[] = [];
    await captureLogs(() => makeCommand(makeDeps({ status: 200, data: { ok: true } }, calls)).parseAsync([
      "node", "rig", "seat", "launch", "dev@fixture", "--fresh", "--startup-from", "stored", ...mode, "--json",
    ]).then(() => undefined));
    expect(calls).toHaveLength(1);
    expect(must(calls[0], "launch call").body).toMatchObject({ fresh: true, startupFrom: "stored" });
  });

  it("refuses an unknown --startup-from before contacting the daemon", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const output = await captureLogs(() => makeCommand(makeDeps({ status: 200, data: {} }, calls)).parseAsync([
      "node", "rig", "seat", "launch", "dev@fixture", "--fresh", "--startup-from", "latest", "--reason", "r", "--json",
    ]).then(() => undefined));
    expect(output.exitCode).toBe(1);
    expect(JSON.parse(output.logs.join("\n"))).toMatchObject({ code: "invalid_startup_from" });
    expect(calls).toEqual([]);
  });

  it.each([
    [{ kind: "spec", specSource: "/lib/team/rig.yaml", specPath: "/rel/b/rigs/team/rig.yaml" }, "re-read from /lib/team/rig.yaml (now /rel/b/rigs/team/rig.yaml)"],
    [{ kind: "stored", reason: "no_recorded_source" }, "this rig records no spec source"],
  ] as const)("names where the fresh occupant's startup files came from: %j", async (startupSource, text) => {
    const calls: { path: string; body: unknown }[] = [];
    const data = { ok: true, seat: { logicalId: "dev.impl", rigName: "team" }, sessionName: "dev-impl@team", generation: "g", model: null,
      startupPolicyHash: "h", supersededSessionIds: [], startupSource };
    const output = await captureLogs(() => makeCommand(makeDeps({ status: 200, data }, calls)).parseAsync([
      "node", "rig", "seat", "launch", "dev@fixture", "--fresh", "--reason", "r",
    ]).then(() => undefined));
    expect(output.logs.join("\n")).toContain(text);
  });
});

describe("OPR.0.7.0.5 rig seat restart --keep-conversation", () => {
  const report = (outcome?: string) => ({
    ok: true, planOnly: outcome === undefined, ...(outcome ? { outcome } : {}), message: "Done.",
    seat: { logicalId: "dev.codex", rigName: "r" }, sessionName: "dev-codex@r", pane: "%1", paneShape: "shell_backed",
    conversationId: "tok", conversationProof: "argv", activity: { state: "working", detail: "Mid-turn." },
    childProcesses: [{ pid: 9, name: "node" }], codexHome: "/h/.codex", billingRoute: { detail: "Unknown." },
    account: { credentialStore: { detail: "File-backed." }, authFile: { detail: "Stat only." }, startupGate: null },
    peers: [{ logicalId: "dev.peer", effect: "Not restarted; account unverified." }], warnings: [],
  });

  it("requires a reason before contacting the daemon, and refuses --plan with --verify", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const missing = await captureLogs(() => makeCommand(makeDeps({ status: 200, data: {} }, calls)).parseAsync([
      "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--json"]).then(() => undefined));
    expect(missing.exitCode).toBe(1);
    expect(JSON.parse(missing.logs.join("\n"))).toMatchObject({ code: "missing_reason" });
    const both = await captureLogs(() => makeCommand(makeDeps({ status: 200, data: {} }, calls)).parseAsync([
      "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--plan", "--verify"]).then(() => undefined));
    expect(both.exitCode).toBe(1);
    expect(calls).toEqual([]);
  });

  it("plan posts to restart-plan and prints activity, children and peers", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const output = await captureLogs(() => makeCommand(makeDeps({ status: 200, data: report() }, calls)).parseAsync([
      "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--plan"]).then(() => undefined));
    expect(calls).toEqual([{ path: "/api/seat/restart-plan/dev%40r", body: {} }]);
    expect(output.exitCode).toBeUndefined();
    const text = output.logs.join("\n");
    expect(text).toContain("Activity: working. Mid-turn.");
    expect(text).toContain("Child processes (stopped with Codex): node 9.");
    expect(text).toContain("Peer dev.peer: Not restarted; account unverified.");
  });

  it.each([
    ["restarted_account_unverified", false, undefined], ["incomplete", false, 1], ["not_started", true, 1], ["native_unknown", true, 1],
  ] as const)("restart %s (json=%s) exits %s", async (outcome, json, exitCode) => {
    const calls: { path: string; body: unknown }[] = [];
    const output = await captureLogs(() => makeCommand(makeDeps({ status: 200, data: report(outcome) }, calls)).parseAsync([
      "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--reason", "new account", "--operator", "op@r",
      ...(json ? ["--json"] : [])]).then(() => undefined));
    expect(calls).toEqual([{ path: "/api/seat/restart/dev%40r", body: { reason: "new account", operator: "op@r" } }]);
    expect(output.exitCode).toBe(exitCode);
    if (json) expect(JSON.parse(output.logs.join("\n"))).toMatchObject({ outcome });
    else expect(output.logs[0]).toContain(`${outcome}: dev.codex@r`);
  });

  it("prints a stale restart and the last recorded result", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const data = { ...report(), staleRestart: { startedAt: "2026-10-12T20:59:59.000Z", detail: "Started before this daemon did." },
      lastRestart: { outcome: "native_unknown", finishedAt: "2026-10-12T21:00:00.000Z" } };
    const output = await captureLogs(() => makeCommand(makeDeps({ status: 200, data }, calls)).parseAsync([
      "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--plan"]).then(() => undefined));
    expect(output.logs.join("\n")).toContain("Stale restart from 2026-10-12T20:59:59.000Z: Started before this daemon did.");
    expect(output.logs.join("\n")).toContain("Last restart: native_unknown at 2026-10-12T21:00:00.000Z.");
  });

  // kox5 F1 re-review: a failed socket restart names its cause, now and in the last recorded result.
  it("prints the cause of a failed restart and of the last recorded one", async () => {
    const detail = "the seat's Codex app-server did not start (its log: /h/run/app-server.log)";
    const data = { ...report("incomplete"), restartCause: { cause: "app_server_failed", detail },
      lastRestart: { outcome: "incomplete", finishedAt: "2026-12-03T06:00:00.000Z", cause: { cause: "cwd_failed", detail: "the seat's working directory /w could not be entered" } } };
    const output = await captureLogs(() => makeCommand(makeDeps({ status: 200, data }, [])).parseAsync([
      "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--reason", "x"]).then(() => undefined));
    const text = output.logs.join("\n");
    expect(text).toContain(`Restart cause: ${detail}.`);
    expect(text).toContain("Last restart: incomplete at 2026-12-03T06:00:00.000Z: the seat's working directory /w could not be entered.");
  });

  it("prints the pane and process state observed after a failed stop", async () => {
    const data = { ...report(), outcome: "incomplete", observedAfterStop: { pane: "gone", process: "exited", detail: "pane gone, original Codex exited" } };
    const output = await captureLogs(() => makeCommand(makeDeps({ status: 200, data }, [])).parseAsync([
      "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--reason", "x"]).then(() => undefined));
    expect(output.logs.join("\n")).toContain("Observed after the stop: pane gone, original Codex exited.");
  });

  it("a timed-out restart says the outcome is unknown and how --plan reports it", async () => {
    const { DaemonTimeoutError } = await import("../src/client.js");
    const deps = makeDeps({ status: 200, data: {} }, []);
    deps.clientFactory = () => asDaemonClient({ post: vi.fn(() => { return Promise.reject(new DaemonTimeoutError("slow")); }) });
    const output = await captureLogs(() => makeCommand(deps).parseAsync([
      "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--reason", "x", "--json"]).then(() => undefined));
    expect(output.exitCode).toBe(1);
    const restartJson = JSON.parse(output.logs.join("\n")) as { code: string; guidance: string };
    expect(restartJson.code).toBe("restart_outcome_unknown");
    expect(restartJson.guidance).toContain("refuses with restart_in_progress while it is still running, then shows its result as lastRestart");
  });

  it.each(["dev@r", "it's@r", "my dev@r"])("a timed-out restart of %j: the --plan command is set off and pastes as its own words (OF-288 review)", async (seat) => {
    const { DaemonTimeoutError } = await import("../src/client.js");
    const { setOffCommands, rigWords, closesCleanly } = await import("../../daemon/test/helpers/shell-argv.js");
    const deps = makeDeps({ status: 200, data: {} }, []);
    deps.clientFactory = () => asDaemonClient({ post: vi.fn(() => { return Promise.reject(new DaemonTimeoutError("slow")); }) });
    const output = await captureLogs(() => makeCommand(deps).parseAsync([
      "node", "rig", "seat", "restart", seat, "--keep-conversation", "--reason", "x", "--json"]).then(() => undefined));
    const { guidance } = JSON.parse(output.logs.join("\n")) as { guidance: string };
    expect(setOffCommands(guidance).map(rigWords)).toEqual([["seat", "restart", seat, "--keep-conversation", "--plan"]]);
    expect(closesCleanly(guidance, must(setOffCommands(guidance)[0], "set-off command"))).toBe(true);
  });

  it("verify posts the expected account and prints the outcome", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const data = { ok: true, outcome: "moved", message: "Moved.", toolTurn: { state: "observed", completed: 1, errors: 0 }, accountEvidence: { detail: "Matched." } };
    const output = await captureLogs(() => makeCommand(makeDeps({ status: 200, data }, calls)).parseAsync([
      "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--verify", "--expect-account", "me@example.com"]).then(() => undefined));
    expect(calls).toEqual([{ path: "/api/seat/restart-verify/dev%40r", body: { expectAccount: "me@example.com" } }]);
    expect(output.logs.join("\n")).toContain("moved: Moved.");
    expect(output.exitCode).toBeUndefined();
  });

  it("verify exits 1 unless the outcome is moved, with and without --json", async () => {
    const data = { ok: true, outcome: "restarted_account_unverified", message: "Account unverified.", toolTurn: { state: "observed", completed: 1, errors: 0 }, accountEvidence: { detail: "Not matched." } };
    for (const json of [[], ["--json"]]) {
      const output = await captureLogs(() => makeCommand(makeDeps({ status: 200, data }, [])).parseAsync([
        "node", "rig", "seat", "restart", "dev@r", "--keep-conversation", "--verify", "--expect-account", "me@example.com", ...json]).then(() => undefined));
      expect(output.exitCode).toBe(1);
    }
  });
});

// OF-283: `rig seat apply-spec` is a dry run unless --yes, and prints names and override keys, never a value.
describe("rig seat apply-spec", () => {
  const seat = { logicalId: "verify.ops", rigName: "eztrack" };
  const fields = [
    { field: "env_passthrough", retained: [], spec: ["OPENAI_API_KEY"], changed: true },
    { field: "model_overrides", retained: ["openai-codex/gpt-6-luna contextWindow=820000"], spec: ["openai-codex/gpt-6-luna contextWindow=820000"], changed: false },
    { field: "pi.link_operator_models", retained: [], spec: [], changed: false },
  ];
  const dry = { ok: true, seat, dryRun: true, written: false, changed: true, declaredIn: "/rel/rig.yaml", specSource: "recorded", fields, envAdded: ["OPENAI_API_KEY"], envRemoved: [], effect: "Dry run: nothing was written. Pass --yes to write these three fields." };

  it("sends yes:false by default (a dry run) to /api/seat/apply-spec/<seat> and prints retained -> spec per field", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const { logs, exitCode } = await captureLogs(async () => {
      await makeCommand(makeDeps({ status: 200, data: dry }, calls)).parseAsync(["node", "rig", "seat", "apply-spec", "verify-ops@eztrack"]);
    });
    expect(calls).toEqual([{ path: "/api/seat/apply-spec/verify-ops%40eztrack", body: { yes: false } }]);
    expect(exitCode).toBeUndefined();
    const out = logs.join("\n");
    expect(out).toContain("Dry run for verify.ops@eztrack");
    expect(out).toContain("env_passthrough: [] -> [OPENAI_API_KEY]");
    expect(out).toContain("model_overrides: no change ([openai-codex/gpt-6-luna contextWindow=820000])");
    expect(out).toContain("pi.link_operator_models: no change (false)");
  });

  it("--yes, --reason, --operator and --spec go in the body; --spec as an absolute path", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const wrote = { ...dry, dryRun: false, written: true, effect: "Saved. These take effect at this seat's next launch." };
    const { logs } = await captureLogs(async () => {
      await makeCommand(makeDeps({ status: 200, data: wrote }, calls))
        .parseAsync(["node", "rig", "seat", "apply-spec", "verify-ops@eztrack", "--yes", "--reason", "release c84c5ba3", "--operator", "jim@host", "--spec", "rigs/rig.yaml"]);
    });
    expect(must(calls[0], "apply-spec call").body).toEqual({ yes: true, reason: "release c84c5ba3", operator: "jim@host", specFile: `${process.cwd()}/rigs/rig.yaml` });
    expect(logs.join("\n")).toContain("Applied to verify.ops@eztrack");
    expect(logs.join("\n")).toContain("next launch");
  });

  it("--json prints the daemon's answer as is; a refusal exits 1 with its code", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const { logs } = await captureLogs(async () => {
      await makeCommand(makeDeps({ status: 200, data: dry }, calls)).parseAsync(["node", "rig", "seat", "apply-spec", "verify-ops@eztrack", "--json"]);
    });
    expect(JSON.parse(logs.join("\n"))).toEqual(dry);
    const { exitCode } = await captureLogs(async () => {
      await makeCommand(makeDeps({ status: 409, data: { ok: false, code: "apply_spec_source_untrusted", message: "not trusted" } }, calls)).parseAsync(["node", "rig", "seat", "apply-spec", "verify-ops@eztrack"]);
    });
    expect(exitCode).toBe(1);
  });

  it("a Claude Code seat's remote_control and ask_in_modal print as true/false, retained -> spec", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const claudeDry = { ...dry, seat: { logicalId: "exec.cos", rigName: "eztrack" }, envAdded: [], fields: [
      { field: "remote_control", retained: ["true"], spec: ["true"], changed: false },
      { field: "ask_in_modal", retained: [], spec: ["true"], changed: true },
    ] };
    const { logs } = await captureLogs(async () => {
      await makeCommand(makeDeps({ status: 200, data: claudeDry }, calls)).parseAsync(["node", "rig", "seat", "apply-spec", "exec-cos@eztrack"]);
    });
    const out = logs.join("\n");
    expect(out).toContain("remote_control: no change (true)");
    expect(out).toContain("ask_in_modal: false -> true");
  });

  it("prints the seat's agent_ref and profile retained -> spec, and names the member a surge seat copies", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const surgeDry = { ...dry, seat: { logicalId: "build.impl2", rigName: "eztrack" }, envAdded: [], fields: [], surgeOf: "build.impl", identity: [
      { field: "agent_ref", retained: "path:/u/.agents-release/e8aad5c9/agents/impl", spec: "local:../../agents/impl", changed: true },
      { field: "profile", retained: "default", spec: "default", changed: false },
    ] };
    const { logs } = await captureLogs(async () => {
      await makeCommand(makeDeps({ status: 200, data: surgeDry }, calls)).parseAsync(["node", "rig", "seat", "apply-spec", "build-impl2@eztrack"]);
    });
    const out = logs.join("\n");
    expect(out).toContain("Dry run for build.impl2@eztrack");
    expect(out).toContain("surge seat of build.impl");
    expect(out).toContain("  agent_ref: path:/u/.agents-release/e8aad5c9/agents/impl -> local:../../agents/impl");
    expect(out).toContain("  profile: no change (default)");
  });
});
