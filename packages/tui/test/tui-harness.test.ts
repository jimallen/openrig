// workspaces-caj: the harness that drives the real `rig tui` (test/helpers/tui-harness.ts), its guards, and one real TUI test through it.
// Every row runs the shipped CLI in a private hc core against a private daemon; nothing reaches the account's HOME, config, terminal
// server or desktop (incident workspaces-ve1). Linux rows read /proc.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { MAX_LOAD_SCALE } from "../../daemon/test/helpers/wait-timeout.js";
import { canRunTuiHarness, HARNESS_LABEL, processesCarrying, runInBackground, startTuiHarness, STOP_MS, TuiHarnessRefused, type TuiHarness } from "./helpers/tui-harness.js";

const TOPOLOGY = new URL("../../daemon/test/fixtures/scenarios/topo-stub-baton.yaml", import.meta.url).pathname;
const HAS_PROC = existsSync("/proc/self/environ");
/** The harness's start (daemon, fixture rig, core, TUI) and one bounded screen wait, at the load ceiling. */
const SCREEN_WAIT_MS = 30_000;
const START_MS = 60_000;
const ROW_MS = (START_MS + SCREEN_WAIT_MS) * MAX_LOAD_SCALE;

const inside = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};
const environOf = (pid: number): Record<string, string> => Object.fromEntries(
  readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter(Boolean).map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]));

describe.skipIf(!canRunTuiHarness() || !HAS_PROC)("the TUI harness, against a fixture rig (workspaces-caj)", () => {
  let h: TuiHarness;
  /** What the test's own working directory held before the harness started (row f). */
  let cwdBefore: string[] = [];
  beforeAll(async () => {
    cwdBefore = readdirSync(process.cwd()).sort();
    h = await startTuiHarness({ cols: 120, rows: 36, topology: TOPOLOGY });
    await h.waitForScreen(/EXPLORER/, SCREEN_WAIT_MS, "the TUI's first screen");
  }, ROW_MS);
  afterAll(async () => { await h?.stop(); }, ROW_MS);

  it("(a) the TUI runs with exactly the launcher's environment, every path in it private, and no display, session bus or other server", () => {
    const pid = h.pid();
    expect(pid, "positive control: hc reports the TUI's pid").toBeGreaterThan(0);
    const env = environOf(pid!);
    expect(env).toEqual(h.tuiEnv);
    for (const name of Object.keys(env)) expect(name).not.toMatch(/^(DISPLAY|WAYLAND_DISPLAY|DBUS_SESSION_BUS_ADDRESS|XAUTHORITY|TMUX|TMUX_PANE|SSH_AUTH_SOCK|HC_.*)$/);
    const roots = h.privateRoots;
    expect(roots, "positive control: the scaffold, the seats' core and the TUI's core").toHaveLength(3);
    const paths = Object.entries(env).filter(([name, value]) => /^(HOME|OPENRIG_HOME|XDG_[A-Z_]+|TMPDIR|TMUX_TMPDIR)$/.test(name) && isAbsolute(value));
    expect(paths.map(([name]) => name), "positive control: the path variables checked").toEqual(expect.arrayContaining(["HOME", "OPENRIG_HOME"]));
    for (const [name, value] of paths) expect(roots.some((r) => inside(r, value)), `${name}=${value}`).toBe(true);
    expect(env.OPENRIG_URL).toBe(h.daemon.baseUrl);
    expect(inside(h.core.root, readlinkSync(`/proc/${pid}/cwd`)), "its working directory").toBe(true);
    // The terminal server's own environment is private too: its HOME and XDG dirs are inside its root.
    for (const name of ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR"]) {
      expect(inside(h.core.root, h.core.env[name] ?? ""), `core ${name}`).toBe(true);
    }
  }, ROW_MS);

  it("(b) keys go only to its own terminal: another terminal, even one carrying its label, is refused", () => {
    const other = runInBackground(h.core, "other", ["sleep", "60"]);
    const labelled = runInBackground(h.core, "copy", ["sleep", "60"], { [HARNESS_LABEL]: h.id });
    try {
      expect(() => h.keysTo(other, ["a"])).toThrow(TuiHarnessRefused);
      expect(() => h.keysTo(labelled, ["a"])).toThrow(TuiHarnessRefused);
      expect(() => h.keysTo("t999", ["a"])).toThrow(TuiHarnessRefused);
      expect(() => h.keysTo(h.terminal, ["esc"]), "positive control: its own terminal takes keys").not.toThrow();
    } finally {
      h.core.run(["kill", other]);
      h.core.run(["kill", labelled]);
    }
  }, ROW_MS);

  it("(f) bringing the fixture rig up writes nothing where the test runs: its seats' files land in the scaffold", () => {
    expect(readdirSync(process.cwd()).sort()).toEqual(cwdBefore);
    expect(cwdBefore, "positive control: what OpenRig writes into a seat's folder was not there before").not.toContain("AGENTS.md");
    expect(existsSync(join(h.scaffoldRoot, "seats", "AGENTS.md")), "positive control: the seat's AGENTS.md is in the scaffold").toBe(true);
  });

  it("(e) a wait for a screen that never comes gives up through waitTimedOut, bounded, with the last screen as its evidence", async () => {
    const started = Date.now();
    const err = await h.waitForScreen(/a screen the TUI never draws/, 1_000, "a screen that never comes").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    const message = err instanceof Error ? err.message : "";
    expect(message).toMatch(/^tui harness: timed out waiting for a screen that never comes after \d+ ms \(bound 1000 ms x /);
    expect(message, "the last screen is in the evidence").toMatch(/last: [\s\S]*\S/);
    expect(Date.now() - started, "bounded by its load-scaled bound, not the test's timeout").toBeLessThan(1_000 * MAX_LOAD_SCALE + 5_000);
  });

  it("(d) the real TUI shows the fixture rig's seat and its state", async () => {
    await h.waitForScreen(/scn-baton/, SCREEN_WAIT_MS, "the fixture rig in the Explorer");
    for (const key of ["down", "down", "enter"]) h.keys(key);
    const screen = await h.waitForScreen(/^.*\bdev\b.*\bworker\b.*$/m, SCREEN_WAIT_MS, "the rig's seat table");
    const row = screen.split("\n").find((line) => /\bdev\b.*\bworker\b/.test(line)) ?? "";
    expect(row, "the seat's row names its state").toMatch(/\bworker\b.*\b(idle|ready|working|running|stopped|unknown)\b/);
    expect(screen).toMatch(/rig scn-baton/);
  }, ROW_MS);
});

describe.skipIf(!canRunTuiHarness() || !HAS_PROC)("the TUI harness tears down only what it started (workspaces-caj)", () => {
  it("(g) stop() names a process that still carries one of its roots, and does not return as if it were clean", async () => {
    const h = await startTuiHarness({ cols: 80, rows: 24 });
    // A stray of this test's own, carrying the TUI core's root in its environment, as a core restarted outside the harness would.
    const stray = spawn("sleep", ["60"], { stdio: "ignore", env: { PATH: "/usr/bin:/bin", XDG_RUNTIME_DIR: join(h.core.root, "r") } });
    try {
      expect(processesCarrying(h.core.root), "positive control: the stray carries the root").toContain(stray.pid);
      const err = await h.stop().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AggregateError);
      const causes = err instanceof AggregateError ? err.errors.map((e: unknown) => (e instanceof Error ? e.message : String(e))) : [];
      expect(causes.join("\n")).toMatch(new RegExp(`processes still carry its private roots .*pids .*\\b${stray.pid}\\b`));
    } finally {
      stray.kill("SIGKILL");
    }
  }, (START_MS + STOP_MS) * MAX_LOAD_SCALE);

  it("(c) after stop no process carries either of its private roots, both roots are gone, and stop is idempotent", async () => {
    const h = await startTuiHarness({ cols: 80, rows: 24 });
    const roots = [...h.privateRoots];
    await h.waitForScreen(/EXPLORER/, SCREEN_WAIT_MS, "the TUI's first screen");
    expect(roots.flatMap(processesCarrying).length, "positive control: its processes carry its roots while it runs").toBeGreaterThan(0);
    await h.stop();
    expect(roots.flatMap(processesCarrying)).toEqual([]);
    expect(roots.filter((r) => existsSync(r))).toEqual([]);
    await expect(h.stop()).resolves.toBeUndefined();
  }, ROW_MS);
});
