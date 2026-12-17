import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
// workspaces-hjy1 (stu, 2026-12-08 ~09:31Z: seven seats read attention_required under load and cleared five minutes later). On darwin a native
// Claude's ucomm is its version string, so the lineage asks osascript (2 s timeout) for its OS executable path. A timed-out read must be
// unknown for that sweep, never "this process has no path": the latter cannot prove the seat's Claude and records process_identity_ambiguous.
// These rows drive the real SeatIdentityReconciler, the real lister and the real readNativeExecutablePaths against a hermetic `ps`; only
// osascript is replaced.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";

const { osascript } = vi.hoisted(() => ({ osascript: vi.fn<(args: readonly string[]) => Promise<{ stdout: string }>>() }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const util = await import("node:util");
  const real = util.promisify(actual.execFile);
  const custom = (file: string, args: readonly string[], options: object) => file === "/usr/bin/osascript" ? osascript(args) : real(file, args, options);
  return { ...actual, execFile: Object.assign((...args: Parameters<typeof actual.execFile>) => actual.execFile(...args), { [util.promisify.custom]: custom }) };
});

import { createFullTestDb } from "./helpers/test-app.js";
import { SeatIdentityReconciler } from "../src/domain/seat-identity-reconciler.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SqliteSeatIdentityRunningSeats } from "../src/adapters/sqlite-seat-identity-reconciler.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { nativeProcessListerOf } from "../src/domain/native-process-lineage.js";
import { createNodeProcessTable } from "../src/adapters/node-process-table.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { stubOf } from "./helpers/tmux-stub.js";

const NOW = () => new Date("2026-12-08T09:31:00Z");
const CLAUDE = "/Users/test/.local/share/claude/versions/2.1.289";
const platform = process.platform;
let scratch: string | undefined;
const dbs: Database.Database[] = [];
afterEach(() => {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  osascript.mockReset();
  for (const db of dbs.splice(0)) db.close();
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});

/** The pane's shell (4242) and its native Claude (4300): ucomm is the version string, argv names the stored conversation. */
function installPs(): void {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "hjy1-ps-"));
  const rows = [
    "PID PPID PGID TPGID UCOMM STARTED COMMAND",
    "4242 1 4242 4300 zsh Tue Dec  8 09:00:00 2026 -zsh",
    "4300 4242 4300 4300 2.1.289 Tue Dec  8 09:00:05 2026 claude --resume conv-1",
  ];
  fs.writeFileSync(path.join(scratch, "ps"), `#!/bin/sh\n${rows.map((row) => `echo '${row}'`).join("\n")}\n`, { mode: 0o755 });
  vi.stubEnv("PATH", scratch);
}

async function sweep(): Promise<{ verdict: string | undefined; reason: string | null | undefined }> {
  installPs();
  const db = createFullTestDb(); dbs.push(db);
  db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run("rig-k1", "test-rig");
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES (?, ?, ?, ?, ?)").run("k1", "rig-k1", "pod.k1", "claude-code", "/tmp");
  db.prepare("INSERT INTO sessions (id, node_id, session_name, status, startup_status, resume_token) VALUES (?, ?, ?, ?, ?, ?)")
    .run("sess-k1", "k1", "k1@rig", "running", "ready", "conv-1");
  db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES (?, ?, ?, ?, ?)")
    .run("bind-k1", "k1", "tmux", "k1@rig", "%k1");
  const tmux: Pick<TmuxAdapter, "listSessions" | "getPanePid" | "getPaneCommand"> = {
    listSessions: vi.fn(() => Promise.resolve([stubOf<Awaited<ReturnType<TmuxAdapter["listSessions"]>>[number]>({ name: "k1@rig" })])),
    getPanePid: vi.fn(() => Promise.resolve(4242)),
    getPaneCommand: vi.fn(() => Promise.resolve("zsh")),
  };
  // darwin only for the sweep: the native sqlite binding is chosen by platform when the database opens.
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  await new SeatIdentityReconciler({ seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(),
    runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, clock: { now: () => c1InstantOf((NOW)()) }, listProcesses: nativeProcessListerOf(createNodeProcessTable()) }).reconcileAll();
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  const identity = new SqliteSeatReader(db).identityForNode(mintNodeId("k1"));
  return { verdict: identity?.verdict, reason: identity?.reason };
}

describe("workspaces-hjy1: one timed-out OS path read in one sweep does not mark a native Claude seat ambiguous", () => {
  it("control: the OS path read answers, so the version-named Claude is the seat's and the seat is verified", async () => {
    osascript.mockResolvedValue({ stdout: JSON.stringify([[4300, CLAUDE]]) });
    expect(await sweep()).toEqual({ verdict: "verified", reason: null });
    expect(osascript).toHaveBeenCalled();
  });

  it("control: the read answers with no path for the process, so nothing proves it and the seat stays a mismatch", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => { return; });
    osascript.mockResolvedValue({ stdout: JSON.stringify([[4300, null]]) });
    expect(await sweep()).toEqual({ verdict: "mismatch", reason: "process_identity_ambiguous" });
  });

  it("the read times out (osascript killed at its 2 s bound): the sweep records process_table_unavailable, not process_identity_ambiguous", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => { return; });
    osascript.mockRejectedValue(Object.assign(new Error("Command failed: /usr/bin/osascript -l JavaScript"), { killed: true, signal: "SIGTERM", code: null }));
    expect(await sweep()).toEqual({ verdict: "process_table_unavailable", reason: "process_table_unavailable" });
  });
});
