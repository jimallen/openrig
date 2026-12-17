import { afterEach, expect, it, vi } from "vitest";
import { fixturePath } from "./helpers/fixture-path.js";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readlinkSync, readdirSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import { promisify } from "node:util";
import { SeatLaunchEnvironment, publicSeatEnvironment, seatGitHookOverride } from "../src/domain/seat-launch-environment.js";
import { nodeSeatLaunchEnvironmentFiles } from "../src/adapters/node-seat-launch-environment-files.js";
import { shellQuote } from "../src/adapters/shell-quote.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { codexDaemonSupportProbe } from "../src/domain/provider/codex/codex-daemon-support.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { createNodeCliProbe } from "../src/adapters/node-cli-probe.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";
import type { MonotonicClock } from "../src/domain/monotonic-clock.js";

const testMonotonicClock: MonotonicClock = { nowMs: () => Date.now() };

const exec = promisify(execFile), roots: string[] = [];
/** workspaces-f286: the git hook override a seat's launch line carries, spelled out here (not imported) so any change to it shows. */
const GIT_OFF = `GIT_CONFIG_COUNT=${shellQuote("1")} GIT_CONFIG_KEY_0=${shellQuote("core.hooksPath")} GIT_CONFIG_VALUE_0=${shellQuote("/dev/null")}`;
/** The warning's added sentence when a fallback line cannot carry the override. */
const gitNotOff = (label: string) => ` Git hooks are not switched off for this launch (pane shell ${label}).`;
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(cliOverride?: string, foregroundWait = { timeoutMs: 300, pollMs: 20 }) {
  const root = mkdtempSync(path.join(tmpdir(), "seat-env-regression-")); roots.push(root);
  const shared = path.join(root, "shared bin's"), user = path.join(root, "user"), runtime = path.join(root, "runtime"), cwd = path.join(root, "workspace");
  for (const dir of [shared, user, runtime, cwd]) mkdirSync(dir);
  const exe = (file: string, text: string) => { writeFileSync(file, text, { mode: 0o700 }); };
  const cli = path.join(root, "installed-cli"); exe(cli, "#!/bin/sh\nprintf installed-rig\\n\n");
  for (const name of ["rig", "node", "python", "git", "claude"]) {
    exe(path.join(shared, name), "#!/bin/sh\nprintf shared-tool\\n\n");
    exe(path.join(user, name), "#!/bin/sh\nprintf user-tool\\n\n");
  }
  const env = { PATH: `${shared}:/usr/bin:/bin`, OPENRIG_HOME: path.join(root, "instance"), OPENRIG_URL: "http://127.0.0.1:7433", HOME: root };
  const identity: Record<string, string> = { OPENRIG_NODE_ID: "node", OPENRIG_SESSION_NAME: "seat@rig", OPENRIG_RUNTIME: "claude-code", OPENRIG_OCCUPANT_GENERATION: "generation" };
  const tmux = { getSessionEnv: vi.fn((_s: string, key: string) => Promise.resolve(identity[key])), getPaneCommand: vi.fn((): Promise<string | null> => Promise.resolve("bash")), sendShellCommand: vi.fn<(session: string, command: string) => Promise<{ ok: true }>>(() => Promise.resolve({ ok: true as const })) };
  const warn = vi.spyOn(console, "warn").mockImplementation(() => { return; });
  // Fourth argument injects only a fake installed CLI path; production derives its paired CLI.
  // A short foreground wait keeps the unknown-foreground rows fast; production waits up to 3 s.
  const launch = new SeatLaunchEnvironment(stubOf<TmuxAdapter>(tmux), env, testMonotonicClock, root, nodeSeatLaunchEnvironmentFiles, cliOverride ?? cli, undefined, foregroundWait);
  const run = (command: string) => exec("/bin/bash", ["--noprofile", "--norc", "-c", command], { cwd, env: { ...env, PATH: `${user}:/usr/bin:/bin` }, timeout: 5000 });
  return { root, shared, user, runtime, cwd, cli, env, identity, tmux, warn, launch, run, exe };
}

it.each(["transport", "missing-node", "missing-session", "different-node"])("A: %s keeps the previous Claude command with one diagnostic", async kind => {
  const f = fixture();
  if (kind === "transport") f.tmux.getSessionEnv.mockRejectedValue(Error("unavailable"));
  if (kind === "missing-node") delete f.identity["OPENRIG_NODE_ID"];
  if (kind === "missing-session") delete f.identity["OPENRIG_SESSION_NAME"];
  const command = await f.launch.command("seat@rig", "claude --resume 'old'", { nodeId: mintNodeId(kind === "different-node" ? "other" : "node") });
  expect(command).toBe(`${GIT_OFF} claude --resume 'old'`); expect(f.warn).toHaveBeenCalledTimes(1);
});
it("A: Codex metadata failure preserves its previous literal launch PATH", async () => {
  const f = fixture(); f.tmux.getSessionEnv.mockRejectedValue(Error("unavailable"));
  expect(await f.launch.command("seat@rig", "codex --no-daemon", { codexCwd: f.cwd })).toBe(`env PATH=${shellQuote(f.env.PATH)} ${GIT_OFF} codex --no-daemon`);
  expect(f.warn).toHaveBeenCalledTimes(1);
});
it.each(["not-a-url", "http://user:synthetic-secret@localhost:1234", "http://localhost:1234?token=synthetic-secret", "http://localhost:1234#synthetic-secret"])("A: unsafe URL is omitted without dropping other public metadata: %s", value => {
  const f = fixture();
  expect(publicSeatEnvironment({ OPENRIG_HOME: f.env.OPENRIG_HOME, OPENRIG_URL: value })).toEqual({ OPENRIG_HOME: f.env.OPENRIG_HOME });
  expect(f.warn).toHaveBeenCalledTimes(1); expect(JSON.stringify(f.warn.mock.calls)).not.toContain(value);
});
it("A/B: rig need not be on the daemon PATH; the linked CLI belongs to this install", async () => {
  const f = fixture(); f.env.PATH = "/usr/bin:/bin";
  const command = await f.launch.command("seat@rig", "/bin/sh -c 'command -v rig'");
  const rig = (await f.run(command)).stdout.trim();
  expect(rig.startsWith(path.join(f.env.OPENRIG_HOME, "run", "seat-bin") + path.sep)).toBe(true);
  expect(readlinkSync(rig)).toBe(realpathSync(f.cli)); expect(readdirSync(path.dirname(rig))).toEqual(["rig"]);
});
it("A: a missing paired CLI does not introduce a launch refusal", async () => {
  const f = fixture();
  const launch = new SeatLaunchEnvironment(stubOf<TmuxAdapter>(f.tmux), f.env, testMonotonicClock, f.root, nodeSeatLaunchEnvironmentFiles, path.join(f.root, "missing-cli"));
  expect(await launch.command("seat@rig", "claude")).toBe(`${GIT_OFF} claude`); expect(f.warn).toHaveBeenCalledTimes(1);
});
it("B: the owned rig-only directory leaves node/python/git/claude order intact", async () => {
  const f = fixture();
  const cmd = "/bin/sh -c 'for tool in rig node python git claude; do command -v \"$tool\"; done'";
  const paths = (await f.run(await f.launch.command("seat@rig", cmd))).stdout.trim().split("\n");
  expect(readlinkSync(must(paths[0]))).toBe(realpathSync(f.cli)); expect(paths.slice(1)).toEqual(["node", "python", "git", "claude"].map(t => path.join(f.user, t)));
});
it.each(["claude", "codex"])("D: nushell retains the previous literal %s command (Codex's env form also switches git hooks off)", async runtime => {
  const f = fixture(); f.tmux.getPaneCommand.mockResolvedValue("nu");
  const command = await f.launch.command("seat@rig", `${runtime} --resume 'old'`, runtime === "codex" ? { codexCwd: f.cwd } : {});
  expect(command).toBe(runtime === "codex" ? `env PATH=${shellQuote(f.env.PATH)} ${GIT_OFF} codex --resume 'old'` : "claude --resume 'old'");
  expect(command).not.toContain('"$PATH"'); expect(f.warn).toHaveBeenCalledTimes(1);
});
it.each(["fresh", "resume", "fork"] as const)("C: %s uses the probe's separate Node interpreter while preserving user PATH", async kind => {
  // The "separate Node" must live in a directory that is NOT in the user PATH ("/usr/bin:/bin").
  // dirname(process.execPath) is /usr/bin on a distro-packaged Node (Linux), which would make
  // the precondition below false for environmental reasons; so give the pane a private
  // `node` that execs the real interpreter. process.execPath inside it is still the real binary.
  const f = fixture(), nodeBin = path.join(f.root, "separate-node-bin");
  mkdirSync(nodeBin); f.exe(path.join(nodeBin, "node"), `#!/bin/sh\nexec ${shellQuote(process.execPath)} "$@"\n`);
  expect(["/usr/bin", "/bin", f.shared, f.runtime]).not.toContain(nodeBin);
  f.exe(path.join(f.runtime, "codex"), `#!/usr/bin/env node\nif(process.argv.includes('--help'))console.log('Usage: codex [OPTIONS]\\n  --no-daemon');else console.log(JSON.stringify({started:true,node:process.execPath,path:process.env.PATH}));\n`);
  // There is no Node in the pane PATH. The capability query really executes this npm-style entry.
  f.env.PATH = [f.runtime, nodeBin, f.shared, "/usr/bin", "/bin"].join(":");
  const launch = new SeatLaunchEnvironment(stubOf<TmuxAdapter>(f.tmux), f.env, testMonotonicClock, f.root, nodeSeatLaunchEnvironmentFiles, f.cli);
  const adapter = new CodexRuntimeAdapter({ tmux: stubOf<TmuxAdapter>(f.tmux), seatLaunchEnvironment: launch, launchPath: f.env.PATH,
    detectDaemonSupport: codexDaemonSupportProbe(createNodeCliProbe(), f.env.PATH), resolveGitAddDirs: () => Promise.resolve([]), listProcesses: () => [], sleep: async () => { await Promise.resolve(); },
    fsOps: { readFile: () => "", writeFile: () => { return; }, exists: () => false, mkdirp: () => { return; }, homedir: f.root } });
  const adapterInternal = Object(adapter) as {
    dismissSkippableCodexUpdatePrompt: (...args: unknown[]) => Promise<void>;
    verifyResumeLaunch: (...args: unknown[]) => Promise<{ ok: true }>;
    captureFreshThreadId: (...args: unknown[]) => Promise<string>;
  };
  vi.spyOn(adapterInternal, "dismissSkippableCodexUpdatePrompt").mockResolvedValue(undefined);
  vi.spyOn(adapterInternal, "verifyResumeLaunch").mockResolvedValue({ ok: true });
  vi.spyOn(adapterInternal, "captureFreshThreadId").mockResolvedValue("new-thread");
  const binding: NodeBinding = { id: "b", nodeId: mintNodeId("node"), tmuxSession: mintSessionName("seat@rig"), tmuxWindow: null, tmuxPane: "%1", updatedAt: timeTextOf(""), cwd: f.cwd };
  const result = await adapter.launchHarness(binding, { name: mintSessionName("seat"), ...(kind === "resume" ? { resumeToken: "old" } : kind === "fork" ? { forkSource: { kind: "native_id", value: "parent" } } : {}) });
  expect(result.ok).toBe(true);
  const command = must(f.tmux.sendShellCommand.mock.calls.at(-1))[1];
  // The user's PATH carries a DECOY `node` ahead of any real one. On a host whose real Node lives in /usr/bin (distro
  // packages) the command would otherwise find it through `#!/usr/bin/env node` even if the launch did not pin the probe's
  // interpreter, and `observed.node === process.execPath` would hold either way. Here an unpinned launch runs the decoy.
  const decoyBin = path.join(f.root, "decoy-node-bin"); mkdirSync(decoyBin);
  f.exe(path.join(decoyBin, "node"), "#!/bin/sh\necho decoy-node-on-user-path\nexit 97\n");
  const userPath = `${decoyBin}:/usr/bin:/bin`;
  const { stdout } = await exec("/bin/bash", ["--noprofile", "--norc", "-c", command], { cwd: f.cwd, env: { ...f.env, PATH: userPath }, timeout: 5000 });
  const observed = JSON.parse(stdout) as { started: boolean; node: string; path: string }; expect(observed.started).toBe(true); expect(observed.node).toBe(process.execPath);
  // Seat PATH head: the rig link, worktree shim) then the user PATH, unchanged.
  expect(observed.path.split(":").slice(2).join(":")).toBe(userPath);
  expect(observed.path.split(":")[1]).toBe(path.join(f.env.OPENRIG_HOME, "rig-bin"));
});

it("B: the default resolver links this workspace's built CLI, not its PATH-first rig", async () => {
  const f = fixture();
  const launch = new SeatLaunchEnvironment(stubOf<TmuxAdapter>(f.tmux), f.env, testMonotonicClock, f.root, nodeSeatLaunchEnvironmentFiles);
  const rig = (await f.run(await launch.command("seat@rig", "/bin/sh -c 'command -v rig'"))).stdout.trim();
  expect(readlinkSync(rig)).toBe(realpathSync(path.resolve(import.meta.dirname, "../../cli/dist/bin-wrapper.js")));
  expect(f.warn).not.toHaveBeenCalled();
});
it("B: a reused link remains rig-only; unexpected contents are preserved and fall back", async () => {
  const f = fixture(), command = "/bin/sh -c 'command -v rig'";
  const rig = (await f.run(await f.launch.command("seat@rig", command))).stdout.trim();
  expect((await f.run(await f.launch.command("seat@rig", command))).stdout.trim()).toBe(rig);
  f.exe(path.join(path.dirname(rig), "node"), "#!/bin/sh\nexit 0\n");
  expect(await f.launch.command("seat@rig", "claude")).toBe(`${GIT_OFF} claude`);
  expect(readdirSync(path.dirname(rig)).sort()).toEqual(["node", "rig"]);
  expect(readlinkSync(rig)).toBe(realpathSync(f.cli)); expect(f.warn).toHaveBeenCalledTimes(1);
});


it.each(["nu", "nu.exe", "fish", "csh", "", "unknown"])("Pi preserves its existing command on an unsupported pane: %s", async shell => {
  const f = fixture(); f.tmux.getPaneCommand.mockResolvedValue(shell);
  const command = "node '/runner.js' --session '/history.jsonl'";
  expect(await f.launch.command("seat@rig", command, { runtime: "pi" })).toBe(command);
  expect(f.tmux.getSessionEnv).not.toHaveBeenCalled();
  expect(f.warn).toHaveBeenCalledTimes(1);
});

// "Seat PATH head": the git worktree shim is prepended AFTER the pane rc, beside the rig link, so a user PATH that puts its own git
// first (linuxbrew on Sparky, /opt/homebrew on macOS) cannot bury it. Measured before the fix: rig-bin at PATH entry 13 (Sparky) and 18 (stu).
it.each(["claude-code", "pi", "codex"] as const)("E: %s launched through the seat launch environment resolves git to the worktree shim ahead of the user's own git", async runtime => {
  const f = fixture();
  const { ensureGitWorktreeShim } = await import("../src/domain/git-worktree-shim.js");
  const { nodeShimFiles } = await import("../src/adapters/node-shim-files.js");
  const shimDir = await ensureGitWorktreeShim(f.env.OPENRIG_HOME, nodeShimFiles);
  const probe = "/bin/sh -c 'command -v git; command -v rig'";
  // Codex: the probed executable (here a POSIX script on the daemon PATH) runs the same probe as its child tool would.
  if (runtime === "codex") f.exe(path.join(f.shared, "codex"), `#!/bin/sh\nexec ${probe}\n`);
  const command = runtime === "codex"
    ? await f.launch.command("seat@rig", "codex --no-daemon", { codexCwd: f.cwd, runtime })
    : await f.launch.command("seat@rig", probe, { runtime });
  // f.run is the post-rc pane: the user's dir (holding its own git and rig) is first on PATH.
  const [git, rig] = (await f.run(command)).stdout.trim().split("\n");
  expect(git).toBe(path.join(shimDir, "git"));
  expect(readlinkSync(must(rig))).toBe(realpathSync(f.cli));
  expect(f.warn).not.toHaveBeenCalled();
});

it("E: pathHead is the rig link then the worktree shim under this instance's home", () => {
  const f = fixture();
  const [seatBin, shim, ...more] = f.launch.pathHead();
  expect(more).toEqual([]);
  expect(must(seatBin).startsWith(path.join(f.env.OPENRIG_HOME, "run", "seat-bin") + path.sep)).toBe(true);
  expect(shim).toBe(path.join(f.env.OPENRIG_HOME, "rig-bin"));
});

// The fallback names WHY, by a fixed code and no value from the environment, so a fallback in the field can be diagnosed.
it.each([
  ["transport", "identity_read_failed"],
  ["missing-node", "identity_missing"],
  ["different-node", "identity_mismatch"],
  ["nushell", "non_posix_pane"],
  ["missing-cli", "seat_bin_unavailable"],
] as const)("F: a %s fallback names its reason %s", async (kind, reason) => {
  const f = fixture(kind === "missing-cli" ? path.join(tmpdir(), "openrig-no-such-cli", "missing-cli") : undefined);
  if (kind === "transport") f.tmux.getSessionEnv.mockRejectedValue(Error("synthetic-transport-secret"));
  if (kind === "missing-node") delete f.identity["OPENRIG_NODE_ID"];
  if (kind === "nushell") f.tmux.getPaneCommand.mockResolvedValue("nu");
  // workspaces-f286: a POSIX pane (the fixture's bash) carries the git hook override on the fallback line; nushell cannot, and says so.
  const nu = kind === "nushell";
  expect(await f.launch.command("seat@rig", "claude", { nodeId: mintNodeId(kind === "different-node" ? "other" : "node") })).toBe(nu ? "claude" : `${GIT_OFF} claude`);
  expect(f.warn).toHaveBeenCalledTimes(1);
  expect(String(must(f.warn.mock.calls[0])[0])).toBe(`[seat launch] Environment correction unavailable for seat@rig (${reason}); using the previous launch command.${nu ? gitNotOff("nu") : ""}`);
  expect(JSON.stringify(f.warn.mock.calls)).not.toContain("synthetic-transport-secret");
});
it.each([
  ["fish", "pi_pane_shell: fish"],
  ["", "pi_pane_shell: none"],
  ["git", "pi_pane_shell: git"],
  ["weird name;rm", "pi_pane_shell: other"],
] as const)("F: a Pi fallback on pane foreground %j names the foreground it saw", async (shell, reason) => {
  const f = fixture(); f.tmux.getPaneCommand.mockResolvedValue(shell);
  expect(await f.launch.command("seat@rig", "node '/runner.js'", { runtime: "pi" })).toBe("node '/runner.js'");
  expect(String(must(f.warn.mock.calls[0])[0])).toBe(`[seat launch] Environment correction unavailable for seat@rig (${reason}); using the previous launch command.${gitNotOff(reason.slice("pi_pane_shell: ".length))}`);
});

// Jim, 2026-11-16, "Non-login shells": Codex runs a tool command in a LOGIN shell by default (allow_login_shell, default true), and a login
// profile reorders PATH (macOS path_helper + brew shellenv buried a launch-time head at entry 15-16 on stu and mbp). Every Codex seat launch says no.
it.each([
  ["a team seat", { kernelAuthority: false }],
  ["a kernel seat", { kernelAuthority: true }],
  ["a full-bypass seat", { kernelAuthority: false, launchPosture: "full_bypass", nonInterruptive: true }],
] as const)("G: %s's Codex launch args turn login shells off, exactly once", async (_kind, choice: Parameters<typeof import("../src/adapters/kernel-authority.js").operationalLaunchArgs>[1]) => {
  const { operationalLaunchArgs } = await import("../src/adapters/kernel-authority.js");
  const args = operationalLaunchArgs("codex", choice);
  const at = args.indexOf("allow_login_shell=false");
  expect(at).toBeGreaterThan(0); expect(args[at - 1]).toBe("-c");
  expect(args.filter(a => a.startsWith("allow_login_shell"))).toEqual(["allow_login_shell=false"]);
  expect(operationalLaunchArgs("claude-code", choice).join(" ")).not.toContain("allow_login_shell");
  expect(operationalLaunchArgs("pi", choice).join(" ")).not.toContain("allow_login_shell");
});

// Measured in a scratch daemon on Sparky (hc, the real login zsh): the Pi launch fell back with `pi_pane_shell: none`. A fresh hc terminal
// reports no foreground process for its first ~0.5 s (a private-core probe read null, then zsh, 3 runs of 3), and the launch read it inside
// that window. The fix waits for the foreground to be known; the gate itself is unchanged.
it("H: a Pi launch whose pane foreground is not known yet waits for it, then applies the same POSIX-shell gate", async () => {
  const f = fixture();
  f.tmux.getPaneCommand.mockResolvedValueOnce(null).mockResolvedValueOnce("").mockResolvedValue("zsh");
  const command = await f.launch.command("seat@rig", "/bin/sh -c 'command -v rig'", { runtime: "pi" });
  expect(f.warn).not.toHaveBeenCalled();
  expect(readlinkSync((await f.run(command)).stdout.trim())).toBe(realpathSync(f.cli));
  expect(f.tmux.getPaneCommand).toHaveBeenCalledTimes(3);
});
it("H: a foreground deadline reads the injected monotonic clock", async () => {
  const f = fixture();
  const clock = { nowMs: vi.fn(() => 10_000) };
  const launch = new SeatLaunchEnvironment(stubOf<TmuxAdapter>(f.tmux), f.env, clock, f.root, nodeSeatLaunchEnvironmentFiles, f.cli);
  await launch.command("seat@rig", "node '/runner.js'", { runtime: "pi" });
  expect(clock.nowMs).toHaveBeenCalledTimes(2);
});
it("H: a foreground that never becomes known still falls back, after a bounded wait, naming it", async () => {
  const f = fixture(); f.tmux.getPaneCommand.mockResolvedValue(null);
  const started = Date.now();
  expect(await f.launch.command("seat@rig", "node '/runner.js'", { runtime: "pi" })).toBe("node '/runner.js'");
  expect(Date.now() - started).toBeLessThan(2000);
  expect(String(must(f.warn.mock.calls[0])[0])).toContain("(pi_pane_shell: none)");
  expect(f.tmux.getPaneCommand.mock.calls.length).toBeGreaterThan(1);
});
it("H: a known non-POSIX foreground is refused at once, without waiting", async () => {
  const f = fixture(); f.tmux.getPaneCommand.mockResolvedValue("fish");
  expect(await f.launch.command("seat@rig", "node '/runner.js'", { runtime: "pi" })).toBe("node '/runner.js'");
  expect(f.tmux.getPaneCommand).toHaveBeenCalledTimes(1);
});

// Review of 33b8736b7 (verify-qa, FAIL 1): the deadline was checked only after a read settled, so a pane read that never answers (tmux
// execAsync has no timeout; an hc read waits up to ~20 s, a hello then the request at 10 s each) held the launch past the advertised bound. Each read is now bounded by what is left.
it("I: a pane read that never answers is abandoned at the deadline, the launch falls back naming no foreground, and no timer is left behind", async () => {
  vi.useFakeTimers();
  try {
    const f = fixture();
    f.tmux.getPaneCommand.mockReturnValue(new Promise<string | null>(() => { return; }));
    let settled: string | undefined;
    void f.launch.command("seat@rig", "node '/runner.js'", { runtime: "pi" }).then(c => { settled = c; });
    await vi.advanceTimersByTimeAsync(299);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2);
    expect(settled).toBe("node '/runner.js'");
    expect(String(must(f.warn.mock.calls[0])[0])).toContain("(pi_pane_shell: none)");
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});
it("I: a pane read that answers in time clears its deadline timer", async () => {
  vi.useFakeTimers();
  try {
    const f = fixture(); f.tmux.getPaneCommand.mockResolvedValue("zsh");
    let settled = false;
    void f.launch.command("seat@rig", "/bin/true", { runtime: "pi" }).then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(f.warn).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});
it("I: the last poll sleeps only the time left, so the wait ends at the deadline and not one poll interval later", async () => {
  vi.useFakeTimers();
  try {
    // Reads at 0, 100 and 200 ms; 50 ms are left after the third, so the last read is at 250 ms, not 300.
    const f = fixture(undefined, { timeoutMs: 250, pollMs: 100 }); f.tmux.getPaneCommand.mockResolvedValue("");
    let settled = false;
    void f.launch.command("seat@rig", "node '/runner.js'", { runtime: "pi" }).then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(251);
    expect(settled).toBe(true);
    expect(f.tmux.getPaneCommand).toHaveBeenCalledTimes(4);
  } finally { vi.useRealTimers(); }
});
it("I: a read that hangs after earlier polls is bounded by the time LEFT, not by a fresh full wait", async () => {
  vi.useFakeTimers();
  try {
    // First read answers "" at 0 ms; the second, at 20 ms, never answers. It must be abandoned at the 300 ms deadline, not at 320 ms.
    const f = fixture(); f.tmux.getPaneCommand.mockResolvedValueOnce("").mockReturnValue(new Promise<string | null>(() => { return; }));
    let settled = false;
    void f.launch.command("seat@rig", "node '/runner.js'", { runtime: "pi" }).then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(301);
    expect(settled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

// Review of 3eb791147 (verify-qa, FAIL 2): the launch wait was bounded but the read it abandoned was not. On a tmux host the read is a
// `tmux display-message` child with no timeout, so a hung tmux outlived the launch. The read itself now carries the time left and is killed.
it("J: a tmux pane read that never exits is killed by the time the launch has fallen back", async () => {
  const { TmuxAdapter } = await import("../src/adapters/tmux.js");
  const { execCommand, execArgvCommand } = await import("../src/adapters/tmux-exec.js");
  const f = fixture();
  const fakeBin = path.join(f.root, "hung-tmux-bin"); mkdirSync(fakeBin);
  const pidFile = path.join(f.root, "hung-tmux.pid");
  // A tmux that records its pid and never exits (exec keeps the pid). It ignores SIGTERM (an ignored signal stays ignored across exec),
  // so only a SIGKILL ends it: a hung tmux is not trusted to honour a gentler signal.
  f.exe(path.join(fakeBin, "tmux"), `#!/bin/sh\necho $$ >> ${shellQuote(pidFile)}\ntrap '' TERM\nexec sleep 600\n`);
  const savedPath = process.env["PATH"];
  process.env["PATH"] = fixturePath(fakeBin, ":", savedPath);
  let pids: number[] = [];
  try {
    const tmux = new TmuxAdapter(execCommand, undefined, execArgvCommand);
    const launch = new SeatLaunchEnvironment(tmux, f.env, testMonotonicClock, f.root, nodeSeatLaunchEnvironmentFiles, f.cli, undefined, { timeoutMs: 300, pollMs: 20 });
    expect(await launch.command("seat@rig", "node '/runner.js'", { runtime: "pi" })).toBe("node '/runner.js'");
    expect(String(must(f.warn.mock.calls[0])[0])).toContain("(pi_pane_shell: none)");
    // Every read the wait started (one per poll) recorded its pid; each must be gone once killed by its own timeout.
    pids = readFileSync(pidFile, "utf8").trim().split("\n").map(Number);
    expect(pids.length).toBeGreaterThan(0);
    const alive = (): number[] => pids.filter(p => { try { process.kill(p, 0); return true; } catch { return false; } });
    for (let i = 0; i < 50 && alive().length > 0; i++) await new Promise(r => setTimeout(r, 20));
    expect(alive(), "abandoned tmux reads still running after the launch returned").toEqual([]);
  } finally {
    process.env["PATH"] = savedPath;
    try { pids = readFileSync(pidFile, "utf8").trim().split("\n").map(Number); } catch { /* none started */ }
    for (const p of pids) { try { process.kill(p, "SIGKILL"); } catch { /* already gone */ } }
  }
});
it("J: only the bounded read carries a timeout to exec; a pane read without one runs exactly as before", async () => {
  const { TmuxAdapter } = await import("../src/adapters/tmux.js");
  const argvExec = vi.fn<(argv: string[], options?: { timeoutMs?: number }) => Promise<string>>(() => Promise.resolve("zsh\n"));
  const tmux = new TmuxAdapter(() => Promise.resolve(""), undefined, argvExec);
  expect(await tmux.getPaneCommand("%1")).toBe("zsh");
  expect(argvExec.mock.calls[0]).toHaveLength(1);
  expect(await tmux.getPaneCommand("%1", { timeoutMs: 250 })).toBe("zsh");
  expect(must(argvExec.mock.calls[1])[1]).toEqual({ timeoutMs: 250 });
});

// workspaces-f286: a git run from a script a seat starts (here by absolute path, so no PATH shim can see it) must run no git hook. The
// dobby-backend incident: a census script's `git checkout` ran the account template's post-checkout hook, which updated a Claude
// plugin marketplace. The hook here only writes a marker, in a throwaway repo made under the fixture's own HOME (no account config).
it("workspaces-f286: a script's git checkout under the seat launch environment runs no git hook (positive control: the same script outside it does)", async () => {
  const f = fixture();
  const git = "/usr/bin/git";
  const plain = hermeticGitEnv({ HOME: f.root, PATH: "/usr/bin:/bin" });
  const repo = path.join(f.root, "repo");
  await exec(git, ["init", "-q", repo], { env: plain });
  await exec(git, ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "--allow-empty", "-m", "init"], { env: plain });
  const marker = path.join(f.root, "hook-ran");
  writeFileSync(path.join(repo, ".git", "hooks", "post-checkout"), `#!/bin/sh\nprintf ran >> ${shellQuote(marker)}\n`, { mode: 0o700 });
  const script = path.join(f.root, "census.sh");
  writeFileSync(script, `#!/bin/sh\nset -e\n${git} -C ${shellQuote(repo)} checkout -q -b "$1"\n`, { mode: 0o700 });

  // Control: outside the seat environment the hook is live.
  await exec("/bin/sh", [script, "control"], { env: plain });
  expect(readFileSync(marker, "utf8")).toBe("ran");

  await f.run(await f.launch.command("seat@rig", `/bin/sh ${shellQuote(script)} seat`));
  expect(readFileSync(marker, "utf8"), "the seat's script ran the hook").toBe("ran");
});

/** workspaces-f286 pins: a throwaway repo whose post-checkout hook appends to a marker, made under the fixture's own HOME. */
async function hookRepo(f: ReturnType<typeof fixture>) {
  const git = "/usr/bin/git", plain = hermeticGitEnv({ HOME: f.root, PATH: "/usr/bin:/bin" }), repo = path.join(f.root, "repo"), marker = path.join(f.root, "hook-ran");
  await exec(git, ["init", "-q", repo], { env: plain });
  await exec(git, ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "--allow-empty", "-m", "init"], { env: plain });
  writeFileSync(path.join(repo, ".git", "hooks", "post-checkout"), `#!/bin/sh\nprintf ran >> ${shellQuote(marker)}\n`, { mode: 0o700 });
  const script = path.join(f.root, "census.sh");
  writeFileSync(script, `#!/bin/sh\nset -e\n${git} -C ${shellQuote(repo)} checkout -q -b "$1"\n${git} -C ${shellQuote(repo)} config --get user.seat || true\n`, { mode: 0o700 });
  const hookRuns = () => { try { return readFileSync(marker, "utf8").length / 3; } catch { return 0; } };
  return { script, hookRuns };
}

it.each(["claude-code", "pi", "codex-free"] as const)("workspaces-f286: the %s launch form carries the override (leading assignments or /usr/bin/env)", async runtime => {
  const f = fixture();
  const { script, hookRuns } = await hookRepo(f);
  const command = await f.launch.command("seat@rig", `/bin/sh ${shellQuote(script)} b-${runtime}`, runtime === "codex-free" ? {} : { runtime });
  expect(command, "the corrected path was taken").toContain('"$PATH"');
  expect(command).toContain(runtime === "claude-code" ? GIT_OFF : shellQuote("GIT_CONFIG_COUNT=1"));
  await f.run(command);
  expect(hookRuns()).toBe(0);
});

it("workspaces-f286: a fallback in a POSIX pane (identity unreadable) still runs no hook", async () => {
  const f = fixture(); f.tmux.getSessionEnv.mockRejectedValue(Error("unavailable"));
  const { script, hookRuns } = await hookRepo(f);
  const command = await f.launch.command("seat@rig", `/bin/sh ${shellQuote(script)} fallback`);
  expect(command).toBe(`${GIT_OFF} /bin/sh ${shellQuote(script)} fallback`);
  await f.run(command);
  expect(hookRuns()).toBe(0);
});

it("workspaces-f286: git config entries the seat environment already carries are kept; the override is appended after them", async () => {
  const f = fixture();
  Object.assign(f.env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.seat", GIT_CONFIG_VALUE_0: "kept" });
  const launch = new SeatLaunchEnvironment(stubOf<TmuxAdapter>(f.tmux), f.env, testMonotonicClock, f.root, nodeSeatLaunchEnvironmentFiles, f.cli);
  const { script, hookRuns } = await hookRepo(f);
  const command = await launch.command("seat@rig", `/bin/sh ${shellQuote(script)} appended`, { runtime: "claude-code" });
  expect(command).toContain(`GIT_CONFIG_COUNT=${shellQuote("2")} GIT_CONFIG_KEY_1=${shellQuote("core.hooksPath")} GIT_CONFIG_VALUE_1=${shellQuote("/dev/null")}`);
  const out = await f.run(command);
  expect(out.stdout.trim()).toBe("kept");
  expect(hookRuns()).toBe(0);
});

it("workspaces-f286: seatGitHookOverride appends after a numeric count and starts at 0 otherwise", () => {
  expect(seatGitHookOverride({})).toEqual({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null" });
  expect(seatGitHookOverride({ GIT_CONFIG_COUNT: "3" })).toEqual({ GIT_CONFIG_COUNT: "4", GIT_CONFIG_KEY_3: "core.hooksPath", GIT_CONFIG_VALUE_3: "/dev/null" });
  expect(seatGitHookOverride({ GIT_CONFIG_COUNT: "x" })).toEqual({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null" });
});

it("workspaces-39r49 L407: seatGitHookOverride starts at 0 for a partly numeric GIT_CONFIG_COUNT ('1x')", () => {
  expect(seatGitHookOverride({ GIT_CONFIG_COUNT: "1x" })).toEqual({
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: "/dev/null",
  });
});

it("workspaces-39r49 L408: a throwing pane read leaves shell null and keeps the fallback line free of POSIX assignments", async () => {
  const f = fixture();
  f.tmux.getPaneCommand.mockRejectedValue(Error("pane read failed"));
  expect(await f.launch.command("seat@rig", "claude")).toBe("claude");
  expect(f.warn).toHaveBeenCalledTimes(1);
  expect(String(must(f.warn.mock.calls[0])[0])).toBe(
    `[seat launch] Environment correction unavailable for seat@rig (pane_read_failed); using the previous launch command.${gitNotOff("none")}`,
  );
});

it("workspaces-39r49 L409: Codex fallback on a non-POSIX pane carries the git hook override via env with no hooks-not-off note", async () => {
  const f = fixture();
  f.tmux.getPaneCommand.mockResolvedValue("nu");
  const fallback = await f.launch.command("seat@rig", "codex --no-daemon", { codexCwd: f.root });
  expect(fallback).toBe(`env PATH=${shellQuote(f.env.PATH)} ${GIT_OFF} codex --no-daemon`);
  expect(f.warn).toHaveBeenCalledTimes(1);
  expect(String(must(f.warn.mock.calls[0])[0])).toBe(
    "[seat launch] Environment correction unavailable for seat@rig (non_posix_pane); using the previous launch command.",
  );
});
