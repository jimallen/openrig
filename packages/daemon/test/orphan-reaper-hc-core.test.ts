// workspaces-1lk: a private hc core with more processes than the watchdog's selection cap (OF-274: a sweep over the cap signals none)
// outlived its watchdog after a stopped run. Measured: a delivery-review.real core peaks at 113-116 processes carrying its entry, and
// its watchdog logged "41 processes selected for TERM, more than the cap of 32; signalling none" and exited, the core still up. The
// watchdog now stops such a core through its own control channel, `hc server stop` for exactly that core (its runtime dir and
// session, in an empty environment), before the capped sweep; the cap itself is unchanged. These rows use a stand-in core (sleep
// processes carrying the core's exact entry) and a stand-in hc that ends the pids the fixture recorded, as a core's stop ends its own.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canSweepEnviron, hasProcFs, reapWhenOwnerDies, sameProcess, identityOf, WATCHDOG_SELECTION_CAP, type ProcessIdentity } from "./helpers/orphan-reaper.js";
import { waitBound, waitTimedOut } from "./helpers/wait-timeout.js";
import { PrivateCoreGuard } from "./helpers/private-core-guard.js";
import { findHc, startHcScratch } from "./helpers/hc-scratch.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const c of cleanups.splice(0).reverse()) c(); });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

interface Core { dir: string; runtimeDir: string; session: string; entry: string; pids: number[]; hc: string; hcLog: string; owner: ChildProcess }

/** A stand-in owner, then a stand-in core of `n` processes carrying the core's exact runtime-dir entry, and a stand-in hc. */
function standInCore(n: number): Core {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reaper-hc-core-"));
  const runtimeDir = path.join(dir, "r");
  fs.mkdirSync(runtimeDir);
  const session = `lk${process.pid}`;
  const entry = `XDG_RUNTIME_DIR=${runtimeDir}`;
  // The owner first: the watchdog signals only what started after its owner.
  const owner = spawn("sleep", ["300"], { stdio: "ignore" });
  const ids: ProcessIdentity[] = [];
  const pids: number[] = [];
  for (let i = 0; i < n; i++) {
    const p = spawn("sleep", ["300"], { stdio: "ignore", detached: true, env: { PATH: "/usr/bin:/bin", XDG_RUNTIME_DIR: runtimeDir, HC_SESSION: session } });
    p.unref();
    pids.push(p.pid!);
  }
  fs.writeFileSync(path.join(dir, "core.pids"), pids.join("\n") + "\n");
  const hcLog = path.join(dir, "hc.log");
  const hc = path.join(dir, "hc");
  // The stand-in hc logs its arguments and its whole environment; on `server stop` for this core's runtime dir and session it ends the
  // pids the fixture recorded (only those, and only while each still carries the core's entry), as a real core's stop ends its own.
  fs.writeFileSync(hc, `#!/bin/sh
{ echo "args: $*"; env | sort | sed 's/^/env: /'; } >> "${hcLog}"
[ "$1 $2" = "server stop" ] && [ "$XDG_RUNTIME_DIR" = "${runtimeDir}" ] && [ "$HC_SESSION" = "${session}" ] || { echo '{"stopped":false}'; exit 0; }
while read -r p; do
  [ -n "$p" ] && tr '\\0' '\\n' < "/proc/$p/environ" 2>/dev/null | grep -qxF "${entry}" && kill -KILL "$p" 2>/dev/null
done < "${path.join(dir, "core.pids")}"
echo '{"stopped":true}'
`, { mode: 0o755 });
  for (const p of pids) { const id = identityOf(p); if (id) ids.push(id); }
  cleanups.push(() => {
    for (const id of ids) if (sameProcess(id)) { try { process.kill(id.pid, "SIGKILL"); } catch { /* gone */ } }
    if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, runtimeDir, session, entry, pids, hc, hcLog, owner };
}

/** Waits until none of `pids` is alive; gives up through waitTimedOut, naming the ones still alive. */
async function untilGone(pids: number[], baseMs: number): Promise<number[]> {
  const bound = waitBound(baseMs);
  while (pids.some(alive)) {
    if (bound.expired()) throw waitTimedOut(`timed out waiting for the stand-in core to end (${pids.filter(alive).length} of ${pids.length} still alive)`, bound);
    await sleep(100);
  }
  return [];
}

describe.skipIf(!hasProcFs() || !canSweepEnviron())("the watchdog stops a private hc core through `hc server stop` (workspaces-1lk; Linux)", () => {
  it("a core with more processes than the cap is stopped when its owner dies (the capped sweep alone signals none)", async () => {
    const n = WATCHDOG_SELECTION_CAP + 8;
    const core = standInCore(n);
    expect(core.pids.filter(alive), "positive control: the stand-in core runs").toHaveLength(n);
    const errFile = path.join(core.dir, "watchdog.err");
    const fd = fs.openSync(errFile, "w");
    const reaper = reapWhenOwnerDies({ ownerPid: core.owner.pid!, environ: [core.entry], hcCores: [{ hc: core.hc, runtimeDir: core.runtimeDir, session: core.session }], stderrFd: fd, label: "hc-core-test" });
    fs.closeSync(fd);
    cleanups.push(() => reaper.disarm());
    core.owner.kill("SIGKILL");
    expect(await untilGone(core.pids, 15_000), "every process of the core is gone").toEqual([]);
    const log = fs.readFileSync(core.hcLog, "utf8");
    expect(log.match(/^args: /gm), "hc was called once").toHaveLength(1);
    expect(log).toContain("args: server stop\n");
    // Exactly this core's runtime dir and session, in an otherwise empty environment (PATH aside).
    expect(log.split("\n").filter((l) => l.startsWith("env: ") && !/^env: (PATH|PWD|SHLVL|_)=/.test(l)).sort())
      .toEqual([`env: HC_SESSION=${core.session}`, `env: ${core.entry}`].sort());
  }, 40_000);

  it("a watchdog disarmed before its owner dies never calls hc", async () => {
    const core = standInCore(2);
    const reaper = reapWhenOwnerDies({ ownerPid: core.owner.pid!, environ: [core.entry], hcCores: [{ hc: core.hc, runtimeDir: core.runtimeDir, session: core.session }], label: "hc-core-test" });
    reaper.disarm();
    core.owner.kill("SIGKILL");
    await sleep(2_500);
    expect(fs.existsSync(core.hcLog)).toBe(false);
    expect(core.pids.filter(alive)).toHaveLength(2);
  }, 20_000);

  it("an hc core target is checked when the watchdog is armed: an absolute executable, an absolute runtime dir, a plain session name", () => {
    const core = standInCore(0);
    const arm = (t: { hc: string; runtimeDir: string; session: string }) => () => reapWhenOwnerDies({ ownerPid: core.owner.pid!, hcCores: [t], label: "hc-core-test" }).disarm();
    expect(arm({ hc: "hc", runtimeDir: core.runtimeDir, session: core.session })).toThrow(/absolute/);
    expect(arm({ hc: path.join(core.dir, "missing-hc"), runtimeDir: core.runtimeDir, session: core.session })).toThrow(/executable/);
    expect(arm({ hc: core.hc, runtimeDir: "r", session: core.session })).toThrow(/absolute/);
    for (const session of ["", "a b", "a;b", "a\nb", "$(x)"]) expect(arm({ hc: core.hc, runtimeDir: core.runtimeDir, session }), JSON.stringify(session)).toThrow(/session/);
    expect(arm({ hc: core.hc, runtimeDir: core.runtimeDir, session: core.session })).not.toThrow();
  });
});

describe.skipIf(!hasProcFs() || !canSweepEnviron())("the private-core guard arms its watchdog with its core's hc target (workspaces-1lk)", () => {
  /** The armed watchdog's argument list, found by its unique label (the guard keeps the pid to itself). */
  const watchdogArgs = (label: string): string[][] => fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d)).flatMap((d) => {
    try {
      const a = fs.readFileSync(`/proc/${d}/cmdline`, "utf8").split("\0").filter(Boolean);
      return a.includes(`reaper:${label}`) ? [a] : [];
    } catch { return []; }
  });

  it("with HC_SESSION, the watchdog carries `hc <hc> <runtime dir> <session>` (hc found on the core's PATH); without, none", () => {
    const core = standInCore(0);
    const bin = path.join(core.dir, "bin");
    fs.mkdirSync(bin);
    fs.copyFileSync(core.hc, path.join(bin, "hc"));
    fs.chmodSync(path.join(bin, "hc"), 0o755);
    for (const withSession of [true, false]) {
      const label = `lk-guard-${withSession}-${process.pid}`;
      const env = { PATH: `${bin}:/usr/bin:/bin`, XDG_RUNTIME_DIR: core.runtimeDir, ...(withSession ? { HC_SESSION: core.session } : {}) };
      const guard = new PrivateCoreGuard(env, core.dir, label);
      guard.arm();
      const found = watchdogArgs(label);
      expect(found, "positive control: one watchdog with this label is armed").toHaveLength(1);
      const a = found[0]!;
      const i = a.indexOf("hc");
      if (withSession) expect(a.slice(i, i + 4)).toEqual(["hc", path.join(bin, "hc"), core.runtimeDir, core.session]);
      else expect(i, "no hc target without HC_SESSION").toBe(-1);
      expect(guard.releaseWhenStopped(1_000)).toBe(true);
      expect(watchdogArgs(label)).toEqual([]);
    }
  });
});

describe.skipIf(!hasProcFs() || !canSweepEnviron() || !findHc())("hc-scratch arms its watchdog with its core's hc target (workspaces-1lk)", () => {
  it("a scratch core's watchdog carries `hc <hcBin> <runtime dir> <session>`", () => {
    const scratch = startHcScratch();
    try {
      const runtime = scratch.env.XDG_RUNTIME_DIR!;
      // This scratch's watchdog: its label, and this scratch's own runtime dir among its arguments (other files run scratch cores too).
      const found = fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d)).flatMap((d) => {
        try {
          const a = fs.readFileSync(`/proc/${d}/cmdline`, "utf8").split("\0").filter(Boolean);
          return a.includes("reaper:hc-scratch") && a.includes(runtime) ? [a] : [];
        } catch { return []; }
      });
      expect(found, "positive control: this scratch's watchdog is armed").toHaveLength(1);
      const a = found[0]!;
      const i = a.indexOf("hc");
      expect(a.slice(i, i + 4)).toEqual(["hc", scratch.hcBin, runtime, scratch.env.HC_SESSION]);
    } finally {
      scratch.cleanup();
    }
  }, 60_000);
});

describe.skipIf(!hasProcFs())("the stand-in hc ends only what it recorded", () => {
  it("positive control for the fixture: the stand-in hc stops its core when called as the watchdog calls it", async () => {
    const core = standInCore(3);
    const r = spawnSync(core.hc, ["server", "stop"], { env: { PATH: "/usr/bin:/bin", XDG_RUNTIME_DIR: core.runtimeDir, HC_SESSION: core.session }, encoding: "utf8" });
    expect(r.stdout.trim()).toBe('{"stopped":true}');
    expect(await untilGone(core.pids, 5_000)).toEqual([]);
  });
});
