// workspaces-l6g3 (b) F1 (verify-sec): asking for a pane's pid answers three ways: the pid, "gone" (the terminal server positively said the pane is not there) or
// "unknown" (it could not be asked). The adapters translate; the sweep's classification never reads a failed read as gone.
import { describe, expect, it } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { HcIdentity } from "../src/adapters/hc-identity.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { HcUnavailableError } from "../src/adapters/hc-client.js";
import { classifyClaudePane, type NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { FakeHc, notFound, terminal } from "./helpers/hc-fake-client.js";
import { SEAT_LABEL } from "../src/adapters/hc-host.js";

const tmuxWith = (exec: () => Promise<string>) => new TmuxAdapter(exec);
const getting = (t: ReturnType<typeof terminal> | (() => unknown)) => ({ "terminal.get": typeof t === "function" ? t : () => t });
const seat = (extra: Parameters<typeof terminal>[0] = {}) => terminal({ ...extra, labels: { [SEAT_LABEL]: "a@r" } });

describe("TmuxAdapter.readPanePid", () => {
  it("reads the pid", async () => {
    await expect(tmuxWith(() => Promise.resolve("4242\n")).readPanePid("a@r")).resolves.toEqual({ state: "pid", pid: 4242 });
  });
  it("reads gone only when tmux says the pane or the session is not there", async () => {
    for (const message of ["can't find pane: %9", "can't find session: a@r", "no current target"]) {
      await expect(tmuxWith(() => Promise.reject(new Error(message))).readPanePid("a@r"), message).resolves.toEqual({ state: "gone" });
    }
  });
  // l6g3 (b) F1 re-review: gone is a CLEAN not-found. A message that also carries an uncertainty marker (permission, transport) is unknown, whatever else it says.
  it("reads unknown when a not-found message also carries a permission or transport marker", async () => {
    for (const message of [
      "can't find session: a@r: operation not permitted",
      "can't find pane: %9 (permission denied)",
      "can't find session: a@r EACCES",
      "can't find pane: %9 EPERM",
      "can't find session: a@r; no server running on /tmp/tmux-1000/default",
      "can't find session: a@r; no server running",
      "can't find session: a@r; error connecting to /tmp/tmux-1000/default (Connection refused)",
      "no current target (error connecting to /tmp/tmux-1000/default (No such file or directory))",
    ]) {
      await expect(tmuxWith(() => Promise.reject(new Error(message))).readPanePid("a@r"), message).resolves.toEqual({ state: "unknown" });
    }
  });
  // l6g3 (b) F1, third round: gone is the clean, authoritative not-found, not "no known failure marker". A timeout or a spawn error that mentions a
  // not-found phrase, and an outer failure whose clean not-found sits in the kept stderr, are unknown too.
  const execFailed = (stderr: string, extra: Record<string, unknown> = {}) =>
    Object.assign(new Error(`Command failed: tmux display-message -p -t 'a@r' "#{pane_pid}"\n${stderr}`), { execStderr: stderr, code: 1, ...extra });
  it("reads unknown when a timeout or spawn failure carries a not-found phrase", async () => {
    for (const message of [
      "timed out: can't find session: worker@fixture",
      "spawn tmux ENOENT: can't find session: worker@fixture",
      "spawn tmux EAGAIN: can't find pane: %9",
      "killed: can't find pane: %9",
      "can't find session: worker@fixture (timed out)",
    ]) await expect(tmuxWith(() => Promise.reject(new Error(message))).readPanePid("a@r"), message).resolves.toEqual({ state: "unknown" });
  });
  it("reads unknown when the outer failure is not tmux's answer but the kept stderr is a clean not-found (the split shape)", async () => {
    const clean = "can't find session: worker@fixture";
    for (const [name, error] of [
      ["timeout", Object.assign(new Error("timed out"), { execStderr: clean })],
      ["permission", Object.assign(new Error("permission denied"), { execStderr: clean })],
      ["spawn", Object.assign(new Error("spawn tmux ENOENT"), { execStderr: clean })],
      ["signalled", execFailed(clean, { signal: "SIGTERM", code: null })],
      ["killed", execFailed(clean, { killed: true })],
      ["spawn code", execFailed(clean, { code: "ENOENT" })],
      ["exit status 2", execFailed(clean, { code: 2 })],
      ["stderr says more", execFailed(`${clean}; no server running`)],
    ] as const) await expect(tmuxWith(() => Promise.reject(error)).readPanePid("a@r"), name).resolves.toEqual({ state: "unknown" });
  });
  it("reads unknown when a clean not-found line comes with another line that is not (every line must be the not-found answer)", async () => {
    const clean = "can't find session: worker@fixture";
    for (const [name, error] of [
      ["stderr: failure after", execFailed(`${clean}\nno server running on /tmp/tmux-1000/default`)],
      ["stderr: failure before", execFailed(`error connecting to /tmp/tmux-1000/default (Connection refused)\n${clean}`)],
      ["message only: failure after", new Error(`Command failed: tmux display-message\n${clean}\nrequest timed out`)],
      ["message only: failure before", new Error(`permission denied\n${clean}`)],
    ] as const) await expect(tmuxWith(() => Promise.reject(error)).readPanePid("a@r"), name).resolves.toEqual({ state: "unknown" });
  });
  it("reads gone for tmux's clean not-found, plain or as a real exec failure", async () => {
    for (const [name, error] of [
      ["plain", new Error("can't find session: worker@fixture")],
      ["exec failure, stderr kept apart", execFailed("can't find pane: %9")],
      ["exec failure, message only", new Error("Command failed: tmux display-message -p -t 'a@r' \"#{pane_pid}\"\ncan't find pane: %9")],
      ["exec failure, status absent", execFailed("can't find session: worker@fixture", { code: undefined })],
    ] as const) await expect(tmuxWith(() => Promise.reject(error)).readPanePid("a@r"), name).resolves.toEqual({ state: "gone" });
  });
  it("reads a pid only from clean digits", async () => {
    for (const out of ["4242junk", "42 43", "4242.5", "0x10", "1e3", "+4242", "4242\n4243"]) {
      await expect(tmuxWith(() => Promise.resolve(out)).readPanePid("a@r"), out).resolves.toEqual({ state: "unknown" });
    }
    await expect(tmuxWith(() => Promise.resolve("  4242 \n")).readPanePid("a@r")).resolves.toEqual({ state: "pid", pid: 4242 });
  });
  it("reads unknown for every other failure and for an answer that is not a pid", async () => {
    for (const message of ["spawn tmux ENOENT", "timed out", "server exited unexpectedly", "no server running on /tmp/tmux-1000/default"]) {
      await expect(tmuxWith(() => Promise.reject(new Error(message))).readPanePid("a@r"), message).resolves.toEqual({ state: "unknown" });
    }
    for (const out of ["", "not a pid", "0", "-3"]) await expect(tmuxWith(() => Promise.resolve(out)).readPanePid("a@r"), out).resolves.toEqual({ state: "unknown" });
  });
});

describe("HcIdentity.readPanePid", () => {
  it("reads the pid of a live terminal", async () => {
    await expect(new HcIdentity(new FakeHc(getting(seat({ pid: 777 }))), { clock: systemClock, monotonicClock: nodeMonotonicClock }).readPanePid("t1")).resolves.toEqual({ state: "pid", pid: 777 });
  });
  it("reads gone when hc says the terminal is not there, or it has finished", async () => {
    await expect(new HcIdentity(new FakeHc(getting(() => { throw notFound(); })), { clock: systemClock, monotonicClock: nodeMonotonicClock }).readPanePid("t1")).resolves.toEqual({ state: "gone" });
    await expect(new HcIdentity(new FakeHc(getting(seat({ state: "finished", pid: 777, foreground: null }))), { clock: systemClock, monotonicClock: nodeMonotonicClock }).readPanePid("t1")).resolves.toEqual({ state: "gone" });
  });
  it("reads unknown when the core cannot be asked, or a live terminal shows no pid", async () => {
    await expect(new HcIdentity(new FakeHc(getting(() => { throw new HcUnavailableError("down"); })), { clock: systemClock, monotonicClock: nodeMonotonicClock }).readPanePid("t1")).resolves.toEqual({ state: "unknown" });
    for (const pid of [null, 0, -1]) await expect(new HcIdentity(new FakeHc(getting(seat({ pid }))), { clock: systemClock, monotonicClock: nodeMonotonicClock }).readPanePid("t1"), String(pid)).resolves.toEqual({ state: "unknown" });
  });
});

describe("classifyClaudePane over a pane read", () => {
  const rows: NativeProcessRow[] = [{ pid: 10, ppid: 1, pgid: 10, tpgid: 11, executableName: "zsh", command: "-zsh", startedAt: "Sun Oct  4 15:21:03 2026" }];
  const classify = (read: Awaited<ReturnType<TmuxAdapter["readPanePid"]>> | "throws") => classifyClaudePane({
    target: "worker@rig",
    tmux: { readPanePid: () => (read === "throws" ? Promise.reject(new Error("tmux down")) : Promise.resolve(read)) },
    listProcesses: () => rows,
  });
  it("a pane read that could not be made is unknown, never gone", async () => {
    await expect(classify({ state: "unknown" })).resolves.toBe("unknown");
    await expect(classify("throws")).resolves.toBe("unknown");
  });
  it("a pane the terminal server says is not there is gone", async () => {
    await expect(classify({ state: "gone" })).resolves.toBe("gone");
  });
  // l6g3 (b) F1: the classifier over the REAL adapter read: a transport failure that mentions a not-found phrase is unknown downstream too.
  const viaAdapter = (error: Error) => classifyClaudePane({ target: "worker@rig", tmux: new TmuxAdapter(() => Promise.reject(error)), listProcesses: () => rows });
  it("a timeout or spawn failure carrying a not-found phrase is unknown at the classifier", async () => {
    for (const message of ["timed out: can't find session: worker@fixture", "spawn tmux ENOENT: can't find session: worker@fixture"]) {
      await expect(viaAdapter(new Error(message)), message).resolves.toBe("unknown");
    }
  });
  it("the split shape (outer timeout or permission, clean not-found in the kept stderr) is unknown at the classifier", async () => {
    for (const outer of ["timed out", "permission denied"]) {
      await expect(viaAdapter(Object.assign(new Error(outer), { execStderr: "can't find session: worker@fixture" })), outer).resolves.toBe("unknown");
    }
  });
  it("tmux's clean not-found is gone at the classifier", async () => {
    await expect(viaAdapter(new Error("can't find session: worker@fixture"))).resolves.toBe("gone");
  });
});
