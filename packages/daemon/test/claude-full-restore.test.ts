import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { SqliteSeatIdentityRunningSeats } from "../src/adapters/sqlite-seat-identity-reconciler.js";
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
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { SqliteRigTeardownStorage, nodeRigTeardownFiles } from "../src/adapters/sqlite-rig-teardown.js";
import { SeatIdentityReconciler } from "../src/domain/seat-identity-reconciler.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import type { ClaudeManagedLaunch } from "../src/domain/provider/claude/claude-managed-launch.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { GUARD_ARGV } from "./helpers/claude-guard.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
// Shape of Fleet's Claude 2.1.220 auto-mode screen after full down/up:
// the header has scrolled out; the empty prompt and mode footer remain.
const autoScreen = "Restored conversation\n────────────────\n❯\u00a0\n────────────────\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents\n   ✘ Auto-update failed: no write permission to npm prefix · Run claude doctor\n  ● high · /effort\n";
const token = "00000000-0000-4000-8000-000000000006";

describe("managed Claude full down/up", () => {
  const dbs: ReturnType<typeof createFullTestDb>[] = [];
  afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

  it.each(["exact", "native", "bare-shell", "wrong-token", "unobserved-pane-process", "ambiguous"])(
    "keeps identity proof separate from ordinary delivery: %s", async (mode) => {
      const db = createFullTestDb(); dbs.push(db);
      const composedRigRepo = composeRigRepository(db); const rigRepo = composedRigRepo.repository;
      const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const snapshotRepo = new SqliteSnapshotRepository(db);
      const checkpointStore = new SqliteCheckpointStore(db);
      const snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
      const rig = rigRepo.createRig("restore-test");
      db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("restore-pod", rig.id, "Test");
      const node = rigRepo.addNode(rig.id, mintLogicalId("test.c"), { runtime: "claude-code", podId: "restore-pod" });
      new NativePermissionStore(new SqliteNativePermissionRecords(db)).write(node.id, { runtime: "claude-code", mode: "auto" }, "fixture", "retained Fleet posture");
      const name = "test-c@restore-test";
      const old = sessionRegistry.registerSession(node.id, mintSessionName(name));
      forceSessionStatus(sessionRegistry, old.id, "running");
      updateResumeToken(sessionRegistry, old.id, "claude_id", token, "scrape");
      seedSeatBinding(sessionRegistry, node.id, { tmuxSession: name, tmuxPane: "%old" });
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
      let live = true;
      const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
      const sendShellCommandSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
      const sendKeysSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
      const tmux = stubOf<TmuxAdapter>({
        hasSession: vi.fn(() => Promise.resolve(live)),
        probeSession: vi.fn(() => Promise.resolve({ state: live ? "present" as const : "absent" as const })),
        killSession: vi.fn(() => { live = false; return Promise.resolve({ ok: true as const }); }),
        createSession: vi.fn(() => { live = true; return Promise.resolve({ ok: true as const }); }),
        listSessions: vi.fn(() => Promise.resolve(live ? [{ name, windows: 1, created: "", attached: false }] : [])),
        listWindows: vi.fn(() => Promise.resolve([])),
        listPanes: vi.fn(() => Promise.resolve().then(() => (mode === "ambiguous" ? ["%new", "%other"] : ["%new"]).map(id => ({ id, index: 0, cwd: "/", width: 80, height: 24, active: true })))),
        getPanePid: vi.fn(() => Promise.resolve(mode === "unobserved-pane-process" ? 999 : 100)),
        getPaneCommand: vi.fn(() => Promise.resolve(mode === "bare-shell" ? "bash" : "sh")),
        capturePaneContent: vi.fn(() => Promise.resolve(autoScreen)),
        get sendMessage() { return senderAlias(this, "sendText"); },
        sendText: sendTextSpy,
        sendShellCommand: sendShellCommandSpy,
        get submitInput() { return submitAlias(this); },
        sendKeys: sendKeysSpy,
      });
      const startedAt = "Thu Oct  1 05:53:16 2026";
      const listProcesses = () => Promise.resolve([
        { pid: 100, ppid: 1, pgid: 100, tpgid: mode === "bare-shell" ? 100 : 101, executableName: "bash", command: "-bash", startedAt },
        ...(mode === "bare-shell" ? [] : [{ pid: 101, ppid: 100, pgid: 101, tpgid: 101, executableName: "sh", command: "/bin/sh /tmp/fixture-launch.txt", startedAt }]),
        ...(mode === "bare-shell" ? [] : [{ pid: 102, ppid: 101, pgid: 101, tpgid: 101, executableName: mode === "native" ? "2.1.285" : "claude", command: `${mode === "native" ? "/fixture/.local/share/claude/versions/2.1.285" : "/opt/claude.exe"} --permission-mode auto --resume ${mode === "wrong-token" ? "different" : token} --name ${name}`, startedAt }]),
      ]);
      // Real teardown captures the running occupant, exits the old row and clears bindings.
      const down = await new RigTeardownOrchestrator({ platform: process.platform, sessionRecords: new SqliteSessionRecords(db), storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles, rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo), eventBus, snapshotCapture, tmuxAdapter: tmux }).teardown(rig.id);
      expect(down.errors).toEqual([]);
      expect(down.sessionsKilled).toBe(1);
      expect(snapshotRepo.getSnapshot(must(down.snapshotId))?.kind).toBe("auto-pre-down");
      expect(sessionRegistry.getBindingForNode(node.id)).toBeNull();
      const adapter = new ClaudeCodeAdapter({ tmux, listProcesses, sleep: async () => { await Promise.resolve(); },
        claudeManagedLaunch: stubOf<ClaudeManagedLaunch>({ prepare: () => Promise.resolve().then(() => stubOf<Awaited<ReturnType<ClaudeManagedLaunch["prepare"]>>>({ command: (args: readonly string[]) => `claude ${args.join(" ")}`, assertCurrent: () => { return; }, configDir: "/fixture", executable: mode === "native" ? "/fixture/.local/share/claude/versions/2.1.285" : "/opt/claude.exe" })) }),
        fsOps: {
        exists: () => false, readFile: () => "", writeFile: () => { return; }, mkdirp: () => { return; }, copyFile: () => { return; },
      } });
      const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
      const restore = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), startupSleep: () => Promise.resolve(), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture,
        checkpointStore, nodeLauncher, tmuxAdapter: tmux, claudeResume: new ClaudeResumeAdapter(tmux, { settleMs: 1 }),
        codexResume: new CodexResumeAdapter(tmux, { settleMs: 1 }), listProcesses })).orchestrator;
      const up = await restore.restore(must(down.snapshotId), { adapters: { "claude-code": adapter } });
      expect(up.ok).toBe(true);
      if (!up.ok) throw new Error(up.message);
      const latest = db.prepare("SELECT id, status, startup_status, resume_type, resume_token, resume_provenance FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(node.id);
      // Preserve the failed-state observation in a red run, before any later scrape.
      expect({ outcome: up.result.nodes[0], latest }).toMatchObject({
        // Main includes #264's exact wrapper identity reconciliation.
        // Both conventional and native-install executables must prove the expected identity.
        outcome: { status: (mode === "exact" || mode === "native") ? "resumed" : "attention_required" },
        latest: (mode === "exact" || mode === "native")
          ? { status: "running", startup_status: "ready", resume_type: "claude_id", resume_token: token, resume_provenance: "scrape" }
          : { status: "running", startup_status: "attention_required", resume_token: token, resume_provenance: null },
      });
      expect(latest).not.toMatchObject({ id: old.id });
      expect(sendShellCommandSpy).toHaveBeenCalledExactlyOnceWith(name, `claude --permission-mode auto ${GUARD_ARGV.join(" ")} --resume ${token} --name=${name}`, expect.any(Function), { asTerminalProgram: true });
      expect(db.prepare("SELECT status, resume_token FROM sessions WHERE id = ?").get(old.id)).toEqual({ status: "exited", resume_token: token });
      expect(sendTextSpy).not.toHaveBeenCalled();
      expect(sendKeysSpy).not.toHaveBeenCalled();
      await new SeatIdentityReconciler({ clock: c1SystemClock, seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, listProcesses }).reconcileAll();
      sendTextSpy.mockClear(); sendKeysSpy.mockClear();
      const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, listProcesses, sleep: async () => { await Promise.resolve(); } });
      const sent = await transport.send(name, "ordinary restored message");
      // Ordinary delivery warns on token-only uncertainty, even though strict
      // restore above still reports attention_required. This does not prove
      // either conversation is current or that a /clear happened.
      const unverified = mode === "wrong-token" || mode === "unobserved-pane-process";
      const delivers = mode === "exact" || mode === "native" || unverified;
      expect(sent, JSON.stringify(sent)).toMatchObject({ ok: delivers });
      if (unverified) expect(sent.warning).toContain("without verified native identity");
      if (mode === "wrong-token") {
        expect(sent.warning).toContain("current conversation is unverified");
        expect(db.prepare("SELECT startup_status FROM sessions WHERE id = ?").get((latest as { id: string }).id))
          .toEqual({ startup_status: "attention_required" });
      }
      if (mode !== "exact") expect(sent.reason).not.toBe("tmux_unavailable");
      expect(sendTextSpy).toHaveBeenCalledTimes(delivers ? 1 : 0);
      expect(sendKeysSpy).toHaveBeenCalledTimes(delivers ? 1 : 0);
    },
  );
});

// A pod-aware resume rolls a seat back as unresumable only on the runtime's own report that the
// conversation doesn't exist. An unverified shell at the deadline stays failed as a timeout,
// with its pane and binding kept so its output can still be read.
describe("pod-aware Claude resume failure outcomes", () => {
  const dbs: ReturnType<typeof createFullTestDb>[] = [];
  afterEach(() => { for (const db of dbs.splice(0)) db.close(); });
  const shellScreens: Record<string, string> = {
    missing: `$ claude --resume ${token}\nNo conversation found with session ID: ${token}\nuser@host:~/project$ `,
    "generic-exit": `$ claude --resume ${token}\nError: Claude exited before its interface opened\nuser@host:~/project$ `,
  };

  it.each(["generic-exit", "missing", "attention", "success"])("%s", async (mode) => {
    const db = createFullTestDb(); dbs.push(db);
    const composedRigRepo = composeRigRepository(db); const rigRepo = composedRigRepo.repository;
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const snapshotRepo = new SqliteSnapshotRepository(db);
    const checkpointStore = new SqliteCheckpointStore(db);
    const snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
    const rig = rigRepo.createRig("restore-test");
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("restore-pod", rig.id, "Test");
    const node = rigRepo.addNode(rig.id, mintLogicalId("test.c"), { runtime: "claude-code", podId: "restore-pod" });
    new NativePermissionStore(new SqliteNativePermissionRecords(db)).write(node.id, { runtime: "claude-code", mode: "auto" }, "fixture", "retained posture");
    const name = "test-c@restore-test";
    const old = sessionRegistry.registerSession(node.id, mintSessionName(name));
    forceSessionStatus(sessionRegistry, old.id, "running");
    updateResumeToken(sessionRegistry, old.id, "claude_id", token, "scrape");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: name, tmuxPane: "%old" });
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)").run(node.id, "[]", "[]", "[]", "claude-code");
    const atShell = mode === "generic-exit" || mode === "missing";
    let live = true;
    const killSessionSpy = vi.fn(() => { live = false; return Promise.resolve({ ok: true as const }); });
    const tmux = stubOf<TmuxAdapter>({
      hasSession: vi.fn(() => Promise.resolve(live)),
      probeSession: vi.fn(() => Promise.resolve({ state: live ? "present" as const : "absent" as const })),
      killSession: killSessionSpy,
      createSession: vi.fn(() => { live = true; return Promise.resolve({ ok: true as const }); }),
      listSessions: vi.fn(() => Promise.resolve(live ? [{ name, windows: 1, created: "", attached: false }] : [])),
      listWindows: vi.fn(() => Promise.resolve([])),
      listPanes: vi.fn(() => Promise.resolve(live ? [{ id: "%new", index: 0, cwd: "/", width: 80, height: 24, active: true }] : [])),
      getPanePid: vi.fn(() => Promise.resolve(100)),
      getPaneCommand: vi.fn(() => Promise.resolve(atShell ? "bash" : "sh")),
      // A killed session has no screen to read.
      capturePaneContent: vi.fn(() => Promise.resolve(!live ? null : atShell ? shellScreens[mode] ?? null : autoScreen)),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
      sendShellCommand: vi.fn(() => Promise.resolve({ ok: true as const })),
      get submitInput() { return submitAlias(this); },
      sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    });
    const startedAt = "Thu Oct  1 05:53:16 2026";
    const shell = { pid: 100, ppid: 1, pgid: 100, tpgid: mode === "success" ? 101 : 100, executableName: "bash", command: "-bash", startedAt };
    const listProcesses = () => Promise.resolve(mode !== "success" ? [shell] : [
      shell,
      { pid: 101, ppid: 100, pgid: 101, tpgid: 101, executableName: "sh", command: "/bin/sh /tmp/fixture-launch.txt", startedAt },
      { pid: 102, ppid: 101, pgid: 101, tpgid: 101, executableName: "claude", command: `/opt/claude.exe --permission-mode auto --resume ${token} --name ${name}`, startedAt },
    ]);
    const down = await new RigTeardownOrchestrator({ platform: process.platform, sessionRecords: new SqliteSessionRecords(db), storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles, rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo), eventBus, snapshotCapture, tmuxAdapter: tmux }).teardown(rig.id);
    expect(down.errors).toEqual([]);
    const adapter = new ClaudeCodeAdapter({ tmux, listProcesses, sleep: async () => { await Promise.resolve(); },
      claudeManagedLaunch: stubOf<ClaudeManagedLaunch>({
        prepare: () => Promise.resolve().then(() => stubOf<Awaited<ReturnType<ClaudeManagedLaunch["prepare"]>>>({ command: (args: readonly string[]) => `claude ${args.join(" ")}`, assertCurrent: () => { return; }, configDir: "/fixture", executable: "/opt/claude.exe" })),
        configPaths: () => ({ configDir: "/fixture", statePath: "/fixture/.claude.json" }),
        boundCwd: () => "/",
      }),
      fsOps: { exists: () => false, readFile: () => "", writeFile: () => { return; }, mkdirp: () => { return; }, copyFile: () => { return; } } });
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
    const restore = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), startupSleep: () => Promise.resolve(), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher, tmuxAdapter: tmux, claudeResume: new ClaudeResumeAdapter(tmux, { settleMs: 1 }),
      codexResume: new CodexResumeAdapter(tmux, { settleMs: 1 }), listProcesses })).orchestrator;
    killSessionSpy.mockClear();
    const up = await restore.restore(must(down.snapshotId), { adapters: { "claude-code": adapter } });
    expect(up.ok).toBe(true);
    if (!up.ok) throw new Error(up.message);
    const outcome = must(up.result.nodes[0]);
    const latest = db.prepare("SELECT id, status, startup_status FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(node.id) as { id: string; status: string; startup_status: string };
    const binding = sessionRegistry.getBindingForNode(node.id);
    // The earlier conversation's token is kept in every case.
    expect(db.prepare("SELECT status, resume_type, resume_token FROM sessions WHERE id = ?").get(old.id))
      .toEqual({ status: "exited", resume_type: "claude_id", resume_token: token });

    if (mode === "generic-exit") {
      expect(outcome.status).toBe("failed");
      expect(outcome.error).toContain("not ready within 30 seconds");
      expect(outcome.paneTail).toContain("Error: Claude exited before its interface opened");
      expect(outcome.error).not.toMatch(/unresumable/i);
      expect(up.result.rigResult).toBe("failed");
      expect(killSessionSpy).not.toHaveBeenCalled();
      expect(live).toBe(true);
      expect(latest).toMatchObject({ status: "running", startup_status: "failed" });
      expect(binding).toMatchObject({ tmuxSession: name, tmuxPane: "%new" });
    } else if (mode === "missing") {
      expect(outcome.status).toBe("awaiting-decision");
      expect(outcome.error).toContain("Original session unresumable");
      expect(outcome.error).toContain("no conversation found for the requested session");
      expect(up.result.rigResult).toBe("partially_restored");
      expect(killSessionSpy).toHaveBeenCalledExactlyOnceWith(name);
      expect(live).toBe(false);
      expect(latest).toMatchObject({ status: "superseded", startup_status: "failed" });
      expect(binding).toBeNull();
    } else if (mode === "attention") {
      expect(outcome.status).toBe("attention_required");
      expect(killSessionSpy).not.toHaveBeenCalled();
      expect(latest).toMatchObject({ status: "running", startup_status: "attention_required" });
      expect(binding).toMatchObject({ tmuxSession: name, tmuxPane: "%new" });
    } else {
      expect(outcome.status).toBe("resumed");
      expect(killSessionSpy).not.toHaveBeenCalled();
      expect(latest).toMatchObject({ status: "running", startup_status: "ready" });
      expect(binding).toMatchObject({ tmuxSession: name, tmuxPane: "%new" });
    }
  });
});
