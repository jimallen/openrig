import { inheritedGitConfig } from "../src/domain/seat-launch-environment.js";
import { timeTextOf } from "../src/domain/time-values.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { seatPersistence } from "./helpers/seat-persistence.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { MemorySeatStartupRecords, memoryStartupRigNames } from "./helpers/memory-seat-startup-records.js";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { refusingSeatInventory } from "./helpers/seat-inventory.js";
import Database from "better-sqlite3";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, chmodSync, readFileSync, symlinkSync, renameSync, realpathSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { composeClaudeManagedLaunch } from "../src/adapters/sqlite-claude-managed-launch.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";

type ExecFileMockFn = (file: string, args: readonly string[], options: { cwd?: string; env?: Record<string, string | undefined> }, done: (err: Error | null, stdout: string) => void) => void;
function mockExecFileImpl(fn: ExecFileMockFn): void {
  const mocked: object = vi.mocked(execFile);
  (Reflect.get(mocked, "mockImplementation") as (impl: ExecFileMockFn) => void).call(mocked, fn);
}
import { seatLifecycleService } from "../src/routes/seat.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { createNodeCliProbe } from "../src/adapters/node-cli-probe.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

// No provider, tmux or startup. Config-selection cases execute only a private
// fake Claude through the generated shell command; other child calls are mocked.
vi.mock("node:child_process", () => ({ execFile: vi.fn() }));
// Simulate eligibility for inert fixtures; path resolution/stat/replacement use
// private real files. Config-selection cases additionally execute their fake.
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  // The private fake executable must be usable on Windows too, where chmod
  // does not create POSIX execute bits.
  return { ...fs, accessSync: (file: string) => { if (!fs.statSync(file).isFile()) throw Error("not executable"); } };
});
const open: Database.Database[] = [];
// Each fixture() mints its own temp root. Remove exactly the roots this run minted (never a name match in the
// shared temp dir, so a parallel run's roots are untouched) once the test, and its database, are finished.
const roots: string[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close(); vi.clearAllMocks(); vi.unstubAllEnvs();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});
// Check: no root this file minted is still in the temp dir (afterAll runs after failed tests too).
afterAll(() => {
  const leftovers = roots.filter(root => existsSync(root));
  for (const root of leftovers) rmSync(root, { recursive: true, force: true });
  expect(roots.length, "positive control: the file minted temp roots").toBeGreaterThan(0);
  expect(leftovers, "temp roots left behind by s03-bound-launch fixtures").toEqual([]);
});
const fsOps = { readFile: () => { throw Error("forbidden projection"); }, writeFile: () => { throw Error("forbidden projection"); },
  exists: () => false, mkdirp: () => { throw Error("forbidden projection"); }, copyFile: () => { throw Error("forbidden projection"); } };
const help = '--permission-mode <mode> (choices: "acceptEdits", "auto", "default")';

function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "s03-bound-"))); roots.push(root);
  const cwd = path.join(root, "seat's workspace"); mkdirSync(path.join(cwd, "bin"), { recursive: true });
  const executable = path.join(cwd, "bin", "claude"); writeFileSync(executable, "inert fake executable"); chmodSync(executable, 0o700);
  const daemonBin = path.join(root, "daemon-bin"); mkdirSync(daemonBin); writeFileSync(path.join(daemonBin, "claude"), "different daemon executable"); chmodSync(path.join(daemonBin, "claude"), 0o700);
  const db = new Database(":memory:"); open.push(db);
  // Minimal tables, not a migration or a daemon fixture.
  // workspaces-pocg.9.25b2: the selection is now written by the real seat writer, which resolves the seat by (rig_id, logical_id) and appends
  // its event with the events table's own columns; the schema carries those, still not a migration.
  db.exec(`CREATE TABLE nodes(id TEXT, rig_id TEXT, logical_id TEXT, runtime TEXT, cwd TEXT);
    CREATE TABLE bindings(id TEXT, node_id TEXT, tmux_session TEXT, tmux_pane TEXT);
    CREATE TABLE occupant_tenures(node_id TEXT, generation_uuid TEXT, generation_ordinal INTEGER);
    CREATE TABLE node_permission_selections(node_id TEXT PRIMARY KEY, runtime TEXT, mode TEXT, actor TEXT, reason TEXT, updated_at TEXT);
    CREATE TABLE events(seq INTEGER PRIMARY KEY AUTOINCREMENT, rig_id TEXT, node_id TEXT, type TEXT, payload TEXT, created_at TEXT DEFAULT (datetime('now')));`);
  db.prepare("INSERT INTO nodes VALUES ('node','rig','owner','claude-code',?)").run(cwd);
  db.exec("INSERT INTO bindings VALUES ('binding','node','seat','%1'); INSERT INTO occupant_tenures VALUES ('node','generation-1',1)");
  const env: Record<string,string> = { PATH: "./bin" + path.delimiter + daemonBin, HOME: path.join(root, "home"), CLAUDE_CONFIG_DIR: "./config",
    ANTHROPIC_API_KEY: "synthetic-secret-never-in-command", OPENRIG_HOME: path.join(root, "instance") };
  const renderer = { TERM: "dumb", COLORTERM: "daemon-value", LANG: "C",
    LC_CTYPE: "C", LC_MESSAGES: "C", UNAPPROVED_RENDERER_VALUE: "must-not-forward" };
  const managed = composeClaudeManagedLaunch(db, env, renderer, () => [], createNodeCliProbe());
  const calls: string[] = [];
  const tmux = stubOf<TmuxAdapter>({ sendShellCommand: vi.fn((_target: string, command: string, check?: () => void) => { check?.(); calls.push(command); return Promise.resolve({ ok: true as const }); }),
    sendText: vi.fn((_target: string, command: string) => { calls.push(command); return Promise.resolve({ ok: true as const }); }),
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })), getPaneCommand: () => Promise.resolve("claude"), capturePaneContent: () => Promise.resolve("Claude Code\n>") });
  const adapter = new ClaudeCodeAdapter({ tmux, fsOps, claudeManagedLaunch: managed, sessionIdFactory: () => "fresh-id" });
  const binding: NodeBinding = { id: "binding", nodeId: mintNodeId("node"), cwd, attachmentType: "tmux", tmuxSession: mintSessionName("seat"), tmuxPane: "%1",
    tmuxWindow: null, updatedAt: timeTextOf(""), permissionMode: "auto", model: "model's-choice" };
  const sessionRecords = new SqliteSessionRecords(db);
  const sessionRegistry = new SessionRegistry(sessionRecords);
  const seatWriter = new SqliteSeatWriter(db, sessionRegistry);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const eventBus = new EventBus(new SqliteRigEventLog(db));
  vi.spyOn(eventBus, "notifySubscribers").mockImplementation(() => undefined);
  const persistence = seatPersistence(db);
  const seatLifecycleStore = persistence.seatLifecycleStoreFor({ rigRepo, sessionRecords, eventBus, seatWriter });
  const deps: Record<string,unknown> = { daemonStartedAt: new Date("2020-01-01T00:00:00.000Z"), startupReadPorts: { startupRecords: new MemorySeatStartupRecords(), rigNames: memoryStartupRigNames }, seatInventory: refusingSeatInventory(), seatWriter, rigRepo, sessionRegistry, sessionRecords, ...persistence, seatLifecycleStore, eventBus, tmuxAdapter: tmux, runtimeAdapters: { "claude-code": adapter } };
  // Use the production route constructor and its actual adapter/service wiring.
  const service = seatLifecycleService({ get: key => deps[key] });
  Reflect.set(service, "resolveSeat", () => ({ nodeId: "node", entry: { runtime: "claude-code", cwd } }));
  Reflect.set(service, "describe", () => ({ nodeId: "node", rigId: "rig", logicalId: "owner", rigName: "rig" }));
  mockExecFileImpl((file, _args, options, done) => {
    expect(file).toBe(executable); expect(options.cwd).toBe(cwd); expect(options.env?.["PATH"]).toBe(path.join(cwd,"bin") + path.delimiter + daemonBin);
    expect(options.env?.["ANTHROPIC_API_KEY"]).toBeUndefined(); done(null, help);
  });
  return { root, cwd, executable, daemonBin, db, env, renderer, managed, tmux, calls, adapter, binding, service, eventBus };
}
const input = { seatRef: "owner@rig", mode: "auto", actor: "operator", reason: "deliberate choice" };

describe("S03 production managed capability selection", () => {
  it.skipIf(process.platform === "win32").each([
    { USER: "fixture-user", LOGNAME: "fixture-login" },
    { USER: "fixture-user" }, { LOGNAME: "fixture-login" }, {},
  ])("forwards only supplied daemon user names through the actual startup channel: %j", async names => {
    const f = fixture();
    // Execute the actual initializer, without starting a daemon or reading its env.
    const source = readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");
    const start = source.indexOf("const launchSessionEnv:");
    expect(start).toBeGreaterThan(-1);
    const expression = source.slice(source.indexOf("{", start), source.indexOf("\n  };", start) + 4);
    const sessionEnv = runInNewContext(`(${expression})`, {
      process: { env: { PATH: f.env["PATH"], ...names, BEADS_ACTOR: "operator-choice", UNRELATED_VALUE: "not-forwarded" } },
      OPENRIG_HOME: f.env["OPENRIG_HOME"], openRigPort: "1", openRigHost: "127.0.0.1",
      resolvedActivityHookUrl: "http://127.0.0.1:1", resolvedActivityHookToken: "synthetic-only",
      providerAuthEnv: {}, daemonHome: f.env["HOME"], codexHome: path.join(f.root, "codex"),
      inheritedGitConfig,  // workspaces-f286: the initializer also carries the daemon's own git config entries (none in this env)
    }) as Record<string, string | undefined>;
    expect(sessionEnv).not.toHaveProperty("BEADS_ACTOR");
    expect(Object.keys(f.env).sort()).toEqual(["ANTHROPIC_API_KEY", "CLAUDE_CONFIG_DIR", "HOME", "OPENRIG_HOME", "PATH"]);
    delete f.env["ANTHROPIC_API_KEY"];
    delete f.env["CLAUDE_CONFIG_DIR"];
    delete f.env["HOME"];
    delete f.env["OPENRIG_HOME"];
    delete f.env["PATH"];
    Object.assign(f.env, sessionEnv);
    writeFileSync(f.executable, `#!${process.execPath}\nif (process.argv.includes('--help')) console.log(${JSON.stringify(help)}); else console.log(JSON.stringify(Object.fromEntries(['USER','LOGNAME','BEADS_ACTOR','UNRELATED_VALUE'].filter(k => process.env[k] !== undefined).map(k => [k,process.env[k]]))));\n`);
    const native = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    vi.mocked(execFile).mockImplementation(native.execFile);
    const prepared = await f.managed.prepare({ nodeId: mintNodeId("node"), session: "seat", pane: "%1" }, "auto");
    const child = native.execFileSync("/bin/sh", ["-c", prepared.command(["--permission-mode", "auto"])], {
      encoding: "utf8", timeout: 3000,
      env: { ...sessionEnv, BEADS_ACTOR: "seat@rig", UNRELATED_VALUE: "not-forwarded" },
    });
    expect(JSON.parse(child)).toEqual({ ...names, BEADS_ACTOR: "seat@rig" });
  });
  it.each([
    ["unset", undefined, "present"], ["relative", "./config", "present"],
    ["absolute", "/inert/explicit-config", "present"], ["empty", "", "present"],
    ["absent terminal", undefined, "absent"], ["empty terminal", undefined, "empty"],
  ])("preserves %s config selection in help and the executed launch", async (_label, selected, terminal) => {
    const f = fixture();
    if (selected === undefined) delete f.env["CLAUDE_CONFIG_DIR"];
    else f.env["CLAUDE_CONFIG_DIR"] = selected;
    const helpReceipt = path.join(f.cwd, "help-env.json");
    // Observe the actual child environment, using only synthetic credentials.
    writeFileSync(f.executable, `#!${process.execPath}\n
const fs = require('node:fs');
    const keys = ['CLAUDE_CONFIG_DIR', 'HOME', 'TERM', 'COLORTERM', 'LANG', 'LC_CTYPE', 'LC_MESSAGES',
      'UNAPPROVED_RENDERER_VALUE', 'ANTHROPIC_API_KEY', 'OPENRIG_HOME',
  'OPENRIG_NODE_ID', 'OPENRIG_RUNTIME', 'OPENRIG_SESSION_NAME', 'OPENRIG_OCCUPANT_GENERATION'];
const env = Object.fromEntries(keys.filter(k => process.env[k] !== undefined).map(k => [k, process.env[k]]));
if (process.argv.includes('--help')) {
  fs.writeFileSync(${JSON.stringify(helpReceipt)}, JSON.stringify(env));
  console.log(${JSON.stringify(help)});
} else console.log(JSON.stringify({ env, args: process.argv.slice(2), cwd: process.cwd() }));
`);
    const native = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    vi.mocked(execFile).mockImplementation(native.execFile);
    const prepared = await f.managed.prepare({ nodeId: mintNodeId("node"), session: "seat", pane: "%1" }, "auto");
    const configDir = path.resolve(f.cwd, selected ?? path.join(must(f.env["HOME"]), ".claude"));
    expect(prepared.configDir).toBe(configDir);
    const args = ["--permission-mode", "auto", "--name", "seat's literal name"];
    const command = prepared.command(args);
    expect(command).not.toContain(f.env["ANTHROPIC_API_KEY"]);
    const paneEnv: Record<string, string> = { ...f.env, UNAPPROVED_RENDERER_VALUE: "must-not-forward",
      CLAUDE_CONFIG_DIR: "/inert/not-the-managed-selection", OPENRIG_NODE_ID: "not-the-target" };
    if (terminal !== "absent") Object.assign(paneEnv, Object.fromEntries(Object.entries({
      TERM: "tmux-256color", COLORTERM: "truecolor", LANG: "en_US.UTF-8",
      LC_CTYPE: "en_US.UTF-8", LC_MESSAGES: "en_US.UTF-8",
    }).map(([key, value]) => [key, terminal === "empty" ? "" : value])));
    // Some shells initialize TERM; model absent pane variables before expansion.
    const paneCommand = terminal === "absent"
      ? `unset TERM COLORTERM LANG LC_CTYPE LC_MESSAGES; ${command}`
      : command;
    const stdout = await new Promise<string>((resolve, reject) => {
      native.execFile("/bin/sh", ["-c", paneCommand], { encoding: "utf8", timeout: 3000,
        env: paneEnv },
      (error, out) => { if (error) reject(error instanceof Error ? error : new Error(typeof error === "string" ? error : "execFile failed")); else resolve(out); });
    });
    const launched = JSON.parse(stdout) as { env: Record<string, string | undefined>; args: string[]; cwd: string };
    const queried = JSON.parse(readFileSync(helpReceipt, "utf8")) as Record<string, string | undefined>;
    for (const env of [queried, launched.env]) {
      if (selected === undefined) expect.soft(env).not.toHaveProperty("CLAUDE_CONFIG_DIR");
      else expect(env["CLAUDE_CONFIG_DIR"]).toBe(configDir);
    }
    if (selected === undefined) expect.soft(command).not.toContain("CLAUDE_CONFIG_DIR=");
    expect(queried).not.toHaveProperty("ANTHROPIC_API_KEY");
    if (terminal === "present") expect(launched.env).toMatchObject({ TERM: "tmux-256color", COLORTERM: "truecolor", LANG: "en_US.UTF-8",
      LC_CTYPE: "en_US.UTF-8", LC_MESSAGES: "en_US.UTF-8" });
    else for (const key of ["TERM", "COLORTERM", "LANG", "LC_CTYPE", "LC_MESSAGES"]) expect(launched.env).not.toHaveProperty(key);
    for (const key of ["TERM", "COLORTERM", "LANG", "LC_CTYPE", "LC_MESSAGES"]) expect(queried).not.toHaveProperty(key);
    expect(launched.env).not.toHaveProperty("UNAPPROVED_RENDERER_VALUE");
    expect(launched).toMatchObject({ cwd: f.cwd, args, env: {
      HOME: f.env["HOME"], ANTHROPIC_API_KEY: f.env["ANTHROPIC_API_KEY"], OPENRIG_HOME: f.env["OPENRIG_HOME"],
      OPENRIG_NODE_ID: "node", OPENRIG_RUNTIME: "claude-code", OPENRIG_SESSION_NAME: "seat",
      OPENRIG_OCCUPANT_GENERATION: "generation-1",
    } });
  });
  it("forwards only terminal and locale variables into the isolated Claude environment", async () => {
    const f = fixture();
    const prepared = await f.managed.prepare({ nodeId: mintNodeId("node"), session: "seat", pane: "%1" }, "auto");
    const command = prepared.command([]);
    for (const key of ["TERM", "COLORTERM", "LANG", "LC_ALL", "LC_CTYPE", "LC_MESSAGES",
      "LC_COLLATE", "LC_NUMERIC", "LC_TIME", "LC_MONETARY"]) {
      expect(command).toContain(`\${${key}:+"${key}=$${key}"}`);
    }
    expect(command).not.toContain("UNAPPROVED_RENDERER_VALUE");
  });
  it("detects unset config becoming explicit even when the storage directory stays the same", async () => {
    const f = fixture(); delete f.env["CLAUDE_CONFIG_DIR"];
    const prepared = await f.managed.prepare({ nodeId: mintNodeId("node"), session: "seat" }, "auto");
    f.env["CLAUDE_CONFIG_DIR"] = path.join(must(f.env["HOME"]), ".claude");
    expect(() => prepared.command([])).toThrow(/context changed/);
  });
  it("selects and audits through the production service/adapter seam, without launch or secret copies", async () => {
    const f = fixture(); vi.stubEnv("PATH", f.daemonBin);
    expect(await f.service.setPermissions(input)).toEqual(expect.objectContaining({ ok: true, changed: true, to: { runtime: "claude-code", mode: "auto" } }));
    expect(f.db.prepare("SELECT mode FROM node_permission_selections").get()).toEqual({ mode: "auto" });
    expect(f.db.prepare("SELECT COUNT(*) n FROM events").get()).toEqual({ n: 1 }); expect(f.calls).toEqual([]);
    expect(JSON.stringify(f.db.prepare("SELECT * FROM events").all())).not.toContain(f.env["ANTHROPIC_API_KEY"]);
  });
  it("does not try a daemon executable just because its vocabulary is newer", async () => {
    const f = fixture(); vi.stubEnv("PATH", f.daemonBin);
    mockExecFileImpl((file, _args, _options, done) => {
      done(null, file === f.executable ? '--permission-mode <mode> (choices: "acceptEdits")' : help);
    });
    expect(await f.service.setPermissions(input)).toMatchObject({ ok: false });
    expect(execFile).toHaveBeenCalledOnce(); expect(f.db.prepare("SELECT * FROM node_permission_selections").all()).toEqual([]);
  });
  it.each(["generation", "binding", "cwd", "environment", "binary", "symlink"])("refuses %s replacement during help without selection/audit effects", async kind => {
    const f = fixture();
    mockExecFileImpl((_file, _args, _opts, done) => {
      if (kind === "generation") f.db.exec("INSERT INTO occupant_tenures VALUES ('node','generation-2',2)");
      if (kind === "binding") f.db.exec("UPDATE bindings SET tmux_pane='%2'");
      if (kind === "cwd") f.db.prepare("UPDATE nodes SET cwd=?").run(f.root);
      if (kind === "environment") f.env["CLAUDE_CONFIG_DIR"] = "./elsewhere";
      if (kind === "binary") writeFileSync(f.executable, "changed executable bytes");
      if (kind === "symlink") { renameSync(f.executable, f.executable + ".retained"); symlinkSync(path.join(f.daemonBin, "claude"), f.executable); }
      done(null, help);
    });
    expect(await f.service.setPermissions(input)).toMatchObject({ ok: false });
    expect(execFile).toHaveBeenCalledOnce();
    expect(f.db.prepare("SELECT * FROM node_permission_selections").all()).toEqual([]); expect(f.db.prepare("SELECT * FROM events").all()).toEqual([]);
  });
  it.each(["timeout", "malformed", "missing"])("refuses %s support without fallback", async kind => {
    const f = fixture();
    if (kind === "missing") f.env["PATH"] = "/intentionally/missing";
    else mockExecFileImpl((_f, _a, _o, done) => { done(kind === "timeout" ? Error("timeout") : null, "no vocabulary"); });
    expect(await f.service.setPermissions(input)).toMatchObject({ ok: false }); expect(f.db.prepare("SELECT * FROM events").all()).toEqual([]);
  });
  it("retains floor/full_bypass/inherit and does not probe", async () => {
    const f = fixture(); for (const mode of ["floor", "full_bypass", "inherit"]) expect(await f.service.setPermissions({ ...input, mode })).toMatchObject({ ok: true });
    expect(execFile).not.toHaveBeenCalled(); expect(f.calls).toEqual([]);
  });
  it("freezes selection intent while help is pending", async () => {
    const f = fixture(); const request = { ...input };
    mockExecFileImpl((_f, _a, _o, done) => { request.mode = "full_bypass"; request.actor = "changed"; done(null, help); });
    expect(await f.service.setPermissions(request)).toMatchObject({ ok: true, to: { mode: "auto" } });
    expect(f.db.prepare("SELECT mode,actor FROM node_permission_selections").get()).toEqual({ mode: "auto", actor: "operator" });
  });
});

describe("S03 bound launch across existing paths", () => {
  it.each(["fresh", "resume", "fork", "legacy"])("uses the same context and quotes every argument on %s", async kind => {
    const f = fixture();
    Reflect.set(f.adapter, "verifyResumeLaunch", () => Promise.resolve({ ok: true }));
    const resume = new ClaudeResumeAdapter(f.tmux, { settleMs: 1, claudeManagedLaunch: f.managed });
    Reflect.set(resume, "verifyResume", () => Promise.resolve({ ok: true }));
    const token = "history's id; literal";
    const result = kind === "legacy" ? await resume.resume(mintSessionName("seat"), "claude_id", token, f.cwd, "floor", f.binding.model, "auto", mintNodeId("node"))
      : await f.adapter.launchHarness(f.binding, { name: mintSessionName("seat; literal"), ...(kind === "resume" ? { resumeToken: token } : {}),
        ...(kind === "fork" ? { forkSource: { kind: "native_id" as const, value: token } } : {}) });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, appliedLaunch: { reason: "emitted_launch_arguments" } });
    expect(f.calls).toHaveLength(1); const cmd = must(f.calls[0]);
    expect(cmd).toContain("/usr/bin/env -i"); expect(cmd).toContain("'--permission-mode' 'auto'");
    expect(cmd).toContain("'OPENRIG_OCCUPANT_GENERATION=generation-1'"); expect(cmd).toContain("'model'\"'\"'s-choice'");
    expect(cmd).toContain('"ANTHROPIC_API_KEY=${ANTHROPIC_API_KEY-}"'); expect(cmd).not.toContain(f.env["ANTHROPIC_API_KEY"]);
    expect(cmd).toContain("'" + f.executable.replaceAll("'", "'\"'\"'") + "'");
    if (kind !== "fresh") expect(cmd).toContain("'history'\"'\"'s id; literal'");
    expect(Reflect.get(f.tmux, "sendText")).not.toHaveBeenCalled(); expect(Reflect.get(f.tmux, "sendKeys")).not.toHaveBeenCalled(); expect(execFile).toHaveBeenCalledOnce();
  });
  it.each(["fresh", "resume", "fork", "legacy"])("refuses a whitespace-bearing --model before preparing or sending on %s (workspaces-t2u2)", async kind => {
    const f = fixture();
    const spacedBinding = { ...f.binding, model: "model's choice" };
    const resume = new ClaudeResumeAdapter(f.tmux, { settleMs: 1, claudeManagedLaunch: f.managed });
    const token = "history-id";
    const result = kind === "legacy"
      ? await resume.resume(mintSessionName("seat"), "claude_id", token, f.cwd, "floor", spacedBinding.model, "auto", mintNodeId("node"))
      : await f.adapter.launchHarness(spacedBinding, { name: mintSessionName("seat"), ...(kind === "resume" ? { resumeToken: token } : {}),
        ...(kind === "fork" ? { forkSource: { kind: "native_id" as const, value: token } } : {}) });
    expect(result.ok).toBe(false);
    expect(f.calls).toHaveLength(0);
    expect(execFile).not.toHaveBeenCalled();
  });
  // Remote Control on the MANAGED argv builders (managed.command([...])): fresh, resume, fork and the
  // legacy restore resume. Each argument is shell-quoted separately, so the seat name is one argument.
  // The legacy restore names the seat by its bound tmux session ("seat"); launchHarness takes opts.name.
  const rcName = (kind: string) => kind === "legacy" ? "seat" : "seat; literal";
  const rcLaunch = async (kind: string, remoteControl: boolean | undefined) => {
    const f = fixture();
    Reflect.set(f.adapter, "verifyResumeLaunch", () => Promise.resolve({ ok: true }));
    const resume = new ClaudeResumeAdapter(f.tmux, { settleMs: 1, claudeManagedLaunch: f.managed });
    Reflect.set(resume, "verifyResume", () => Promise.resolve({ ok: true }));
    const token = "history-id";
    const result = kind === "legacy"
      ? await resume.resume(mintSessionName("seat"), "claude_id", token, f.cwd, "floor", f.binding.model, "auto", mintNodeId("node"), undefined, undefined, undefined, undefined, remoteControl)
      : await f.adapter.launchHarness({ ...f.binding, ...(remoteControl === undefined ? {} : { remoteControl }) }, { name: mintSessionName("seat; literal"),
        ...(kind === "resume" ? { resumeToken: token } : {}),
        ...(kind === "fork" ? { forkSource: { kind: "native_id" as const, value: token } } : {}) });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    expect(f.calls).toHaveLength(1);
    return must(f.calls[0]);
  };
  it.each(["fresh", "resume", "fork", "legacy"])("managed %s launch carries '--remote-control=<seat name>' as ONE argument after --model and before the session argument", async kind => {
    const cmd = await rcLaunch(kind, true);
    const flag = `'--remote-control=${rcName(kind)}'`;
    expect(cmd).toContain(` ${flag} `);
    const at = cmd.indexOf(flag);
    expect(at).toBeGreaterThan(cmd.indexOf("'--model'"));
    expect(at).toBeLessThan(cmd.indexOf(kind === "fresh" ? "'--session-id'" : "'--resume'"));
    expect(cmd.split("'--remote-control=")).toHaveLength(2);
    expect(cmd).not.toMatch(/'--remote-control' /); // never the separate-argument spelling
  });
  it.each(["fresh", "resume", "fork", "legacy"])("managed %s launch without the declaration is byte-identical (no --remote-control)", async kind => {
    for (const flag of [undefined, false]) expect(await rcLaunch(kind, flag)).not.toContain("remote-control");
    // The only delta from declaring it is the additive two-argument fragment.
    const plain = await rcLaunch(kind, undefined), declared = await rcLaunch(kind, true);
    const sameRoot = (cmd: string) => cmd.replace(/s03-bound-[A-Za-z0-9]+/g, "s03-bound-ROOT"); // each fixture() mints its own temp root
    expect(sameRoot(declared).replace(` '--remote-control=${rcName(kind)}'`, "")).toBe(sameRoot(plain));
  });
  it("rechecks later-generation support rather than reusing successful selection evidence", async () => {
    const f = fixture(); expect(await f.service.setPermissions(input)).toMatchObject({ ok: true });
    f.db.exec("INSERT INTO occupant_tenures VALUES ('node','generation-2',2)");
    mockExecFileImpl((_f, _a, _o, done) => { done(null, '--permission-mode <mode> (choices: "acceptEdits")'); });
    expect(await f.adapter.launchHarness(f.binding, { name: mintSessionName("seat") })).toMatchObject({ ok: false });
    expect(execFile).toHaveBeenCalledTimes(2); expect(f.calls).toEqual([]);
    expect(f.db.prepare("SELECT mode FROM node_permission_selections").get()).toEqual({ mode: "auto" });
  });
  it("binds the successor's reserved generation while guarding the uncommitted current tenure", async () => {
    const f = fixture(); await f.adapter.launchHarness({ ...f.binding, launchGeneration: "reserved-next" }, { name: mintSessionName("seat") });
    expect(f.calls[0]).toContain("'OPENRIG_OCCUPANT_GENERATION=reserved-next'");
    expect(f.db.prepare("SELECT generation_uuid FROM occupant_tenures").get()).toEqual({ generation_uuid: "generation-1" });
  });
  it.each(["unset", "explicit"])("names the fork's own id with the %s config root, reads no session file, and preserves call-entry arguments", async selection => {
    const f = fixture(); const reads: string[] = [];
    if (selection === "unset") delete f.env["CLAUDE_CONFIG_DIR"];
    const configDir = selection === "unset" ? path.join(must(f.env["HOME"]), ".claude") : path.join(f.cwd, "config");
    const adapter = new ClaudeCodeAdapter({ tmux: f.tmux, claudeManagedLaunch: f.managed, fsOps: { ...fsOps,
      homedir: "/different/daemon/home", exists: p => p === path.join(configDir,"sessions"), readdir: () => ["token.json"],
      readFile: p => { reads.push(p); return JSON.stringify({ name: "original", sessionId: "stale-same-name-token" }); } }, sessionIdFactory: () => "fork-id" });
    const opts = { name: mintSessionName("original"), forkSource: { kind: "native_id" as const, value: "original-parent" } };
    mockExecFileImpl((_f, _a, _o, done) => {
      f.binding.tmuxSession = mintSessionName("other-seat"); f.binding.model = "other-model"; f.binding.permissionMode = "bypassPermissions";
      opts.name = mintSessionName("changed"); opts.forkSource.value = "other-history"; done(null, help);
    });
    expect(await adapter.launchHarness(f.binding, opts)).toMatchObject({ ok: true, resumeToken: "fork-id" });
    expect(reads).toEqual([]);
    expect(f.calls[0]).toContain("'--resume' 'original-parent' '--fork-session' '--session-id' 'fork-id'"); expect(f.calls[0]).toContain("'--name=original'");
    expect(f.calls[0]).not.toContain("other-history"); expect(f.calls[0]).not.toContain("other-model");
  });
  // OF-132: the managed argv carries a dash-leading name as ONE `--name=<name>` argument, in all three launch shapes.
  it.each([{}, { resumeToken: "tok-1" }, { forkSource: { kind: "native_id" as const, value: "parent-1" } }])("a name that starts with - is one --name= argument (%j)", async extra => {
    const f = fixture();
    mockExecFileImpl((_f, _a, _o, done) => { done(null, help); });
    expect(await f.adapter.launchHarness(f.binding, { name: mintSessionName("-x"), ...extra })).toMatchObject({ ok: true });
    expect(f.calls[0]).toContain("'--name=-x'");
    expect(f.calls[0]).not.toMatch(/'--name' |'-x'/);
  });
  it.each(["pane", "generation"])("refuses a missing %s before help or input", async missing => {
    const f = fixture(); f.db.exec(missing === "pane" ? "UPDATE bindings SET tmux_pane=NULL" : "DELETE FROM occupant_tenures");
    expect(await f.adapter.launchHarness(f.binding, { name: mintSessionName("seat") })).toMatchObject({ ok: false });
    expect(execFile).not.toHaveBeenCalled(); expect(f.calls).toEqual([]);
  });
  it.each(["payload-generation", "buffer-generation", "payload-binary", "buffer-environment"])("revalidates at actual TmuxAdapter %s await before paste or Enter", async condition => {
    const f = fixture(); const commands: string[] = []; let writes = 0;
    const [phase, kind] = condition.split("-");
    const change = () => { if (kind === "binary") writeFileSync(f.executable, "replacement bytes");
      else if (kind === "environment") f.env["HOME"] = "/different/managed/home";
      else f.db.exec("UPDATE occupant_tenures SET generation_uuid='changed'"); };
    const t = new TmuxAdapter(cmd => { commands.push(cmd); if (phase === "buffer" && cmd.includes("load-buffer")) change(); return Promise.resolve(""); }, {
      tmpName: () => path.join(f.root, `script-${String(writes)}`), bufferName: () => "private",
      writeFile: () => { writes++; if (phase === "payload" && writes === 2) change(); return Promise.resolve(); }, unlink: async () => { await Promise.resolve(); } });
    const adapter = new ClaudeCodeAdapter({ tmux: t, fsOps, claudeManagedLaunch: f.managed });
    expect(await adapter.launchHarness(f.binding, { name: mintSessionName("seat") })).toMatchObject({ ok: false });
    expect(commands.some(cmd => cmd.includes("paste-buffer") || cmd.includes("send-keys"))).toBe(false);
  });
  it("production startup supplies one helper to both adapters without calling startup", () => {
    const startup = readFileSync(new URL("../src/startup.ts", import.meta.url), "utf8");
    expect(startup).toContain("composeClaudeManagedLaunch(db, { ...launchSessionEnv, CLAUDE_CONFIG_DIR: process.env[\"CLAUDE_CONFIG_DIR\"] },");
    // Native comms step 3 adds the inbox setting beside the same helper.
    expect(startup).toContain("new ClaudeResumeAdapter(tmuxAdapter, { listProcesses: nativeListProcesses, claudeManagedLaunch, seatLaunchEnvironment, nativeInboxEnabled: nativeClaudeEnabled,");
    expect(startup).toContain("new ClaudeCodeAdapter({ workspaceRepository, listProcesses: nativeListProcesses, tmux: tmuxAdapter, seatLaunchEnvironment, claudeManagedLaunch,");
  });
  it("does not submit after a context change following a valid paste; preserves partial-input semantics", async () => {
    const f = fixture(); const commands: string[] = [];
    const t = new TmuxAdapter(cmd => { commands.push(cmd); if (cmd.includes("paste-buffer")) f.env["CLAUDE_CONFIG_DIR"] = "./changed"; return Promise.resolve(""); }, {
      tmpName: () => path.join(f.root,"inert-script"), bufferName: () => "private", writeFile: async () => { await Promise.resolve(); }, unlink: async () => { await Promise.resolve(); } });
    const result = await new ClaudeCodeAdapter({ tmux: t, fsOps, claudeManagedLaunch: f.managed }).launchHarness(f.binding, { name: mintSessionName("seat") });
    expect(result).toMatchObject({ ok: false }); expect(commands.some(c => c.includes("paste-buffer"))).toBe(true);
    expect(commands.some(c => c.includes("send-keys") && c.includes("Enter"))).toBe(false);
  });
});
