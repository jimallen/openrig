import { systemClock } from "../src/adapters/system-clock.js";
import { SqliteStartupContextWriter } from "../src/adapters/sqlite-startup-context.js";
import { composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRigRepository, type ComposedRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
// Maintainer-owned file/launch fixtures only: no native Claude, daemon, tmux,
// provider or real user configuration. The fake reads the selected state; this
// proves OpenRig's routing, not Claude ingestion or successful login.
import { nodeGuardedReadOps } from "../src/adapters/node-guarded-file-reader.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockShellCommand } from "./helpers/shell-command-mock.js";
import Database from "better-sqlite3";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { composeClaudeManagedLaunch } from "../src/adapters/sqlite-claude-managed-launch.js";
import { rewriteGuardedFile } from "../src/adapters/guarded-rewrite.js";
import type { SessionRegistry } from "../src/domain/session-registry.js";
import type { EventBus } from "../src/domain/event-bus.js";
import { ClaudeCodeAdapter, type ClaudeAdapterFsOps } from "../src/adapters/claude-code-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { rigId as mintRigId, type RigId } from "../src/domain/rig-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import type { NodeWithBinding, Rig, RigWithRelations } from "../src/domain/types.js";
import type { SeatId } from "../src/domain/seat/seat.js";
import type { SeatWriter } from "../src/domain/seat/seat-writer.js";
import type { StartupStatus } from "../src/domain/startup-status.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { createNodeCliProbe } from "../src/adapters/node-cli-probe.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import type { SessionRecords } from "../src/domain/session-records.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { must } from "./helpers/must.js";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });
const selections = ["unset", "default-looking", "alternate", "relative", "empty"] as const;
type Selection = typeof selections[number];
const sentinel = { syntheticAccount: { value: "fixture-only-preserve-me" }, theme: "chosen", arbitrary: [1, 2],
  projects: { elsewhere: { untouched: true } } };

interface LaunchRecord {
  env: Record<string, string | undefined>;
  statePath: string;
  state: { hasCompletedOnboarding?: boolean; projects?: Record<string, { hasTrustDialogAccepted?: boolean; [k: string]: unknown }>; [k: string]: unknown } | null;
  args: string[];
}

function fixture(selection: Selection, separateHomes: boolean, populated: boolean) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "claude-bootstrap-")));
  cleanup.push(() => { fs.rmSync(root, { recursive: true, force: true }); });
  const cwd = path.join(root, "seat's project");
  const home = path.join(root, "managed-home");
  const daemonHome = separateHomes ? path.join(root, "daemon-home") : home;
  const bin = path.join(root, "bin");
  for (const dir of [cwd, home, daemonHome, bin]) fs.mkdirSync(dir, { recursive: true });
  const env: Record<string, string> & { PATH: string; HOME: string } = { PATH: bin, HOME: home };
  if (selection !== "unset") env["CLAUDE_CONFIG_DIR"] = selection === "default-looking" ? path.join(home, ".claude")
    : selection === "alternate" ? path.join(root, "selected-config") : selection === "empty" ? "" : "./relative-config";
  const configDir = path.resolve(cwd, env["CLAUDE_CONFIG_DIR"] ?? path.join(home, ".claude"));
  const statePath = env["CLAUDE_CONFIG_DIR"] === undefined ? path.join(home, ".claude.json") : path.join(configDir, ".claude.json");
  const untouched: Map<string, string> = new Map();
  for (const file of new Set([path.join(daemonHome, ".claude.json"), path.join(home, ".claude.json"), path.join(home, ".claude", ".claude.json")])) {
    if (file === statePath) continue;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const text = JSON.stringify({ ...sentinel, location: file });
    fs.writeFileSync(file, text); untouched.set(file, text);
  }
  if (populated) { fs.mkdirSync(path.dirname(statePath), { recursive: true }); fs.writeFileSync(statePath, JSON.stringify(sentinel)); }
  const executable = path.join(bin, "claude");
  fs.writeFileSync(executable, `#!${process.execPath}\nconst fs = require('node:fs'), path = require('node:path');
if (process.argv.includes('--help')) { console.log('--permission-mode <mode> (choices: "acceptEdits", "default")'); process.exit(0); }
const dir = process.env.CLAUDE_CONFIG_DIR;
const statePath = dir === undefined ? path.join(process.env.HOME, '.claude.json') : path.join(dir, '.claude.json');
if (process.argv.includes('--fork-session')) {
  const sessions = path.join(dir ?? path.join(process.env.HOME, '.claude'), 'sessions'); fs.mkdirSync(sessions, {recursive:true});
  fs.writeFileSync(path.join(sessions, 'fixture.json'), JSON.stringify({name:'seat',sessionId:'fixture-fork'}));
}
console.log(JSON.stringify({env:{HOME:process.env.HOME,CLAUDE_CONFIG_DIR:dir}, statePath,
  state:fs.existsSync(statePath)?JSON.parse(fs.readFileSync(statePath,'utf8')):null,args:process.argv.slice(2)}));\n`);
  fs.chmodSync(executable, 0o700);
  const db = new Database(":memory:"); cleanup.push(() => db.close());
  db.exec(`CREATE TABLE nodes(id TEXT, runtime TEXT, cwd TEXT);
    CREATE TABLE bindings(id TEXT, node_id TEXT, tmux_session TEXT, tmux_pane TEXT);
    CREATE TABLE occupant_tenures(node_id TEXT, generation_uuid TEXT, generation_ordinal INTEGER);`);
  db.exec(eventsSchema.sql);
  db.prepare("INSERT INTO nodes VALUES ('node','claude-code',?)").run(cwd);
  db.exec("INSERT INTO bindings VALUES ('binding','node','seat','%1'); INSERT INTO occupant_tenures VALUES ('node','generation',1)");
  const managed = composeClaudeManagedLaunch(db, env, {}, () => [], createNodeCliProbe());
  const reads: string[] = [], writes: string[] = [], launches: LaunchRecord[] = [];
  const fsOps: ClaudeAdapterFsOps = {
    homedir: daemonHome, exists: fs.existsSync, mkdirp: p => { fs.mkdirSync(p, { recursive: true }); },
    readFile: p => { reads.push(p); return fs.readFileSync(p, "utf8"); },
    writeFile: (p, text) => { writes.push(p); fs.writeFileSync(p, text); },
    copyFile: fs.copyFileSync, readdir: p => fs.readdirSync(p),
    // workspaces-o9o.176: the bootstrap now writes the seat state through the symlink-safe rule, so the harness carries the same real
    // fs ops the daemon wires (startup.ts): lstat without following a link and the guarded atomic rewrite.
    lstat: p => { try { const st = fs.lstatSync(p); return st.isSymbolicLink() ? "symlink" : st.isFile() ? "file" : st.isDirectory() ? "directory" : "other"; } catch { return null; } },
    rewriteGuarded: (p, policy, mutate, options) => rewriteGuardedFile(p, policy, (current) => {
      const next = mutate(current);
      if (next !== null && next !== current) writes.push(p);
      return next;
    }, options),
  };
  const tmux = stubOf<TmuxAdapter>({ sendShellCommand: (_target: string, command: string, check?: () => void) => {
    check?.(); launches.push(JSON.parse(execFileSync("/bin/sh", ["-c", command], { encoding: "utf8", env: { HOME: daemonHome, PATH: "/usr/bin:/bin" } })) as LaunchRecord);
    return Promise.resolve({ ok: true as const });
  }, getPaneCommand: () => Promise.resolve("claude"), capturePaneContent: () => Promise.resolve("Claude Code\n>") });
  const adapter = new ClaudeCodeAdapter({ tmux, fsOps, claudeManagedLaunch: managed, sessionIdFactory: () => "fixture-fresh", sleep: async () => { await Promise.resolve(); } });
  const binding = { id: "binding", nodeId: "node", cwd, tmuxSession: "seat", tmuxPane: "%1", permissionMode: "acceptEdits" } as NodeBinding;
  return { root, cwd, env, statePath, untouched, reads, writes, launches, adapter, binding, fsOps, tmux, db };
}

// Synthetic persistence/readiness boundaries for the orchestrator; orchestration, projection, bootstrap, prepare and the emitted child
// command are the production path. Shared so the stub casts live in one place (daemon test cast baseline).
function fakeSessionRegistry(db: Database.Database, statuses: string[]): SessionRegistry {
  return stubOf<SessionRegistry>({ sessionRecords: new SqliteSessionRecords(db), currentOccupantTenure: () => null,
    transitionStartup: (_id, state) => { statuses.push(state); return { ok: true as const }; } });
}
/** The port over the reduced-schema fixture database: the real adapter, except the two reads and the one write the bootstrap path makes of the sessions table the fixture does not have. */
function fakeSessionRecords(db: Database.Database, statuses: string[]): SessionRecords {
  return Object.assign(new SqliteSessionRecords(db), {
    currentTenureOf: () => null,
    transitionStartup: (_id: string, state: string) => { statuses.push(state); return { ok: true as const }; },
  });
}
function fakeRigRepo(db: Database.Database): ComposedRigRepository {
  const composed = composeRigRepository(db);
  Object.assign(composed.repository, {
    getRig: (id: RigId): RigWithRelations => stubOf<RigWithRelations>({
      rig: stubOf<Rig>({ id, name: "rig" }),
      nodes: [stubOf<NodeWithBinding>({ id: mintNodeId("node"), rigId: id, logicalId: mintLogicalId("worker") })],
      edges: [],
    }),
  });
  return composed;
}
function fakeSeatWriter(db: Database.Database, registry: SessionRegistry, statuses: string[]): SeatWriter {
  return Object.assign(new SqliteSeatWriter(db, registry), {
    markStartup: (_seat: SeatId, state: StartupStatus) => { statuses.push(state); return { kind: "done" as const }; },
  });
}
function fakeEventBus(db: Database.Database): EventBus {
  return stubOf<EventBus>({ eventLog: new SqliteRigEventLog(db), emit: vi.fn(), notifySubscribers: vi.fn() });
}

describe.skipIf(process.platform === "win32")("Claude managed bootstrap selects the launch config home", () => {
  it.each(["fresh", "resume"])("classic %s child reading its inherited default home gets bootstrap there", async mode => {
    const f = fixture("alternate", false, true);
    const alternateBefore = fs.readFileSync(f.statePath, "utf8");
    let pending = "";
    f.tmux.sendText = (_target, text) => { pending = text; return Promise.resolve({ ok: true }); };
    mockShellCommand(f.tmux);
    f.tmux.sendKeys = () => {
      f.launches.push(JSON.parse(execFileSync("/bin/sh", ["-c", pending], {
        encoding: "utf8", cwd: f.cwd, env: { HOME: f.env.HOME, PATH: f.env.PATH + ":/usr/bin:/bin" },
      })) as LaunchRecord);
      return Promise.resolve({ ok: true });
    };
    const binding = { ...f.binding, permissionMode: undefined };
    await f.adapter.deliverStartup([], binding);
    expect(await f.adapter.launchHarness(binding, { name: mintSessionName("seat"), ...(mode === "resume" ? { resumeToken: "fixture-original" } : {}) })).toMatchObject({ ok: true });
    const observed = must(f.launches[0]);
    expect(observed.env).not.toHaveProperty("CLAUDE_CONFIG_DIR");
    expect(observed.statePath).toBe(path.join(f.env.HOME, ".claude.json"));
    expect(observed.state).toMatchObject({ ...sentinel, hasCompletedOnboarding: true, projects: { ...sentinel.projects, [f.cwd]: { hasTrustDialogAccepted: true } } });
    // Deliberately replaces #565's "writes exactly one file / selected home untouched": the bootstrap
    // cannot see the classic child's environment, so the daemon's selected home is provisioned too,
    // with the same two flags and every other field preserved.
    expect(new Set(f.writes)).toEqual(new Set([observed.statePath, f.statePath]));
    expect(JSON.parse(fs.readFileSync(f.statePath, "utf8"))).toEqual({ ...(JSON.parse(alternateBefore) as Record<string, unknown>), hasCompletedOnboarding: true,
      projects: { ...(JSON.parse(alternateBefore) as { projects?: Record<string, unknown> }).projects, [f.cwd]: { hasTrustDialogAccepted: true } } });
  });
  it.each(["{broken", "[]", "null", '{"projects":[]}', "invalid project"])("classic bootstrap preserves unmergeable state (%s)", async value => {
    const f = fixture("alternate", false, true);
    const file = path.join(f.env.HOME, ".claude.json");
    const before = value === "invalid project" ? JSON.stringify({ projects: { [f.cwd]: [] } }) : value;
    fs.writeFileSync(file, before);
    await f.adapter.deliverStartup([], { ...f.binding, permissionMode: undefined });
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(f.writes).toEqual([f.statePath]);
  });
  it.each(["relative", "unset"] as const)("startup with missing binding cwd bootstraps the stored node's %s selection", async selection => {
    const f = fixture(selection, true, true);
    f.db.exec(`CREATE TABLE node_permission_selections(node_id TEXT, runtime TEXT, mode TEXT);
      CREATE TABLE node_startup_context(node_id TEXT PRIMARY KEY, projection_entries_json TEXT, resolved_files_json TEXT, startup_actions_json TEXT, runtime TEXT);`);
    const statuses: string[] = [];
    const registry = fakeSessionRegistry(f.db, statuses);
    const eventBus = fakeEventBus(f.db);
    f.adapter.checkReady = () => Promise.resolve({ ready: true });
    const orchestrator = composeStartupOrchestrator(fakeRigRepo(f.db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db: f.db, launchObservations: new SqliteAppliedLaunchObservations(f.db), seatHistory: testSeatHistory(f.db), seatInventoryFacts: testSeatInventoryFacts(f.db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(f.db)), seatWriter: fakeSeatWriter(f.db, registry, statuses), outboxPorts: testOutboxPorts(f.db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(f.db), sessionRecords: fakeSessionRecords(f.db, statuses), eventBus, tmuxAdapter: f.tmux });
    const binding = { ...f.binding };
    delete (binding as Partial<NodeBinding>).cwd;
    const result = await orchestrator.startNode({ rigId: mintRigId("rig"), nodeId: mintNodeId("node"), sessionId: "session",
      binding, adapter: f.adapter,
      plan: { runtime: "claude-code", cwd: f.cwd, entries: [], startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [] },
      resolvedStartupFiles: [], startupActions: [], isRestore: false });
    expect(result).toMatchObject({ ok: true });
    expect(statuses).toEqual(["pending", "ready"]);
    expect(must(f.launches[0]).statePath).toBe(f.statePath);
    expect(must(f.launches[0]).state).toMatchObject({ ...sentinel, hasCompletedOnboarding: true,
      projects: { ...sentinel.projects, [f.cwd]: { hasTrustDialogAccepted: true } } });
    expect(new Set(f.writes)).toEqual(new Set([f.statePath]));
    for (const [file, before] of f.untouched) expect(fs.readFileSync(file, "utf8")).toBe(before);
  });
  // workspaces-o9o.176 (verify-sec2): the bootstrap wrote .claude.json with plain writeFile, so a symlinked state file was written
  // THROUGH — the link target gained hasCompletedOnboarding. Now it is refused, the target is untouched. Round 2: the refusal is a
  // DELIVERY FAILURE naming the file (not a swallowed warning), so the launch aborts rather than starting with trust state unwritten.
  it("refuses a symlinked .claude.json state file: the target is not written, and delivery FAILS naming the file", async () => {
    const f = fixture("alternate", true, false);
    const target = path.join(f.root, "someone-elses.json");
    fs.writeFileSync(target, JSON.stringify({ secret: "theirs" }));
    fs.mkdirSync(path.dirname(f.statePath), { recursive: true });
    fs.symlinkSync(target, f.statePath);
    const result = await f.adapter.deliverStartup([], f.binding);
    expect(result.delivered).toBe(0);
    expect(result.failed).toEqual([{ path: f.statePath, error: expect.stringContaining("is a symbolic link") as unknown }]);
    expect(JSON.parse(fs.readFileSync(target, "utf8"))).toEqual({ secret: "theirs" });     // NOT written through
    expect(fs.lstatSync(f.statePath).isSymbolicLink()).toBe(true);                          // still the link, not replaced
    expect(f.writes).toEqual([]);
  });

  // workspaces-o9o.176 (verify-sec2 round 2): prove through the WHOLE StartupOrchestrator that a guard refusal aborts the launch —
  // launchHarness is never called — for both refusal shapes the reviewer named (the state file is a link; the seat's own home is a link).
  async function runOrchestratorStart(f: ReturnType<typeof fixture>) {
    f.db.exec(`CREATE TABLE IF NOT EXISTS node_permission_selections(node_id TEXT, runtime TEXT, mode TEXT);
      CREATE TABLE IF NOT EXISTS node_startup_context(node_id TEXT PRIMARY KEY, projection_entries_json TEXT, resolved_files_json TEXT, startup_actions_json TEXT, runtime TEXT);`);
    const statuses: string[] = [];
    const registry = fakeSessionRegistry(f.db, statuses);
    const eventBus = fakeEventBus(f.db);
    f.adapter.checkReady = () => Promise.resolve({ ready: true });
    const launchSpy = vi.spyOn(f.adapter, "launchHarness");
    const orchestrator = composeStartupOrchestrator(fakeRigRepo(f.db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db: f.db, launchObservations: new SqliteAppliedLaunchObservations(f.db), seatHistory: testSeatHistory(f.db), seatInventoryFacts: testSeatInventoryFacts(f.db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(f.db)), seatWriter: fakeSeatWriter(f.db, registry, statuses), outboxPorts: testOutboxPorts(f.db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(f.db), sessionRecords: fakeSessionRecords(f.db, statuses), eventBus, tmuxAdapter: f.tmux });
    const result = await orchestrator.startNode({ rigId: mintRigId("rig"), nodeId: mintNodeId("node"), sessionId: "session",
      binding: f.binding, adapter: f.adapter,
      plan: { runtime: "claude-code", cwd: f.cwd, entries: [], startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [] },
      resolvedStartupFiles: [], startupActions: [], isRestore: false });
    return { result, statuses, launchSpy };
  }

  it("StartupOrchestrator: a symlinked state file aborts the launch — launchHarness is never called and the link target is untouched", async () => {
    const f = fixture("alternate", true, false);
    const target = path.join(f.root, "someone-elses.json");
    fs.writeFileSync(target, JSON.stringify({ secret: "theirs" }));
    fs.mkdirSync(path.dirname(f.statePath), { recursive: true });
    fs.symlinkSync(target, f.statePath);
    const { result, launchSpy } = await runOrchestratorStart(f);
    expect(result).toMatchObject({ ok: false });
    expect(launchSpy).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(target, "utf8"))).toEqual({ secret: "theirs" });
    expect(f.launches).toEqual([]);
  });

  it("StartupOrchestrator: a symlinked managed seat home aborts the launch — launchHarness is never called and the home target is untouched", async () => {
    const f = fixture("unset", true, false);
    const realHome = path.join(f.root, "real-seat-home"); fs.mkdirSync(realHome);
    const seatHome = path.join(f.root, "seat-home-link"); fs.symlinkSync(realHome, seatHome);
    // Give the node a seat-owned Claude home (claude_config_dir) that is a symbolic link — the managed seat-home refusal.
    f.db.exec("ALTER TABLE nodes ADD COLUMN claude_config_dir TEXT");
    f.db.prepare("UPDATE nodes SET claude_config_dir = ? WHERE id = 'node'").run(seatHome);
    const { result, launchSpy } = await runOrchestratorStart(f);
    expect(result).toMatchObject({ ok: false });
    expect(launchSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(realHome, ".claude.json"))).toBe(false);
    expect(f.launches).toEqual([]);
  });

  it("classic bootstrap without cwd preserves known-home onboarding", () => {
    const f = fixture("alternate", false, true);
    f.adapter.ensureManagedBootstrap({ ...f.binding, cwd: undefined, permissionMode: undefined });
    expect(JSON.parse(fs.readFileSync(path.join(f.env.HOME, ".claude.json"), "utf8")))
      .toMatchObject({ ...sentinel, hasCompletedOnboarding: true });
  });
  it.each(["projects", "project entry"])("preserves an unmergeable %s field", async field => {
    const f = fixture("alternate", true, true);
    const state = { ...sentinel, projects: field === "projects" ? [] : { [f.cwd]: [] } };
    const before = JSON.stringify(state);
    fs.writeFileSync(f.statePath, before);
    expect(await f.adapter.deliverStartup([], f.binding)).toEqual({ delivered: 0, failed: [], deliveredRoleFiles: [] });
    expect(fs.readFileSync(f.statePath, "utf8")).toBe(before);
    expect(f.writes).toEqual([]);
  });
  it.each(["{broken", "[]", "null"])("preserves unmergeable selected state (%s), without falling back", async text => {
    const f = fixture("alternate", true, true);
    fs.writeFileSync(f.statePath, text);
    expect(await f.adapter.deliverStartup([], f.binding)).toEqual({ delivered: 0, failed: [], deliveredRoleFiles: [] });
    expect(fs.readFileSync(f.statePath, "utf8")).toBe(text);
    expect(f.writes).toEqual([]);
    for (const [file, before] of f.untouched) expect(fs.readFileSync(file, "utf8")).toBe(before);
  });
  it("preserves unreadable selected state without writing another home", async () => {
    const f = fixture("alternate", true, true);
    f.fsOps.rewriteGuarded = () => ({ ok: false, problem: "unreadable", message: "synthetic read refusal" });
    expect(await f.adapter.deliverStartup([], f.binding)).toEqual({ delivered: 0, failed: [], deliveredRoleFiles: [] });
    expect(JSON.parse(fs.readFileSync(f.statePath, "utf8"))).toEqual(sentinel);
    expect(f.writes).toEqual([]);
  });
  for (const selection of selections) for (const separateHomes of [false, true]) for (const populated of [false, true]) {
    it(`${selection}; ${separateHomes ? "two homes" : "same home"}; ${populated ? "populated" : "fresh"}`, async () => {
      const f = fixture(selection, separateHomes, populated);
      // The ordinary prelaunch delivery + launch seams, with no rigbundle involved.
      expect(await f.adapter.deliverStartup([], f.binding)).toEqual({ delivered: 0, failed: [], deliveredRoleFiles: [] });
      expect(await f.adapter.launchHarness(f.binding, { name: mintSessionName("seat") })).toMatchObject({ ok: true });
      const observed = must(f.launches[0]);
      if (process.env["BOOTSTRAP_FIXTURE_RECEIPTS"]) fs.appendFileSync(process.env["BOOTSTRAP_FIXTURE_RECEIPTS"], JSON.stringify({
        selection, separateHomes, populated, expected: f.statePath, reads: f.reads, writes: f.writes,
        launchSelection: observed.env, selectedStatePresent: observed.state !== null,
        onboarding: observed.state?.hasCompletedOnboarding, trust: observed.state?.projects?.[f.cwd]?.hasTrustDialogAccepted,
      }) + "\n");
      expect.soft(observed.state).toMatchObject({ hasCompletedOnboarding: true, projects: { [f.cwd]: { hasTrustDialogAccepted: true } } });
      expect.soft(new Set(f.writes)).toEqual(new Set([f.statePath]));
      expect.soft(f.reads.filter(p => p.endsWith(".claude.json")).every(p => p === f.statePath)).toBe(true);
      for (const [file, text] of f.untouched) expect.soft(fs.readFileSync(file, "utf8")).toBe(text);
      if (populated) expect.soft(observed.state).toMatchObject(sentinel);
      expect(observed.env["HOME"]).toBe(f.env.HOME);
      if (selection === "unset") expect(observed.env).not.toHaveProperty("CLAUDE_CONFIG_DIR");
      else expect(observed.env["CLAUDE_CONFIG_DIR"]).toBe(path.dirname(f.statePath));
      expect(observed.args.slice(0, 2)).toEqual(["--permission-mode", "acceptEdits"]);
    });
  }
  it.each(["resume", "fork"])("%s uses the same selected bootstrap path", async mode => {
    const f = fixture("relative", true, true);
    await f.adapter.deliverStartup([], f.binding);
    const result = await f.adapter.launchHarness(f.binding, mode === "resume"
      ? { name: mintSessionName("seat"), resumeToken: "fixture-original" }
      : { name: mintSessionName("seat"), forkSource: { kind: "native_id", value: "fixture-original" } });
    expect(result).toMatchObject({ ok: true });
    expect(must(f.launches[0]).state).toMatchObject({ ...sentinel, hasCompletedOnboarding: true, projects: { ...sentinel.projects, [f.cwd]: { hasTrustDialogAccepted: true } } });
    expect(new Set(f.writes)).toEqual(new Set([f.statePath]));
    for (const [file, text] of f.untouched) expect(fs.readFileSync(file, "utf8")).toBe(text);
  });
});
// A classic (omitted permission mode) seat types `claude` into its pane's shell, which inherits the tmux
// server's environment, not the daemon's. The bootstrap cannot see that environment, so when the daemon
// has CLAUDE_CONFIG_DIR it provisions both homes the classic child might read.
function classicLaunch(f: ReturnType<typeof fixture>, childEnv: NodeJS.ProcessEnv) {
  let pending = "";
  f.tmux.sendText = (_target, text) => { pending = text; return Promise.resolve({ ok: true }); };
  mockShellCommand(f.tmux);
  f.tmux.sendKeys = () => {
    f.launches.push(JSON.parse(execFileSync("/bin/sh", ["-c", pending], {
      encoding: "utf8", cwd: f.cwd, env: { ...childEnv, PATH: f.env.PATH + ":/usr/bin:/bin" },
    })) as LaunchRecord);
    return Promise.resolve({ ok: true });
  };
  return { ...f.binding, permissionMode: undefined };
}

describe.skipIf(process.platform === "win32")("classic bootstrap when the daemon selects CLAUDE_CONFIG_DIR", () => {
  it("child inheriting the daemon's default-looking selection gets onboarding and trust (the mvs-dev-01 shape)", async () => {
    const f = fixture("default-looking", false, false);
    const binding = classicLaunch(f, { HOME: f.env.HOME, CLAUDE_CONFIG_DIR: f.env["CLAUDE_CONFIG_DIR"] });
    await f.adapter.deliverStartup([], binding);
    expect(await f.adapter.launchHarness(binding, { name: mintSessionName("seat") })).toMatchObject({ ok: true });
    const observed = must(f.launches[0]);
    expect(observed.statePath).toBe(f.statePath);
    expect(observed.state).toMatchObject({ hasCompletedOnboarding: true, projects: { [f.cwd]: { hasTrustDialogAccepted: true } } });
  });
  it("provisions both homes, preserving every other field in each", async () => {
    const f = fixture("alternate", false, true);
    const homeFile = path.join(f.env.HOME, ".claude.json");
    const homeBefore = JSON.parse(fs.readFileSync(homeFile, "utf8")) as { projects?: Record<string, unknown>; [k: string]: unknown };
    const selectedBefore = JSON.parse(fs.readFileSync(f.statePath, "utf8")) as { projects?: Record<string, unknown>; [k: string]: unknown };
    await f.adapter.deliverStartup([], classicLaunch(f, { HOME: f.env.HOME }));
    for (const [file, before] of [[homeFile, homeBefore], [f.statePath, selectedBefore]] as const) {
      expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ ...before, hasCompletedOnboarding: true,
        projects: { ...before.projects, [f.cwd]: { hasTrustDialogAccepted: true } } });
    }
    expect(new Set(f.writes)).toEqual(new Set([homeFile, f.statePath]));
  });
  it.each(["{broken", "[]", "null"])("unmergeable selected-home state (%s) is preserved with a warning; HOME is still provisioned", async text => {
    const f = fixture("alternate", false, true);
    fs.writeFileSync(f.statePath, text);
    const warn = vi.spyOn(console, "error").mockImplementation(() => { return; });
    cleanup.push(() => { warn.mockRestore(); });
    expect(await f.adapter.deliverStartup([], classicLaunch(f, { HOME: f.env.HOME }))).toEqual({ delivered: 0, failed: [], deliveredRoleFiles: [] });
    expect(fs.readFileSync(f.statePath, "utf8")).toBe(text);
    const homeFile = path.join(f.env.HOME, ".claude.json");
    expect(f.writes).toEqual([homeFile]);
    expect(JSON.parse(fs.readFileSync(homeFile, "utf8"))).toMatchObject({ ...sentinel, hasCompletedOnboarding: true });
    expect(warn.mock.calls.flat().join(" ")).toContain(f.statePath);
  });
  it("unmergeable state in both homes is preserved, and the warning names both", async () => {
    const f = fixture("alternate", false, true);
    const homeFile = path.join(f.env.HOME, ".claude.json");
    fs.writeFileSync(homeFile, "[]"); fs.writeFileSync(f.statePath, "{broken");
    const warn = vi.spyOn(console, "error").mockImplementation(() => { return; });
    cleanup.push(() => { warn.mockRestore(); });
    await f.adapter.deliverStartup([], classicLaunch(f, { HOME: f.env.HOME }));
    expect(fs.readFileSync(homeFile, "utf8")).toBe("[]");
    expect(fs.readFileSync(f.statePath, "utf8")).toBe("{broken");
    expect(f.writes).toEqual([]);
    const message = warn.mock.calls.flat().join(" ");
    expect(message).toContain(homeFile);
    expect(message).toContain(f.statePath);
  });
  it.each(["unset", "empty"] as const)("a daemon with %s CLAUDE_CONFIG_DIR provisions only HOME/.claude.json", async selection => {
    const f = fixture(selection, false, false);
    await f.adapter.deliverStartup([], classicLaunch(f, { HOME: f.env.HOME }));
    expect(f.writes).toEqual([path.join(f.env.HOME, ".claude.json")]);
  });
});

// Live Claude processes read and write these files, so a file that already carries both flags is
// never rewritten: no lost concurrent field, no truncated read, and the formatting stays the user's.
describe.skipIf(process.platform === "win32")("an already-provisioned state file is not rewritten", () => {
  const provisioned = (cwd: string, extra: Record<string, unknown> = {}) => JSON.stringify({ ...sentinel, ...extra,
    hasCompletedOnboarding: true, projects: { ...sentinel.projects, [cwd]: { hasTrustDialogAccepted: true, kept: 1 } } });
  it.each(["managed", "classic"])("%s: both flags present means no write, byte-identical", async route => {
    const f = fixture("alternate", false, true);
    const files = route === "managed" ? [f.statePath] : [path.join(f.env.HOME, ".claude.json"), f.statePath];
    for (const file of files) fs.writeFileSync(file, provisioned(f.cwd, { location: file }));
    const before = files.map(file => fs.readFileSync(file, "utf8"));
    const binding = route === "managed" ? f.binding : classicLaunch(f, { HOME: f.env.HOME });
    expect(await f.adapter.deliverStartup([], binding)).toEqual({ delivered: 0, failed: [], deliveredRoleFiles: [] });
    expect(f.writes).toEqual([]);
    expect(files.map(file => fs.readFileSync(file, "utf8"))).toEqual(before);
  });
  it.each([
    ["onboarding", (cwd: string): Record<string, unknown> => ({ ...(JSON.parse(provisioned(cwd)) as Record<string, unknown>), hasCompletedOnboarding: undefined })],
    ["trust", (cwd: string): Record<string, unknown> => ({ ...(JSON.parse(provisioned(cwd)) as Record<string, unknown>), projects: { ...sentinel.projects, [cwd]: { kept: 1 } } })],
  ] as const)("a missing %s flag means exactly one write, every other field kept", async (_flag, state) => {
    const f = fixture("alternate", true, true);
    fs.writeFileSync(f.statePath, JSON.stringify(state(f.cwd)));
    await f.adapter.deliverStartup([], f.binding);
    expect(f.writes).toEqual([f.statePath]);
    expect(JSON.parse(fs.readFileSync(f.statePath, "utf8"))).toEqual(JSON.parse(provisioned(f.cwd)));
  });
  it("the post-launch delivery after a provisioning write makes no second write", async () => {
    const f = fixture("relative", true, false);
    await f.adapter.deliverStartup([], f.binding);
    await f.adapter.deliverStartup([], f.binding);
    expect(f.writes).toEqual([f.statePath]);
  });
});
