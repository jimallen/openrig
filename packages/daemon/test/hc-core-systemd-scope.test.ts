// workspaces-cn79 (upstream #2749, re-authored for hc): when the daemon is a systemd user service, the seats' hc core it starts goes
// into a transient systemd user scope of its own, so stopping or restarting the daemon's unit no longer ends the core and every seat
// with it (measured on release-7 faac94b85: the core landed in the unit's cgroup and a unit restart ended all three probe seats).
// Everywhere else (macOS, no systemd-run, no user manager, a daemon started from a shell) the start is today's plain `hc server
// start`, and the reason no scope was tried is logged once. The fakes below stand for the real programs: `systemd-run` records its
// argv and runs what follows `--`, or refuses the way a given systemd does; `hc` records that it ran.
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { startCoreWithCli } from "../src/adapters/hc-core-watch.js";

const dir = mkdtempSync(join(tmpdir(), "hc-core-scope-"));
const hcLog = join(dir, "hc.txt");
const runLog = join(dir, "systemd-run.txt");
const fakeHc = join(dir, "hc");
writeFileSync(fakeHc, `#!/bin/sh\necho "hc $*" >> ${hcLog}\n`);
chmodSync(fakeHc, 0o755);
/** A fake systemd-run: records its argv, one invocation per line with its arguments joined by tabs (so an argument that holds a
 *  space stays one argument; workspaces-7d4q), refuses an option when told to (REFUSE), fails outright (FAIL), else runs after `--`. */
const fakeRun = join(dir, "systemd-run");
writeFileSync(fakeRun, `#!/bin/sh
(IFS="$(printf '\t')"; echo "$*") >> ${runLog}
case "$*" in
  *--expand-environment=no*) if [ "$REFUSE" = expand ]; then echo "systemd-run: unrecognized option '--expand-environment=no'" >&2; exit 1; fi ;;
esac
case "$*" in
  *OOMPolicy=continue*) if [ "$REFUSE" = oom ]; then echo "Unknown assignment: OOMPolicy=continue" >&2; exit 1; fi ;;
esac
if [ -n "$FAIL" ]; then echo "Failed to connect to bus: $FAIL" >&2; exit 1; fi
while [ "$1" != "--" ]; do shift; done; shift
exec "$@"
`);
chmodSync(fakeRun, 0o755);
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { rmSync(hcLog, { force: true }); rmSync(runLog, { force: true }); });

const PATH = process.env["PATH"] ?? "/usr/bin:/bin";
/** A daemon that is a systemd user service: the manager sets MANAGERPID, and XDG_RUNTIME_DIR is absolute. The runtime dir leads to
 *  no user manager on purpose: should the real systemd-run ever be reached from here (battery C9 did, through a mutant), it cannot
 *  start a scope on the host's manager. */
const SERVICE = { PATH, XDG_RUNTIME_DIR: "/nonexistent/hc-core-scope-test", HC_SOCKET: "/tmp/private/s.sock", MANAGERPID: "2864" };
const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : []);
async function start(env: NodeJS.ProcessEnv, opts: { platform?: NodeJS.Platform; systemdRun?: string | null } = {}) {
  const logged: string[] = [];
  const startCore = startCoreWithCli({ env, hcPath: fakeHc, platform: opts.platform ?? "linux", systemdRun: opts.systemdRun === undefined ? fakeRun : opts.systemdRun, log: (line) => logged.push(line) });
  await startCore();
  return { logged, startCore };
}

describe("a daemon that is a systemd user service starts the seats' core in a scope of its own (workspaces-cn79, upstream #2749)", () => {
  it("systemd-run --user --scope runs `hc server start`, literal argv, OOMPolicy=continue, a unit name of its own", async () => {
    const { logged } = await start(SERVICE);
    const [run] = lines(runLog);
    // The argv as systemd-run received it, argument by argument: the description is ONE argument.
    expect(run?.split("\t")).toEqual(["--user", "--scope", "--quiet", "--collect", "--unit", expect.stringMatching(/^openrig-hc-core-[0-9a-f]{8}$/),
      "--description", "OpenRig seat terminal core", "--expand-environment=no", "-p", "OOMPolicy=continue", "--", fakeHc, "server", "start"]);
    expect(lines(hcLog)).toEqual(["hc server start"]);
    expect(logged).toEqual([]);
  });

  it("a systemd before 254 refuses --expand-environment: retried without it, still in a scope", async () => {
    const { logged } = await start({ ...SERVICE, REFUSE: "expand" });
    const runs = lines(runLog);
    expect(runs).toHaveLength(2);
    expect(runs[1]).not.toContain("--expand-environment");
    expect(runs[1]).toContain("OOMPolicy=continue");
    expect(lines(hcLog)).toEqual(["hc server start"]);
    expect(logged).toEqual([]);
  });

  it("a systemd before 253 refuses OOMPolicy= for a scope: retried without it, and that is said", async () => {
    const { logged } = await start({ ...SERVICE, REFUSE: "oom" });
    const runs = lines(runLog);
    expect(runs).toHaveLength(2);
    expect(runs[1]).not.toContain("OOMPolicy");
    expect(lines(hcLog)).toEqual(["hc server start"]);
    expect(logged).toEqual([expect.stringMatching(/core in a systemd user scope without OOMPolicy=continue \(Unknown assignment: OOMPolicy=continue\)/)]);
  });

  it("any other systemd-run failure falls back to today's start, with systemd's reason", async () => {
    const { logged } = await start({ ...SERVICE, FAIL: "No such file or directory" });
    expect(lines(runLog)).toHaveLength(1);
    expect(lines(hcLog)).toEqual(["hc server start"]);
    expect(logged).toEqual([expect.stringMatching(/not in a systemd user scope \(Failed to connect to bus: No such file or directory\); starting it as before/)]);
  });
});

describe("everywhere else the start is today's, and why no scope was tried is said once (workspaces-cn79)", () => {
  it.each([
    ["macOS (no systemd at all)", SERVICE, "darwin", "not Linux"],
    ["no MANAGERPID: a daemon started from a shell, not a user service", { ...SERVICE, MANAGERPID: "" }, "linux", "the daemon is not a systemd user service: MANAGERPID is unset"],
    ["no absolute XDG_RUNTIME_DIR: no user manager to ask", { ...SERVICE, XDG_RUNTIME_DIR: "run/user/1000" }, "linux", "no systemd user manager: XDG_RUNTIME_DIR is not an absolute path"],
  ] as const)("%s", async (_label, env, platform, reason) => {
    const { logged } = await start(env, { platform });
    expect(lines(runLog), "systemd-run never ran").toEqual([]);
    expect(lines(hcLog)).toEqual(["hc server start"]);
    expect(logged).toEqual([`[hc] Seat terminal core not in a systemd user scope (${reason}); starting it as before.`]);
  });

  it("systemd-run absent: told by the caller (null), or found nowhere on PATH", async () => {
    const told = await start(SERVICE, { systemdRun: null });
    expect(told.logged).toEqual(["[hc] Seat terminal core not in a systemd user scope (systemd-run is not installed); starting it as before."]);
    rmSync(hcLog, { force: true });
    const emptyBin = mkdtempSync(join(dir, "bin-"));
    const lookedLog: string[] = [];
    const looked = startCoreWithCli({ env: { ...SERVICE, PATH: emptyBin }, hcPath: fakeHc, platform: "linux", log: (line) => lookedLog.push(line) });
    await looked();
    expect(lines(runLog), "systemd-run never ran").toEqual([]);
    expect(lines(hcLog)).toEqual(["hc server start"]);
    expect(lookedLog).toEqual(["[hc] Seat terminal core not in a systemd user scope (systemd-run is not installed); starting it as before."]);
  });

  it("the reason no scope is tried is said once per start function, not at every start", async () => {
    const { logged, startCore } = await start({ ...SERVICE, MANAGERPID: "" });
    await startCore();
    await startCore();
    expect(lines(hcLog)).toEqual(["hc server start", "hc server start", "hc server start"]);
    expect(logged).toHaveLength(1);
  });

  it("the core keeps the env it is given either way (the scope adds nothing to it; the start removes only the operator secrets and the starting hc terminal's identity)", async () => {
    const recorder = join(dir, "hc-env");
    const envOut = join(dir, "env.txt");
    writeFileSync(recorder, `#!/bin/sh\nenv > ${envOut}\n`);
    chmodSync(recorder, 0o755);
    for (const env of [SERVICE, { ...SERVICE, MANAGERPID: "" }]) {
      rmSync(envOut, { force: true });
      await startCoreWithCli({ env: { ...env, KEEP_ME: "kept", SLACK_BOT_TOKEN: "fake" }, hcPath: recorder, platform: "linux", systemdRun: fakeRun, log: () => { return; } })();
      const seen = readFileSync(envOut, "utf8");
      expect(seen).toContain("KEEP_ME=kept");
      expect(seen).toContain("HC_SOCKET=/tmp/private/s.sock");
      expect(seen).not.toContain("SLACK_BOT_TOKEN");
    }
  });

  it("the core never carries the hc terminal scope of whatever started the daemon (upstream #2737; HC_SESSION and HC_SOCKET stay)", async () => {
    const recorder = join(dir, "hc-env2");
    const envOut = join(dir, "env2.txt");
    writeFileSync(recorder, `#!/bin/sh\nenv > ${envOut}\n`);
    chmodSync(recorder, 0o755);
    for (const env of [SERVICE, { ...SERVICE, MANAGERPID: "" }]) {
      rmSync(envOut, { force: true });
      await startCoreWithCli({ env: { ...env, HC_SCOPE: "129-ab", HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: "/r/t1.sock", HC_SESSION: "s" },
        hcPath: recorder, platform: "linux", systemdRun: fakeRun, log: () => { return; } })();
      const names = readFileSync(envOut, "utf8").split("\n").map((line) => line.split("=")[0]);
      for (const name of ["HC_SCOPE", "HC_TERMINAL_ID", "HC_TERMINAL_SOCKET"]) expect(names, name).not.toContain(name);
      expect(names).toEqual(expect.arrayContaining(["HC_SESSION", "HC_SOCKET"]));
    }
  });
});
