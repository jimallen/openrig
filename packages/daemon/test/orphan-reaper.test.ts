// Test processes that outlive their suite: a tmux server and a detached scenario daemon each ran for a day or more on a
// shared build host after their temp home was deleted, because the run that started them was killed, timed out, or had
// its stop failure swallowed before teardown. These rows start real processes (sleep, tmux) of their own and prove the
// watchdog, the recorded-identity checks and the stop escalation leave none behind and aim no signal at anyone else's
// process. Identity is pid + start time + command (ps), which works on Linux and macOS; nothing here reads another
// process's environment except the explicitly Linux-only rows. Nothing here touches another process, a default tmux
// socket, a real daemon or ~/.openrig.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fixtureNumberText } from "./helpers/fixture-number-text.js";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixturePath } from "./helpers/fixture-path.js";
import { prepareHermeticEnv, type HermeticScaffold } from "./helpers/hermetic-env.js";
import {
  hasProcFs, identityOf, listenerPids, ownedDefaultSocket, ownedTmuxServer, procStartedAtMs, processAlive, reapWhenOwnerDies, sameProcess, startedWithin,
  stopOwnedTmuxServer, stopOwnedTmuxServerSync, terminateIdentified, tmuxServerPid, waitGone, WATCHDOG, LSTART_TO_SECONDS_AWK, startToken, type ProcessIdentity, type TmuxStopOptions,
} from "./helpers/orphan-reaper.js";
import { spawnScenarioDaemon } from "./helpers/scenario-daemon.js";
import { runScenarioFile, ScenarioTeardownError } from "./helpers/scenario-pipeline.js";
import { prepareTrustedHermeticEnv } from "./helpers/trusted-scaffold.js";
import { MAX_LOAD_SCALE, waitBound, waitTimedOut } from "./helpers/wait-timeout.js";
import { must } from "./helpers/must.js";

let hasTmux = false;
try { execFileSync("tmux", ["-V"], { stdio: "ignore" }); hasTmux = true; } catch { /* optional dependency */ }

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) { try { must(cleanups.pop())(); } catch { /* best effort */ } } });

it("keeps a signalled lsof's null status in its listener diagnostic", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lsof-signal-"));
  const saved = process.env["PATH"];
  try {
    fs.writeFileSync(path.join(dir, "lsof"), "#!/bin/sh\nkill -TERM $$\n", { mode: 0o755 });
    process.env["PATH"] = fixturePath(dir, ":", saved);
    expect(() => listenerPids(12345)).toThrow("lsof exit null");
  } finally {
    if (saved === undefined) delete process.env["PATH"]; else process.env["PATH"] = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

let counter = 0;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function longSleeper(extraEnv: Record<string, string> = {}): number {
  const child = spawn("/bin/sh", ["-c", "sleep 600"], { detached: true, stdio: "ignore", env: { ...process.env, ...extraEnv } });
  child.unref();
  const pid = must(child.pid);
  cleanups.push(() => { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } });
  return pid;
}
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orphan-reaper-"));
  cleanups.push(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  return dir;
};
const identity = (pid: number) => { const id = identityOf(pid); if (id === null) throw new Error(`no identity for pid ${String(pid)}`); return id; };
function tmuxFixture() {
  const dir = tempDir(), socket = path.join(dir, "tmux");
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, TMPDIR: dir };
  delete env["TMUX"];
  cleanups.push(() => { try { execFileSync("tmux", ["-S", socket, "-f", "/dev/null", "kill-server"], { env, stdio: "ignore", timeout: 5000 }); } catch { /* gone */ } });
  execFileSync("tmux", ["-S", socket, "-f", "/dev/null", "new-session", "-d", "-s", "a", "sleep 600"], { env });
  const serverPid = Number(execFileSync("tmux", ["-S", socket, "-f", "/dev/null", "display-message", "-p", "#{pid}"], { env, encoding: "utf8" }).trim());
  const server = identity(serverPid);
  cleanups.push(() => { if (sameProcess(server)) { try { process.kill(serverPid, "SIGKILL"); } catch { /* gone */ } } });
  return { dir, socket, env, serverPid, server };
}
/** A `tmux -D` server started through the scaffold's wrapper, detached, as the daemon's startServer does at boot. */
async function startScaffoldTmuxServer(scaffold: HermeticScaffold): Promise<ProcessIdentity> {
  spawn("/bin/sh", ["-c", "tmux -f /dev/null -D </dev/null >/dev/null 2>&1 &"], { env: scaffold.env, stdio: "ignore" });
  const bound = waitBound(400 * 25);
  for (let i = 0; i < bound.attempts(400); i++) {
    const server = fs.existsSync(scaffold.tmuxSocketPath) ? await ownedTmuxServer(scaffold.tmuxSocketPath, scaffold.tmuxEnv) : null;
    if (server !== null) {
      cleanups.push(() => { if (sameProcess(server)) { try { process.kill(server.pid, "SIGKILL"); } catch { /* gone */ } } });
      return server;
    }
    await sleep(25);
  }
  throw waitTimedOut("the scaffold's tmux -D server never answered", bound);
}
/**
 * Pids of processes whose argument list carries `needle`; with `label`, only the watchdogs armed under that label
 * (`reaper:<label>`), so the scenario daemon's watchdog is told apart from the one its scaffold arms on the same socket.
 */
function watchdogsFor(needle: string, label?: string): number[] {
  let pids: number[];
  try { pids = execFileSync("pgrep", ["-f", needle], { encoding: "utf8" }).split("\n").filter(Boolean).map(Number); } catch { return []; }
  if (label === undefined) return pids;
  return pids.filter((pid) => {
    try { return execFileSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" }).includes(`reaper:${label} `); } catch { return false; }
  });
}

describe("recorded process identity", () => {
  it("matches the live process and nothing else: a reused pid, a different command or a dead process do not match", async () => {
    const pid = longSleeper();
    const id = identity(pid);
    expect(sameProcess(id), "positive control").toBe(true);
    expect(sameProcess({ ...id, started: id.started + " x" }), "same pid, other start time (a reused pid)").toBe(false);
    expect(sameProcess({ ...id, command: id.command + " x" }), "same pid, other command").toBe(false);
    process.kill(-pid, "SIGKILL");
    expect(await waitGone(pid, waitBound(10_000).ms)).toBe(true);
    expect(sameProcess(id), "dead").toBe(false);
  }, 30_000 * MAX_LOAD_SCALE);

  // OF-219: the start time a window test uses. These rows restate the /proc recipe on their own numbers.
  it("procStartedAtMs: field 22 of /proc/<pid>/stat in 1/100 s of uptime, counted after the LAST ')' of a command name that holds spaces and parentheses", () => {
    const stat = (comm: string, ticks: number) => `4242 (${comm}) S 1 4242 4242 0 -1 4194304 100 0 0 0 1 2 0 0 20 0 1 0 ${String(ticks)} 1000000 100 18446744073709551615`;
    // uptime 1000.5 s, started at tick 99050 (990.5 s): 10 s ago.
    expect(procStartedAtMs(stat("sleep", 99050), 1000.5, 1_700_000_000_000)).toBe(1_700_000_000_000 - 10_000);
    expect(procStartedAtMs(stat("a b) (c d", 99050), 1000.5, 1_700_000_000_000), "a command name with spaces and a ')' in it").toBe(1_700_000_000_000 - 10_000);
    expect(procStartedAtMs(stat("sleep", 100050), 1000.5, 1_700_000_000_000), "a process that started in the same tick").toBeCloseTo(1_700_000_000_000 - 0, -2);
    expect(procStartedAtMs("garbage", 1000.5, 1_700_000_000_000)).toBeNull();
    expect(procStartedAtMs(stat("sleep", 99050).split(" ").slice(0, 15).join(" "), 1000.5, 1_700_000_000_000), "too few fields").toBeNull();
  });

  it.skipIf(!hasProcFs())("startedWithin: a window holds only what started inside it, to the tick, not to the second (Linux)", async () => {
    const before = Date.now();
    const pid = longSleeper();
    const id = identity(pid);
    const after = Date.now();
    expect(startedWithin(id, before, after), "the window that spans the start").toBe(true);
    expect(startedWithin(id, before - 60_000, after + 60_000), "a wide window").toBe(true);
    await sleep(1200);
    // Started 1.2 s ago: a window that opens now excludes it, though ps (whole seconds) could not tell 1.2 s from 0.2 s.
    expect(startedWithin(id, Date.now(), Date.now() + 60_000), "a window that opened after the start").toBe(false);
    expect(startedWithin(id, before - 60_000, before - 1_000), "a window that closed before the start").toBe(false);
  }, 30_000 * MAX_LOAD_SCALE);

  it("terminateIdentified signals only a pid that is still the recorded process", async () => {
    const reused = longSleeper(), real = longSleeper();
    const survivors = await terminateIdentified([{ ...identity(reused), started: "Thu Jan  1 00:00:00 1970" }, identity(real)], 300);
    expect(survivors, "nothing recorded survives").toEqual([]);
    expect(await waitGone(real, waitBound(10_000).ms), "the recorded process was stopped (and reaped by its parent)").toBe(true);
    expect(processAlive(reused), "a pid whose start time no longer matches was not signalled").toBe(true);
  }, 30_000 * MAX_LOAD_SCALE);
});

describe("owned tmux sockets", () => {
  // A stand-in `tmux` that records every call and says there is no server: if a guard below were missing, nothing would
  // reach a real server (and the record shows the call).
  function fakeTmuxEnv(): { env: NodeJS.ProcessEnv; log: string } {
    const dir = tempDir(), log = path.join(dir, "calls.log");
    fs.writeFileSync(path.join(dir, "tmux"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\necho "no server running on $2" >&2\nexit 1\n`, { mode: 0o755 });
    return { env: { ...process.env, PATH: dir }, log };
  }
  const calls = (log: string) => (fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "");

  it("refuse a -L name, a relative path and tmux's shared per-user directory before any tmux command", async () => {
    const { env, log } = fakeTmuxEnv();
    const shared = path.join(fs.realpathSync("/tmp"), `tmux-${String(process.getuid?.() ?? 0)}`, "default");
    for (const socket of ["openrig-of172-name", "relative/tmux.sock"]) {
      await expect(stopOwnedTmuxServer(socket, env), socket).rejects.toThrow(/not an absolute -S path/);
      expect(() => { stopOwnedTmuxServerSync(socket, env); }, socket).toThrow(/not an absolute -S path/);
    }
    await expect(stopOwnedTmuxServer(shared, env)).rejects.toThrow(/shared per-user socket directory/);
    expect(() => { stopOwnedTmuxServerSync(shared, env); }).toThrow(/shared per-user socket directory/);
    await expect(ownedTmuxServer(shared, env)).rejects.toThrow(/shared per-user socket directory/);
    expect(calls(log), "no tmux command was sent").toBe("");
    const owner = longSleeper();
    let armed: { disarm: () => void } | undefined;
    try { armed = reapWhenOwnerDies({ ownerPid: owner, tmuxSockets: ["openrig-of172-name"] }); } catch (error) {
      expect((error as Error).message).toMatch(/not an absolute -S path/);
    }
    armed?.disarm();
    expect(armed, "the watchdog refuses a -L name too").toBeUndefined();
  });

  it("positive control: an owned socket in a test directory is accepted and asked about", async () => {
    const { env, log } = fakeTmuxEnv();
    const socket = path.join(tempDir(), "tmux.sock");
    await stopOwnedTmuxServer(socket, env);
    expect(calls(log)).toContain(`-S ${socket} display-message -p #{pid}`);
  });

  it("reports a missing tmux executable as an unknown null exit", async () => {
    const dir = tempDir();
    await expect(tmuxServerPid(path.join(dir, "tmux.sock"), { ...process.env, PATH: dir }))
      .rejects.toThrow(/exit null: spawn tmux ENOENT/);
  });

  it("reports a tmux client killed by a signal as unknown", async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "tmux"), "#!/bin/sh\nkill -TERM $$\n", { mode: 0o755 });
    await expect(tmuxServerPid(path.join(dir, "tmux.sock"), { ...process.env, PATH: dir }))
      .rejects.toThrow(/exit SIGTERM:/);
  });

  it.skipIf(!hasTmux)("ownedDefaultSocket follows tmux's own rule for a server started with TMUX_TMPDIR, and that server stops", async () => {
    const dir = tempDir();
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, TMUX_TMPDIR: dir };
    delete env["TMUX"];
    execFileSync("tmux", ["-f", "/dev/null", "new-session", "-d", "-s", "a", "sleep 600"], { env });
    const reported = execFileSync("tmux", ["-f", "/dev/null", "display-message", "-p", "#{socket_path}"], { env, encoding: "utf8" }).trim();
    const server = identity(Number(execFileSync("tmux", ["-f", "/dev/null", "display-message", "-p", "#{pid}"], { env, encoding: "utf8" }).trim()));
    cleanups.push(() => { if (sameProcess(server)) { try { process.kill(server.pid, "SIGKILL"); } catch { /* gone */ } } });
    expect(ownedDefaultSocket(dir)).toBe(reported);
    await stopOwnedTmuxServer(ownedDefaultSocket(dir), env);
    expect(sameProcess(server)).toBe(false);
  }, 60_000 * MAX_LOAD_SCALE);
});

describe("reapWhenOwnerDies", () => {
  it("stops the recorded process once the owner is killed, and nothing else: not a bystander, not a reused pid", async () => {
    const owner = longSleeper(), victim = longSleeper(), bystander = longSleeper(), reused = longSleeper();
    const recordedReused = { ...identity(reused), started: "Thu Jan  1 00:00:00 1970" }; // the pid is right, the process is not the recorded one
    const reaper = reapWhenOwnerDies({ ownerPid: owner, identities: [identity(victim), recordedReused] });
    cleanups.push(() => { reaper.disarm(); });
    await new Promise((resolve) => setTimeout(resolve, 1500)); // the watchdog has polled at least once
    expect(processAlive(victim), "positive control: owner alive, victim untouched").toBe(true);
    process.kill(owner, "SIGKILL");
    expect(await waitGone(victim, waitBound(30_000).ms), "victim stopped after the owner died").toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(processAlive(bystander), "an unlisted process is never touched").toBe(true);
    expect(processAlive(reused), "a pid whose start time no longer matches the record is never touched").toBe(true);
  }, 60_000 * MAX_LOAD_SCALE);

  it("a disarmed watchdog does nothing when the owner later dies", async () => {
    const owner = longSleeper(), victim = longSleeper();
    reapWhenOwnerDies({ ownerPid: owner, identities: [identity(victim)] }).disarm();
    process.kill(owner, "SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 3500)); // longer than the watchdog's poll plus its grace
    expect(processAlive(victim)).toBe(true);
  }, 30_000 * MAX_LOAD_SCALE);

  it.skipIf(!hasTmux)("stops the tmux server on the listed socket once the owner is killed", async () => {
    const { socket, serverPid } = tmuxFixture(), owner = longSleeper();
    const reaper = reapWhenOwnerDies({ ownerPid: owner, tmuxSockets: [socket] });
    cleanups.push(() => { reaper.disarm(); });
    expect(processAlive(serverPid), "positive control: the server runs").toBe(true);
    process.kill(owner, "SIGKILL");
    expect(await waitGone(serverPid, waitBound(30_000).ms), "tmux server stopped after the owner died").toBe(true);
  }, 60_000 * MAX_LOAD_SCALE);

  it.skipIf(!hasTmux)("a starved tmux server does not stall the watchdog: the targets after it are still stopped and no tmux client is left", async () => {
    const { socket, serverPid } = tmuxFixture(), owner = longSleeper(), victim = longSleeper();
    process.kill(serverPid, "SIGSTOP");
    const reaper = reapWhenOwnerDies({ ownerPid: owner, tmuxSockets: [socket], identities: [identity(victim)] });
    cleanups.push(() => { reaper.disarm(); });
    process.kill(owner, "SIGKILL");
    expect(await waitGone(victim, waitBound(30_000).ms), "the target listed after the starved server was stopped").toBe(true);
    const leftover = () => watchdogsFor(socket).filter((pid) => pid !== serverPid);
    for (let i = 0; i < 100 && leftover().length > 0; i++) await sleep(100);
    expect(leftover(), "neither the watchdog nor a tmux client waiting on the starved server is left").toEqual([]);
  }, 60_000 * MAX_LOAD_SCALE);

  it.skipIf(!hasProcFs())("Linux: stops processes carrying the listed environment entry, and only those", async () => {
    const entry = `A6_REAPER_FIXTURE=${String(process.pid)}-${String(Date.now())}-${String(++counter)}`;
    const [name, value] = entry.split("=") as [string, string];
    const owner = longSleeper(), victim = longSleeper({ [name]: value }), lookalike = longSleeper({ [name]: value + "-other" }), bystander = longSleeper();
    const reaper = reapWhenOwnerDies({ ownerPid: owner, environ: [entry] });
    cleanups.push(() => { reaper.disarm(); });
    process.kill(owner, "SIGKILL");
    expect(await waitGone(victim, waitBound(30_000).ms)).toBe(true);
    expect(processAlive(lookalike) && processAlive(bystander), "a longer value and an unmarked process are never touched").toBe(true);
  }, 60_000 * MAX_LOAD_SCALE);
});

const stopVariants: [string, (socket: string, env: NodeJS.ProcessEnv, options?: TmuxStopOptions) => Promise<void>][] = [
  ["async", stopOwnedTmuxServer],
  ["sync", (socket, env, options) => Promise.resolve().then(() => { stopOwnedTmuxServerSync(socket, env, options); })],
];

describe.skipIf(!hasTmux)("stopOwnedTmuxServer", () => {
  for (const [variant, stop] of stopVariants) {
    describe(variant, () => {
      it("leaves no server and no session shell behind, and treats a positively absent server as nothing to stop", async () => {
        const { socket, env, serverPid, server } = tmuxFixture();
        expect(processAlive(serverPid), "positive control").toBe(true);
        await stop(socket, env, { server });
        expect(processAlive(serverPid)).toBe(false);
        expect(await tmuxServerPid(socket, env), "tmux itself says there is no server").toBeNull();
        await stop(socket, env); // idempotent
      }, 60_000 * MAX_LOAD_SCALE);

      it("a starved (SIGSTOPped) server is still stopped, by its recorded identity, when kill-server cannot answer", async () => {
        const { socket, env, serverPid, server } = tmuxFixture();
        process.kill(serverPid, "SIGSTOP");
        await stop(socket, env, { server, commandTimeoutMs: 500, graceMs: 500 });
        expect(processAlive(serverPid)).toBe(false);
      }, 60_000 * MAX_LOAD_SCALE);

      it("a pid lookup that fails for any reason other than \"no server\" throws instead of reporting it stopped", async () => {
        const { socket, env, serverPid } = tmuxFixture();
        // tmux cannot even be started (empty PATH): a failure that is neither "no server running" nor a clean answer. A 1 ms
        // timeout would test the same branch, but whether it fires before a fast tmux answers depends on the host's load.
        await expect(stop(socket, { ...env, PATH: "/nonexistent-a6" }, { commandTimeoutMs: 5_000, graceMs: 300 })).rejects.toThrow(/cannot be verified stopped/);
        expect(processAlive(serverPid), "the live server was not declared stopped").toBe(true);
      }, 60_000 * MAX_LOAD_SCALE);

      it("a pid lookup that cannot get an answer from a starved server throws instead of reporting it stopped", async () => {
        const { socket, env, serverPid, server } = tmuxFixture();
        process.kill(serverPid, "SIGSTOP");
        await expect(stop(socket, env, { commandTimeoutMs: 300, graceMs: 300 })).rejects.toThrow(/cannot be verified stopped/);
        expect(processAlive(serverPid), "the unverified server was not declared stopped (the caller keeps its watchdog and directory)").toBe(true);
        process.kill(serverPid, "SIGCONT");
        await stop(socket, env, { server }); // once it answers again, the verified stop works
        expect(processAlive(serverPid)).toBe(false);
      }, 60_000 * MAX_LOAD_SCALE);

      it("never signals a recorded server whose pid now belongs to another process (a reused pid)", async () => {
        const socket = path.join(tempDir(), "tmux"); // no server was ever started here
        const env: NodeJS.ProcessEnv = { ...process.env };
        delete env["TMUX"];
        const bystander = longSleeper();
        const reused = { ...identity(bystander), started: "Thu Jan  1 00:00:00 1970" };
        await stop(socket, env, { server: reused, commandTimeoutMs: 5_000, graceMs: 300 });
        // Waited on, not read at once: a SIGKILLed child stays a zombie (alive to kill(0)) until the event loop reaps it.
        expect(await waitGone(bystander, waitBound(1_000).ms), "the pid is right, the process is not the recorded server").toBe(false);
      }, 60_000 * MAX_LOAD_SCALE);

      it("is done only when tmux says no server answers: a server started on the socket after the recorded one is stopped too", async () => {
        const { socket, env, serverPid, server } = tmuxFixture();
        execFileSync("tmux", ["-S", socket, "-f", "/dev/null", "kill-server"], { env });
        expect(await waitGone(serverPid, waitBound(10_000).ms)).toBe(true);
        execFileSync("tmux", ["-S", socket, "-f", "/dev/null", "new-session", "-d", "-s", "b", "sleep 600"], { env });
        const second = identity(Number(execFileSync("tmux", ["-S", socket, "-f", "/dev/null", "display-message", "-p", "#{pid}"], { env, encoding: "utf8" }).trim()));
        cleanups.push(() => { if (sameProcess(second)) { try { process.kill(second.pid, "SIGKILL"); } catch { /* gone */ } } });
        await stop(socket, env, { server });
        expect(sameProcess(second), "the server that answers on the socket now is stopped too").toBe(false);
      }, 60_000 * MAX_LOAD_SCALE);
    });
  }
});

describe.skipIf(!hasTmux)("the hermetic scaffold reaps its own tmux server", () => {
  it("cleanup stops an EMPTY tmux -D server (what the daemon starts at boot), verified, then removes the root", async () => {
    const scaffold = prepareHermeticEnv();
    cleanups.push(() => { scaffold.cleanup(); });
    const server = await startScaffoldTmuxServer(scaffold);
    expect(sameProcess(server), "positive control: the scaffold's server runs").toBe(true);
    expect(watchdogsFor(scaffold.tmuxSocketPath, "hermetic-scaffold").length, "positive control: the scaffold's watchdog is armed").toBe(1);
    scaffold.cleanup();
    expect(sameProcess(server), "the server is gone").toBe(false);
    expect(fs.existsSync(scaffold.root), "the root is removed").toBe(false);
    expect(watchdogsFor(scaffold.tmuxSocketPath, "hermetic-scaffold"), "and its watchdog is disarmed").toEqual([]);
  }, 60_000 * MAX_LOAD_SCALE);

  it("cleanup throws and KEEPS the root when the server cannot be verified stopped (a starved server)", async () => {
    const scaffold = prepareHermeticEnv({ tmuxStopOptions: { commandTimeoutMs: 750, graceMs: 1_000 } });
    cleanups.push(() => { scaffold.cleanup(); });
    const server = await startScaffoldTmuxServer(scaffold);
    process.kill(server.pid, "SIGSTOP");
    cleanups.push(() => { try { process.kill(server.pid, "SIGCONT"); } catch { /* gone */ } });
    expect(() => { scaffold.cleanup(); }).toThrow(/cannot be verified stopped/);
    expect(fs.existsSync(scaffold.root), "the root (and the socket in it) is kept for the live server").toBe(true);
    expect(watchdogsFor(scaffold.tmuxSocketPath, "hermetic-scaffold").length, "and its watchdog stays armed").toBeGreaterThan(0);
    process.kill(server.pid, "SIGCONT");
    scaffold.cleanup();
    expect(sameProcess(server)).toBe(false);
    expect(fs.existsSync(scaffold.root)).toBe(false);
  }, 90_000 * MAX_LOAD_SCALE);

  it("the trusted scaffold (under the real home) keeps its base too when the server cannot be verified stopped", async () => {
    const scaffold = prepareTrustedHermeticEnv({ tmuxStopOptions: { commandTimeoutMs: 750, graceMs: 1_000 } });
    const base = path.dirname(scaffold.root);
    cleanups.push(() => { scaffold.cleanup(); });
    const server = await startScaffoldTmuxServer(scaffold);
    process.kill(server.pid, "SIGSTOP");
    cleanups.push(() => { try { process.kill(server.pid, "SIGCONT"); } catch { /* gone */ } });
    expect(() => { scaffold.cleanup(); }).toThrow(/cannot be verified stopped/);
    expect(fs.existsSync(scaffold.root), "the scaffold inside the base is kept").toBe(true);
    expect(watchdogsFor(scaffold.tmuxSocketPath, "hermetic-scaffold").length, "and its watchdog stays armed").toBeGreaterThan(0);
    process.kill(server.pid, "SIGCONT");
    scaffold.cleanup();
    expect(sameProcess(server)).toBe(false);
    expect(fs.existsSync(base), "and both go once the server is verified stopped").toBe(false);
  }, 90_000 * MAX_LOAD_SCALE);
});

describe.skipIf(!hasTmux)("a bare hermetic scaffold arms its own watchdog (OF-175)", () => {
  it("a killed worker leaves no scaffold tmux server, nor (Linux) a process carrying the scaffold's home", async () => {
    const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./fixtures/hermetic-scaffold-orphan-child.ts", import.meta.url))],
      { stdio: ["ignore", "pipe", "inherit"] });
    cleanups.push(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } });
    const [root, serverPid, carrierPid] = await new Promise<[string, number, number]>((resolve, reject) => {
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString();
        const m = /READY (\S+) (\d+) (\d+)/.exec(out);
        if (m) resolve([must(m[1]), Number(m[2]), Number(m[3])]);
      });
      child.once("exit", (code) => { reject(new Error(`fixture exited ${fixtureNumberText(code)} before READY`)); });
    });
    cleanups.push(() => { fs.rmSync(root, { recursive: true, force: true }); });
    const server = identity(serverPid);
    cleanups.push(() => { if (sameProcess(server)) { try { process.kill(server.pid, "SIGKILL"); } catch { /* gone */ } } });
    const carrier = carrierPid > 0 ? identity(carrierPid) : null;
    cleanups.push(() => { if (carrier !== null && sameProcess(carrier)) { try { process.kill(carrier.pid, "SIGKILL"); } catch { /* gone */ } } });
    expect(sameProcess(server), "positive control: the scaffold's tmux server runs while its worker lives").toBe(true);
    child.kill("SIGKILL");
    expect(await waitGone(server.pid, waitBound(30_000).ms), "the scaffold's tmux server is stopped after its worker was killed").toBe(true);
    if (carrier !== null) expect(await waitGone(carrier.pid, waitBound(30_000).ms), "a process carrying the scaffold's home is stopped too").toBe(true);
  }, 90_000 * MAX_LOAD_SCALE);
});

describe("scenario pipeline teardown surfaces a daemon that cannot be stopped (OF-175)", () => {
  const stuckDaemon = (scaffold: HermeticScaffold) => ({
    port: 9, baseUrl: "http://127.0.0.1:9", readEnv: scaffold.env,
    sigterm: async () => { await Promise.resolve(); }, restart: async () => { await Promise.resolve(); },
    stop: () => { scaffold.cleanup(); return Promise.reject(new Error("the fixture daemon is still alive after stop")); },
  });

  it("a scenario that passed fails when its daemon cannot be stopped", async () => {
    const scenario = path.join(tempDir(), "passes.yaml");
    fs.writeFileSync(scenario, "scenario: passes\ntopology: ./unused.yaml\nsteps:\n  - seed_regression: {class: baton-drop}\n");
    const seedRegression = () => Promise.resolve({ code: 0, stdout: "armed", stderr: "" });
    await expect(runScenarioFile(scenario, { rigBin: "/not-executed", deps: { seedRegression }, daemon: (scaffold) => Promise.resolve(stuckDaemon(scaffold)) }))
      .rejects.toThrow(/scenario daemon could not be stopped.*still alive after stop/);
  });

  it("the thrown teardown error still carries the run's own result (a FAIL's step and diff reach the caller)", async () => {
    const scenario = path.join(tempDir(), "returns.yaml");
    fs.writeFileSync(scenario, "scenario: returns\ntopology: ./unused.yaml\nsteps:\n  - seed_regression: {class: baton-drop}\n");
    const seedRegression = () => Promise.resolve({ code: 0, stdout: "armed", stderr: "" });
    const failure = await runScenarioFile(scenario, { rigBin: "/not-executed", deps: { seedRegression }, daemon: (scaffold) => Promise.resolve(stuckDaemon(scaffold)) })
      .then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(ScenarioTeardownError);
    expect(failure).toMatchObject({ result: { scenario: "returns", verdict: "PASS" } });
  });

  it("a scenario that failed keeps ITS error, and the stop failure is printed beside it", async () => {
    const scenario = path.join(tempDir(), "fails.yaml");
    fs.writeFileSync(scenario, "scenario: fails\ntopology: ./unused.yaml\nsteps:\n  - seed_regression: {class: baton-drop}\n");
    const seedRegression = (): Promise<never> => Promise.reject(new Error("the fixture step failed"));
    const printed: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { printed.push(args.join(" ")); });
    try {
      await expect(runScenarioFile(scenario, { rigBin: "/not-executed", deps: { seedRegression }, daemon: (scaffold) => Promise.resolve(stuckDaemon(scaffold)) }))
        .rejects.toThrow(/fixture step failed/);
    } finally {
      spy.mockRestore();
    }
    expect(printed.join("\n")).toMatch(/scenario daemon could not be stopped.*still alive after stop/);
  });
});

describe("setup that fails half-way", () => {
  it("a scenario whose daemon fails to start leaves no scaffold behind", async () => {
    const scenario = path.join(tempDir(), "halfway.yaml");
    fs.writeFileSync(scenario, "scenario: halfway\ntopology: ./unused.yaml\nsteps:\n  - seed_regression: {class: baton-drop}\n");
    let root = "";
    await expect(runScenarioFile(scenario, {
      rigBin: "/not-executed",
      daemon: (scaffold) => { root = scaffold.root; return Promise.reject(new Error("the fixture daemon failed to start")); },
    })).rejects.toThrow(/fixture daemon failed to start/);
    expect(root, "positive control: the scaffold was made").not.toBe("");
    expect(fs.existsSync(root), "and removed again").toBe(false);
  });
});

describe("scenario daemon stop", () => {
  // A stand-in `rig`: `daemon start` spawns a detached long-lived process (it inherits the scaffold's environment, as the real
  // daemon does) and optionally records it in the scratch home's daemon.json the way the real CLI does, listens on the
  // `--port` it was given, leaves a zombie to record, and/or exits 1; `daemon stop` succeeds without stopping anything
  // (the swallowed-failure case).
  // foreignListener: a process WITHOUT the scaffold's home also binds the `--port` during the start (another process taking
  // the port the helper picked). tmuxServer: the start also brings up the scaffold's tmux server the way the daemon does
  // (`tmux -D` through the scaffold's wrapper), without the scaffold's home in its environment, as on macOS, where no
  // environment can be read.
  interface Mode {
    ignoreTerm?: boolean; failStart?: boolean; writeState?: boolean; statePid?: number; listen?: boolean; zombie?: boolean; respawnOnStop?: boolean;
    foreignListener?: boolean; tmuxServer?: boolean;
  }
  function fakeRig(dir: string, mode: Mode): { bin: string; pidFile: string } {
    const bin = path.join(dir, "fake-rig.cjs"), pidFile = path.join(dir, "victim.pid");
    const script = mode.listen ? "require('net').createServer().listen(Number(process.env.A6_PORT), '127.0.0.1'); setInterval(() => {}, 1000)"
      : mode.zombie ? "" : mode.ignoreTerm ? "trap '' TERM; while :; do sleep 1; done" : "sleep 600";
    fs.writeFileSync(bin, `const { spawn } = require("node:child_process"); const fs = require("node:fs"); const path = require("node:path");
const argv = process.argv.slice(2);
const [a, b] = argv;
if (a === "daemon" && b === "start") {
  const port = argv[argv.indexOf("--port") + 1];
  const child = ${mode.listen ? `spawn(process.execPath, ["-e", ${JSON.stringify(script)}], { detached: true, stdio: "ignore", env: { ...process.env, A6_PORT: port } })`
    : mode.zombie ? `spawn("/bin/sh", ["-c", "sleep 0.1 & echo $! > ${pidFile}.z; exec sleep 600"], { detached: true, stdio: "ignore", env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "OPENRIG_HOME")) })`
    : `spawn("/bin/sh", ["-c", ${JSON.stringify(script)}], { detached: true, stdio: "ignore" })`};
  child.unref();
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
  const withoutHome = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "OPENRIG_HOME"));
  ${mode.foreignListener ? `const foreign = spawn(process.execPath, ["-e", "require('net').createServer().listen(Number(process.env.A6_PORT), '127.0.0.1'); setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", env: { ...withoutHome, A6_PORT: port } });
  foreign.unref();
  fs.writeFileSync(${JSON.stringify(pidFile + ".foreign")}, String(foreign.pid));` : ""}
  ${mode.tmuxServer ? `spawn("/bin/sh", ["-c", "tmux -f /dev/null -D </dev/null >/dev/null 2>&1 &"], { stdio: "ignore", env: withoutHome });` : ""}
  const finish = () => {
    const pid = ${mode.zombie ? `Number(fs.readFileSync(${JSON.stringify(pidFile + ".z")}, "utf8"))` : mode.statePid ? String(mode.statePid) : "child.pid"};
    ${mode.writeState === false ? "" : `fs.writeFileSync(path.join(process.env.OPENRIG_HOME, "daemon.json"), JSON.stringify({ pid, port: 1 }));`}
    ${mode.failStart ? "process.exit(1);" : ""}
  };
  ${mode.tmuxServer ? `const sock = path.join(path.dirname(process.env.OPENRIG_HOME), "tmux.sock");
  const up = setInterval(() => { if (fs.existsSync(sock)) { clearInterval(up); setTimeout(finish, 100); } }, 20);`
    : `setTimeout(finish, ${String(mode.zombie ? 700 : mode.listen || mode.foreignListener ? 600 : 0)});`}
  fs.writeFileSync(${JSON.stringify(pidFile + ".port")}, port);
}
${mode.respawnOnStop ? `if (a === "daemon" && b === "stop") {
  // A daemon that supervises itself: stopping it brings a replacement up on the same port under a NEW pid.
  try { process.kill(Number(fs.readFileSync(${JSON.stringify(pidFile)}, "utf8"))); } catch {}
  setTimeout(() => {
    const port = fs.readFileSync(${JSON.stringify(pidFile + ".port")}, "utf8");
    const ready = ${JSON.stringify(pidFile + ".ready")};
    const again = spawn(process.execPath, ["-e", "require('net').createServer().listen(Number(process.env.A6_PORT), '127.0.0.1', () => require('fs').writeFileSync(process.env.A6_READY, '1')); setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", env: { ...process.env, A6_PORT: port, A6_READY: ready } });
    again.unref();
    fs.writeFileSync(${JSON.stringify(pidFile + ".replacement")}, String(again.pid));
    // Exit only once the replacement is really listening, so a slow host cannot make it undiscoverable by the time stop() looks.
    const wait = setInterval(() => { if (fs.existsSync(ready)) { clearInterval(wait); process.exit(0); } }, 20);
  }, 400);
}` : ""}
`);
    return { bin, pidFile };
  }
  const killGroup = (pid: number) => cleanups.push(() => { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } });

  it("a killed runner (no teardown) leaves no daemon behind: the helper's watchdog stops the daemon it started", async () => {
    const dir = tempDir();
    const { bin, pidFile } = fakeRig(dir, {});
    const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./fixtures/scenario-daemon-orphan-child.ts", import.meta.url)), bin],
      { stdio: ["ignore", "pipe", "inherit"] });
    cleanups.push(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } });
    let root = "", hcRoot = "", hcPid = 0;
    await new Promise<void>((resolve, reject) => {
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString();
        const m = /READY (\S+) (\S+) (\d+)/.exec(out);
        if (m) { root = must(m[1]); hcRoot = must(m[2]); hcPid = Number(m[3]); resolve(); }
      });
      child.once("exit", (code) => { reject(new Error(`fixture exited ${fixtureNumberText(code)} before READY`)); });
    });
    cleanups.push(() => { fs.rmSync(root, { recursive: true, force: true }); });
    // The killed runner's hc core is stopped by the guard, which keeps its root as evidence (hc-scratch.ts): this test is the one
    // that killed the runner on purpose, so it removes the root once the core is verified gone. Left on disk, the run's tripwire
    // (test/hermetic-env.global.ts) fails the whole run, which is how W20 found this test.
    cleanups.push(() => { fs.rmSync(hcRoot, { recursive: true, force: true }); });
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    killGroup(pid);
    expect(processAlive(pid), "positive control: the daemon runs while its runner lives").toBe(true);
    expect(processAlive(hcPid), "positive control: the scaffold's hc core runs while its runner lives").toBe(true);
    child.kill("SIGKILL");
    expect(await waitGone(pid, waitBound(60_000).ms), "daemon stopped after its runner was killed").toBe(true);
    expect(await waitGone(hcPid, waitBound(60_000).ms), "the scaffold's hc core is stopped after its runner was killed").toBe(true);
  }, 120_000 * MAX_LOAD_SCALE);

  for (const ignoreTerm of [false, true]) {
    it(`leaves no daemon behind when \`rig daemon stop\` does not stop it${ignoreTerm ? " and it ignores SIGTERM" : ""}`, async () => {
      const dir = tempDir();
      const { bin, pidFile } = fakeRig(dir, { ignoreTerm });
      const scaffold = prepareHermeticEnv();
      cleanups.push(() => { scaffold.cleanup(); });
      const daemon = await spawnScenarioDaemon(scaffold, { rigBin: bin, timeoutMs: 30_000, stopGraceMs: 500, tmuxStopCommandTimeoutMs: 750 });
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      killGroup(pid);
      expect(processAlive(pid), "positive control: the fake daemon runs before stop").toBe(true);
      await daemon.stop();
      expect(processAlive(pid)).toBe(false);
      expect(fs.existsSync(scaffold.root), "the scaffold is still removed").toBe(false);
      expect(watchdogsFor(scaffold.tmuxSocketPath, "scenario-daemon"), "the watchdog is disarmed after a verified stop").toEqual([]);
    }, 60_000 * MAX_LOAD_SCALE);
  }

  // OF-219. On Linux `ps -o lstart=` is the kernel's boot time (/proc/stat btime, whole seconds, truncated) plus the process's
  // start tick, then cut to whole seconds: it can name a moment up to two seconds BEFORE the process really started, by an
  // amount that is fixed for the boot (measured on Sparky, kernel 7.0.0-1024-nvidia: 0.2 s, so a daemon started in the first
  // fifth of any second was read as older than the `rig daemon start` that started it). The helper then found no daemon
  // ("started on port N but cannot be identified") and left the real one running. This stand-in `ps` makes every start time
  // two seconds early, the worst case, on every boot.
  function earlyStartPs(dir: string, secondsEarly: number): string {
    const shimDir = path.join(dir, "early-ps");
    fs.mkdirSync(shimDir);
    const realPs = execFileSync("sh", ["-c", "command -v ps"], { encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(shimDir, "ps"), `#!/bin/sh
out=$('${realPs}' "$@") || exit $?
case "$*" in
  *lstart=*) printf '%s\\n' "$(date -d "$out ${String(secondsEarly)} seconds ago" '+%a %b %e %H:%M:%S %Y')" ;;
  *) printf '%s\\n' "$out" ;;
esac
`, { mode: 0o755 });
    return shimDir;
  }

  it.skipIf(!hasProcFs())("identifies and stops the daemon it started when ps reports process start times up to two seconds early (Linux boot-time truncation)", async () => {
    const dir = tempDir();
    const shimDir = earlyStartPs(dir, 2);
    const { bin, pidFile } = fakeRig(dir, {});
    const scaffold = prepareHermeticEnv();
    cleanups.push(() => { scaffold.cleanup(); });
    const realPath = process.env["PATH"];
    const realPs = execFileSync("sh", ["-c", "command -v ps"], { encoding: "utf8" }).trim();
    cleanups.push(() => { process.env["PATH"] = realPath; });
    process.env["PATH"] = fixturePath(shimDir, ":", realPath);
    const startOf = (ps: string) => execFileSync(ps, ["-o", "lstart=", "-p", String(process.pid)], { encoding: "utf8" }).trim();
    const truth = startOf(realPs);
    expect(startOf("ps"), "positive control: the helper's ps is the stand-in, and it names an earlier start than the real one").not.toBe(truth);
    const daemon = await spawnScenarioDaemon(scaffold, { rigBin: bin, timeoutMs: 30_000, stopGraceMs: 500 });
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    killGroup(pid);
    expect(processAlive(pid), "positive control: the fake daemon runs before stop").toBe(true);
    await daemon.stop();
    expect(processAlive(pid), "the daemon was identified as started by this helper and stopped").toBe(false);
    expect(fs.existsSync(scaffold.root), "the scaffold is removed").toBe(false);
  }, 60_000 * MAX_LOAD_SCALE);

  it("stop() verifies against what is found now (the listening port), not only daemon.json: a daemon daemon.json does not name is still stopped", async () => {
    const dir = tempDir();
    // The state file names an unrelated, older process; the real daemon only listens on the port.
    const bystander = longSleeper();
    await new Promise((resolve) => setTimeout(resolve, 1200)); // older than the call, at ps's one-second resolution
    const { bin, pidFile } = fakeRig(dir, { listen: true, statePid: bystander });
    const scaffold = prepareHermeticEnv();
    cleanups.push(() => { scaffold.cleanup(); });
    const daemon = await spawnScenarioDaemon(scaffold, { rigBin: bin, timeoutMs: 30_000, stopGraceMs: 500 });
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    killGroup(pid);
    expect(processAlive(pid), "positive control: the listener runs").toBe(true);
    await daemon.stop();
    expect(processAlive(pid), "the daemon found by its port is stopped").toBe(false);
    expect(processAlive(bystander), "the unrelated process daemon.json names is not").toBe(true);
  }, 60_000 * MAX_LOAD_SCALE);

  it("stop() also stops a replacement the daemon brought up under a new pid (what is found now, not only what was recorded at start)", async () => {
    const dir = tempDir();
    const { bin, pidFile } = fakeRig(dir, { listen: true, respawnOnStop: true });
    const scaffold = prepareHermeticEnv();
    cleanups.push(() => { scaffold.cleanup(); });
    const daemon = await spawnScenarioDaemon(scaffold, { rigBin: bin, timeoutMs: 30_000, stopGraceMs: 500 });
    killGroup(Number(fs.readFileSync(pidFile, "utf8")));
    await daemon.stop();
    const replacement = Number(fs.readFileSync(pidFile + ".replacement", "utf8"));
    killGroup(replacement);
    expect(processAlive(replacement), "the replacement daemon is stopped too").toBe(false);
  }, 60_000 * MAX_LOAD_SCALE);

  it("stop() keeps the scaffold and the watchdog, and throws, when the daemon is still there after the escalation", async () => {
    const dir = tempDir();
    const { bin, pidFile } = fakeRig(dir, { zombie: true }); // a holder no signal can remove
    const scaffold = prepareHermeticEnv();
    cleanups.push(() => { scaffold.cleanup(); });
    const daemon = await spawnScenarioDaemon(scaffold, { rigBin: bin, timeoutMs: 30_000, stopGraceMs: 300 });
    killGroup(Number(fs.readFileSync(pidFile, "utf8")));
    await expect(daemon.stop()).rejects.toThrow(/still alive after stop/);
    const watchdogs = watchdogsFor(scaffold.tmuxSocketPath, "scenario-daemon");
    cleanups.push(() => { for (const w of watchdogs) { try { process.kill(-w, "SIGKILL"); } catch { /* gone */ } } });
    expect(fs.existsSync(scaffold.root), "the scaffold was not deleted").toBe(true);
    expect(watchdogs.length, "the watchdog stays armed").toBeGreaterThan(0);
  }, 60_000 * MAX_LOAD_SCALE);

  // A start that fails after detaching the daemon: found by daemon.json, by the port it listens on, or (Linux) by the
  // scaffold's home in its environment.
  const failedStartCases: { name: string; mode: Mode; skip?: boolean }[] = [
    { name: "daemon.json written", mode: { failStart: true } },
    { name: "no daemon.json, found by its listening port", mode: { failStart: true, writeState: false, listen: true } },
    { name: "no daemon.json and no port, found by the scaffold's home in its environment (Linux)", mode: { failStart: true, writeState: false }, skip: !hasProcFs() },
  ];
  for (const c of failedStartCases) {
    it.skipIf(c.skip === true)(`a \`rig daemon start\` that fails after detaching the daemon (${c.name}) leaves no daemon behind and no watchdog`, async () => {
      const dir = tempDir();
      const { bin, pidFile } = fakeRig(dir, c.mode);
      const scaffold = prepareHermeticEnv();
      cleanups.push(() => { scaffold.cleanup(); });
      await expect(spawnScenarioDaemon(scaffold, { rigBin: bin, timeoutMs: 30_000, stopGraceMs: 500 })).rejects.toThrow(/failed to start/);
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      killGroup(pid);
      expect(processAlive(pid), "the daemon detached by the failed start is stopped").toBe(false);
      expect(watchdogsFor(scaffold.tmuxSocketPath, "scenario-daemon"), "everything was stopped, so the watchdog is disarmed").toEqual([]);
    }, 60_000 * MAX_LOAD_SCALE);
  }

  it("a failed start whose leftover cannot be stopped keeps the watchdog armed (disarm only if no holder survived)", async () => {
    const dir = tempDir();
    // The recorded holder is a zombie: it is alive to kill(0) and ps, and no signal can remove it until its parent reaps it.
    const { bin, pidFile } = fakeRig(dir, { failStart: true, zombie: true });
    const scaffold = prepareHermeticEnv();
    cleanups.push(() => { scaffold.cleanup(); });
    await expect(spawnScenarioDaemon(scaffold, { rigBin: bin, timeoutMs: 30_000, stopGraceMs: 300 })).rejects.toThrow(/failed to start/);
    killGroup(Number(fs.readFileSync(pidFile, "utf8")));
    const watchdogs = watchdogsFor(scaffold.tmuxSocketPath, "scenario-daemon");
    cleanups.push(() => { for (const w of watchdogs) { try { process.kill(-w, "SIGKILL"); } catch { /* gone */ } } });
    expect(watchdogs.length, "a survivor keeps a watchdog armed").toBeGreaterThan(0);
  }, 60_000 * MAX_LOAD_SCALE);

  it("never signals a process that daemon.json names but that is not this scaffold's (a stale or reused pid)", async () => {
    const dir = tempDir();
    const bystander = longSleeper();
    await new Promise((resolve) => setTimeout(resolve, 1200)); // older than the call, at ps's one-second resolution
    const { bin } = fakeRig(dir, { statePid: bystander });
    const scaffold = prepareHermeticEnv();
    cleanups.push(() => { scaffold.cleanup(); });
    // Nothing started by this call is identifiable (the state file names an older process, nothing listens), so the helper
    // refuses rather than guess; it must not have signalled the bystander either way.
    await expect(spawnScenarioDaemon(scaffold, { rigBin: bin, timeoutMs: 30_000, stopGraceMs: 500 })).rejects.toThrow(/cannot be identified/);
    killGroup(Number(fs.readFileSync(path.join(dir, "victim.pid"), "utf8")));
    expect(processAlive(bystander), "the unrelated process named by daemon.json is untouched").toBe(true);
  }, 60_000 * MAX_LOAD_SCALE);

  it("stop() never signals a process that daemon.json names but that started outside the helper's own rig daemon calls (a pid reused mid-test)", async () => {
    const dir = tempDir();
    const { bin, pidFile } = fakeRig(dir, {});
    const scaffold = prepareHermeticEnv();
    cleanups.push(() => { scaffold.cleanup(); });
    const daemon = await spawnScenarioDaemon(scaffold, { rigBin: bin, timeoutMs: 30_000, stopGraceMs: 500 });
    const pid = Number(fs.readFileSync(pidFile, "utf8"));
    killGroup(pid);
    process.kill(-pid, "SIGKILL"); // the daemon dies mid-test
    expect(await waitGone(pid, waitBound(10_000).ms)).toBe(true);
    await sleep(1200); // a later second than the start call's last
    const bystander = longSleeper();
    await sleep(1200); // an earlier second than stop()'s first
    // Its pid recycled into the stale state file.
    fs.writeFileSync(path.join(scaffold.openrigHome, "daemon.json"), JSON.stringify({ pid: bystander, port: 1 }));
    expect(processAlive(bystander), "positive control").toBe(true);
    await daemon.stop();
    expect(processAlive(bystander), "a process started outside every rig daemon call is not the daemon").toBe(true);
  }, 60_000 * MAX_LOAD_SCALE);

  it("refuses to start on a port that already has a listener, starts nothing and never signals that listener", async () => {
    const dir = tempDir();
    const { bin, pidFile } = fakeRig(dir, {});
    const listener = spawn(process.execPath, ["-e", "const s = require('net').createServer().listen(0, '127.0.0.1', () => console.log(s.address().port)); setInterval(() => {}, 1000)"],
      { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    listener.unref();
    killGroup(must(listener.pid));
    const port = await new Promise<number>((resolve) => listener.stdout.once("data", (d: Buffer) => { resolve(Number(d.toString().trim())); }));
    const scaffold = prepareHermeticEnv();
    cleanups.push(() => { scaffold.cleanup(); });
    const started = spawnScenarioDaemon(scaffold, { rigBin: bin, port, timeoutMs: 30_000, stopGraceMs: 500 });
    started.then((d) => cleanups.push(() => { void d.stop(); }), () => { return; });
    await expect(started).rejects.toThrow(/already has a listener/);
    if (fs.existsSync(pidFile)) killGroup(Number(fs.readFileSync(pidFile, "utf8")));
    expect(fs.existsSync(pidFile), "rig daemon start was never run").toBe(false);
    expect(processAlive(must(listener.pid)), "the listener that was there first is untouched").toBe(true);
    expect(watchdogsFor(scaffold.tmuxSocketPath, "scenario-daemon"), "nothing was started, so no watchdog stays").toEqual([]);
  }, 60_000 * MAX_LOAD_SCALE);

  it.skipIf(!hasProcFs())("Linux: a failed start never signals a process that only listens on the port and lacks the scaffold's home", async () => {
    const dir = tempDir();
    const { bin, pidFile } = fakeRig(dir, { failStart: true, writeState: false, foreignListener: true });
    const scaffold = prepareHermeticEnv();
    cleanups.push(() => { scaffold.cleanup(); });
    await expect(spawnScenarioDaemon(scaffold, { rigBin: bin, timeoutMs: 30_000, stopGraceMs: 500 })).rejects.toThrow(/failed to start/);
    const daemonPid = Number(fs.readFileSync(pidFile, "utf8")), foreign = Number(fs.readFileSync(pidFile + ".foreign", "utf8"));
    killGroup(daemonPid);
    killGroup(foreign);
    expect(processAlive(daemonPid), "the daemon the failed start detached (it carries the home) is stopped").toBe(false);
    expect(processAlive(foreign), "the foreign listener is untouched").toBe(true);
  }, 60_000 * MAX_LOAD_SCALE);

  it.skipIf(!hasTmux)("a failed start stops the tmux server the daemon brought up, verified, before it disarms", async () => {
    const dir = tempDir();
    const { bin, pidFile } = fakeRig(dir, { failStart: true, tmuxServer: true });
    const scaffold = prepareHermeticEnv();
    cleanups.push(() => { scaffold.cleanup(); });
    await expect(spawnScenarioDaemon(scaffold, { rigBin: bin, timeoutMs: 30_000, stopGraceMs: 500 })).rejects.toThrow(/failed to start/);
    killGroup(Number(fs.readFileSync(pidFile, "utf8")));
    expect(fs.existsSync(scaffold.tmuxSocketPath), "positive control: the fixture's tmux server was started").toBe(true);
    expect(await tmuxServerPid(scaffold.tmuxSocketPath, scaffold.tmuxEnv), "no tmux server answers on the scaffold's socket").toBeNull();
    expect(watchdogsFor(scaffold.tmuxSocketPath, "scenario-daemon"), "everything was stopped, so the watchdog is disarmed").toEqual([]);
  }, 60_000 * MAX_LOAD_SCALE);

  it.skipIf(!hasTmux)("stop() stops the daemon's tmux server, verified, before it disarms and removes the scaffold", async () => {
    const dir = tempDir();
    const { bin, pidFile } = fakeRig(dir, { tmuxServer: true });
    const scaffold = prepareHermeticEnv();
    cleanups.push(() => { scaffold.cleanup(); });
    const daemon = await spawnScenarioDaemon(scaffold, { rigBin: bin, timeoutMs: 30_000, stopGraceMs: 500 });
    killGroup(Number(fs.readFileSync(pidFile, "utf8")));
    const server = await ownedTmuxServer(scaffold.tmuxSocketPath, scaffold.tmuxEnv);
    expect(server, "positive control: the daemon's tmux server runs").not.toBeNull();
    cleanups.push(() => { if (server !== null && sameProcess(server)) { try { process.kill(server.pid, "SIGKILL"); } catch { /* gone */ } } });
    await daemon.stop();
    expect(server !== null && sameProcess(server), "the tmux server is gone").toBe(false);
    expect(fs.existsSync(scaffold.root)).toBe(false);
  }, 60_000 * MAX_LOAD_SCALE);

  it.skipIf(!hasTmux)("stop() throws and keeps the watchdog and the scaffold when the daemon's tmux server cannot be verified stopped", async () => {
    const dir = tempDir();
    const { bin, pidFile } = fakeRig(dir, { tmuxServer: true });
    const scaffold = prepareHermeticEnv();
    cleanups.push(() => { scaffold.cleanup(); });
    const daemon = await spawnScenarioDaemon(scaffold, { rigBin: bin, timeoutMs: 30_000, stopGraceMs: 500 });
    killGroup(Number(fs.readFileSync(pidFile, "utf8")));
    const server = await ownedTmuxServer(scaffold.tmuxSocketPath, scaffold.tmuxEnv);
    if (server === null) throw new Error("positive control: the daemon's tmux server runs");
    // Runs last: whatever the code under test did, this row's server does not outlive it.
    cleanups.push(() => { if (sameProcess(server)) { try { process.kill(server.pid, "SIGKILL"); } catch { /* gone */ } } });
    process.kill(server.pid, "SIGSTOP");
    cleanups.push(() => { try { process.kill(server.pid, "SIGCONT"); } catch { /* gone */ } });
    await expect(daemon.stop()).rejects.toThrow(/cannot be verified stopped/);
    const watchdogs = watchdogsFor(scaffold.tmuxSocketPath, "scenario-daemon").filter((pid) => pid !== server.pid);
    cleanups.push(() => { for (const w of watchdogs) { try { process.kill(-w, "SIGKILL"); } catch { /* gone */ } } });
    expect(watchdogs.length, "the watchdog stays armed").toBeGreaterThan(0);
    expect(fs.existsSync(scaffold.root), "the scaffold was not deleted").toBe(true);
  }, 90_000 * MAX_LOAD_SCALE);
});

// ---- OF-274: what the watchdog may signal is bounded ----------------------------------------------------------------------------------------------------------------------------
// Incident, 2026-11-07 18:27 local: a mutant of the macOS env selector (`index(...) > 0` -> `>= 0`, always true) made the watchdog TERM and then KILL every process `ps -axE` listed, loginwindow
// included, and ended the laptop's login session. Production consequence: a selector that widens, for any reason, must not be able to reach a process the test did not start. The watchdog now
// refuses (a) any process that started before its owner, (b) pid 1 and the ancestors of itself and of the owner, and (c) a sweep that selects more than a cap, signalling none and writing one line
// to stderr. Entrypoint: reapWhenOwnerDies, armed by hc-scratch.ts, hermetic-env.ts and scenario-daemon.ts on every test that starts a core, a tmux server or a daemon.
// These rows run on Linux only (they use /proc and, for the macOS clock, `ps -o lstart=` under startSource "ps"); the macOS selector itself is covered only by the shared bound (argued, not measured).
// They kill only processes they start. A MUTANT of the kill code must never be run against this file on a host: only inside a container with its own PID namespace (the rows print the process count).
const nap = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** A plain `sleep 600` (no shell around it), detached, with `env` added; killed at cleanup. */
function plainSleeper(env: Record<string, string> = {}): number {
  const child = spawn("sleep", ["600"], { detached: true, stdio: "ignore", env: { ...process.env, ...env } });
  child.unref();
  const pid = must(child.pid);
  cleanups.push(() => { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } });
  return pid;
}
const fixtureEntry = () => `OF274_FIXTURE=${String(process.pid)}-${String(Date.now())}-${String(++counter)}`;
const asEnv = (entry: string): Record<string, string> => ({ [entry.slice(0, entry.indexOf("="))]: entry.slice(entry.indexOf("=") + 1) });
const pgidOf = (pid: number): number => Number(execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).trim());
/** Waits until the watchdog (the group leader `pid`) has ended: its last act is the group kill. */
const watchdogEnded = (pid: number) => waitGone(pid, waitBound(40_000).ms);

describe("OF-274: the lstart parser the watchdog uses off Linux (pure awk, no process is touched)", () => {
  const run = (line: string): string => execFileSync("awk", [LSTART_TO_SECONDS_AWK], { input: line + "\n", encoding: "utf8" }).trim();
  const civil = (y: number, mo: number, d: number, h: number, mi: number, s: number) => String(Date.UTC(y, mo - 1, d, h, mi, s) / 1000);
  it.each([
    ["Sat Nov  7 18:27:03 2026", civil(2026, 11, 7, 18, 27, 3)],           // macOS pads a one-digit day with a second space
    ["Sat Nov 14 18:27:03 2026", civil(2026, 11, 14, 18, 27, 3)],
    ["Thu Feb 29 12:00:00 2024", civil(2024, 2, 29, 12, 0, 0)],            // a leap day
    ["Mon Mar  1 00:00:00 2100", civil(2100, 3, 1, 0, 0, 0)],              // 2100 is not a leap year
    ["Fri Dec 31 23:59:59 1999", civil(1999, 12, 31, 23, 59, 59)],
    ["Thu Jan  1 00:00:00 1970", "0"],
  ])("%s", (line, seconds) => { expect(run(line)).toBe(seconds); });
  it("orders a later second after an earlier one, and the same second equal", () => {
    expect(Number(run("Sat Nov  7 18:27:04 2026"))).toBe(Number(run("Sat Nov  7 18:27:03 2026")) + 1);
    expect(run("Sat Nov  7 18:27:03 2026")).toBe(run("Sat Nov  7 18:27:03 2026"));
  });
  it.each([["a locale's month name", "sam. nov.  7 18:27:03 2026"], ["no year", "Sat Nov  7 18:27:03"], ["a bad time", "Sat Nov  7 18:27 2026"], ["junk", "not a date at all"], ["empty", ""]])(
    "prints nothing for %s, so the watchdog refuses", (_name, line) => { expect(run(line)).toBe(""); });
});

describe.skipIf(!hasProcFs())("OF-274: the watchdog's bound", () => {
  for (const source of ["proc", "ps"] as const) {
    it(`(${source} clock) never signals a process that started before the owner, and does signal one that started after it, the same second included`, async () => {
      const entry = fixtureEntry(), env = asEnv(entry);
      const older = plainSleeper(env);
      await nap(source === "ps" ? 1200 : 150);   // lstart has second granularity
      const owner = plainSleeper();
      const newer = plainSleeper(env);           // started right after the owner: the same second on the ps clock
      const reaper = reapWhenOwnerDies({ ownerPid: owner, environ: [entry], startSource: source });
      cleanups.push(() => { reaper.disarm(); });
      process.kill(owner, "SIGKILL");
      expect(await waitGone(newer, waitBound(30_000).ms), "the newer carrier of the entry is stopped").toBe(true);
      expect(await watchdogEnded(reaper.pid), "the watchdog has finished its TERM and KILL sweeps").toBe(true);
      expect(processAlive(older), "the carrier that predates the owner is never signalled").toBe(true);
    }, 90_000 * MAX_LOAD_SCALE);
  }

  it("never signals an ancestor of the owner, even one the clock allows (same second) and that carries the entry; its non-ancestor sibling is signalled", async () => {
    while (Date.now() % 1000 > 150) await nap(20);   // start everything inside one second, so only the ancestor rule can protect the parent
    const entry = fixtureEntry(), env = asEnv(entry);
    const parent = spawn("/bin/sh", ["-c", "sleep 600 & echo $!; wait $!; while :; do sleep 1; done"], { detached: true, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, ...env } });
    cleanups.push(() => { try { process.kill(-must(parent.pid), "SIGKILL"); } catch { /* gone */ } });
    const owner = await new Promise<number>((resolve) => parent.stdout.once("data", (d: Buffer) => { resolve(Number(d.toString().trim())); }));
    const sibling = plainSleeper(env);
    const reaper = reapWhenOwnerDies({ ownerPid: owner, environ: [entry], startSource: "ps" });
    cleanups.push(() => { reaper.disarm(); });
    process.kill(owner, "SIGKILL");
    expect(await waitGone(sibling, waitBound(30_000).ms), "positive control: a same-second carrier that is no ancestor is stopped").toBe(true);
    expect(await watchdogEnded(reaper.pid)).toBe(true);
    expect(processAlive(must(parent.pid)), "the owner's parent, which carries the entry, is an ancestor and is never signalled").toBe(true);
  }, 90_000 * MAX_LOAD_SCALE);

  // NON-BITING guard check (OF-274 review N4): inside a container the kernel ignores signals sent to the namespace's init, so this row stays green even with every pid-1 guard removed
  // (measured by the reviewer: M4b). It records that pid 1 survives an armed watchdog; the row below pins the DECISION for pid 1, which is what can fail.
  it.skipIf(!fs.existsSync("/.dockerenv"))("non-biting: pid 1 recorded by identity is still there after the watchdog ran (container only; the decision itself is pinned by the gate row)", async () => {
    const owner = plainSleeper();
    const init = identity(1);
    const reaper = reapWhenOwnerDies({ ownerPid: owner, identities: [init] });
    cleanups.push(() => { reaper.disarm(); });
    process.kill(owner, "SIGKILL");
    expect(await watchdogEnded(reaper.pid)).toBe(true);
    expect(identityOf(1), "pid 1 is still the recorded process (read through ps, which works whoever owns pid 1)").toEqual(init);
  }, 90_000 * MAX_LOAD_SCALE);

  it("a sweep that selects more than the cap signals none and writes one line to stderr per sweep; at exactly the cap it signals all", async () => {
    const run = async (cap: number) => {
      const entry = fixtureEntry(), env = asEnv(entry);
      const owner = plainSleeper();
      const carriers = [1, 2, 3, 4].map(() => plainSleeper(env));
      const errFile = path.join(tempDir(), "stderr");
      const fd = fs.openSync(errFile, "w");
      const reaper = reapWhenOwnerDies({ ownerPid: owner, environ: [entry], maxSelected: cap, stderrFd: fd });
      cleanups.push(() => { reaper.disarm(); });
      process.kill(owner, "SIGKILL");
      expect(await watchdogEnded(reaper.pid)).toBe(true);
      fs.closeSync(fd);
      return { alive: carriers.map(processAlive), lines: fs.readFileSync(errFile, "utf8").split("\n").filter(Boolean) };
    };
    const over = await run(3);
    expect(over.alive, "four carriers, cap 3: none signalled").toEqual([true, true, true, true]);
    expect(over.lines.length, "one line for the TERM sweep and one for the KILL sweep").toBe(2);
    expect(over.lines[0]).toBe("reaper: 4 processes selected for TERM, more than the cap of 3; signalling none");
    expect(over.lines[1]).toBe("reaper: 4 processes selected for KILL, more than the cap of 3; signalling none");
    const exact = await run(4);
    expect(exact.alive, "four carriers, cap 4: all signalled").toEqual([false, false, false, false]);
    expect(exact.lines).toEqual([]);
  }, 120_000 * MAX_LOAD_SCALE);

  // This row tests SELECTION, not the cap: the 40 bystanders carry no entry, so a correct selector never picks them (the cap is pinned by the cap row alone). It is the row that fails when a
  // widened selector with the cap removed signals processes that started after the owner (mutant C4).
  it("selects only the carrier: 40 bystanders that started after the owner and do not carry the entry are left alone", async () => {
    const entry = fixtureEntry();
    const owner = plainSleeper();
    const bystanders = Array.from({ length: 40 }, () => plainSleeper());
    const carrier = plainSleeper(asEnv(entry));
    const reaper = reapWhenOwnerDies({ ownerPid: owner, environ: [entry] });
    cleanups.push(() => { reaper.disarm(); });
    console.log(`OF274 PIDNS processes visible: ${execFileSync("sh", ["-c", "ps -e | wc -l"], { encoding: "utf8" }).trim()}`);
    process.kill(owner, "SIGKILL");
    expect(await waitGone(carrier, waitBound(30_000).ms), "the carrier is stopped").toBe(true);
    expect(await watchdogEnded(reaper.pid)).toBe(true);
    expect(bystanders.map(processAlive).every(Boolean), "none of the 40 bystanders, all newer than the owner, was signalled").toBe(true);
  }, 90_000 * MAX_LOAD_SCALE);

  it("the gate refuses pid 1 even when the clock would allow it, and allows an ordinary newer process (the decision, checked without signalling anything)", () => {
    const sleeper = plainSleeper();
    const prefix = WATCHDOG.slice(0, WATCHDOG.indexOf('while kill -0 "$owner"'));   // the definitions: protected, startkey, may_signal
    const decide = (pid: number, armed = "") => spawnSync("sh", ["-c", `${prefix}\nownerkey=0\nmay_signal ${String(pid)}; echo $?`, "gate", "1", "0", "proc", "32", armed], { encoding: "utf8" }).stdout.trim();
    expect(decide(sleeper), "positive control: ownerkey 0 lets any live process through the clock").toBe("0");
    expect(decide(1), "pid 1 is refused although its start key passes the clock").toBe("1");
    expect(decide(sleeper, String(sleeper)), "a pid in the armed (ancestor) list is refused").toBe("1");
  });

  it("an ancestor of the ARMING process is never signalled, even when the owner is a stranger to its lineage (same second, so only the chain protects it)", async () => {
    while (Date.now() % 1000 > 150) await nap(20);
    const entry = fixtureEntry(), env = asEnv(entry);
    const armer = spawn("/bin/sh", ["-c", "while :; do sleep 1; done"], { detached: true, stdio: "ignore", env: { ...process.env, ...env } });
    cleanups.push(() => { try { process.kill(-must(armer.pid), "SIGKILL"); } catch { /* gone */ } });
    const owner = plainSleeper();   // a stranger: neither the armer nor its descendant
    const sibling = plainSleeper(env);
    const reaper = reapWhenOwnerDies({ ownerPid: owner, armerPid: must(armer.pid), environ: [entry], startSource: "ps" });
    cleanups.push(() => { reaper.disarm(); });
    process.kill(owner, "SIGKILL");
    expect(await waitGone(sibling, waitBound(30_000).ms), "positive control: a same-second carrier that is no ancestor is stopped").toBe(true);
    expect(await watchdogEnded(reaper.pid)).toBe(true);
    expect(processAlive(must(armer.pid)), "the arming process, which carries the entry, is protected by its own chain").toBe(true);
  }, 90_000 * MAX_LOAD_SCALE);

  describe("a failed parent read while building an ancestor chain refuses to arm (the macOS ps path, run on Linux through the ps seam)", () => {
    const realPs = execFileSync("sh", ["-c", "command -v ps"], { encoding: "utf8" }).trim();
    /** Arms with a `ps` that fails `-o ppid=` for `failPid` only, everything else real; returns what happened. */
    const armWithFailingPpid = (failPid: number, targets: { ownerPid: number; armerPid?: number }) => {
      const dir = tempDir();
      fs.writeFileSync(path.join(dir, "ps"), `#!/bin/sh\ncase "$*" in *ppid=*"-p ${String(failPid)}") exit 1 ;; esac\nexec ${realPs} "$@"\n`, { mode: 0o755 });
      const saved = process.env["PATH"];
      process.env["PATH"] = fixturePath(dir, ":", saved);
      try { return reapWhenOwnerDies({ ...targets, environ: [fixtureEntry()], startSource: "ps" }); } finally { process.env["PATH"] = saved; }
    };
    it("the owner's chain", () => {
      const owner = plainSleeper();
      expect(() => armWithFailingPpid(owner, { ownerPid: owner })).toThrow(/cannot read the parent of pid \d+ \(while building the ancestors of pid \d+\)/);
      const control = armWithFailingPpid(-1, { ownerPid: owner });   // positive control: a ps that fails for no pid arms
      cleanups.push(() => { control.disarm(); });
    });
    it("the arming process's chain", () => {
      const owner = plainSleeper(), armer = plainSleeper();
      expect(() => armWithFailingPpid(armer, { ownerPid: owner, armerPid: armer })).toThrow(/cannot read the parent of pid \d+/);
    });
  });

  // OF-274 follow-up (release 73, Sparky host suite): the cap row counted 952 stderr lines, not 2. The Linux selector opened `/proc/<pid>/environ` as `tr < "$e" 2>/dev/null`: the shell
  // processes redirections left to right, so when the input cannot be opened (another user's process: EACCES; one that exited after the glob: ENOENT) its "cannot open" message went to
  // the still-open stderr before 2>/dev/null applied. On a host with ~1000 processes of other users that is hundreds of lines per sweep, twice. Production consequence: the one line a
  // refused sweep writes (the only sign that the cap fired) is buried in noise, and a test that counts lines fails on a busy host while passing in a container with only its own processes.
  // This row drives the very function the selector uses, on inputs that cannot be opened, and needs no other user's process.
  it("reading a process's environment writes nothing to stderr when the file cannot be opened (missing, or unreadable), and still finds an entry in a readable one", () => {
    const def = /^envhas\(\) \{.*\}$/m.exec(WATCHDOG)?.[0];
    expect(def, "the watchdog defines envhas() on one line").toBeDefined();
    if (def === undefined) throw new Error("watchdog envhas definition missing");
    const dir = tempDir();
    const readable = path.join(dir, "environ"), locked = path.join(dir, "locked");
    fs.writeFileSync(readable, "A=1\0B=2\0");
    fs.writeFileSync(locked, "B=2\0", { mode: 0o000 });
    // workspaces-cvt: envhas ENTRY FILE... prints the files that hold ENTRY (one grep for every process); the stderr rule is unchanged.
    const run = (file: string, entry: string) => spawnSync("sh", ["-c", `${def}\nenvhas "$2" "$1"`, "w", file, entry], { encoding: "utf8" });
    const found = run(readable, "B=2"), absent = run(readable, "C=3"), missing = run(path.join(dir, "gone"), "B=2");
    expect([found.status, absent.status], "positive controls: a readable file is searched").toEqual([0, 1]);
    expect([found.stdout, absent.stdout], "it names the file that holds the entry, and only that one").toEqual([`${readable}\n`, ""]);
    expect(run(readable, "B").status, "a whole record only: a prefix is not the entry").toBe(1);
    expect(missing.status).not.toBe(0);
    expect(missing.stderr, "a file that does not exist").toBe("");
    if (process.getuid?.() !== 0) {   // root can open a mode-000 file
      const refused = run(locked, "B=2");
      expect(refused.status).not.toBe(0);
      expect(refused.stderr, "a file that exists and cannot be opened").toBe("");
    }
  });

  it("the watchdog is the leader of its own process group, which is not the test's", () => {
    const owner = plainSleeper();
    const reaper = reapWhenOwnerDies({ ownerPid: owner, identities: [] });
    cleanups.push(() => { reaper.disarm(); });
    expect(pgidOf(reaper.pid)).toBe(reaper.pid);
    expect(pgidOf(reaper.pid)).not.toBe(pgidOf(process.pid));
  });

  it("run as a member of someone else's group (not its leader), the watchdog ends without killing that group", async () => {
    const owner = plainSleeper();
    const outer = spawn("/bin/sh", ["-c", 'sleep 600 & echo $!; /bin/sh -c "$WD" reaper:g "$OWNER" "$TOK" proc 32 ""; echo done'],
      { detached: true, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, WD: WATCHDOG, OWNER: String(owner), TOK: startToken(owner, "proc") } });
    cleanups.push(() => { try { process.kill(-must(outer.pid), "SIGKILL"); } catch { /* gone */ } });
    let out = "";
    outer.stdout.on("data", (d: Buffer) => { out += d.toString(); });
    await nap(500);
    process.kill(owner, "SIGKILL");
    for (let i = 0; i < 200 && !out.includes("done"); i++) await nap(100);
    const canary = Number(out.split("\n")[0]);
    expect(out, "the outer shell got past the watchdog").toContain("done");
    expect(processAlive(canary), "the canary in the outer group survives the watchdog's last line").toBe(true);
  }, 60_000 * MAX_LOAD_SCALE);

  it("is not armed when the owner's start time cannot be read", () => {
    const gone = spawn("true", [], { stdio: "ignore" });
    return new Promise<void>((resolve) => gone.once("exit", () => {
      expect(() => reapWhenOwnerDies({ ownerPid: must(gone.pid), environ: [fixtureEntry()] })).toThrow(/cannot read the start time of the owner/);
      resolve();
    }));
  });

  it("a watchdog given no usable owner start signals nothing", async () => {
    const entry = fixtureEntry();
    const owner = plainSleeper();
    const carrier = plainSleeper(asEnv(entry));
    const wd = spawn("/bin/sh", ["-c", WATCHDOG, "reaper:nokey", String(owner), "", "proc", "32", "", "env", entry], { detached: true, stdio: "ignore" });
    wd.unref();
    cleanups.push(() => { try { process.kill(-must(wd.pid), "SIGKILL"); } catch { /* gone */ } });
    process.kill(owner, "SIGKILL");
    expect(await watchdogEnded(must(wd.pid))).toBe(true);
    expect(processAlive(carrier)).toBe(true);
  }, 60_000 * MAX_LOAD_SCALE);
});

// workspaces-o9o.90: a stopped run is killed as a TREE (a tool's stop walks the worker's descendants by parent link and kills
// each). A private hc core's server is not in that tree (`hc server start` daemonizes it), so it survives; a watchdog that is
// still the worker's child dies with the tree, and nothing reaps the core. Measured on sparky 2026-11-17: 31 scratch cores left
// with no watchdog, each root still holding its run's registry entry. The watchdog must leave the tree as the core does.
describe("a run stopped as a whole tree still reaps what left the tree (workspaces-o9o.90)", () => {
  it("killing every descendant of the worker by parent link leaves no victim behind", async () => {
    const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./fixtures/reaper-tree-kill-child.ts", import.meta.url))],
      { stdio: ["ignore", "pipe", "inherit"] });
    cleanups.push(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } });
    const victimPid = await new Promise<number>((resolve, reject) => {
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString();
        const m = /READY (\d+)/.exec(out);
        if (m) resolve(Number(m[1]));
      });
      child.once("exit", (code) => { reject(new Error(`fixture exited ${fixtureNumberText(code)} before READY`)); });
    });
    const victim = identity(victimPid);
    cleanups.push(() => { if (sameProcess(victim)) { try { process.kill(victim.pid, "SIGKILL"); } catch { /* gone */ } } });
    expect(sameProcess(victim), "positive control: the victim runs while its worker lives").toBe(true);
    const parents: Map<number, number> = new Map();
    for (const line of execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).split("\n")) {
      const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
      if (m) parents.set(Number(m[1]), Number(m[2]));
    }
    const tree = [must(child.pid)];
    for (let grew = true; grew;) {
      grew = false;
      for (const [pid, ppid] of parents) if (!tree.includes(pid) && tree.includes(ppid)) { tree.push(pid); grew = true; }
    }
    expect(tree, "the victim is outside the worker's tree, as a daemonized core is").not.toContain(victim.pid);
    for (const pid of tree) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
    expect(await waitGone(victim.pid, waitBound(30_000).ms), "the victim is reaped after the worker's whole tree was killed").toBe(true);
  }, 90_000 * MAX_LOAD_SCALE);
});
