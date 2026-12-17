// workspaces-39r49 (coverage-gaps L717 / workspaces-etuei E5): direct `rig daemon start` (`daemonCommand`,
// packages/cli/src/commands/daemon.ts) passes `osResolvedPath` — never an identity resolver — to
// `coreRuntimeLocationRefusal`. Existing `etuei-daemon-start-refusal-real-link.test.ts` only exercises
// `daemonStartRefusal` (seat-daemon-guard.ts), leaving the direct `daemon start` caller unpinned.
// Needs Linux with a real `/run/user/<uid>` (conditional skip elsewhere, listed in test/never-skip-allowlist.json).
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startDaemon } from "../src/daemon-lifecycle.js";
import { daemonCommand } from "../src/commands/daemon.js";
import { SEAT_IDENTITY_ENV_NAMES } from "../src/seat-daemon-guard.js";
import { asLifecycleDeps } from "./helpers/mock-lifecycle-deps.js";

const preflightRun = vi.hoisted(() => vi.fn(() => Promise.resolve({ ready: true, checks: [] })));
vi.mock("../src/daemon-lifecycle.js", async (original) => {
  const actual = await original<typeof import("../src/daemon-lifecycle.js")>();
  return {
    ...actual,
    getDaemonStatus: vi.fn(() => Promise.resolve({ state: "stopped" })),
    startDaemon: vi.fn(() => Promise.reject(new Error("reached startDaemon"))),
  };
});
vi.mock("../src/system-preflight.js", () => ({
  SystemPreflight: class { run = preflightRun; },
  quietPreflightExec: () => Promise.resolve(""),
}));

const hostRuntime = `/run/user/${String(typeof process.getuid === "function" ? process.getuid() : -1)}`;
const hasHostRuntime = process.platform === "linux" && existsSync(hostRuntime);

describe.skipIf(!hasHostRuntime)("etuei E5: rig daemon start resolves runtime dir through OS (Linux /run/user/<uid>)", () => {
  let workDir: string;
  let errors: string[];

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), "etuei-daemon-cmd-"));
    const openrigHome = join(workDir, "openrig-home");
    mkdirSync(openrigHome, { recursive: true });
    for (const name of SEAT_IDENTITY_ENV_NAMES) vi.stubEnv(name, "");
    vi.stubEnv("OPENRIG_HC_NO_START_CORE", "");
    vi.stubEnv("HC_SOCKET", "");
    vi.stubEnv("XDG_STATE_HOME", "");
    vi.stubEnv("OPENRIG_HOME", openrigHome);
    vi.stubEnv("HOME", join(workDir, "home"));
    errors = [];
    vi.spyOn(console, "log").mockImplementation(() => { return; });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.join(" ")); });
    vi.mocked(startDaemon).mockClear();
    preflightRun.mockClear();
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.exitCode = undefined;
    rmSync(workDir, { recursive: true, force: true });
  });

  it("refuses XDG_RUNTIME_DIR pointing via a real symlink to /run/user/<uid> before preflight or startDaemon", async () => {
    const link = join(workDir, "runtime-link");
    symlinkSync(hostRuntime, link);
    vi.stubEnv("XDG_RUNTIME_DIR", link);

    await daemonCommand(asLifecycleDeps({})).parseAsync(["start"], { from: "user" });

    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toMatch(/refusing to start an hc core: it names the host's runtime dir/);
    expect(preflightRun).not.toHaveBeenCalled();
    expect(startDaemon).not.toHaveBeenCalled();
  });

  it("fails closed on a dangling XDG_RUNTIME_DIR symlink before preflight or startDaemon", async () => {
    const dangling = join(workDir, "dangling-runtime");
    symlinkSync(join(workDir, "absent-target"), dangling);
    vi.stubEnv("XDG_RUNTIME_DIR", dangling);

    await daemonCommand(asLifecycleDeps({})).parseAsync(["start"], { from: "user" });

    expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toMatch(/cannot be resolved by the operating system/);
    expect(preflightRun).not.toHaveBeenCalled();
    expect(startDaemon).not.toHaveBeenCalled();
  });

  it("control: a private XDG_RUNTIME_DIR with another HOME passes the core location check and reaches preflight and startDaemon", async () => {
    vi.stubEnv("XDG_RUNTIME_DIR", join(workDir, "private-run"));

    await daemonCommand(asLifecycleDeps({})).parseAsync(["start"], { from: "user" });

    expect(errors.join("\n")).not.toMatch(/refusing to start an hc core/);
    expect(preflightRun).toHaveBeenCalledTimes(1);
    expect(startDaemon).toHaveBeenCalledTimes(1);
  });
});
