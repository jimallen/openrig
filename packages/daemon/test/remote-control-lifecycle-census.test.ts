import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeRestoreOrchestrator } from "../src/adapters/sqlite-restore-composition.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import nodePath from "node:path";
import { createFullTestDb } from "./helpers/test-app.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { SqliteRigTeardownStorage, nodeRigTeardownFiles } from "../src/adapters/sqlite-rig-teardown.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import type { ClaudeManagedLaunch } from "../src/domain/provider/claude/claude-managed-launch.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";
import { probeSessionFromHasSession } from "./helpers/probe-from-has-session.js";
import { GUARD_ARGV } from "./helpers/claude-guard.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
// OF-69: launch refuses a seat folder that does not exist, so the fixture seats get a real one.
const WORKSPACE = existingRigRoot("workspace");

// The user-facing promise: a CoS seat declared `remote_control: true` comes back WITH Remote Control
// after `rig down` + `rig up <rig> --existing` (restore) and after rig-here's restore. Restore reads the
// persisted node (via the snapshot), not the spec, so these tests go through the real down -> snapshot
// -> restore chain rather than handing the adapter a pre-built binding.

const token = "00000000-0000-4000-8000-0000000000aa";
const autoScreen = "Restored conversation\n────────────────\n❯ \n────────────────\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents\n";

describe("restore re-applies --remote-control (pod-aware down/up, real teardown + restore + adapter)", () => {
  const dbs: ReturnType<typeof createFullTestDb>[] = [];
  afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

  it.each([
    ["declared", true, " --remote-control=exec-cos@restore-test"],
    ["not declared", false, ""],
  ])("seat %s -> the restored launch command is exact", async (_label, remoteControl, flag) => {
    const db = createFullTestDb(); dbs.push(db);
    const composedRigRepo = composeRigRepository(db); const rigRepo = composedRigRepo.repository;
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const snapshotRepo = new SqliteSnapshotRepository(db);
    const checkpointStore = new SqliteCheckpointStore(db);
    const snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
    const rig = rigRepo.createRig("restore-test");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("restore-pod", rig.id, "Test");
    const node = rigRepo.addNode(rig.id, mintLogicalId("exec.cos"), { runtime: "claude-code", podId: "restore-pod", ...(remoteControl ? { remoteControl: true } : {}) });
    new NativePermissionStore(new SqliteNativePermissionRecords(db)).write(node.id, { runtime: "claude-code", mode: "auto" }, "fixture", "retained posture");
    const name = "exec-cos@restore-test";
    const old = sessionRegistry.registerSession(node.id, mintSessionName(name));
    forceSessionStatus(sessionRegistry, old.id, "running");
    updateResumeToken(sessionRegistry, old.id, "claude_id", token, "scrape");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: name, tmuxPane: "%old" });
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    let live = true;
    const tmux = stubOf<TmuxAdapter>({
      hasSession: vi.fn(() => Promise.resolve(live)),
      probeSession: vi.fn(() => Promise.resolve({ state: live ? ("present" as const) : ("absent" as const) })),
      killSession: vi.fn(() => { live = false; return Promise.resolve({ ok: true as const }); }),
      createSession: vi.fn(() => { live = true; return Promise.resolve({ ok: true as const }); }),
      listSessions: vi.fn(() => Promise.resolve(live ? [stubOf<Awaited<ReturnType<TmuxAdapter["listSessions"]>>[number]>({ name })] : [])),
      listWindows: vi.fn(() => Promise.resolve([])),
      listPanes: vi.fn(() => Promise.resolve(["%new"].map(id => ({ id, index: 0, cwd: "/", width: 80, height: 24, active: true })))),
      getPanePid: vi.fn(() => Promise.resolve(100)),
      getPaneCommand: vi.fn(() => Promise.resolve("sh")),
      capturePaneContent: vi.fn(() => Promise.resolve(autoScreen)),
      sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
      sendShellCommand: vi.fn(() => Promise.resolve({ ok: true as const })),
      sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    });
    const sendShellCommand = vi.spyOn(tmux, "sendShellCommand");
    const startedAt = "Thu Oct  1 05:53:16 2026";
    const listProcesses = () => Promise.resolve([
      { pid: 100, ppid: 1, pgid: 100, tpgid: 101, executableName: "bash", command: "-bash", startedAt },
      { pid: 101, ppid: 100, pgid: 101, tpgid: 101, executableName: "sh", command: "/bin/sh /tmp/fixture-launch.txt", startedAt },
      { pid: 102, ppid: 101, pgid: 101, tpgid: 101, executableName: "claude", command: `/opt/claude.exe --permission-mode auto${flag} --resume ${token} --name ${name}`, startedAt },
    ]);
    const down = await new RigTeardownOrchestrator({ platform: process.platform, sessionRecords: new SqliteSessionRecords(db), storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles, rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo), eventBus, snapshotCapture, tmuxAdapter: tmux }).teardown(rig.id);
    expect(down.errors).toEqual([]);
    const adapter = new ClaudeCodeAdapter({ tmux, listProcesses, sleep: async () => { await Promise.resolve(); },
      claudeManagedLaunch: stubOf<ClaudeManagedLaunch>({ prepare: () => Promise.resolve(stubOf<Awaited<ReturnType<ClaudeManagedLaunch["prepare"]>>>({ command: (args: readonly string[]) => `claude ${args.join(" ")}`, assertCurrent: () => { return; }, configDir: "/fixture", executable: "/opt/claude.exe" })) }),
      fsOps: { exists: () => false, readFile: () => "", writeFile: () => { return; }, mkdirp: () => { return; }, copyFile: () => { return; } } });
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    const restore = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), startupSleep: () => Promise.resolve(), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher, tmuxAdapter: tmux, claudeResume: new ClaudeResumeAdapter(tmux, { settleMs: 1 }),
      codexResume: new CodexResumeAdapter(tmux, { settleMs: 1 }), listProcesses })).orchestrator;
    const up = await restore.restore(must(down.snapshotId), { adapters: { "claude-code": adapter } });
    if (!up.ok) throw new Error(up.message);
    expect(up.result.nodes[0]).toMatchObject({ status: "resumed" });
    expect(sendShellCommand).toHaveBeenCalledExactlyOnceWith(name, `claude --permission-mode auto ${GUARD_ARGV.join(" ")}${flag} --resume ${token} --name=${name}`, expect.any(Function), { asTerminalProgram: true });
  });
});

describe("legacy (non-pod) restore passes the persisted declaration to the resume adapter", () => {
  const dbs: ReturnType<typeof createFullTestDb>[] = [];
  afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

  it.each([[true], [false]])("remote_control=%s", async (remoteControl) => {
    const db = createFullTestDb(); dbs.push(db);
    const composedRigRepo = composeRigRepository(db); const rigRepo = composedRigRepo.repository;
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const snapshotRepo = new SqliteSnapshotRepository(db);
    const checkpointStore = new SqliteCheckpointStore(db);
    const snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
    const rig = rigRepo.createRig("legacy-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("cos"), { runtime: "claude-code", cwd: WORKSPACE, ...(remoteControl ? { remoteControl: true } : {}) });
    const session = sessionRegistry.registerSession(node.id, mintSessionName("cos@legacy-rig"));
    forceSessionStatus(sessionRegistry, session.id, "running");
    forceStartupStatus(sessionRegistry, session.id, "ready", new Date().toISOString());
    db.prepare("UPDATE sessions SET resume_type = 'claude_name', resume_token = 'tok-1' WHERE id = ?").run(session.id);
    const snapshot = snapshotCapture.captureSnapshot(rig.id, "manual");
    const claudeResumeSpy = vi.fn<ClaudeResumeAdapter["resume"]>(() => Promise.resolve({ ok: true, code: "resumed" }));
    const claudeResume = stubOf<ClaudeResumeAdapter>({ canResume: vi.fn(() => true), resume: claudeResumeSpy });
    const codexResume = stubOf<CodexResumeAdapter>({ canResume: vi.fn(() => false), resume: vi.fn() });
    const tmux = stubOf<TmuxAdapter>({
      createSession: vi.fn(() => Promise.resolve({ ok: true as const })), killSession: vi.fn(() => Promise.resolve({ ok: true as const })), listSessions: vi.fn(() => Promise.resolve([])),
      probeSession: probeSessionFromHasSession, hasSession: vi.fn(() => Promise.resolve(false)), sendText: vi.fn(() => Promise.resolve({ ok: true as const })), sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
      listWindows: vi.fn(() => Promise.resolve([])), listPanes: vi.fn(() => Promise.resolve([])), getPaneCommand: vi.fn(() => Promise.resolve("claude")),
    });
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    const restore = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), startupSleep: () => Promise.resolve(), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture, checkpointStore,
      nodeLauncher, tmuxAdapter: tmux, claudeResume, codexResume })).orchestrator;
    expect((await restore.restore(snapshot.id)).ok).toBe(true);
    const calls = claudeResumeSpy.mock.calls;
    expect(calls).toHaveLength(1);
    // (sessionName, resumeType, resumeToken, cwd, posture, model, permissionMode, nodeId, ...tail)
    const tail = must(calls[0]).slice(8);
    // Today's tail for this seat is [effort=null, nonInterruptive=false, kernelAuthority=false,
    // teamPermissionDefault=true] (a seat with no policy gets the team default). Declared: that tail
    // plus remoteControl=true in the 5th slot. Not declared: EXACTLY today's call, nothing appended.
    expect(tail).toEqual(remoteControl ? [null, false, false, true, true] : [null, false, false, true]);
  });
});

// Anti-increment fence, same idea as model-fidelity-enumeration-guard-census.test.ts: the census of claude
// seat-launch builders is pinned by source, so a NEW launch template that forgets the flag fails here.
describe("enumeration guard: every claude seat-launch builder threads remote_control", () => {
  const SRC = nodePath.resolve(fileURLToPath(import.meta.url), "../../src");
  const read = (rel: string) => readFileSync(nodePath.join(SRC, rel), "utf-8");
  const allSrcFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? allSrcFiles(nodePath.join(dir, e.name)) : e.name.endsWith(".ts") ? [nodePath.join(dir, e.name)] : []);

  it("claude-code-adapter: all 3 shell templates and both managed argv builders carry the fragment", () => {
    const src = read("adapters/claude-code-adapter.ts");
    const templates = [...src.matchAll(/`(?:\$\{claudeResumeLaunchPrefix\([^)]*\)\})?(?:\$\{rendererPrefix\})?(?:\$\{codeModePrefix\})?claude \$\{[^`]*`/g)].map(m => m[0])
      .filter(t => /--resume|--session-id|--fork-session/.test(t));
    expect(templates).toHaveLength(3);
    for (const t of templates) expect(t, `shell template must thread remoteControlArg:\n${t}`).toContain("${remoteControlArg}");
    // Managed argv builders: fork, and the one shared by resume + fresh (a ternary on resumeToken).
    // Every one spreads the fragment: as many spreads as builders.
    expect(src.match(/managed\.command\(\[/g)).toHaveLength(2);
    expect(src.match(/\.\.\.remoteControlArgv/g)).toHaveLength(2);
  });

  it("claude-resume (restore): the shell template and the managed argv both carry the fragment", () => {
    const src = read("adapters/claude-resume.ts");
    const template = (/`\$\{claudeResumeLaunchPrefix[^`]*`/.exec(src))?.[0] ?? "";
    expect(template).toContain("claudeRemoteControlArg(remoteControl, tmuxSessionName)");
    expect(src.match(/managed\.command\(\[/g)).toHaveLength(1);
    expect(src.match(/\.\.\.claudeRemoteControlArgs\(remoteControl, tmuxSessionName\)/g)).toHaveLength(1);
  });

  it("the helper emits ONLY the `=` form (a separate-argument name starting with `-` is parsed as an unknown option)", () => {
    const helper = read("adapters/claude-remote-control.ts");
    expect(helper).toContain('["--remote-control=" + sessionName.trim()]');
    expect(helper).toContain("shellQuote(`--remote-control=${sessionName.trim()}`)");
    expect(helper).not.toMatch(/"--remote-control",/);
    expect(helper).not.toMatch(/--remote-control \$\{/);
  });

  it("handover: lookupNode SELECTs remote_control AND the successor binding carries it (same fence as model/effort)", () => {
    const handover = read("domain/seat-handover-service.ts");
    const facts = read("adapters/sqlite-seat-handover-facts.ts");
    expect(facts).toMatch(/SELECT id, runtime, cwd, model, codex_config_profile, effort, remote_control FROM nodes/);
    expect(facts).toMatch(/remoteControl: row\.remote_control === 1/);
    expect(handover).toMatch(/node\.remoteControl \? \{ remoteControl: true \}/);
    const launcher = read("domain/successor-session-launcher.ts");
    expect(launcher).toMatch(/remoteControl\?: boolean;/);
    expect(launcher).toMatch(/node\.remoteControl \? \{ remoteControl: true \}/);
  });

  it("exactly these source files build or spawn a `claude` command (positive control: both builders are found)", () => {
    // A claude launch template or spawn array in NON-comment code. It does not depend on what flags the
    // template carries: a new launcher that omits --permission-mode is still caught.
    const LAUNCH = /`[^`]*\bclaude (?:\$\{|--)[^`]*`|"claude",\s*\[|\bclaude\s*\$\{/;
    const code = (text: string) => text.split("\n").filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
    const launchers = allSrcFiles(SRC).filter(f => code(readFileSync(f, "utf-8")).split("\n").some(l => LAUNCH.test(l)))
      .map(f => nodePath.relative(SRC, f)).sort();
    // The two seat-launch builders (every emission site is pinned above), plus one named non-launcher:
    // native-resume-probe.ts builds the operator-facing `claude --resume` text and the resume-metadata
    // probe's throwaway command (deliberately WITHOUT the flag: a probe would register a second remote
    // session). permission-drift-observer.ts's `claude --help` goes through the CliProbe port, so it no longer matches. native-process-lineage.ts only
    // PARSES a running claude's argv (it skips `--remote-control[=name]`), so it is not a builder.
    expect(launchers).toEqual([
      "adapters/claude-code-adapter.ts",
      "adapters/claude-resume.ts",
      "domain/native-resume-probe.ts",
    ]);
  });
});
