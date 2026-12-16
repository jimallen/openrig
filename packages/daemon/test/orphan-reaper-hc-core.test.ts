// workspaces-1lk: a private hc core with more processes than the watchdog's selection cap (OF-274: a sweep over the cap signals none)
// outlived its watchdog after a stopped run. Measured: a delivery-review.real core peaks at 113-116 processes carrying its entry, and
// its watchdog logged "41 processes selected for TERM, more than the cap of 32; signalling none" and exited, the core still up. The
// watchdog now stops such a core through its own control channel, `hc server stop` for exactly that core (its runtime dir and
// session, in an empty environment), before the capped sweep; the cap itself is unchanged. These rows use a stand-in core (sleep
// processes carrying the core's exact entry) and a stand-in hc that ends the pids the fixture recorded, as a core's stop ends its own.
// verify-sec2 (FAIL at dfdd8f41e): a target is armed only when it is provably the test's own private core (assertPrivateHcTarget):
// the given hc binary, a session that is set and not the live install's, a runtime dir that resolves inside a temp root this process
// made. Every row here uses stand-in hc binaries and private roots only; no row can reach the live hc server or the default session.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canSweepEnviron, hasProcFs, reapWhenOwnerDies, sameProcess, identityOf, WATCHDOG_SELECTION_CAP, type ProcessIdentity } from "./helpers/orphan-reaper.js";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "./helpers/wait-timeout.js";
import { PrivateCoreGuard } from "./helpers/private-core-guard.js";
import { findHc, startHcScratch } from "./helpers/hc-scratch.js";
import { assertPrivateHcTarget, liveHcInstall, mkPrivateHcRoot, type LiveHcInstall } from "./helpers/private-hc-target.js";
import { PrivateCore } from "./hc-private-core.js";
import { hcSessionOfSocketFileName, hcSocketFileName, resolveHcSocket } from "../src/adapters/hc-client.js";
import { must } from "./helpers/must.js";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const c of cleanups.splice(0).reverse()) c(); });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

interface Core { dir: string; runtimeDir: string; session: string; entry: string; pids: number[]; hc: string; hcLog: string; owner: ChildProcess }

/** A stand-in owner, then a stand-in core of `n` processes carrying the core's exact runtime-dir entry, and a stand-in hc. */
function standInCore(n: number): Core {
  const dir = fs.realpathSync(mkPrivateHcRoot(os.tmpdir(), "reaper-hc-core-"));
  const runtimeDir = path.join(dir, "r");
  fs.mkdirSync(runtimeDir);
  const session = `lk${String(process.pid)}`;
  const entry = `XDG_RUNTIME_DIR=${runtimeDir}`;
  // The owner first: the watchdog signals only what started after its owner.
  const owner = spawn("sleep", ["300"], { stdio: "ignore" });
  const ids: ProcessIdentity[] = [];
  const pids: number[] = [];
  for (let i = 0; i < n; i++) {
    const p = spawn("sleep", ["300"], { stdio: "ignore", detached: true, env: { PATH: "/usr/bin:/bin", XDG_RUNTIME_DIR: runtimeDir, HC_SESSION: session } });
    p.unref();
    pids.push(must(p.pid));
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
    if (bound.expired()) throw waitTimedOut(`timed out waiting for the stand-in core to end (${String(pids.filter(alive).length)} of ${String(pids.length)} still alive)`, bound);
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
    const reaper = reapWhenOwnerDies({ ownerPid: must(core.owner.pid), environ: [core.entry], hcCores: [{ hc: core.hc, runtimeDir: core.runtimeDir, session: core.session }], stderrFd: fd, label: "hc-core-test" });
    fs.closeSync(fd);
    cleanups.push(() => { reaper.disarm(); });
    core.owner.kill("SIGKILL");
    expect(await untilGone(core.pids, 15_000), "every process of the core is gone").toEqual([]);
    const log = fs.readFileSync(core.hcLog, "utf8");
    expect(log.match(/^args: /gm), "hc was called once").toHaveLength(1);
    expect(log).toContain("args: server stop\n");
    // Exactly this core's runtime dir and session, in an otherwise empty environment (PATH aside).
    expect(log.split("\n").filter((l) => l.startsWith("env: ") && !/^env: (PATH|PWD|SHLVL|_)=/.test(l)).sort())
      .toEqual([`env: HC_SESSION=${core.session}`, `env: ${core.entry}`].sort());
  }, 20_000 * MAX_LOAD_SCALE); // workspaces-c2q: past its 15 s wait bound at the load ceiling (x MAX_LOAD_SCALE), with room for the setup

  it("a watchdog disarmed before its owner dies never calls hc", async () => {
    const core = standInCore(2);
    const reaper = reapWhenOwnerDies({ ownerPid: must(core.owner.pid), environ: [core.entry], hcCores: [{ hc: core.hc, runtimeDir: core.runtimeDir, session: core.session }], label: "hc-core-test" });
    reaper.disarm();
    core.owner.kill("SIGKILL");
    await sleep(2_500);
    expect(fs.existsSync(core.hcLog)).toBe(false);
    expect(core.pids.filter(alive)).toHaveLength(2);
  }, 20_000);

  it("the watchdog arms only through assertPrivateHcTarget: a refused target arms nothing", () => {
    const core = standInCore(0);
    const arm = (t: { hc: string; runtimeDir: string; session: string }) => () => { reapWhenOwnerDies({ ownerPid: must(core.owner.pid), hcCores: [t], label: "hc-core-test" }).disarm(); };
    expect(arm({ hc: "hc", runtimeDir: core.runtimeDir, session: core.session })).toThrow(/absolute path the fixture was given/);
    expect(arm({ hc: core.hc, runtimeDir: core.runtimeDir, session: "" })).toThrow(/HC_SESSION is unset or empty/);
    expect(arm({ hc: core.hc, runtimeDir: core.runtimeDir, session: "default" })).toThrow(/live hc install uses/);
    expect(arm({ hc: core.hc, runtimeDir: os.tmpdir(), session: core.session })).toThrow(/not inside a temp root this process made/);
    expect(arm({ hc: core.hc, runtimeDir: core.runtimeDir, session: core.session }), "positive control").not.toThrow();
  });

  it("a runtime dir that resolves elsewhere after arming, or whose herdr-core became a symlink, gets no hc call when the owner dies", async () => {
    for (const swap of ["runtime dir", "herdr-core"] as const) {
      const core = standInCore(2);
      const elsewhere = fs.realpathSync(mkPrivateHcRoot(os.tmpdir(), "reaper-hc-else-"));
      cleanups.push(() => { fs.rmSync(elsewhere, { recursive: true, force: true }); });
      const reaper = reapWhenOwnerDies({ ownerPid: must(core.owner.pid), hcCores: [{ hc: core.hc, runtimeDir: core.runtimeDir, session: core.session }], label: "hc-core-test" });
      cleanups.push(() => { reaper.disarm(); });
      if (swap === "runtime dir") { fs.rmdirSync(core.runtimeDir); fs.symlinkSync(elsewhere, core.runtimeDir); }
      else fs.symlinkSync(elsewhere, path.join(core.runtimeDir, "herdr-core"));
      core.owner.kill("SIGKILL");
      // The watchdog's TERM sweep starts within a second of the owner's death and its hc call comes first; 4 s is past both sweeps.
      await sleep(4_000);
      expect(fs.existsSync(core.hcLog), `${swap}: hc was not called`).toBe(false);
    }
  }, 30_000);
});

describe("assertPrivateHcTarget: only a test's own private core (workspaces-1lk, verify-sec2)", () => {
  /** A private root of this process, a stand-in hc in it, and a fake live install (inside the root, so no row reads the real one). */
  function setup() {
    const root = fs.realpathSync(mkPrivateHcRoot(os.tmpdir(), "reaper-hc-target-"));
    cleanups.push(() => { fs.rmSync(root, { recursive: true, force: true }); });
    const hc = path.join(root, "hc");
    fs.writeFileSync(hc, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const runtimeDir = path.join(root, "r");
    fs.mkdirSync(runtimeDir);
    const liveDir = path.join(root, "live");
    fs.mkdirSync(liveDir);
    const live: LiveHcInstall = { runtimeDirs: [liveDir], sessions: new Set(["default", "c9m"]) };
    return { root, hc, runtimeDir, liveDir, live, session: `lk${String(process.pid)}` };
  }

  it("positive control: the fixture's own hc, a private session and a runtime dir inside its own root pass, resolved", () => {
    const t = setup();
    expect(assertPrivateHcTarget({ hc: t.hc, runtimeDir: t.runtimeDir, session: t.session }, t.live)).toBe(t.runtimeDir);
  });

  it("the hc binary must be the one given: absolute, an executable file", () => {
    const t = setup();
    const check = (hc: string) => () => assertPrivateHcTarget({ hc, runtimeDir: t.runtimeDir, session: t.session }, t.live);
    expect(check("")).toThrow(/absolute path the fixture was given/);
    expect(check("hc")).toThrow(/absolute path the fixture was given/);
    expect(check(path.join(t.root, "missing-hc"))).toThrow(/not an executable file/);
    expect(check(t.root)).toThrow(/not an executable file/);
  });

  it("the session must be set, plain, not default and not one the live install uses", () => {
    const t = setup();
    const check = (session: string) => () => assertPrivateHcTarget({ hc: t.hc, runtimeDir: t.runtimeDir, session }, t.live);
    expect(check("")).toThrow(/HC_SESSION is unset or empty/);
    expect(check("default")).toThrow(/live hc install uses/);
    expect(check("c9m")).toThrow(/live hc install uses/);
    for (const session of ["a b", "a;b", "a\nb", "$(x)", "../x"]) expect(check(session), JSON.stringify(session)).toThrow(/not a plain name|live hc install/);
  });

  it("the live install's sessions are read from its runtime dir's sockets and its state dirs (fake dirs)", () => {
    const t = setup();
    const runtime = path.join(t.liveDir, "run");
    const state = path.join(t.liveDir, "state");
    fs.mkdirSync(path.join(runtime, "herdr-core"), { recursive: true });
    fs.mkdirSync(path.join(state, "herdr-core", "o39p"), { recursive: true });
    for (const n of ["seatx.sock", "seaty.holder.93e7090b.sock", "unit.live.sock", "w.v.holder.0c6e450e.sock", "notes.txt"]) fs.writeFileSync(path.join(runtime, "herdr-core", n), "");
    const live = liveHcInstall([runtime], [state]);
    // A dotted session keeps its dots (verify-sec2: `unit.live.sock` had become `unit`, and `unit.live` was accepted); a file that is no socket names none.
    expect([...live.sessions].sort()).toEqual(["default", "o39p", "seatx", "seaty", "seaty.holder.93e7090b", "unit.live", "w.v", "w.v.holder.0c6e450e"]);
    expect(live.runtimeDirs).toEqual([runtime]);
    for (const session of ["seatx", "seaty", "o39p", "unit.live", "w.v"]) {
      expect(() => assertPrivateHcTarget({ hc: t.hc, runtimeDir: t.runtimeDir, session }, live), session).toThrow(/live hc install uses/);
    }
  });

  it("a socket file name gives back exactly the session resolveHcSocket named it for, dots and all", () => {
    for (const session of ["default", "unit.live", "a.b.c", "s.sock", "x-1_2"]) {
      const file = path.basename(resolveHcSocket({ XDG_RUNTIME_DIR: "/r", HC_SESSION: session }));
      expect(file, session).toBe(hcSocketFileName(session));
      expect(hcSessionOfSocketFileName(file), session).toBe(session);
    }
    for (const name of ["notes.txt", ".sock", "sock", "a.sockx"]) expect(hcSessionOfSocketFileName(name), name).toBeNull();
  });

  it("the runtime dir must resolve inside a temp root this process made, never by its text alone", () => {
    const t = setup();
    const check = (runtimeDir: string) => () => assertPrivateHcTarget({ hc: t.hc, runtimeDir, session: t.session }, t.live);
    expect(check("r")).toThrow(/absolute path/);
    expect(check(path.join(t.root, "missing"))).toThrow(/does not resolve/);
    expect(check(t.root), "the root itself").toThrow(/not inside a temp root this process made/);
    // A temp dir this process did not make through mkPrivateHcRoot.
    const foreign = fs.mkdtempSync(path.join(os.tmpdir(), "reaper-hc-foreign-"));
    cleanups.push(() => { fs.rmSync(foreign, { recursive: true, force: true }); });
    expect(check(foreign)).toThrow(/not inside a temp root this process made/);
    // Inside the root by its text, outside by where it resolves.
    fs.symlinkSync(foreign, path.join(t.root, "escape"));
    expect(check(path.join(t.root, "escape"))).toThrow(/resolves to .* not inside a temp root this process made/);
  });

  it("the runtime dir must not be, contain or be inside the live runtime dir", () => {
    const t = setup();
    const check = (runtimeDir: string, live: LiveHcInstall = t.live) => () => assertPrivateHcTarget({ hc: t.hc, runtimeDir, session: t.session }, live);
    expect(check(t.liveDir)).toThrow(/is, contains or is inside the live runtime dir/);
    fs.mkdirSync(path.join(t.liveDir, "x"));
    expect(check(path.join(t.liveDir, "x"))).toThrow(/is, contains or is inside the live runtime dir/);
    expect(check(t.runtimeDir, { ...t.live, runtimeDirs: [path.join(t.runtimeDir, "inner")] })).toThrow(/is, contains or is inside the live runtime dir/);
    // A link to the live dir is the live dir.
    fs.symlinkSync(t.liveDir, path.join(t.root, "to-live"));
    expect(check(path.join(t.root, "to-live"))).toThrow(/is, contains or is inside the live runtime dir/);
  });

  it("the runtime dir's herdr-core, where hc puts the socket, must not be a symlink", () => {
    const t = setup();
    fs.symlinkSync(t.liveDir, path.join(t.runtimeDir, "herdr-core"));
    expect(() => assertPrivateHcTarget({ hc: t.hc, runtimeDir: t.runtimeDir, session: t.session }, t.live)).toThrow(/herdr-core is a symlink/);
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

  it("the watchdog carries `hc <the given hc> <runtime dir> <session> <resolved>`, never an hc found on the core's PATH", () => {
    const core = standInCore(0);
    // A different executable named hc first on the core's PATH: the guard must not pick it.
    const bin = path.join(core.dir, "bin");
    fs.mkdirSync(bin);
    fs.copyFileSync(core.hc, path.join(bin, "hc"));
    fs.chmodSync(path.join(bin, "hc"), 0o755);
    const label = `lk-guard-${String(process.pid)}`;
    const env = { PATH: `${bin}:/usr/bin:/bin`, XDG_RUNTIME_DIR: core.runtimeDir, HC_SESSION: core.session };
    const guard = new PrivateCoreGuard(env, core.dir, label, core.hc);
    guard.arm();
    const found = watchdogArgs(label);
    expect(found, "positive control: one watchdog with this label is armed").toHaveLength(1);
    const a = must(found[0]);
    const i = a.indexOf("hc");
    expect(a.slice(i, i + 5)).toEqual(["hc", core.hc, core.runtimeDir, core.session, core.runtimeDir]);
    expect(a).not.toContain(path.join(bin, "hc"));
    expect(guard.releaseWhenStopped(1_000)).toBe(true);
    expect(watchdogArgs(label)).toEqual([]);
  });

  it("arm() refuses, arming nothing, with HC_SESSION unset or empty, with no hc binary given, or with a root this process did not make", () => {
    const core = standInCore(0);
    const label = `lk-refuse-${String(process.pid)}`;
    const cases: [string, NodeJS.ProcessEnv, string, string, RegExp][] = [
      ["HC_SESSION unset", { XDG_RUNTIME_DIR: core.runtimeDir }, core.dir, core.hc, /HC_SESSION is unset or empty/],
      ["HC_SESSION empty", { XDG_RUNTIME_DIR: core.runtimeDir, HC_SESSION: "" }, core.dir, core.hc, /HC_SESSION is unset or empty/],
      ["HC_SESSION default", { XDG_RUNTIME_DIR: core.runtimeDir, HC_SESSION: "default" }, core.dir, core.hc, /live hc install uses/],
      ["no hc binary given", { XDG_RUNTIME_DIR: core.runtimeDir, HC_SESSION: core.session }, core.dir, "", /absolute path the fixture was given/],
    ];
    const foreign = fs.mkdtempSync(path.join(os.tmpdir(), "reaper-hc-foreign-"));
    cleanups.push(() => { fs.rmSync(foreign, { recursive: true, force: true }); });
    fs.mkdirSync(path.join(foreign, "r"));
    cases.push(["a root this process did not make", { XDG_RUNTIME_DIR: path.join(foreign, "r"), HC_SESSION: core.session }, foreign, core.hc, /not inside a temp root this process made/]);
    for (const [name, env, root, hc, refusal] of cases) {
      const guard = new PrivateCoreGuard(env, root, label, hc);
      expect(() => { guard.arm(); }, name).toThrow(refusal);
      expect(watchdogArgs(label), `${name}: nothing armed`).toEqual([]);
    }
  });

  it("PrivateCore's injected stand-in hc is the binary its guard's watchdog runs", () => {
    const tag = `lkp${String(process.pid % 1000)}`;
    const stand = fs.realpathSync(mkPrivateHcRoot(os.tmpdir(), "reaper-hc-stand-"));
    cleanups.push(() => { fs.rmSync(stand, { recursive: true, force: true }); });
    const fake = path.join(stand, "hc");
    fs.writeFileSync(fake, `#!/bin/sh\necho "$*" >> "${path.join(stand, "calls")}"\nexit 0\n`, { mode: 0o755 });
    const pc = new PrivateCore(tag, {}, fake);
    try {
      pc.start(); // the stand-in answers `server start` with exit 0; the guard is armed first
      const found = watchdogArgs(`hc-private-core:${tag}`);
      expect(found, "positive control: this core's watchdog is armed").toHaveLength(1);
      const a = must(found[0]);
      expect(a.slice(a.indexOf("hc"), a.indexOf("hc") + 2)).toEqual(["hc", fake]);
    } finally {
      pc.stop();
    }
    expect(watchdogArgs(`hc-private-core:${tag}`)).toEqual([]);
    expect(fs.readFileSync(path.join(stand, "calls"), "utf8")).toBe("server start\nserver stop\n");
  });
});

describe.skipIf(!hasProcFs() || !canSweepEnviron() || !findHc())("hc-scratch arms its watchdog with its core's hc target (workspaces-1lk)", () => {
  it("a scratch core's watchdog carries `hc <hcBin> <runtime dir> <session>`", () => {
    const scratch = startHcScratch();
    try {
      const runtime = must(scratch.env["XDG_RUNTIME_DIR"]);
      // This scratch's watchdog: its label, and this scratch's own runtime dir among its arguments (other files run scratch cores too).
      const found = fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d)).flatMap((d) => {
        try {
          const a = fs.readFileSync(`/proc/${d}/cmdline`, "utf8").split("\0").filter(Boolean);
          return a.includes("reaper:hc-scratch") && a.includes(runtime) ? [a] : [];
        } catch { return []; }
      });
      expect(found, "positive control: this scratch's watchdog is armed").toHaveLength(1);
      const a = must(found[0]);
      const i = a.indexOf("hc");
      expect(a.slice(i, i + 5)).toEqual(["hc", scratch.hcBin, runtime, scratch.env["HC_SESSION"], fs.realpathSync(runtime)]);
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
