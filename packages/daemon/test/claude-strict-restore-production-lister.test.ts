import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { SqliteSeatRotationStore } from "../src/adapters/sqlite-seat-attention-reconciler.js";
// #1091 round 5: strict restore through the production process lister (the node process table's, handed in as the composition
// root hands it). `ps` is stubbed at the spawn seam, answering whichever columns the caller
// asks for. These rows are process observations only, not a Claude session.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { rebindAndVerifyPaneIdentity } from "../src/domain/seat-attention-reconciler.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { createNodeProcessTable } from "../src/adapters/node-process-table.js";
import { nativeProcessListerOf } from "../src/domain/native-process-lineage.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { seatOfNode } from "./helpers/seat-of-node.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const processMocks = vi.hoisted(() => ({ execFile: vi.fn(), spawn: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({ ...(await importOriginal<object>()), execFile: processMocks.execFile, spawn: processMocks.spawn }));
// The executable-path witness is unavailable (as for exited or unreadable pids), so
// no fake pid here can resolve to a real process on the test host.
// Each case sets the witnesses it needs; any other pid has none.
const witnesses = vi.hoisted(() => new Map<number, string>());
vi.mock("node:fs/promises", async (importOriginal) => ({ ...(await importOriginal<object>()),
  readlink: vi.fn((path: string) => {
    const witness = witnesses.get(Number((/^\/proc\/(\d+)\/exe$/.exec(path))?.[1]));
    if (witness === undefined) return Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
    return Promise.resolve(witness);
  }) }));

const startedAt = "Fri Oct  2 20:00:00 2026";
interface Row { pid: number; ppid: number; pgid: number; tpgid: number; ucomm: string; command: string }
let rows: Row[] = [];
processMocks.execFile.mockImplementation((file: string, args: string[], _options: unknown, callback: (error: Error | null, result: { stdout: string; stderr: string }) => void) => {
  // macOS reads executable witnesses through osascript (pids follow the script argument).
  if (file === "/usr/bin/osascript") {
    const pids = args.slice(args.indexOf("-e") + 2).map(Number);
    callback(null, { stdout: JSON.stringify(pids.map((pid) => [pid, witnesses.get(pid) ?? null])), stderr: "" }); return;
  }
  if (file !== "ps") { callback(new Error(`unexpected spawn: ${file}`), { stdout: "", stderr: "" }); return; }
  callback(null, { stdout: psTable(args), stderr: "" });
});
function psTable(args: string[]): string {
  const columns = must(args[1]).split(",");
  const line = (row: Row) => columns.map((column) => column === "lstart" ? startedAt
    : column === "command" ? row.command : String(row[column as keyof Row])).join(" ");
  return [columns.join(" ").toUpperCase(), ...rows.map(line)].join("\n") + "\n";
}
// The full process table is read as a stream (workspaces-o9o.67): the same table, through `spawn`.
processMocks.spawn.mockImplementation((file: string, args: string[]) => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
  queueMicrotask(() => {
    if (file !== "ps") { child.emit("error", new Error(`unexpected spawn: ${file}`)); return; }
    child.stdout.end(psTable(args)); child.stderr.end();
    child.stdout.on("end", () => setImmediate(() => child.emit("close", 0, null)));
    child.stdout.resume();
  });
  return child;
});

const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

async function strictRestore(processRows: Row[], panePid = 100, paths: Record<number, string> = {}): Promise<{ ok: boolean; observedPid: number | null | undefined }> {
  rows = processRows;
  witnesses.clear();
  for (const [pid, path] of Object.entries(paths)) witnesses.set(Number(pid), path);
  const db = createFullTestDb(); databases.push(db);
  const repo = new RigRepository(new SqliteRigRepositoryRecords(db)), registry = new SessionRegistry(new SqliteSessionRecords(db));
  const rig = repo.createRig("prod1091"), name = "worker@prod1091";
  const node = repo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
  registry.registerSession(node.id, mintSessionName(name));
  seedSeatBinding(registry, node.id, { tmuxSession: name, tmuxPane: "%1091" });
  const tmux = {
    listSessions: vi.fn(() => Promise.resolve([stubOf<Awaited<ReturnType<TmuxAdapter["listSessions"]>>[number]>({ name })])),
    listPanes: vi.fn(() => Promise.resolve([stubOf<Awaited<ReturnType<TmuxAdapter["listPanes"]>>[number]>({ id: "%1091" })])),
    getPanePid: vi.fn(() => Promise.resolve(panePid)),
    getPaneCommand: vi.fn(() => Promise.resolve("claude")),
  };
  const result = await rebindAndVerifyPaneIdentity({ clock: c1SystemClock, seatWriter: new SqliteSeatWriter(db, registry), seat: seatOfNode(db, node.id), rotationStore: new SqliteSeatRotationStore(db), sessionRecords: registry.sessionRecords, tmux, nodeId: node.id,
    sessionName: name, runtime: "claude-code", expectedResumeToken: "review-token", requireExactResumeLineage: true,
    listProcesses: nativeProcessListerOf(createNodeProcessTable()) });
  return { ok: result.ok, observedPid: new SqliteSeatReader(db).identityForNode(node.id)?.evidence.observedPid };
}

describe("strict restore reads full process rows from the production lister", () => {
  it("refuses a shell script launcher's token over a Claude child on another conversation", async () => {
    expect(await strictRestore([
      { pid: 100, ppid: 1, pgid: 100, tpgid: 100, ucomm: "claude", command: "/bin/sh /shim/claude --resume review-token" },
      { pid: 101, ppid: 100, pgid: 100, tpgid: 100, ucomm: "claude", command: "claude --session-id different" },
    ])).toMatchObject({ ok: false });
  });
  it("keeps the #563/#567 company-launcher model verified, with the proof at the deepest link naming the token", async () => {
    expect(await strictRestore([
      { pid: 90, ppid: 1, pgid: 90, tpgid: 100, ucomm: "bash", command: "-bash" },
      { pid: 100, ppid: 90, pgid: 100, tpgid: 100, ucomm: "claude", command: "/opt/claude --permission-mode auto --session-id review-token --name worker@prod1091" },
      { pid: 101, ppid: 100, pgid: 100, tpgid: 100, ucomm: "claude", command: "/shim/bin/claude --permission-mode auto --session-id review-token --name worker@prod1091" },
      { pid: 102, ppid: 101, pgid: 100, tpgid: 100, ucomm: "claude", command: "/shim/claude --settings /shim/settings.json --permission-mode auto" },
    ], 90)).toMatchObject({ ok: true, observedPid: 101 });
  });
  it("keeps a Node-run Claude over a child Claude on another conversation verified", async () => {
    expect(await strictRestore([
      { pid: 100, ppid: 1, pgid: 100, tpgid: 100, ucomm: "node", command: "node /usr/local/bin/claude --resume review-token" },
      { pid: 101, ppid: 100, pgid: 100, tpgid: 100, ucomm: "claude", command: "claude --session-id different" },
    ])).toMatchObject({ ok: true });
  });

  // #1091 round 6: native Claude processes may report a version string (or a Nix wrapper
  // name) as their OS name, with no executable-path witness.
  const shellPane = { pid: 90, ppid: 1, pgid: 90, tpgid: 100, ucomm: "bash", command: "-bash" };
  const script = { pid: 100, ppid: 90, pgid: 100, tpgid: 100, ucomm: "claude", command: "/bin/sh /shim/claude --resume review-token" };
  const version = (pid: number, ppid: number, args: string) =>
    ({ pid, ppid, pgid: 100, tpgid: 100, ucomm: "2.1.286", command: `claude ${args}` });
  it.each([["version-titled", "2.1.286"], ["Nix-wrapped", ".claude-unwrapp"]])(
    "F1: a %s Claude parent over a child Claude on another conversation keeps main's proof", async (_name, ucomm) => {
      expect(await strictRestore([
        { pid: 100, ppid: 1, pgid: 100, tpgid: 100, ucomm, command: "claude --resume review-token" },
        { pid: 101, ppid: 100, pgid: 100, tpgid: 100, ucomm: "claude", command: "claude --session-id different" },
      ])).toMatchObject({ ok: true, observedPid: 100 });
    });
  // Round 7 (Root, eeea3f6e): a child with no readable witness keeps main's baseline.
  it("a script launcher over an unwitnessed version-titled child on another conversation keeps main's result", async () => {
    expect(await strictRestore([shellPane, script, version(101, 100, "--session-id different")], 90)).toMatchObject({ ok: true, observedPid: 100 });
  });
  it("a script and a helper on the token over an unwitnessed version-titled child keep main's result", async () => {
    expect(await strictRestore([shellPane, script,
      { pid: 99, ppid: 100, pgid: 100, tpgid: 100, ucomm: "ugrep", command: "ugrep -n claude --session-id review-token file.ts" },
      version(101, 100, "--session-id different")], 90)).toMatchObject({ ok: true, observedPid: 100 });
  });
  it("an unwitnessed version-titled child naming the token leaves the proof with the launcher, as on main", async () => {
    expect(await strictRestore([shellPane, script, version(101, 100, "--session-id review-token")], 90)).toMatchObject({ ok: true, observedPid: 100 });
  });
  it("an unwitnessed version-titled opaque intermediate owns its own child, so the launcher keeps main's proof", async () => {
    expect(await strictRestore([shellPane, script, version(101, 100, "--settings /shim/settings.json"),
      version(102, 101, "--session-id different")], 90)).toMatchObject({ ok: true, observedPid: 100 });
  });
  it("a helper with a version-shaped OS name over an unwitnessed version-titled child keeps main's result", async () => {
    expect(await strictRestore([shellPane,
      { pid: 100, ppid: 90, pgid: 100, tpgid: 100, ucomm: "2.1.286", command: "rg claude --resume review-token" },
      version(101, 100, "--session-id different")], 90)).toMatchObject({ ok: true, observedPid: 100 });
  });

  // Round 7 F1: Linux reports an unlinked running binary as `<path> (deleted)`.
  const versionsPath = "/home/u/.local/share/claude/versions/2.1.286";
  const nixPath = "/nix/store/0123456789abcdfghijklmnpqrsvwxyz-claude-code-2.1.286/bin/.claude-unwrapped";
  it.each([["version-titled", "2.1.286", versionsPath], ["Nix-wrapped", ".claude-unwrapp", nixPath]])(
    "F1: a %s Claude parent whose witness is deleted, over a child Claude on another conversation, keeps main's proof", async (_name, ucomm, path) => {
      expect(await strictRestore([
        { pid: 100, ppid: 1, pgid: 100, tpgid: 100, ucomm, command: "claude --resume review-token" },
        { pid: 101, ppid: 100, pgid: 100, tpgid: 100, ucomm: "claude", command: "claude --session-id different" },
      ], 100, { 100: `${path} (deleted)` })).toMatchObject({ ok: true, observedPid: 100 });
    });
  it("a witnessed (deleted) version-titled child on another conversation refuses the script launcher", async () => {
    expect(await strictRestore([shellPane, script, version(101, 100, "--session-id different")], 90,
      { 101: `${versionsPath} (deleted)` })).toMatchObject({ ok: false });
  });
  it("a witnessed version-titled child naming the token is the proof process", async () => {
    expect(await strictRestore([shellPane, script, version(101, 100, "--session-id review-token")], 90,
      { 101: versionsPath })).toMatchObject({ ok: true, observedPid: 101 });
    expect(await strictRestore([shellPane, script, version(101, 100, "--session-id review-token")], 90,
      { 101: `${versionsPath} (deleted)` })).toMatchObject({ ok: true, observedPid: 101 });
  });
  it.each(["/usr/bin/python3", "/usr/bin/python3 (deleted)"])("a child with a known non-Claude witness (%s) is not recognised", async (path) => {
    expect(await strictRestore([shellPane, script, version(101, 100, "--session-id different")], 90,
      { 101: path })).toMatchObject({ ok: true, observedPid: 100 });
  });
  it("a direct Claude tool child (claude mcp serve) leaves the real Claude's proof unchanged", async () => {
    expect(await strictRestore([
      { pid: 100, ppid: 1, pgid: 100, tpgid: 100, ucomm: "claude", command: "claude --resume review-token" },
      { pid: 101, ppid: 100, pgid: 100, tpgid: 100, ucomm: "claude", command: "claude mcp serve" },
    ])).toMatchObject({ ok: true, observedPid: 100 });
  });

  // Rounds 8–9: a Node-hosted parent keeps main's own match (a Claude executable among
  // Node's arguments). That is compatibility, not runtime evidence; no Node grammar is complete.
  it.each([
    "node --inspect /usr/local/bin/claude --resume review-token",
    "node -r ./x.js /usr/local/bin/claude --resume review-token",
    "node --max-old-space-size=8192 -- /usr/local/bin/claude --resume review-token",
    "node --max-old-space-size 8192 /usr/local/bin/claude --resume review-token",
    "node --stack-size 4000 /usr/local/bin/claude --resume review-token",
    "node --disable-warning X /usr/local/bin/claude --resume review-token",
    "node --watch-path ./src /usr/local/bin/claude --resume review-token",
    "node --diagnostic-dir /tmp/d /usr/local/bin/claude --resume review-token",
    "node --redirect-warnings /tmp/w /usr/local/bin/claude --resume review-token",
    "node --icu-data-dir /tmp/icu /usr/local/bin/claude --resume review-token",
    "node --trace-event-categories v8 /usr/local/bin/claude --resume review-token",
    // An in-process loader really runs the Claude it names.
    "node -e require(process.argv[1]) /opt/claude --resume review-token",
  ])("a Node-hosted parent (%s) over a witnessed child on another conversation keeps main's proof", async (command) => {
    expect(await strictRestore([
      { pid: 100, ppid: 1, pgid: 100, tpgid: 100, ucomm: "node", command },
      { pid: 101, ppid: 100, pgid: 100, tpgid: 100, ucomm: "claude", command: "claude --session-id different" },
    ])).toMatchObject({ ok: true, observedPid: 100 });
  });
  it("a Node-shaped parent whose OS executable is a shell stays refused", async () => {
    expect(await strictRestore([
      { pid: 100, ppid: 1, pgid: 100, tpgid: 100, ucomm: "bash", command: "node --inspect /usr/local/bin/claude --resume review-token" },
      { pid: 101, ppid: 100, pgid: 100, tpgid: 100, ucomm: "claude", command: "claude --session-id different" },
    ])).toMatchObject({ ok: false });
  });
  // A seat started as a fork stores the fork's own id; its launch names that id beside the parent.
  it("verifies a fork that names its own session id, and refuses one that names only its parent", async () => {
    const fork = (identity: string) => ({ pid: 100, ppid: 90, pgid: 100, tpgid: 100, ucomm: "claude",
      command: `claude --permission-mode auto --resume parent-token --fork-session ${identity}--name worker@prod1091` });
    expect(await strictRestore([shellPane, fork("--session-id review-token ")], 90)).toMatchObject({ ok: true, observedPid: 100 });
    expect(await strictRestore([shellPane, fork("")], 90)).toMatchObject({ ok: false });
  });
});
