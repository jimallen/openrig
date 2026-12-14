// workspaces-43k2.68 (census row 10): the generation-thread resolver the daemon composes (startup.ts generationThreadIds, used by the
// generation-record route) must find a Codex process's thread in that process's OWN CODEX_HOME. A launched seat runs with CODEX_HOME = its
// seat home, where alone its logs join its pid to its thread.
//
// Real composition (createDaemon), real process table (`ps eww`), real logs store. The daemon is given a CODEX_HOME of its own: a scratch
// shared home that holds no record of the process (and keeps the test off the runner's own ~/.codex). A real process started with its own
// HOME and CODEX_HOME stands for the seat's codex. Only tmux is stubbed. Not proven: a real Codex writing those records.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { createDaemon } from "../src/startup.js";
import type { AppDeps } from "../src/server.js";
import type { ExecFn } from "../src/adapters/tmux.js";
import { restoreDaemonFixtureEnvironment } from "./helpers/restore-daemon-fixture-env.js";

const THREAD = "019d0000-0000-7000-8000-0068wiringhm";
const ENV_KEYS = ["OPENRIG_HOME", "OPENRIG_DB", "OPENRIG_URL", "OPENRIG_PORT", "OPENRIG_NO_KERNEL", "CODEX_HOME"] as const;

let scratch: string;
let deps: AppDeps;
let db: { close(): void } | undefined;
let seat: ChildProcess;
let pid: number;
let startedAt: string;
const savedEnv: Map<string, string | undefined> = new Map();

beforeAll(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "k68-wire-"));
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  const shared = path.join(scratch, "shared-codex-home");
  fs.mkdirSync(shared, { recursive: true });
  process.env["OPENRIG_HOME"] = path.join(scratch, "home");
  process.env["OPENRIG_DB"] = path.join(scratch, "k68.sqlite");
  delete process.env["OPENRIG_URL"];
  delete process.env["OPENRIG_PORT"];
  process.env["OPENRIG_NO_KERNEL"] = "1";
  process.env["CODEX_HOME"] = shared;

  const processHome = path.join(scratch, "operator-home");
  const seatHome = path.join(scratch, "home", "codex-seats", "cx@r");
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

  const tmuxExec: ExecFn = () => Promise.resolve("");
  const result = await createDaemon({ tmuxExec, dbPath: process.env["OPENRIG_DB"] });
  deps = result.deps;
  db = result.db;
}, 60_000);

afterAll(() => {
  deps.modelDivergenceMonitor?.stop();
  db?.close();
  if (seat.exitCode === null) seat.kill("SIGKILL");
  restoreDaemonFixtureEnvironment(savedEnv);
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("43k2.68: the daemon's generation-thread resolver reads a Codex process's own CODEX_HOME", () => {
  it("finds the seat process's thread although the daemon's own CODEX_HOME holds no record of it", async () => {
    expect(await deps.generationThreadIds.resolve(pid, startedAt)).toBe(THREAD);
  });
});
