import { NodeContextUsageSources } from "../src/adapters/node-context-usage-sources.js";
import { testContextUsageStore } from "./helpers/context-usage-store.js";
import { nodeCodexAuthFiles } from "../src/adapters/node-provider-files.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
// Run in CI's clean HOME, without provider credentials. Every executable below is a fixture.
import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { SeatLaunchEnvironment } from "../src/domain/seat-launch-environment.js";
import { nodeSeatLaunchEnvironmentFiles } from "../src/adapters/node-seat-launch-environment-files.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { CodexThreadIdResolver } from "../src/domain/codex-thread-id.js";
import { sqliteCodexThreadLogStore } from "../src/adapters/sqlite-codex-thread-log-store.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { codexDaemonSupportProbe } from "../src/domain/provider/codex/codex-daemon-support.js";
import { shellQuote } from "../src/adapters/shell-quote.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import type { ProjectionPlan, ProjectionEntry } from "../src/domain/projection-planner.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { createNodeCliProbe } from "../src/adapters/node-cli-probe.js";
import { must } from "./helpers/must.js";

const exec = promisify(execFile), roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-selected-home-")); roots.push(root);
  const home = path.join(root, "home"), selected = path.join(root, "home", "selected home's"), cwd = path.join(root, "project-two"), bin = path.join(root, "bin");
  for (const dir of [home, selected, cwd, bin, path.join(home, ".codex"), path.join(root, "project-one")]) fs.mkdirSync(dir, { recursive: true });
  const firstConfig = path.join(home, ".codex/config.toml"); fs.writeFileSync(firstConfig, '# first-home sentinel\nmodel = "fixture"\n');
  fs.writeFileSync(path.join(home, '.codex/history.jsonl'), '{"fixture":"first-home"}\n');
  fs.writeFileSync(path.join(root, 'project-one/AGENTS.md'), 'first-project sentinel\n');
  fs.writeFileSync(path.join(bin, "codex"), `#!${process.execPath}\nconst fs=require('node:fs');const r={home:process.env.CODEX_HOME,cwd:process.cwd(),argv:process.argv.slice(2)};if(process.env.PROBE_RECORD)fs.appendFileSync(process.env.PROBE_RECORD,JSON.stringify(r)+'\\n');if(process.argv.includes('--help'))console.log('Usage: codex [OPTIONS]\\n  --no-daemon');else if(process.argv.includes('--version'))console.log('codex-cli 0.155.1');else console.log(JSON.stringify(r));\n`, { mode: 0o700 });
  const cli = path.join(bin, "rig"); fs.writeFileSync(cli, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const env = { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, CODEX_HOME: selected, OPENRIG_HOME: path.join(root, "instance") };
  const ids: Record<string, string> = { OPENRIG_NODE_ID: "node", OPENRIG_SESSION_NAME: "seat@rig", OPENRIG_RUNTIME: "codex", OPENRIG_OCCUPANT_GENERATION: "generation" };
  const tmux = stubOf<TmuxAdapter>({ getPaneCommand: vi.fn(() => Promise.resolve("bash")), getSessionEnv: vi.fn((_s: string, k: string) => Promise.resolve(ids[k])), sendShellCommand: vi.fn(() => Promise.resolve({ ok: true as const })) });
  const fsOps = { homedir: home, readFile: (p: string) => fs.readFileSync(p, "utf8"), writeFile: (p: string, c: string) => { fs.writeFileSync(p, c); }, exists: fs.existsSync, mkdirp: (p: string) => { fs.mkdirSync(p, { recursive: true }); } };
  const launch = (explicit: boolean) => new SeatLaunchEnvironment(tmux, env, nodeMonotonicClock, root, nodeSeatLaunchEnvironmentFiles, cli, explicit ? selected : undefined);
  const rc = path.join(root, 'pane.rc'); fs.writeFileSync(rc, `export CODEX_HOME=${shellQuote(path.join(home, '.codex'))}\n`);
  const run = (cmd: string) => exec('/bin/bash', ['--noprofile', '--norc', '-c', `. ${shellQuote(rc)}; ${cmd}`], { cwd, env, timeout: 5000 });
  return { root, home, selected, cwd, bin, env, tmux, fsOps, launch, run, firstConfig };
}

it.each(["fresh", "resume", "fork", "legacy"])("explicit home wins over pane rc for %s; executable PATH is retained", async kind => {
  const f = fixture(), launch = f.launch(true);
  if (kind === "legacy") {
    const adapter = new CodexResumeAdapter(f.tmux, { seatLaunchEnvironment: launch, launchPath: f.env.PATH });
    Reflect.set(adapter, 'verifyResume', vi.fn().mockResolvedValue({ ok: true }));
    expect((await adapter.resume(mintSessionName('seat@rig'), 'codex_id', 'old', f.cwd)).ok).toBe(true);
  } else {
    const adapter = new CodexRuntimeAdapter({ tmux: f.tmux, fsOps: f.fsOps, codexHome: f.selected, launchPath: f.env.PATH, seatLaunchEnvironment: launch, resolveGitAddDirs: () => Promise.resolve([]) });
    Reflect.set(adapter, 'dismissSkippableCodexUpdatePrompt', vi.fn().mockResolvedValue(undefined));
    Reflect.set(adapter, 'captureFreshThreadId', vi.fn().mockResolvedValue('fresh'));
    Reflect.set(adapter, 'verifyResumeLaunch', vi.fn().mockResolvedValue({ ok: true }));
    expect((await adapter.launchHarness(stubOf<NodeBinding>({ nodeId: mintNodeId('node'), tmuxSession: mintSessionName('seat@rig'), cwd: f.cwd }),
      { name: mintSessionName('seat'), ...(kind === 'resume' ? { resumeToken: 'old' } : kind === 'fork' ? { forkSource: { kind: 'native_id' as const, value: 'parent' } } : {}) })).ok).toBe(true);
  }
  expect((JSON.parse((await f.run(must((Reflect.get(f.tmux, "sendShellCommand") as ReturnType<typeof vi.fn<TmuxAdapter["sendShellCommand"]>>).mock.calls.at(-1))[1])).stdout) as { home: string }).home).toBe(f.selected);
});
it("unset selection keeps the pane home, including when startup supplies its default session home", async () => {
  const f = fixture();
  const cmd = await f.launch(false).command('seat@rig', 'codex --versionless', { codexCwd: f.cwd });
  expect((JSON.parse((await f.run(cmd)).stdout) as { home: string }).home).toBe(path.join(f.home, '.codex'));
});
it("explicit home survives the existing metadata-unavailable fallback", async () => {
  const f = fixture(); (Reflect.get(f.tmux, "getSessionEnv") as ReturnType<typeof vi.fn<TmuxAdapter["getSessionEnv"]>>).mockRejectedValue(Error('unavailable'));
  const cmd = await f.launch(true).command('seat@rig', 'codex --versionless', { codexCwd: f.cwd });
  expect((JSON.parse((await f.run(cmd)).stdout) as { home: string }).home).toBe(f.selected);
});
it.each(['managed', 'legacy', 'capability'])("%s probe uses the explicit home and launch PATH/cwd", async kind => {
  const f = fixture(), record = path.join(f.root, 'probe.jsonl');
  vi.stubEnv('CODEX_HOME', path.join(f.home, '.codex')); vi.stubEnv('PATH', f.env.PATH); vi.stubEnv('PROBE_RECORD', record);
  if (kind === 'capability') {
    expect(await codexDaemonSupportProbe(createNodeCliProbe(), f.env.PATH, 5000, f.selected)(f.cwd)).toEqual({ kind: 'supported' });
  } else if (kind === 'legacy') {
    const a = new CodexResumeAdapter(f.tmux, { codexHome: f.selected, launchPath: f.env.PATH });
    Reflect.set(a, 'verifyResume', vi.fn().mockResolvedValue({ ok: true }));
    expect((await a.resume(mintSessionName('seat@rig'), 'codex_id', 'old', f.cwd, 'fixture')).ok).toBe(true);
  } else {
    const a = new CodexRuntimeAdapter({ tmux: f.tmux, fsOps: f.fsOps, codexHome: f.selected, launchPath: f.env.PATH, resolveGitAddDirs: () => Promise.resolve([]) });
    Reflect.set(a, 'dismissSkippableCodexUpdatePrompt', vi.fn().mockResolvedValue(undefined)); Reflect.set(a, 'captureFreshThreadId', vi.fn().mockResolvedValue('fresh'));
    expect((await a.launchHarness(stubOf<NodeBinding>({ nodeId: mintNodeId('node'), tmuxSession: mintSessionName('seat@rig'), cwd: f.cwd, codexConfigProfile: 'fixture' }), { name: mintSessionName('seat') })).ok).toBe(true);
  }
  const rows = fs.readFileSync(record, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { home: string; cwd: string });
  expect(rows.length).toBeGreaterThan(0); for (const r of rows) { expect(r.home).toBe(f.selected); expect(r.cwd).toBe(f.cwd); }
  if (kind !== 'capability') expect((JSON.parse((await f.run(must((Reflect.get(f.tmux, "sendShellCommand") as ReturnType<typeof vi.fn<TmuxAdapter["sendShellCommand"]>>).mock.calls.at(-1))[1])).stdout) as { home: string }).home).toBe(f.selected);
});
function seed(root: string, id: string) {
  const logs = new Database(path.join(root, 'logs_2.sqlite')); logs.exec('CREATE TABLE logs (process_uuid TEXT,thread_id TEXT,ts INTEGER)');
  logs.prepare('INSERT INTO logs VALUES (?,?,?)').run('pid:42:fixture', id, 2000000000); logs.close();
  const state = new Database(path.join(root, 'state_5.sqlite')); state.exec('CREATE TABLE threads (id TEXT,source TEXT,rollout_path TEXT)');
  state.prepare('INSERT INTO threads VALUES (?,?,?)').run(id, 'cli', path.join(root, 'rollout.jsonl')); state.close();
}
it("selected state root wins without querying PID HOME or falling through to another home", async () => {
  const f = fixture(); seed(path.join(f.home, '.codex'), 'first'); seed(f.selected, 'second');
  const pidHome = vi.fn(() => f.home);
  const resolver = new CodexThreadIdResolver({ host: fixedHostEnvironment(), defaultHome: f.home, codexHome: f.selected, resolveHomeDirByPid: pidHome, logStore: sqliteCodexThreadLogStore, clock: systemClock, monotonicClock: nodeMonotonicClock });
  expect(await resolver.resolve(42, 'Sat Oct  3 00:00:00 2026')).toBe('second'); expect(pidHome).not.toHaveBeenCalled();
  expect(await resolver.resolve(42, 'Sat Oct  3 00:00:00 2037')).toBeUndefined();
  fs.unlinkSync(path.join(f.selected, 'logs_2.sqlite'));
  expect(await resolver.resolve(42, 'Sat Oct  3 00:00:00 2026')).toBeUndefined(); expect(pidHome).not.toHaveBeenCalled();
});
it("adapter capture and context usage read the selected root", async () => {
  const f = fixture(); seed(path.join(f.home, '.codex'), 'first'); seed(f.selected, 'second');
  const a = new CodexRuntimeAdapter({ tmux: f.tmux, fsOps: f.fsOps, codexHome: f.selected, resolveHomeDirByPid: () => f.home });
  expect(await a["readThreadIdFromLogs"](42)).toBe('second');
  const db = new Database(':memory:');
  try { const opts = { host: fixedHostEnvironment(), stateDir: f.root, codexHomeDir: f.home, codexHome: f.selected }; const s = testContextUsageStore(db, opts); expect(new NodeContextUsageSources(opts).resolveCodexStateDbPaths()).toEqual([path.join(f.selected, 'state_5.sqlite')]); expect(s.readCodexTranscriptPath('second')).toBe(path.join(f.selected, 'rollout.jsonl')); expect(s.readCodexTranscriptPath('first')).toBeNull(); }
  finally { db.close(); }
});
it("seatless startup, disable and projection preserve the other home's bytes; startup readers share the selection", async () => {
  const f = fixture(), before = fs.readFileSync(f.firstConfig);
  vi.spyOn(os, 'homedir').mockReturnValue(f.home);
  for (const [k, v] of Object.entries(f.env)) vi.stubEnv(k, v);
  vi.stubEnv('OPENRIG_DB', path.join(f.root, 'instance.sqlite')); vi.stubEnv('OPENRIG_NO_KERNEL', '1');
  vi.stubEnv('OPENRIG_RUNTIME_CODEX_HOOKS_ENABLED', 'true'); vi.stubEnv('OPENRIG_URL', undefined); vi.stubEnv('OPENRIG_PORT', undefined);
  const { createDaemon } = await import('../src/startup.js');
  const start = () => createDaemon({ dbPath: must(process.env["OPENRIG_DB"]), tmuxExec: () => Promise.resolve('') });
  const first = await start();
  try {
    expect(first.db.prepare('SELECT count(*) AS n FROM nodes').get()).toEqual({ n: 0 });
    const config = path.join(f.selected, 'config.toml'); const text = fs.readFileSync(config, 'utf8');
    expect(text).toContain('trusted_hash'); expect(text).toContain('hooks');
    const a = must(first.deps.runtimeAdapters)["codex"] as CodexRuntimeAdapter;
    a.ensureCodexFeatureFlag(true, { codexVersion: '0.120.0' });
    expect(fs.readFileSync(config, 'utf8')).toContain('codex_hooks = true');
    a.ensureManagedBootstrap({ cwd: f.cwd });
    const fragment = path.join(f.cwd, 'fragment.toml'); fs.writeFileSync(fragment, '[sandbox_workspace_write]\nnetwork_access = false\n');
    const result = await a.project(stubOf<ProjectionPlan>({ entries: [stubOf<ProjectionEntry>({ category: 'runtime_resource', effectiveId: 'fixture', classification: 'safe_projection', resourceType: 'codex_config_fragment', absolutePath: fragment })] }), stubOf<NodeBinding>({ cwd: f.cwd }));
    expect(result.failed).toEqual([]); expect(fs.readFileSync(config, 'utf8')).toContain('network_access = false');
    expect(fs.readFileSync(config, 'utf8')).toContain(f.cwd);
    const protection = first.deps.protectedPaths;
    if (!("current" in protection)) throw new Error("expected a live protected-path source");
    expect(protection.current().files).toContain(path.join(f.selected, "auth.json"));
    expect(must(first.deps.pluginDiscoveryService)["opts"].codexCacheDir).toBe(path.join(f.selected, 'plugins/cache'));
    seed(f.selected, 'second'); seed(path.join(f.home, '.codex'), 'first');
    expect(must(first.deps.contextUsageStore).readCodexTranscriptPath('second')).toBe(path.join(f.selected, 'rollout.jsonl'));
    expect(must(first.deps.contextUsageStore).readCodexTranscriptPath('first')).toBeNull();
    fs.unlinkSync(path.join(f.home, '.codex', 'logs_2.sqlite')); fs.unlinkSync(path.join(f.home, '.codex', 'state_5.sqlite'));
    expect(await must(first.deps.resumeMetadataRefresher)["readCodexThreadIdByPid"](42, 'Sat Oct  3 00:00:00 2026')).toBe('second');
    expect(fs.readFileSync(f.firstConfig)).toEqual(before);
  } finally { first.db.close(); }
  vi.stubEnv('OPENRIG_RUNTIME_CODEX_HOOKS_ENABLED', 'false');
  const second = await start();
  try {
    expect(fs.readFileSync(path.join(f.selected, 'config.toml'), 'utf8')).not.toContain('# BEGIN OPENRIG MANAGED ACTIVITY HOOKS');
    expect(fs.readFileSync(f.firstConfig)).toEqual(before);
    expect(fs.readdirSync(path.join(f.home, '.codex')).sort()).toEqual(['config.toml', 'history.jsonl']);
    expect(fs.readFileSync(path.join(f.home, '.codex/history.jsonl'), 'utf8')).toBe('{"fixture":"first-home"}\n');
    expect(fs.readFileSync(path.join(f.root, 'project-one/AGENTS.md'), 'utf8')).toBe('first-project sentinel\n');
  }
  finally { second.db.close(); }
}, 60000);

it.each([
  { name: 'unset', selection: undefined },
  { name: 'empty', selection: '' },
])('$name home selection keeps seatless startup writes in the default home', async ({ selection }) => {
  const f = fixture(), originalCwd = process.cwd();
  vi.resetModules();
  vi.spyOn(os, 'homedir').mockReturnValue(f.home);
  for (const [k, v] of Object.entries(f.env)) vi.stubEnv(k, v);
  vi.stubEnv('CODEX_HOME', selection);
  vi.stubEnv('OPENRIG_DB', path.join(f.root, 'instance.sqlite'));
  vi.stubEnv('OPENRIG_NO_KERNEL', '1');
  vi.stubEnv('OPENRIG_RUNTIME_CODEX_HOOKS_ENABLED', 'true');
  vi.stubEnv('OPENRIG_URL', undefined); vi.stubEnv('OPENRIG_PORT', undefined);
  process.chdir(f.cwd);
  try {
    const { createDaemon } = await import('../src/startup.js');
    const daemon = await createDaemon({ dbPath: must(process.env["OPENRIG_DB"]), tmuxExec: () => Promise.resolve('') });
    try {
      expect(daemon.db.prepare('SELECT count(*) AS n FROM nodes').get()).toEqual({ n: 0 });
      expect(fs.existsSync(path.join(f.cwd, 'config.toml'))).toBe(false);
      expect(fs.readFileSync(f.firstConfig, 'utf8')).toContain('trusted_hash');
      expect(fs.readFileSync(f.firstConfig, 'utf8')).toContain('# BEGIN OPENRIG MANAGED ACTIVITY HOOKS');
      expect(must(daemon.deps.sessionEnv)["CODEX_HOME"]).toBe(path.join(f.home, '.codex'));
      expect(must(daemon.deps.pluginDiscoveryService)["opts"].codexCacheDir).toBe(path.join(f.home, '.codex/plugins/cache'));
      expect(fs.readdirSync(f.selected)).toEqual([]);
    } finally { daemon.db.close(); }
  } finally { process.chdir(originalCwd); }
}, 60000);

it("ignores CODEX_HOME_DEFAULT consistently for protected paths, auth metadata and seat seeding", async () => {
  const f = fixture();
  const shared = path.join(f.home, ".codex");
  const other = path.join(f.root, "other-default");
  fs.mkdirSync(other);
  fs.mkdirSync(path.join(shared, "auth-profiles"));
  fs.writeFileSync(path.join(shared, "auth-profiles", "shared.json"), "{}");
  fs.writeFileSync(path.join(shared, "auth.json"), "{}", { mode: 0o600 });
  vi.resetModules();
  vi.spyOn(os, "homedir").mockReturnValue(f.home);
  for (const [k, v] of Object.entries(f.env)) vi.stubEnv(k, v);
  vi.stubEnv("CODEX_HOME", undefined);
  vi.stubEnv("CODEX_HOME_DEFAULT", other);
  vi.stubEnv("OPENRIG_NO_KERNEL", "1");
  vi.stubEnv("OPENRIG_URL", undefined); vi.stubEnv("OPENRIG_PORT", undefined);
  const { createDaemon } = await import("../src/startup.js");
  const { readCodexAuthMetadata } = await import("../src/domain/provider/codex-auth-reader.js");
  const { ensureCodexSeatHome } = await import("../src/domain/provider/codex/codex-seat-home.js");
  const { systemClock } = await import("../src/adapters/system-clock.js");
  const { TMP_CREDENTIAL_FILES } = await import("./helpers/credential-files.js");
  const daemon = await createDaemon({ dbPath: path.join(f.root, "mpgr.sqlite"), tmuxExec: () => Promise.resolve("") });
  try {
    expect(must(daemon.deps.sessionEnv)["CODEX_HOME"]).toBe(shared);
    const protectedPaths = daemon.deps.protectedPaths;
    if (!("current" in protectedPaths)) throw new Error("expected a live protected-path source");
    expect(protectedPaths.current().files).toContain(path.join(shared, "auth.json"));
    expect(readCodexAuthMetadata(nodeCodexAuthFiles, { HOME: f.home, CODEX_HOME_DEFAULT: other }).profiles).toEqual(["shared"]);
    const seat = await ensureCodexSeatHome(mintSessionName("mpgr@rig"), { host: fixedHostEnvironment({ homeDir: f.home, openrigHome: f.env.OPENRIG_HOME }), credentialFiles: TMP_CREDENTIAL_FILES, fs: nodeCodexSeatHomeFs, clock: systemClock });
    expect(fs.realpathSync(path.join(seat.path, "auth.json"))).toBe(fs.realpathSync(path.join(shared, "auth.json")));
    vi.stubEnv("CODEX_HOME", other);
    expect((await must(daemon.deps.providerService).getReadModel()).accounts).toContainEqual(expect.objectContaining({ accountId: "shared" }));
  } finally { daemon.db.close(); }
}, 60000);

it.each(['   ', 'relative-codex-home'])('keeps the startup refusal for non-absolute home %j', async selection => {
  const f = fixture();
  vi.stubEnv('CODEX_HOME', selection);
  const { createDaemon } = await import('../src/startup.js');
  await expect(createDaemon({ dbPath: path.join(f.root, 'must-not-exist.sqlite') }))
    .rejects.toThrow('CODEX_HOME must be an absolute path');
  expect(fs.existsSync(path.join(f.root, 'must-not-exist.sqlite'))).toBe(false);
});
