// workspaces-43k2.68 (census rows 9-12): a Codex process records its thread into ITS OWN CODEX_HOME. A launched seat runs with CODEX_HOME =
// its seat home, so the logs row that joins its pid to its thread is there, and in no other home. The resolver as startup composes it
// (startup.ts:821, :3541; resume-metadata refresher; runtime adapter: each now handed codexHomeResolverOf), with the host's real process
// table and the real logs store, must find it whether or not the daemon itself has a CODEX_HOME. The RED at base runs through the
// daemon's own composition (codex-process-home-wiring.test.ts); this file pins the resolver rule.
//
// A real process, started with its own HOME and CODEX_HOME (the shape a seat process has), stands for the seat's codex; its Codex records
// are written in its CODEX_HOME only. Its HOME has no .codex. Not proven here: a real Codex writing those records.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { CodexThreadIdResolver, codexHomeOfEnvironment, codexHomeResolverOf, homeResolverOf } from "../src/domain/codex-thread-id.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { createNodeProcessTable } from "../src/adapters/node-process-table.js";
import { sqliteCodexThreadLogStore } from "../src/adapters/sqlite-codex-thread-log-store.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { must } from "./helpers/must.js";

const THREAD = "019c0000-0000-7000-8000-00068procwhom";

let scratch: string;
let seat: ChildProcess;
let pid: number;
let startedAt: string;

beforeAll(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "k68-proc-home-"));
  const processHome = path.join(scratch, "operator-home");  // HOME of the seat process: no .codex in it
  const seatHome = path.join(scratch, "codex-seats", "cx@r");  // the seat's own CODEX_HOME
  fs.mkdirSync(processHome, { recursive: true });
  fs.mkdirSync(seatHome, { recursive: true });
  seat = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120_000)"], { stdio: "ignore", env: { PATH: "/usr/bin:/bin", HOME: processHome, CODEX_HOME: seatHome } });
  if (seat.pid === undefined) throw new Error("the seat process did not start");
  pid = seat.pid;
  startedAt = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).trim();

  const logs = new Database(path.join(seatHome, "logs_1.sqlite"));
  logs.exec("CREATE TABLE logs (id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER, process_uuid TEXT, thread_id TEXT)");
  logs.prepare("INSERT INTO logs (ts, ts_nanos, process_uuid, thread_id) VALUES (?, 0, ?, ?)").run(Math.floor(Date.now() / 1000) + 3600, `pid:${String(pid)}:k68`, THREAD);
  logs.close();
  const state = new Database(path.join(seatHome, "state_5.sqlite"));
  state.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT, rollout_path TEXT)");
  state.prepare("INSERT INTO threads (id, source, rollout_path) VALUES (?, 'cli', ?)").run(THREAD, path.join(seatHome, "rollout.jsonl"));
  state.close();
});

afterAll(() => {
  if (seat.exitCode === null) seat.kill("SIGKILL");
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("43k2.68: the thread of a Codex process is read in that process's own CODEX_HOME", () => {
  const daemonHome = () => path.join(scratch, "daemon-home");  // the daemon user's HOME: no .codex in it either

  it("positive control: a process with no CODEX_HOME, its records in its HOME/.codex, resolves (the fixture and the real table work)", async () => {
    const home = path.join(scratch, "legacy-home");
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    const legacy = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120_000)"], { stdio: "ignore", env: { PATH: "/usr/bin:/bin", HOME: home } });
    try {
      const legacyPid = must(legacy.pid);
      const legacyStart = execFileSync("ps", ["-o", "lstart=", "-p", String(legacyPid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).trim();
      const thread = "019c0000-0000-7000-8000-0068legacyhm";
      const logs = new Database(path.join(home, ".codex", "logs_1.sqlite"));
      logs.exec("CREATE TABLE logs (id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER, process_uuid TEXT, thread_id TEXT)");
      logs.prepare("INSERT INTO logs (ts, ts_nanos, process_uuid, thread_id) VALUES (?, 0, ?, ?)").run(Math.floor(Date.now() / 1000) + 3600, `pid:${String(legacyPid)}:k68`, thread);
      logs.close();
      const state = new Database(path.join(home, ".codex", "state_5.sqlite"));
      state.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT, rollout_path TEXT)");
      state.prepare("INSERT INTO threads (id, source, rollout_path) VALUES (?, 'cli', ?)").run(thread, path.join(home, "rollout.jsonl"));
      state.close();
      const resolver = new CodexThreadIdResolver({
        host: fixedHostEnvironment(), defaultHome: daemonHome(), resolveHomeDirByPid: homeResolverOf(createNodeProcessTable()), logStore: sqliteCodexThreadLogStore, clock: systemClock, monotonicClock: nodeMonotonicClock,
      });
      expect(await resolver.resolve(legacyPid, legacyStart)).toBe(thread);
    } finally {
      if (legacy.exitCode === null) legacy.kill("SIGKILL");
    }
  });

  it("with no CODEX_HOME of the daemon's own", async () => {
    const table = createNodeProcessTable();
    const resolver = new CodexThreadIdResolver({
      host: fixedHostEnvironment(), defaultHome: daemonHome(), resolveHomeDirByPid: homeResolverOf(table), resolveCodexHomeByPid: codexHomeResolverOf(table),
      logStore: sqliteCodexThreadLogStore, clock: systemClock, monotonicClock: nodeMonotonicClock,
    });
    expect(await resolver.resolve(pid, startedAt)).toBe(THREAD);
  });

  it("when the daemon has a CODEX_HOME of its own (the shared one), which holds no record of this process", async () => {
    const shared = path.join(scratch, "shared-codex-home");
    fs.mkdirSync(shared, { recursive: true });
    const table = createNodeProcessTable();
    const resolver = new CodexThreadIdResolver({
      host: fixedHostEnvironment(), defaultHome: daemonHome(), codexHome: shared, resolveHomeDirByPid: homeResolverOf(table),
      resolveCodexHomeByPid: codexHomeResolverOf(table), logStore: sqliteCodexThreadLogStore, clock: systemClock, monotonicClock: nodeMonotonicClock,
    });
    expect(await resolver.resolve(pid, startedAt)).toBe(THREAD);
  });
});

describe("43k2.68: the one rule for a Codex process's home, from its environment", () => {
  it("its own CODEX_HOME wins; with none, its HOME's .codex (Codex's own default); with neither, no home", () => {
    expect(codexHomeOfEnvironment({ CODEX_HOME: "/seat/home", HOME: "/operator" })).toBe("/seat/home");
    expect(codexHomeOfEnvironment({ HOME: "/operator" })).toBe(path.join("/operator", ".codex"));
    expect(codexHomeOfEnvironment({})).toBeUndefined();
    expect(codexHomeOfEnvironment(undefined)).toBeUndefined();
  });
});

describe("43k2.68: the runtime adapter's fresh-launch capture reads the process's own Codex home first", () => {
  it("finds the thread in the process's own CODEX_HOME although the adapter's configured CODEX_HOME holds no record of it", async () => {
    const shared = path.join(scratch, "adapter-shared-home");
    fs.mkdirSync(shared, { recursive: true });
    const table = createNodeProcessTable();
    const adapter = new CodexRuntimeAdapter({
      tmux: stubOf<TmuxAdapter>({}),
      fsOps: { homedir: path.join(scratch, "daemon-home"), readFile: (p: string) => fs.readFileSync(p, "utf8"), writeFile: () => undefined, exists: fs.existsSync, mkdirp: () => undefined },
      codexHome: shared, resolveHomeDirByPid: homeResolverOf(table), resolveCodexHomeByPid: codexHomeResolverOf(table),
    });
    expect(await adapter["readThreadIdFromLogs"](pid)).toBe(THREAD);
  });

  it("F1: a known own home is authoritative: while it holds no record yet, a stale record for the pid in the shared home is never read", async () => {
    // A seat process early in its start: its own CODEX_HOME exists but Codex has logged nothing there. The adapter's configured (shared)
    // home holds a complete record for the same pid, left by an earlier process: the adapter's read has no start-time gate.
    const ownHome = path.join(scratch, "f1-own-home");
    const shared = path.join(scratch, "f1-shared-home");
    fs.mkdirSync(ownHome, { recursive: true });
    fs.mkdirSync(shared, { recursive: true });
    const early = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120_000)"], { stdio: "ignore", env: { PATH: "/usr/bin:/bin", HOME: path.join(scratch, "operator-home"), CODEX_HOME: ownHome } });
    try {
      const earlyPid = early.pid;
      if (earlyPid === undefined) throw new Error("the process did not start");
      const stale = "stale-shared-thread";
      const logs = new Database(path.join(shared, "logs_1.sqlite"));
      logs.exec("CREATE TABLE logs (id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER, process_uuid TEXT, thread_id TEXT)");
      logs.prepare("INSERT INTO logs (ts, ts_nanos, process_uuid, thread_id) VALUES (?, 0, ?, ?)").run(1, `pid:${String(earlyPid)}:old`, stale);
      logs.close();
      const state = new Database(path.join(shared, "state_5.sqlite"));
      state.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT, rollout_path TEXT)");
      state.prepare("INSERT INTO threads (id, source, rollout_path) VALUES (?, 'cli', ?)").run(stale, path.join(shared, "rollout.jsonl"));
      state.close();
      const table = createNodeProcessTable();
      const fsOps = { homedir: path.join(scratch, "daemon-home"), readFile: (p: string) => fs.readFileSync(p, "utf8"), writeFile: () => undefined, exists: fs.existsSync, mkdirp: () => undefined };
      // Control: with no own home known (no resolver), the configured home is read, and the fixture's stale record is what it finds.
      const legacy = new CodexRuntimeAdapter({ tmux: stubOf<TmuxAdapter>({}), fsOps, codexHome: shared, resolveHomeDirByPid: homeResolverOf(table) });
      expect(await legacy["readThreadIdFromLogs"](earlyPid)).toBe(stale);
      const adapter = new CodexRuntimeAdapter({ tmux: stubOf<TmuxAdapter>({}), fsOps, codexHome: shared, resolveHomeDirByPid: homeResolverOf(table),
        resolveCodexHomeByPid: codexHomeResolverOf(table) });
      expect(await adapter["readThreadIdFromLogs"](earlyPid)).toBeUndefined();
    } finally {
      if (early.exitCode === null) early.kill("SIGKILL");
    }
  });
});
