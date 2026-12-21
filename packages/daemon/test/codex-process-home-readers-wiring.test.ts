// workspaces-43k2.68 (census rows 9 and 11): the model-divergence monitor's Codex thread resolver and the resume metadata refresher, as
// createDaemon composes them, must find a Codex process's thread in that process's OWN CODEX_HOME. A launched seat's codex runs with
// CODEX_HOME = its seat home, where alone its logs join its pid to its thread; the daemon's CODEX_HOME holds no record of it.
//
// Real composition (createDaemon), real process table (`ps eww` reads the child's environment): a child NAMED codex runs under a parent
// that stands for the pane, with its own HOME and CODEX_HOME. Only tmux is stubbed: every pane answers with the parent's pid. The harness
// is codex-record-identity-wiring.test.ts's. Not proven: a real Codex writing those records.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { createDaemon } from "../src/startup.js";
import type { AppDeps } from "../src/server.js";
import type { ExecFn } from "../src/adapters/tmux.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import type { NodeId } from "../src/domain/node-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { SeededSeatIdentityStore } from "./helpers/seeded-seat-identity-store.js";
import { parseSqliteUtcMs } from "../src/domain/sqlite-time.js";
import { instantOf } from "../src/domain/time-values.js";
import { restoreDaemonFixtureEnvironment } from "./helpers/restore-daemon-fixture-env.js";
import { waitBound, waitTimedOut } from "./helpers/wait-timeout.js";
import { codexSeatHomePath } from "../src/domain/provider/ports.js";
import { OPENRIG_HOME } from "../src/openrig-compat.js";
import { must } from "./helpers/must.js";
import { PROCESS_TABLE_MAX_BYTES } from "./helpers/process-table.js";

const THREAD = "019b0000-0000-7000-8000-00068ownhome";
const MODEL = "gpt-68-own-home";
const SEAT = "dev-cx@k68-own-home";
const ENV_KEYS = ["OPENRIG_HOME", "OPENRIG_DB", "OPENRIG_URL", "OPENRIG_PORT", "OPENRIG_NO_KERNEL", "CODEX_HOME"] as const;

type EffectiveModelRead = { ok: true; model: string } | { ok: false; reason: string };
interface CodexSeat { nodeId: NodeId; sessionName: string; runtime: string; generation: string | null }

let scratch: string;
let deps: AppDeps | undefined;
let db: Database.Database | undefined;
let pane: ChildProcess | undefined;
let codexChild: number | undefined;
const savedEnv: Map<string, string | undefined> = new Map();

/** Waits until the pane's child, the process named codex, shows in the process table (cross-platform: macOS + Linux). */
async function codexChildOf(parent: number): Promise<number> {
  const bound = waitBound(100 * 50);
  for (let i = 0; i < bound.attempts(100); i++) {
    const out = execFileSync("ps", ["-Ao", "pid=,ppid=,command="], { encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL", maxBuffer: PROCESS_TABLE_MAX_BYTES });
    for (const raw of out.split("\n")) {
      const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(raw);
      if (!match) continue;
      const childPid = Number(match[1]);
      const ppid = Number(match[2]);
      const argv0 = must(match[3]).trim().split(/\s+/)[0] ?? "";
      if (ppid === parent && path.basename(argv0) === "codex") return childPid;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw waitTimedOut(`no codex child under ${String(parent)}`, bound);
}

/** Ends the pane's codex child, and only it: still the pane's child, still named codex (a reused pid is left alone). The shell's
 *  SIGKILL alone would orphan it. */
function killCodexChild(parent: number | undefined, child: number | undefined): void {
  if (parent === undefined || child === undefined) return;
  try {
    const out = execFileSync("ps", ["-o", "ppid=,command=", "-p", String(child)], { encoding: "utf8", timeout: 5_000, killSignal: "SIGKILL" }).trim();
    const match = /^(\d+)\s+(.+)$/.exec(out);
    if (!match) return;
    const argv0 = must(match[2]).trim().split(/\s+/)[0] ?? "";
    if (Number(match[1]) === parent && path.basename(argv0) === "codex") process.kill(child, "SIGKILL");
  } catch { /* already gone */ }
}

beforeAll(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "k68-readers-"));
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  // The daemon's own CODEX_HOME: a shared home that holds NO record of the seat. The seat's codex runs with CODEX_HOME = its seat home,
  // where alone its records are; its HOME has no .codex.
  const sharedHome = path.join(scratch, "shared-codex-home");
  fs.mkdirSync(sharedHome);
  // The seat home under the instance home the daemon captured at import (openrig-compat's eager OPENRIG_HOME: the hermetic per-worker
  // fixture home), which is where the composed context store looks for it.
  const codexHome = codexSeatHomePath(OPENRIG_HOME, SEAT);
  fs.mkdirSync(codexHome, { recursive: true });
  const operatorHome = path.join(scratch, "operator-home");
  fs.mkdirSync(operatorHome);
  process.env["OPENRIG_HOME"] = path.join(scratch, "home");
  process.env["OPENRIG_DB"] = path.join(scratch, "k68r.sqlite");
  delete process.env["OPENRIG_URL"];
  delete process.env["OPENRIG_PORT"];
  process.env["OPENRIG_NO_KERNEL"] = "1";
  process.env["CODEX_HOME"] = sharedHome;

  // The pane: a shell that runs a non-SIP program named codex and does not exec it (the trailing command keeps the shell as the parent).
  const bin = path.join(scratch, "bin");
  fs.mkdirSync(bin);
  fs.symlinkSync(process.execPath, path.join(bin, "codex"));
  pane = spawn("/bin/sh", ["-c", `"${path.join(bin, "codex")}" -e "setTimeout(() => {}, 600000)"; true`], { stdio: "ignore", env: { PATH: "/usr/bin:/bin", HOME: operatorHome, CODEX_HOME: codexHome } });
  const panePid = pane.pid;
  if (panePid === undefined) throw new Error("the pane did not start");
  const codexPid = await codexChildOf(panePid);
  codexChild = codexPid;

  // Codex's own records: the logs row joins the codex pid to the thread (logged after the process started), the state row names its rollout.
  const rollout = path.join(codexHome, "rollout-k68.jsonl");
  // A turn_context carries the model; a token_count is what the context store needs before it names a thread's rollout.
  const tokenCount = { timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }, last_token_usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }, model_context_window: 1000 } } };
  fs.writeFileSync(rollout, `${JSON.stringify({ type: "session_meta", payload: { id: THREAD } })}\n${JSON.stringify({ type: "turn_context", payload: { model: MODEL } })}\n${JSON.stringify(tokenCount)}\n`);
  const logs = new Database(path.join(codexHome, "logs_1.sqlite"));
  logs.exec("CREATE TABLE logs (id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER, process_uuid TEXT, thread_id TEXT)");
  logs.prepare("INSERT INTO logs (ts, ts_nanos, process_uuid, thread_id) VALUES (?, 0, ?, ?)").run(Math.floor(Date.now() / 1000) + 3600, `pid:${String(codexPid)}:k68`, THREAD);
  logs.close();
  const state = new Database(path.join(codexHome, "state_5.sqlite"));
  state.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT, rollout_path TEXT)");
  state.prepare("INSERT INTO threads (id, source, rollout_path) VALUES (?, 'cli', ?)").run(THREAD, rollout);
  state.close();

  const tmuxExec: ExecFn = (cmd) => Promise.resolve(cmd.includes("#{pane_pid}") ? String(panePid) : "");
  const result = await createDaemon({ tmuxExec, dbPath: process.env["OPENRIG_DB"] });
  deps = result.deps;
  db = result.db;
}, 60_000);

afterAll(() => {
  deps?.modelDivergenceMonitor?.stop();
  db?.close();
  killCodexChild(pane?.pid, codexChild);
  if (pane?.pid !== undefined && pane.exitCode === null) pane.kill("SIGKILL");
  restoreDaemonFixtureEnvironment(savedEnv);
  fs.rmSync(scratch, { recursive: true, force: true });  // the seat home is inside the hermetic fixture home, which the setup removes
});

/** Reach the monitor's private deps, as startup-wiring-pins.test.ts does. */
function priv(obj: unknown, key: string): unknown {
  return (obj as Record<string, unknown>)[key];
}

function readEffectiveModel(seat: CodexSeat): Promise<EffectiveModelRead> {
  return (priv(must(deps).modelDivergenceMonitor, "deps") as { readEffectiveModel: (seat: CodexSeat) => Promise<EffectiveModelRead> }).readEffectiveModel(seat);
}

/** A running Codex seat bound to its canonical pane, with its current occupant generation. */
function codexSeat(name: string, paneId: string): { seat: CodexSeat; bootAtMs: number } {
  const activeDb = must(db);
  const rigs = new RigRepository(new SqliteRigRepositoryRecords(activeDb));
  const sessions = new SessionRegistry(new SqliteSessionRecords(activeDb));
  const rig = rigs.createRig(must(name.split("@")[1]));
  const node = rigs.addNode(rig.id, mintLogicalId("dev.cx"), { runtime: "codex", model: "gpt-pinned" });
  const session = sessions.registerSession(node.id, mintSessionName(name));
  forceSessionStatus(sessions, session.id, "running");
  seedSeatBinding(sessions, node.id, { tmuxSession: name, tmuxPane: paneId });
  const tenure = must(sessions.currentOccupantTenure(node.id));
  return { seat: { nodeId: node.id, sessionName: name, runtime: "codex", generation: tenure.generationUuid }, bootAtMs: parseSqliteUtcMs(tenure.bootAt.text) };
}

describe("43k2.68: the monitor and the resume refresher read a Codex seat's thread in the process's own CODEX_HOME", () => {
  it("the model-divergence monitor reads the live thread's model although the daemon's CODEX_HOME holds no record of it", async () => {
    const { seat, bootAtMs } = codexSeat(SEAT, "%68");
    new SeededSeatIdentityStore(must(db)).upsert({
      nodeId: seat.nodeId, verdict: "verified", evidenceSource: "pane_process", reason: null,
      evidence: { registeredPane: "%68", observedPid: must(must(pane).pid), observedCommand: "codex", matchedLayer: 1 },
      sessionName: seat.sessionName, observedAt: instantOf(new Date(bootAtMs + 60_000)),
    });
    expect(await readEffectiveModel(seat)).toEqual({ ok: true, model: MODEL });
  });

  it("the runtime adapter createDaemon composes reads a fresh seat's thread in the process's own home (F2: its resolveCodexHomeByPid is wired)", async () => {
    const adapter = must(deps).runtimeAdapters?.["codex"];
    if (!adapter || codexChild === undefined) throw new Error("no composed codex adapter or no codex child");
    const read = (priv(adapter, "readThreadIdFromLogs") as (pid: number) => Promise<string | undefined>).bind(adapter);
    expect(await read(codexChild)).toBe(THREAD);
  });

  it("the resume refresher captures the pane's Codex thread from the process's own home", async () => {
    const refresher = must(deps).resumeMetadataRefresher;
    if (!refresher) throw new Error("createDaemon composed no resume metadata refresher");
    expect(await refresher.captureCodexThreadId(SEAT, { attempts: 1 })).toBe(THREAD);
  });
});
