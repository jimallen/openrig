import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// workspaces-hfdb.3, defining test 2: the Codex adapter's launch command with `transport.codex_socket` on, composed through the real
// SeatLaunchEnvironment under an hc host, then run by bash the way a pane runs it. Every executable is a fixture (a fake codex that
// records its argv, CODEX_HOME and cwd, and listens on the socket when asked to be the app-server); no Codex, no credentials.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parse as parseToml } from "smol-toml";
import { SeatLaunchEnvironment } from "../src/domain/seat-launch-environment.js";
import { nodeSeatLaunchEnvironmentFiles } from "../src/adapters/node-seat-launch-environment-files.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { NodeCodexSeatSocketFiles } from "../src/adapters/codex-seat-socket-files.js";
import { codexSeatHomePath } from "../src/domain/provider/codex/codex-seat-home.js";
import type { CodexAdapterFsOps, RunningCodexLaunch } from "../src/adapters/codex-runtime-adapter.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import type { PrepareCodexTeamWorkspace } from "../src/domain/provider/codex/codex-team-workspace.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { timeTextOf } from "../src/domain/time-values.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import type { SeatMcpSelection } from "../src/domain/provider/codex/codex-mcp-servers.js";
import { mcpTrustFixture } from "./helpers/mcp-trust-fixture.js";
import { createHash } from "node:crypto";
import { must } from "./helpers/must.js";
import { parseLaunchRecord, type SeatLaunchRecorder } from "../src/adapters/codex-launch-records.js";
import { RECORD_BOOT, RECORD_START, recorderOverFakeProc } from "./helpers/launch-record-shell.js";

const exec = promisify(execFile), roots: string[] = [];
const emptyFs = (home: string): CodexAdapterFsOps => ({ homedir: home, readFile: () => { throw new Error("not found"); }, writeFile: () => { return; }, exists: () => false, mkdirp: () => { return; } });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

const FAKE = (record: string) => `#!${process.execPath}
const fs = require("node:fs"), net = require("node:net");
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({ argv, home: process.env.CODEX_HOME, cwd: process.cwd(), ppid: process.ppid }) + "\\n");
if (argv.includes("app-server")) {
  if (process.env.FAKE_SERVER_FAILS) process.exit(3);
  process.on("SIGTERM", () => process.exit(0));
  net.createServer().listen(argv[argv.indexOf("--listen") + 1].replace(/^unix:\\/\\//, ""));
}
`;

const SEAT = "dev-impl@rig";

// workspaces-3akt: one switched-on Codex MCP server, its executable in a fixture folder the trust rule accepts (mcp-trust-fixture.ts).
const MCP_TRUST = mcpTrustFixture("socket-launch");
afterAll(() => { fs.rmSync(MCP_TRUST.dir, { recursive: true, force: true }); });
const AKT = path.join(MCP_TRUST.dir, "akt");
fs.writeFileSync(AKT, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
const AKT_ON: SeatMcpSelection = { ok: true, servers: [{ name: "akt", specDir: path.join(MCP_TRUST.dir, "spec"),
  declaration: { command: AKT, args: [], enabledTools: ["akt_ping"] },
  commandSha256: createHash("sha256").update(fs.readFileSync(AKT)).digest("hex"), argFiles: [] }] };
const mcpWords = (argv: readonly string[]) => argv.filter((w) => w.startsWith("mcp_servers."));

/** A pane that is a shell until the launch command is typed, then a Codex TUI; every other call is absent. */
function seatTmux(hostKind: "hc" | "tmux", ids: Record<string, string>): { tmux: TmuxAdapter; sent: () => string } {
  let launched = false;
  const commands: string[] = [];
  const tmux = stubOf<TmuxAdapter>({
    hostKind,
    getPaneCommand: vi.fn(() => Promise.resolve(launched ? "codex" : "bash")),
    getSessionEnv: vi.fn((_s: string, k: string) => Promise.resolve(ids[k])),
    capturePaneContent: vi.fn(() => Promise.resolve("OpenAI Codex (v0.166.0)\n› Ask Codex to do anything")),
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    getPanePid: vi.fn(() => Promise.resolve(null)),
    sendShellCommand: vi.fn((_s: string, cmd: string) => { launched = true; commands.push(cmd); return Promise.resolve({ ok: true as const }); }),
  });
  return { tmux, sent: () => String(commands.at(-1)) };
}
const gitDirs = (dirs: string[]) => () => Promise.resolve(dirs);
const quietDeps = { listProcesses: () => [], sleep: async () => { await Promise.resolve(); } };

const SHORT_TMP = process.platform === "darwin" ? "/tmp" : os.tmpdir();
const MAX_SOCKET_BYTES = process.platform === "darwin" ? 103 : 107;

function fixture(opts: { longHome?: boolean | undefined } = {}) {
  // A short root keeps the socket inside sun_path (103 B on macOS, 107 B on Linux); longHome pushes it past the limit.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(SHORT_TMP, "csla-"))); roots.push(root);
  const instance = opts.longHome ? path.join(root, "i".repeat(90)) : path.join(root, "i");
  const home = path.join(root, "h"), cwd = path.join(root, "w"), bin = path.join(root, "b"), docs = path.join(root, "d");
  const seatHome = codexSeatHomePath(instance, SEAT);
  for (const dir of [home, cwd, bin, docs, seatHome]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const record = path.join(root, "record.jsonl");
  fs.writeFileSync(path.join(bin, "codex"), FAKE(record), { mode: 0o700 });
  const cli = path.join(bin, "rig"); fs.writeFileSync(cli, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  vi.stubEnv("OPENRIG_SHARED_DOCS_ROOT", docs);
  vi.stubEnv("OPENRIG_YOLO", "");
  const env = { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, OPENRIG_HOME: instance };
  const ids: Record<string, string> = { OPENRIG_NODE_ID: "node", OPENRIG_SESSION_NAME: SEAT, OPENRIG_RUNTIME: "codex", OPENRIG_OCCUPANT_GENERATION: "g" };
  const tmux = () => seatTmux("hc", ids);
  const fsOps = { homedir: home, readFile: (p: string) => fs.readFileSync(p, "utf8"), writeFile: (p: string, c: string) => { fs.writeFileSync(p, c); }, exists: fs.existsSync, mkdirp: (p: string) => { fs.mkdirSync(p, { recursive: true }); } };

  async function launch(kind: "fresh" | "resume" | "fork", socket: { on: boolean } | null, extra: { codexHome?: string; binding?: Partial<NodeBinding>; prepareTeamWorkspace?: PrepareCodexTeamWorkspace; mcp?: SeatMcpSelection; launchRecords?: SeatLaunchRecorder } = {}) {
    const { tmux: t, sent } = tmux();
    const adapter = new CodexRuntimeAdapter({
      tmux: t, fsOps, launchPath: env.PATH, seatLaunchEnvironment: new SeatLaunchEnvironment(t, env, nodeMonotonicClock, root, nodeSeatLaunchEnvironmentFiles, cli, extra.codexHome),
      resolveGitAddDirs: gitDirs(["/repo/.git"]), ...quietDeps, ...(extra.codexHome ? { codexHome: extra.codexHome } : {}),
      ...(extra.prepareTeamWorkspace ? { prepareTeamWorkspace: extra.prepareTeamWorkspace } : {}),
      ...(socket ? { codexSocket: { enabled: () => socket.on, files: new NodeCodexSeatSocketFiles(instance) } } : {}),
      ...(extra.launchRecords ? { launchRecords: extra.launchRecords } : {}),
      ...(extra.mcp ? { readSeatMcpServers: () => must(extra.mcp), mcpTrustIo: MCP_TRUST.io } : {}),
    });
    await adapter.launchHarness(binding(cwd, extra.binding),
      { name: mintSessionName(SEAT), ...(kind === "resume" ? { resumeToken: "old" } : kind === "fork" ? { forkSource: { kind: "native_id" as const, value: "parent" } } : {}) });
    return sent();
  }
  /** workspaces-kox5: the in-place restart's relaunch of a running seat, built by the same adapter wiring. */
  async function relaunch(socket: { on: boolean }, running: RunningCodexLaunch, mcp?: SeatMcpSelection) {
    const { tmux: t } = tmux();
    const adapter = new CodexRuntimeAdapter({
      tmux: t, fsOps, launchPath: env.PATH, seatLaunchEnvironment: new SeatLaunchEnvironment(t, env, nodeMonotonicClock, root, nodeSeatLaunchEnvironmentFiles, cli),
      resolveGitAddDirs: gitDirs(["/repo/.git"]), ...quietDeps, codexSocket: { enabled: () => socket.on, files: new NodeCodexSeatSocketFiles(instance) },
      ...(mcp ? { readSeatMcpServers: () => mcp, mcpTrustIo: MCP_TRUST.io } : {}),
    });
    return adapter.buildResumeCommand(binding(cwd), { name: mintSessionName(SEAT), resumeToken: "old", running });
  }
  const run = async (command: string, extraEnv: Record<string, string> = {}) => {
    if (fs.existsSync(record)) fs.unlinkSync(record);
    await exec("/bin/bash", ["--noprofile", "--norc", "-c", command], { cwd: home, env: { ...env, ...extraEnv }, timeout: 15000 });
    return fs.readFileSync(record, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[]; home: string; cwd: string; ppid: number });
  };
  /** As a pane does it: the command in a script of its own, run by /bin/sh, here in `from`. */
  const runScript = async (command: string, from: string, extraEnv: Record<string, string> = {}) => {
    const script = path.join(root, "staged.txt");
    fs.writeFileSync(script, command + "\n");
    return run("cd '" + from + "' && exec /bin/sh '" + script + "'", extraEnv);
  };
  return { root, instance, seatHome, cwd, docs, ids, launch, relaunch, run, runScript, socket: path.join(seatHome, "run", "app.sock"), profileFile: path.join(seatHome, "openrig-seat.config.toml") };
}

function binding(cwd: string, extra: Partial<NodeBinding> = {}): NodeBinding {
  return { id: "b1", nodeId: mintNodeId("node"), tmuxSession: mintSessionName(SEAT), tmuxWindow: null, tmuxPane: null, updatedAt: timeTextOf(""), cwd, ...extra };
}

const REFUSED_ON_REMOTE = ["-s", "--sandbox", "-a", "--ask-for-approval", "--add-dir", "--no-daemon", "-C"];

describe("transport.codex_socket on, under hc: the wrapper runs the seat's app-server and a remote TUI", () => {
  it.each([["fresh", []], ["resume", ["resume", "old"]], ["fork", ["fork", "parent"]]] as const)("%s", async (kind, subcommand) => {
    const f = fixture();
    const rows = await f.run(await f.launch(kind, { on: true }));
    expect(rows).toHaveLength(2);
    const [server, tui] = rows as [typeof rows[0], typeof rows[0]];
    const queueRoot = path.join(f.docs, "rigs", "rig", "state", "dev");
    const roots = kind === "fresh" ? ["/repo/.git", queueRoot] : [queueRoot];
    // Server: the posture and the table as -c, the operational keys, and its socket; never -p (it refuses it, m32).
    expect(server.argv.slice(-3)).toEqual(["app-server", "--listen", `unix://${f.socket}`]);
    expect(server.argv).toContain('sandbox_mode="workspace-write"');
    expect(server.argv).toContain(`sandbox_workspace_write.writable_roots=${JSON.stringify(roots)}`);
    expect(server.argv).toContain("allow_login_shell=false");
    expect(server.argv).not.toContain("-p");
    // TUI: the seat profile, the remote socket and the subcommand; nothing a remote TUI refuses (m30, m31, m34).
    expect(tui.argv.slice(0, 2)).toEqual(["-p", "openrig-seat"]);
    expect(tui.argv.slice(tui.argv.indexOf("--remote"))).toEqual(["--remote", `unix://${f.socket}`, ...subcommand]);
    expect(tui.argv.filter((w) => REFUSED_ON_REMOTE.includes(w))).toEqual([]);
    expect(tui.argv.some((w) => /^(sandbox_mode|approval_policy|sandbox_workspace_write)/.test(w))).toBe(false);
    expect(tui.argv).toContain("tui.terminal_title=[]");
    // Both on the seat's own home, in the seat's cwd.
    for (const row of rows) expect(row).toMatchObject({ home: f.seatHome, cwd: f.cwd });
    // The seat profile file: regular, 0600, the same keys.
    const st = fs.lstatSync(f.profileFile);
    expect(st.isFile() && (st.mode & 0o777)).toBe(0o600);
    expect(parseToml(fs.readFileSync(f.profileFile, "utf8"))).toEqual({ sandbox_mode: "workspace-write", sandbox_workspace_write: { writable_roots: roots } });
    expect(fs.existsSync(f.socket), "the socket is removed when the TUI ends").toBe(false);
    expect((fs.lstatSync(path.dirname(f.socket)).mode & 0o777)).toBe(0o700);
  });

  it("full_bypass: both processes carry danger-full-access and never", async () => {
    const f = fixture();
    const rows = await f.run(await f.launch("resume", { on: true }, { binding: { launchPosture: "full_bypass" } }));
    expect(rows).toHaveLength(2);
    const server = must(rows[0]), tui = must(rows[1]);
    expect(server.argv).toEqual(expect.arrayContaining(['sandbox_mode="danger-full-access"', 'approval_policy="never"']));
    expect(parseToml(fs.readFileSync(f.profileFile, "utf8"))).toMatchObject({ sandbox_mode: "danger-full-access", approval_policy: "never" });
    expect(tui.argv.filter((w) => REFUSED_ON_REMOTE.includes(w))).toEqual([]);
  });
});

describe("workspaces-hsx5w: the shell that starts Codex records itself and its directory first", () => {
  const recording = (f: ReturnType<typeof fixture>) => {
    const file = path.join(f.root, "launch-record");
    return { launchRecords: recorderOverFakeProc(path.join(f.root, "proc"), () => file), read: () => fs.existsSync(file) ? parseLaunchRecord(fs.readFileSync(file, "utf8")) : null };
  };
  it.each(["fresh", "resume", "fork"] as const)("on paste, %s: the shell of the launch script, where it stands", async (kind) => {
    const f = fixture(), { launchRecords, read } = recording(f);
    const rows = await f.runScript(await f.launch(kind, { on: false }, { launchRecords }), f.docs);
    expect(rows).toHaveLength(1);
    expect(read()).toEqual({ pid: must(rows[0]).ppid, startTicks: RECORD_START, bootId: RECORD_BOOT, cwd: f.docs });
  });
  it("on a socket: the wrapper, in the directory of the seat, and not the shell of the launch script", async () => {
    const f = fixture(), { launchRecords, read } = recording(f);
    const rows = await f.runScript(await f.launch("fresh", { on: true }, { launchRecords }), f.docs);
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(read()).toEqual({ pid: row.ppid, startTicks: RECORD_START, bootId: RECORD_BOOT, cwd: f.cwd });
  });
  it("when the socket fails and Codex runs in place of the wrapper: no record names its parent", async () => {
    const f = fixture(), { launchRecords, read } = recording(f);
    const rows = await f.runScript(await f.launch("fresh", { on: true }, { launchRecords }), f.docs, { FAKE_SERVER_FAILS: "1" });
    expect(must(rows[1]).argv).not.toContain("--remote");
    expect(must(read()).pid).not.toBe(must(rows[1]).ppid);
  });
  it("a resume typed into the shell of a restarted seat is recorded too", async () => {
    const f = fixture();
    const { tmux, sent } = seatTmux("hc", f.ids);
    const adapter = new CodexRuntimeAdapter({ tmux, fsOps: emptyFs(f.root), ...quietDeps, launchRecords: { command: (name) => "record " + name } });
    await adapter.sendResumeCommand(mintSessionName(SEAT), "codex resume old", "old");
    expect(sent()).toBe("record " + SEAT + "\ncodex resume old");
  });
});

describe("workspaces-3akt: a socket seat's switched-on MCP servers go to its app-server, which runs the thread", () => {
  // Measured (bead workspaces-3akt, Codex 0.166.0): a remote TUI's `-c mcp_servers.<name>` never reaches the thread the app-server runs;
  // the server was never spawned. The app-server owns the MCP connections, so the override goes on its command, and nowhere on the TUI's.
  it.each(["fresh", "resume", "fork"] as const)("%s: the server carries the one override, the remote TUI none", async (kind) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const f = fixture();
    const rows = await f.run(await f.launch(kind, { on: true }, { mcp: AKT_ON }));
    expect(rows).toHaveLength(2);
    const [server, tui] = rows as [typeof rows[0], typeof rows[0]];
    expect(server.argv.slice(-3)).toEqual(["app-server", "--listen", `unix://${f.socket}`]);
    expect(mcpWords(server.argv)).toEqual([`mcp_servers.akt={command=${JSON.stringify(AKT)},args=[],enabled_tools=["akt_ping"]}`]);
    expect(server.argv[server.argv.indexOf(must(mcpWords(server.argv)[0])) - 1]).toBe("-c");
    expect(mcpWords(tui.argv)).toEqual([]);
    // The seat profile the TUI loads names no server either: the override is a launch word, never written to a file.
    expect(fs.readFileSync(f.profileFile, "utf8")).not.toContain("mcp_servers");
  });

  it("the paste fallback, when the server does not start, still carries the override on its one command", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const f = fixture();
    const rows = await f.run(await f.launch("resume", { on: true }, { mcp: AKT_ON }), { FAKE_SERVER_FAILS: "1" });
    expect(rows.map((r) => r.argv.includes("app-server") ? "server" : r.argv.includes("--remote") ? "remote" : "paste")).toEqual(["server", "paste"]);
    expect(mcpWords(must(rows[1]).argv)).toHaveLength(1);
  });

  // Measured on the same probe (bead note 04:10Z): a remote TUI's -m and model_reasoning_effort reach the thread (turn_context), so they stay
  // on the TUI and the server carries neither.
  it.each(["fresh", "resume"] as const)("%s: model and effort stay on the remote TUI; the server carries neither", async (kind) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const f = fixture();
    const rows = await f.run(await f.launch(kind, { on: true }, { mcp: AKT_ON, binding: { model: "gpt-probe", effort: "low" } }));
    const [server, tui] = rows as [typeof rows[0], typeof rows[0]];
    expect(tui.argv[tui.argv.indexOf("-m") + 1]).toBe("gpt-probe");
    expect(tui.argv.filter((w) => w === 'model_reasoning_effort="low"')).toHaveLength(1);
    expect(tui.argv[tui.argv.indexOf('model_reasoning_effort="low"') - 1]).toBe("-c");
    expect(server.argv).not.toContain("-m");
    expect(server.argv.some((w) => w.includes("model_reasoning_effort"))).toBe(false);
  });

  // workspaces-vf4pb.4: a code_mode seat's native code-mode feature runs the thread too, so it rides with the MCP servers to the server.
  it.each(["fresh", "resume", "fork"] as const)("%s: a code_mode seat's server enables code_mode_host and attaches no openrig MCP server; the TUI neither", async (kind) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const f = fixture();
    const rows = await f.run(await f.launch(kind, { on: true }, { mcp: { ok: true, servers: [] }, binding: { codeMode: true } }));
    const [server, tui] = rows as [typeof rows[0], typeof rows[0]];
    expect(server.argv.slice(-3)).toEqual(["app-server", "--listen", "unix://" + f.socket]);
    expect(server.argv[server.argv.indexOf("code_mode_host") - 1]).toBe("--enable");
    expect(server.argv.filter((w) => w === "code_mode_host")).toHaveLength(1);
    expect(tui.argv).not.toContain("code_mode_host");
    expect(rows.flatMap((r) => mcpWords(r.argv))).toEqual([]);
  });

  it("control: a seat with none switched on gives the server no override", async () => {
    const f = fixture();
    const rows = await f.run(await f.launch("resume", { on: true }, { mcp: { ok: true, servers: [] } }));
    expect(rows.flatMap((r) => mcpWords(r.argv))).toEqual([]);
  });

  it("an in-place restart's relaunch puts it on the server too, where the restart compares it for drift", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const f = fixture();
    await f.launch("resume", { on: true });
    const built = await f.relaunch({ on: true }, { networkOverride: false, daemonOptOut: true, addDirs: [path.join(f.docs, "rigs", "rig", "state", "dev")], transport: "socket" }, AKT_ON);
    if (!built.ok) throw new Error(built.error);
    expect(built.socket?.server).toContain(" -c 'mcp_servers.akt={");
    expect(built.socket?.server).toMatch(/ app-server --listen '[^']+'$/);
    expect(built.socket?.tui).not.toContain("mcp_servers");
  });
});

describe("workspaces-dd8q: the socket seat's writable roots are the same value as the paste command's --add-dir words", () => {
  const addDirs = (argv: string[]) => argv.flatMap((w, i) => (argv[i - 1] === "--add-dir" ? [w] : []));
  it("a team-workspace seat: the server table, the seat profile and the paste fallback name the team roots, in order", async () => {
    const f = fixture();
    const team = [path.join(f.root, "team ws"), path.join(f.root, "team-state")];
    const extra = { binding: { teamPermissionDefault: true }, prepareTeamWorkspace: () => [...team] };
    const roots = ["/repo/.git", ...team];
    const [server] = await f.run(await f.launch("fresh", { on: true }, extra));
    expect(server?.argv).toContain(`sandbox_workspace_write.writable_roots=${JSON.stringify(roots)}`);
    expect(parseToml(fs.readFileSync(f.profileFile, "utf8"))).toEqual({ sandbox_mode: "workspace-write", sandbox_workspace_write: { writable_roots: roots } });
    // The paste fallback of the same launch (its server fails): its --add-dir words are the same roots.
    const pasted = await f.run(await f.launch("fresh", { on: true }, extra), { FAKE_SERVER_FAILS: "1" });
    const paste = pasted.find((r) => !r.argv.includes("app-server") && !r.argv.includes("--remote"));
    expect(paste && addDirs(paste.argv)).toEqual(roots);
    // Control: without the team default the queue state root is granted instead.
    const [plain] = await f.run(await f.launch("fresh", { on: true }));
    expect(plain?.argv).toContain(`sandbox_workspace_write.writable_roots=${JSON.stringify(["/repo/.git", path.join(f.docs, "rigs", "rig", "state", "dev")])}`);
  });
});

describe("workspaces-kox5: an in-place restart's relaunch of a running socket seat", () => {
  const running = (f: ReturnType<typeof fixture>): RunningCodexLaunch => ({ networkOverride: false, daemonOptOut: true,
    addDirs: [path.join(f.docs, "rigs", "rig", "state", "dev")], transport: "socket" });

  it("runs the seat's wrapper again with resume, whatever the setting says now, and never writes the seat profile", async () => {
    const f = fixture();
    await f.launch("resume", { on: true });
    const before = { text: fs.readFileSync(f.profileFile, "utf8"), mtimeMs: fs.statSync(f.profileFile).mtimeMs };
    const built = await f.relaunch({ on: false }, running(f));
    if (!built.ok) throw new Error(built.error);
    expect(built.command).toContain(" openrig-codex-seat ");
    expect(built.socket).toMatchObject({ home: f.seatHome });
    expect(built.socket?.tui).toMatch(/^codex -p openrig-seat .* --remote '[^']+' resume 'old'$/);
    expect(built.socket?.server).toMatch(/ app-server --listen '[^']+'$/);
    expect({ text: fs.readFileSync(f.profileFile, "utf8"), mtimeMs: fs.statSync(f.profileFile).mtimeMs }).toEqual(before);
    // The relaunch runs: the server with the same table, the TUI on the same thread.
    const rows = await f.run(built.command);
    expect(rows).toHaveLength(2);
    const [server, tui] = rows as [typeof rows[0], typeof rows[0]];
    expect(server.argv).toContain(`sandbox_workspace_write.writable_roots=${JSON.stringify(running(f).addDirs)}`);
    expect(tui.argv.slice(tui.argv.indexOf("--remote"))).toEqual(["--remote", `unix://${f.socket}`, "resume", "old"]);
    for (const row of rows) expect(row).toMatchObject({ home: f.seatHome, cwd: f.cwd });
  });

  it("kox5 review F1: a relaunch whose app-server fails runs no paste resume; the fresh launch keeps its fallback", async () => {
    const f = fixture();
    await f.launch("resume", { on: true });
    const built = await f.relaunch({ on: true }, running(f));
    if (!built.ok) throw new Error(built.error);
    const failed = await f.run(built.command, { FAKE_SERVER_FAILS: "1" }).then(() => null, (e: unknown) => e as { code?: number; stderr?: string });
    expect(failed?.code).toBe(69);
    expect(failed?.stderr).toContain("this restart does not fall back to paste");
    const rows = fs.readFileSync(path.join(f.root, "record.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[] });
    expect(rows.map((r) => r.argv.includes("app-server") ? "server" : "other")).toEqual(["server"]);
    // Control: the fresh launch's wrapper, the same failing server, still resumes on paste (hfdb.3's launch contract).
    const pasted = await f.run(await f.launch("resume", { on: true }), { FAKE_SERVER_FAILS: "1" });
    expect(pasted.map((r) => r.argv.includes("app-server") ? "server" : r.argv.includes("--remote") ? "remote" : "paste")).toEqual(["server", "paste"]);
  });

  it("relaunches when the running Codex added its own keys to the seat profile (measured: [tui] state on a first launch)", async () => {
    const f = fixture();
    await f.launch("resume", { on: true });
    const touched = `${fs.readFileSync(f.profileFile, "utf8")}\n[tui]\nscreen_reader_detection_done = true\n\n[tui.model_availability_nux]\n"gpt-6.1-sol" = 1\n`;
    fs.writeFileSync(f.profileFile, touched);
    const built = await f.relaunch({ on: true }, running(f));
    expect(built.ok).toBe(true);
    expect(fs.readFileSync(f.profileFile, "utf8")).toBe(touched);
  });

  it("refuses when a permission key was added to the seat profile", async () => {
    const f = fixture();
    await f.launch("resume", { on: true });
    fs.writeFileSync(f.profileFile, `approval_policy = "never"\n${fs.readFileSync(f.profileFile, "utf8")}`);
    expect(await f.relaunch({ on: true }, running(f))).toEqual({ ok: false, error: "the seat's socket relaunch is unavailable (seat_profile_changed)" });
  });

  it("refuses when the seat profile is not what the seat's posture gives now, and leaves it as it is", async () => {
    const f = fixture();
    await f.launch("resume", { on: true });
    fs.writeFileSync(f.profileFile, 'sandbox_mode = "read-only"\n');
    expect(await f.relaunch({ on: true }, running(f))).toEqual({ ok: false, error: "the seat's socket relaunch is unavailable (seat_profile_changed)" });
    expect(fs.readFileSync(f.profileFile, "utf8")).toBe('sandbox_mode = "read-only"\n');
  });

  it("refuses when there is no seat profile, and writes none", async () => {
    const f = fixture();
    expect(await f.relaunch({ on: true }, running(f))).toEqual({ ok: false, error: "the seat's socket relaunch is unavailable (seat_profile_changed)" });
    expect(fs.existsSync(f.profileFile)).toBe(false);
  });

  it("refuses when the launch environment could not run the wrapper (no seat identity on the pane), never falling back to paste", async () => {
    const f = fixture();
    await f.launch("resume", { on: true });
    delete f.ids["OPENRIG_NODE_ID"];
    expect(await f.relaunch({ on: true }, running(f))).toEqual({ ok: false,
      error: "the seat's socket relaunch is unavailable (the launch environment could not run the wrapper)" });
  });

  it("a paste running launch stays paste, with the setting on", async () => {
    const f = fixture();
    const socket = running(f);
    const built = await f.relaunch({ on: true }, { networkOverride: socket.networkOverride, daemonOptOut: socket.daemonOptOut, addDirs: socket.addDirs });
    if (!built.ok) throw new Error(built.error);
    expect(built.command).not.toContain("openrig-codex-seat");
    expect("socket" in built).toBe(false);
  });
});

describe("paste: today's command, byte for byte", () => {
  it.each(["fresh", "resume", "fork"] as const)("%s: the setting off is the same command as no socket wiring at all", async (kind) => {
    const f = fixture();
    expect(await f.launch(kind, { on: false })).toBe(await f.launch(kind, null));
  });

  const refusals: [string, (f: ReturnType<typeof fixture>) => { codexHome?: string } | undefined, boolean?][] = [
    ["an explicitly selected CODEX_HOME (#638)", (f) => ({ codexHome: path.join(f.root, "h") })],
    ["a run folder that is a link", (f) => { fs.symlinkSync(f.root, path.join(f.seatHome, "run")); return undefined; }],
    ["a run folder open to the group", (f) => { fs.mkdirSync(path.join(f.seatHome, "run"), { mode: 0o700 }); fs.chmodSync(path.join(f.seatHome, "run"), 0o770); return undefined; }],
    ["a seat profile path that is a link", (f) => { fs.symlinkSync(path.join(f.root, "elsewhere"), f.profileFile); return undefined; }],
    ["a socket path over 107 bytes", () => undefined, true],
  ];
  it.each(refusals)("%s: launches on paste, says why, writes nothing through it", async (_name, arrange, longHome) => {
    const f = fixture({ longHome });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const extra = arrange(f) ?? {};
    const pasted = await f.launch("resume", { on: true }, extra);
    expect(pasted).toBe(await f.launch("resume", null, extra));
    expect(warn.mock.calls.some(([m]) => /Codex socket launch not used \((codex_home_selected|run_folder_unsafe|seat_profile_unwritable|socket_path_too_long)\)/.test(String(m)))).toBe(true);
    expect(fs.existsSync(path.join(f.root, "elsewhere")), "nothing was written through a link").toBe(false);
  });

  it("the socket path budget at its edge: platform sun_path max is the socket, +1 is paste", async () => {
    for (const [extraBytes, socketExpected] of [[0, true], [1, false]] as const) {
      const f = fixture();
      const sockLen = Buffer.byteLength(f.socket);
      // Re-home the instance so the socket path is exactly MAX_SOCKET_BYTES + extraBytes bytes.
      const pad = MAX_SOCKET_BYTES + extraBytes - sockLen;
      const g = { ...f };
      const instance = path.join(path.dirname(f.instance), "i".repeat(1 + pad));
      const seatHome = codexSeatHomePath(instance, SEAT);
      fs.mkdirSync(seatHome, { recursive: true, mode: 0o700 });
      expect(Buffer.byteLength(path.join(seatHome, "run", "app.sock"))).toBe(MAX_SOCKET_BYTES + extraBytes);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const files = new NodeCodexSeatSocketFiles(instance);
      expect(files.seatPaths(SEAT).socket).toBe(path.join(seatHome, "run", "app.sock"));
      const { tmux: t, sent: sentOf } = seatTmux("hc", { OPENRIG_NODE_ID: "node", OPENRIG_SESSION_NAME: SEAT });
      const adapter = new CodexRuntimeAdapter({ tmux: t, fsOps: emptyFs(g.root), ...quietDeps,
        seatLaunchEnvironment: new SeatLaunchEnvironment(t, { PATH: `${path.join(g.root, "b")}:/usr/bin:/bin`, OPENRIG_HOME: instance }, nodeMonotonicClock, g.root, nodeSeatLaunchEnvironmentFiles, path.join(g.root, "b", "rig")),
        resolveGitAddDirs: gitDirs([]), codexSocket: { enabled: () => true, files } });
      await adapter.launchHarness(binding(g.cwd), { name: mintSessionName(SEAT), resumeToken: "old" });
      const sent = sentOf();
      expect(sent.includes("--remote"), `socket path of ${String(MAX_SOCKET_BYTES + extraBytes)} bytes`).toBe(socketExpected);
      expect(warn.mock.calls.some(([m]) => String(m).includes("socket_path_too_long"))).toBe(!socketExpected);
      warn.mockRestore();
    }
  });
});

describe("hosts other than hc keep paste", () => {
  it("tmux: no wrapper, whatever the setting", async () => {
    const f = fixture();
    const cmd = await f.launch("resume", { on: true });
    expect(cmd).toContain("--remote");
    // The same launch on a tmux host.
    // The same session ids as the hc rows, so the launch environment takes its resolved path (the one that would apply a wrap).
    const { tmux: t, sent } = seatTmux("tmux", { OPENRIG_NODE_ID: "node", OPENRIG_SESSION_NAME: SEAT, OPENRIG_RUNTIME: "codex", OPENRIG_OCCUPANT_GENERATION: "g" });
    const adapter = new CodexRuntimeAdapter({ tmux: t, fsOps: emptyFs(f.root), ...quietDeps,
      seatLaunchEnvironment: new SeatLaunchEnvironment(t, { PATH: `${path.join(f.root, "b")}:${path.dirname(process.execPath)}:/usr/bin:/bin`, OPENRIG_HOME: f.instance }, nodeMonotonicClock, f.root, nodeSeatLaunchEnvironmentFiles, path.join(f.root, "b", "rig")),
      resolveGitAddDirs: gitDirs([]), codexSocket: { enabled: () => true, files: new NodeCodexSeatSocketFiles(f.instance) } });
    await adapter.launchHarness(binding(f.cwd), { name: mintSessionName(SEAT), resumeToken: "old" });
    expect(sent()).toMatch(/codex/);
    expect(sent()).not.toContain("--remote");
  });
});

describe("the seat folders are this user's own (defining test 2: another owner)", () => {
  // The seat home's owner is checked before the run folder is made and before the profile is written. The run folder's own owner check
  // (same uid) is reachable only under a home this user owns, so a run folder of another owner needs root to arrange: not tested here.
  it("hfdb.3 review N2: an existing seat profile is made 0600 when it is rewritten", () => {
    const f = fixture();
    const files = new NodeCodexSeatSocketFiles(f.instance);
    const home = files.seatPaths(SEAT).home;
    for (const mode of [0o644, 0o666]) {
      fs.writeFileSync(f.profileFile, "old = 1\n"); fs.chmodSync(f.profileFile, mode);
      files.writeSeatProfile(home, "x = 1\n");
      expect(fs.statSync(f.profileFile).mode & 0o777).toBe(0o600);
      expect(fs.readFileSync(f.profileFile, "utf8")).toBe("x = 1\n");
    }
  });

  it("hfdb.3 review N2: an existing seat profile owned by another user is not written", () => {
    const f = fixture();
    const uid = process.getuid?.() ?? -1;
    fs.writeFileSync(f.profileFile, "old = 1\n", { mode: 0o600 });
    // The home is the test user's; only the file's owner reads as someone else.
    const files = new NodeCodexSeatSocketFiles(f.instance, uid, (p) => {
      const st = fs.lstatSync(p);
      return p === f.profileFile ? Object.assign(Object.create(Object.getPrototypeOf(st) as object) as fs.Stats, st, { uid: uid + 1 }) : st;
    });
    expect(() => { files.writeSeatProfile(files.seatPaths(SEAT).home, "x = 1\n"); }).toThrow(/not this user's/);
    expect(fs.readFileSync(f.profileFile, "utf8")).toBe("old = 1\n");
  });

  // hfdb.3 umask fix (CoS ruling 2026-12-03: tighten, not refuse). A daemon under umask 002 made seat homes 0775, and the live Sparky
  // unit runs UMask=0002, so refusing them would put every live socket seat on paste. A home this user owns, a real folder and not a
  // link, is closed to 0700 before the check; anything else is still refused with seat_home_unsafe.
  it.each(["775", "757", "770", "755"])("hfdb.3 umask fix: an existing own seat home at %s is closed to 0700 and launches on the socket", async (mode) => {
    const f = fixture();
    fs.chmodSync(f.seatHome, parseInt(mode, 8));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const rows = await f.run(await f.launch("resume", { on: true }));
    expect(rows).toHaveLength(2);
    expect(must(rows[1]).argv.slice(must(rows[1]).argv.indexOf("--remote"))).toEqual(["--remote", `unix://${f.socket}`, "resume", "old"]);
    expect(fs.lstatSync(f.seatHome).mode & 0o777).toBe(0o700);
    expect(warn.mock.calls.some(([m]) => String(m).includes('seat_home_unsafe'))).toBe(false);
  });

  it("hfdb.3 umask fix: a seat home that is a link launches on paste (seat_home_unsafe); the folder it points at keeps its mode", async () => {
    const f = fixture();
    const target = path.join(f.root, "elsewhere-home");
    fs.mkdirSync(target, { mode: 0o700 });
    fs.chmodSync(target, 0o775);
    fs.rmdirSync(f.seatHome);
    fs.symlinkSync(target, f.seatHome);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await f.launch("resume", { on: true })).toBe(await f.launch("resume", null));
    expect(warn.mock.calls.some(([m]) => String(m).includes('Codex socket launch not used (seat_home_unsafe)'))).toBe(true);
    expect(fs.lstatSync(target).mode & 0o777).toBe(0o775);
    expect(fs.existsSync(path.join(target, "openrig-seat.config.toml"))).toBe(false);
  });

  it("hfdb.3 umask fix: a 0775 seat home another user owns is refused and keeps its mode; the same home under this user is closed", () => {
    const f = fixture();
    const uid = process.getuid?.() ?? -1;
    fs.chmodSync(f.seatHome, 0o775);
    expect(new NodeCodexSeatSocketFiles(f.instance, uid + 1).secureSeatHome(f.seatHome)).toBe(false);
    expect(fs.lstatSync(f.seatHome).mode & 0o777).toBe(0o775);
    // Positive control: this user's uid closes it.
    expect(new NodeCodexSeatSocketFiles(f.instance, uid).secureSeatHome(f.seatHome)).toBe(true);
    expect(fs.lstatSync(f.seatHome).mode & 0o777).toBe(0o700);
  });

  it("hfdb.3 umask fix: a seat home swapped between the check and the close (another device/inode) is not closed, and is refused", () => {
    const f = fixture();
    const uid = process.getuid?.() ?? -1;
    fs.chmodSync(f.seatHome, 0o775);
    // The checked stat names another folder (inode + 1): what a swap after the lstat looks like to the descriptor's fstat.
    const swapped = new NodeCodexSeatSocketFiles(f.instance, uid, (p) => {
      const st = fs.lstatSync(p);
      return p === f.seatHome ? Object.assign(Object.create(Object.getPrototypeOf(st) as object) as fs.Stats, st, { ino: st.ino + 1 }) : st;
    });
    expect(swapped.secureSeatHome(f.seatHome)).toBe(false);
    expect(fs.lstatSync(f.seatHome).mode & 0o777).toBe(0o775);
  });

  it("hfdb.3 review H2: a run folder another user owns, under the user's own home, is refused", () => {
    const f = fixture();
    const uid = process.getuid?.() ?? -1;
    const run = path.join(f.seatHome, "run");
    fs.mkdirSync(run, { mode: 0o700 });
    const files = new NodeCodexSeatSocketFiles(f.instance, uid, (p) => {
      const st = fs.lstatSync(p);
      return p === run ? Object.assign(Object.create(Object.getPrototypeOf(st) as object) as fs.Stats, st, { uid: uid + 1 }) : st;
    });
    expect(files.prepareRunFolder(f.seatHome)).toBe(false);
    // Positive control: the same folders with the real owner.
    expect(new NodeCodexSeatSocketFiles(f.instance, uid).prepareRunFolder(f.seatHome)).toBe(true);
  });

  it("hfdb.3 review H5: a named profile that is a link is not read; the regular file is", () => {
    const f = fixture();
    const files = new NodeCodexSeatSocketFiles(f.instance);
    const target = path.join(f.root, "elsewhere.toml");
    fs.writeFileSync(target, 'model = "m"\n');
    fs.symlinkSync(target, path.join(f.seatHome, "team.config.toml"));
    expect(files.readNamedProfile(f.seatHome, "team")).toBeNull();
    fs.copyFileSync(target, path.join(f.seatHome, "own.config.toml"));
    expect(files.readNamedProfile(f.seatHome, "own")).toBe('model = "m"\n');
  });

  it("a seat home owned by another user refuses socket mode and the profile write; the same home under this user is taken", () => {
    const f = fixture();
    const uid = process.getuid?.() ?? -1;
    const other = new NodeCodexSeatSocketFiles(f.instance, uid + 1);
    const mine = new NodeCodexSeatSocketFiles(f.instance, uid);
    const home = mine.seatPaths(SEAT).home;
    expect(other.prepareRunFolder(home)).toBe(false);
    expect(fs.existsSync(path.join(home, "run")), "no run folder made for another owner").toBe(false);
    expect(() => { other.writeSeatProfile(home, "x = 1\n"); }).toThrow(/is not this user's own folder/);
    expect(fs.readdirSync(home), "nothing written").toEqual([]);
    // Positive control: the same folder, this user's uid.
    expect(mine.prepareRunFolder(home)).toBe(true);
    expect(fs.statSync(path.join(home, "run")).mode & 0o777).toBe(0o700);
  });
});
