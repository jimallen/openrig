import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { SqliteSeatRotationStore } from "../src/adapters/sqlite-seat-attention-reconciler.js";
import { SqliteSeatIdentityRunningSeats } from "../src/adapters/sqlite-seat-identity-reconciler.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeRestoreOrchestrator } from "../src/adapters/sqlite-restore-composition.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { SqliteSeatStartupFacts } from "../src/adapters/sqlite-seat-startup-facts.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { Hono } from "hono";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { activityRoutes } from "../src/routes/activity.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SeatAttentionReconciler } from "../src/domain/seat-attention-reconciler.js";
import { sessionAdminRoutes } from "../src/routes/sessions.js";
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
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { sessionRecordsContext } from "./helpers/activity-route-context.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
// #1077 through a real down/up: teardown, NodeLauncher, RestoreOrchestrator, the Claude adapter and
// the HTTP hook and clear-attention routes, with native observations as fixtures. Claude's
// SessionStart can land before the launch writes T1, while restore waits for readiness, or after
// it is done; each resume ordering ends verified, and a /clear in the same ordering stays refused.
// Derived from dev-review's reproduction of the early-hook gap in the first candidate.

// Shape of Fleet's Claude 2.1.220 auto-mode screen after full down/up:
// the header has scrolled out; the empty prompt and mode footer remain.
const autoScreen = "Restored conversation\n────────────────\n❯\u00a0\n────────────────\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents\n   ✘ Auto-update failed: no write permission to npm prefix · Run claude doctor\n  ● high · /effort\n";
const token = "00000000-0000-4000-8000-000000000006";

describe("managed Claude full down/up", () => {
  const dbs: ReturnType<typeof createFullTestDb>[] = [];
  afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

  it.each(["resume-before-ready", "resume-before-join", "resume-after-ready", "clear-before-ready"])(
    "real restore hook ordering: %s", async (timing) => {
      const mode: string = "exact";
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
      const rotated = "00000000-0000-4000-8000-000000001077";
      const activity = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus });
      const hooks: Hono<{ Variables: Record<string, unknown> }> = new Hono();
      hooks.use("*", sessionRecordsContext(new SqliteSessionRecords(db)));
      hooks.use("*", async (c, next) => {
        c.set("tmuxAdapter", tmux);
        c.set("listProcesses", hookProcesses);
        c.set("agentActivityStore", activity);
        c.set("activityHookToken", "fixture");
        c.set("sessionRegistry", sessionRegistry);
        c.set("eventBus", eventBus);
        await next();
      });
      hooks.route("/api/activity", activityRoutes);
      const row = () => db.prepare("SELECT id, resume_token, resume_provenance, resume_rotated_from, startup_status FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1").get(node.id) as Record<string, unknown>;
      const hook = async () => {
        const response = await hooks.request("/api/activity/hooks", { method: "POST",
          headers: { "content-type": "application/json", "x-openrig-activity-token": "fixture" },
          body: JSON.stringify({ eventFamily: "session_identity", hookEvent: "SessionStart", sessionName: name, nodeId: node.id,
            runtime: "claude-code", generation: must(sessionRegistry.currentOccupantTenure(node.id)).generationUuid,
            source: timing.startsWith("clear") ? "clear" : "resume", resumeLaunch: launchMarker, resumeLaunchFirst: true, hookPid: 111, sessionId: rotated }) });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ tokenPersisted: true });
      };
      // The relay forwards the marker the launched process's command carried, as the real one does.
      let launchMarker: string | undefined;
      const launched = (cmd: string) => { launchMarker = /OPENRIG_RESUME_LAUNCH='?([^' ]+)/.exec(cmd)?.[1]; };
      let live = true;
      const tmux = stubOf<TmuxAdapter>({
        hasSession: vi.fn(() => Promise.resolve(live)),
        probeSession: vi.fn(() => Promise.resolve({ state: live ? "present" as const : "absent" as const })),
        killSession: vi.fn(() => { live = false; return Promise.resolve({ ok: true as const }); }),
        createSession: vi.fn(() => { live = true; return Promise.resolve({ ok: true as const }); }),
        listSessions: vi.fn(() => Promise.resolve(live ? [{ name, windows: 1, created: "", attached: false }] : [])),
        listWindows: vi.fn(() => Promise.resolve([])),
        listPanes: vi.fn(async () => {
          const current = row();
          if (timing === "resume-before-join" && current["id"] !== old.id && current["resume_token"] === token && current["startup_status"] === "ready") await hook();
          return ["%new"].map(id => ({ id, index: 0, cwd: "/", width: 80, height: 24, active: true }));
        }),
        getPanePid: vi.fn(() => Promise.resolve(mode === "unobserved-pane-process" ? 999 : 100)),
        getPaneCommand: vi.fn(() => Promise.resolve(mode === "bare-shell" ? "bash" : "sh")),
        capturePaneContent: vi.fn(() => Promise.resolve(autoScreen)),
        get sendMessage() { return senderAlias(this, "sendText"); },
        sendText: vi.fn((_session: string, cmd: string) => { launched(cmd); return Promise.resolve({ ok: true as const }); }),
        sendShellCommand: vi.fn(async (_session: string, cmd: string) => { launched(cmd); if (timing.endsWith("before-ready")) await hook(); return { ok: true as const }; }),
        get submitInput() { return submitAlias(this); },
        sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
      });
      const startedAt = "Thu Oct  1 05:53:16 2026";
      const paneRows = () => [
        { pid: 100, ppid: 1, pgid: 100, tpgid: mode === "bare-shell" ? 100 : 101, executableName: "bash", command: "-bash", startedAt },
        ...(mode === "bare-shell" ? [] : [{ pid: 101, ppid: 100, pgid: 101, tpgid: 101, executableName: "sh", command: "/bin/sh /tmp/fixture-launch.txt", startedAt }]),
        ...(mode === "bare-shell" ? [] : [{ pid: 102, ppid: 101, pgid: 101, tpgid: 101, executableName: mode === "native" ? "2.1.285" : "claude", command: `${mode === "native" ? "/fixture/.local/share/claude/versions/2.1.285" : "/opt/claude.exe"} --permission-mode auto --resume ${mode === "wrong-token" ? "different" : token} --name ${name}`, startedAt }]),
      ];
      const listProcesses = () => Promise.resolve().then(() => paneRows());
      // The relay of a SessionStart hook runs under the launched Claude (102) through a shell.
      const hookProcesses = () => Promise.resolve().then(() => [...paneRows(),
        { pid: 110, ppid: 102, pgid: 110, tpgid: 101, executableName: "sh", command: "/bin/sh -c node relay.cjs", startedAt },
        { pid: 111, ppid: 110, pgid: 110, tpgid: 101, executableName: "node", command: "node relay.cjs", startedAt }]);
      // Real teardown captures the running occupant, exits the old row and clears bindings.
      const down = await new RigTeardownOrchestrator({ platform: process.platform, sessionRecords: new SqliteSessionRecords(db), storage: new SqliteRigTeardownStorage(db), files: nodeRigTeardownFiles, rigRepo, rigRecords: new SqliteRigRecords(db, composedRigRepo), eventBus, snapshotCapture, tmuxAdapter: tmux }).teardown(rig.id);
      expect(down.errors).toEqual([]);
      expect(down.sessionsKilled).toBe(1);
      expect(snapshotRepo.getSnapshot(must(down.snapshotId))?.kind).toBe("auto-pre-down");
      expect(sessionRegistry.getBindingForNode(node.id)).toBeNull();
      const adapter = new ClaudeCodeAdapter({ tmux, listProcesses, sleep: async () => { await Promise.resolve(); },
        claudeManagedLaunch: stubOf<ClaudeManagedLaunch>({ prepare: () => Promise.resolve().then(() => stubOf<Awaited<ReturnType<ClaudeManagedLaunch["prepare"]>>>({ command: (args: readonly string[], env: Record<string, string> = {}) => [...Object.entries(env).map(([k, v]) => `${k}=${v}`), "claude", ...args].join(" "), assertCurrent: () => { return; }, configDir: "/fixture", executable: mode === "native" ? "/fixture/.local/share/claude/versions/2.1.285" : "/opt/claude.exe" })) }),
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
      if (timing.endsWith("after-ready")) await hook();
      await new SeatIdentityReconciler({ clock: c1SystemClock, seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, listProcesses }).reconcileAll();
      const identity = new SqliteSeatReader(db).identityForNode(node.id);
      const clear = new SeatAttentionReconciler({ clock: c1SystemClock, seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), rotationStore: new SqliteSeatRotationStore(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, agentActivityStore: activity, tmux, listProcesses,
        reconcileRestoreOutcome: (rigId, nodeId) => restore.reconcileNodeRuntimeTruth(rigId, nodeId),
        sendVerify: () => Promise.reject(new Error("unexpected input from clear-attention")) });
      const admin: Hono<{ Variables: Record<string, unknown> }> = new Hono();
      admin.use("*", async (c,next) => {
        c.set("seatAttentionReconciler", clear);
        c.set("terminalBearerToken", "fixture"); await next();
      });
      admin.route("/api/sessions", sessionAdminRoutes);
      const cleared = await admin.request(`/api/sessions/${encodeURIComponent(name)}/clear-attention`, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer fixture" }, body: "{}" });
      const clearBody = await cleared.json();
      const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, listProcesses, sleep: async () => { await Promise.resolve(); } });
      const sent = await transport.send(name, "isolated QA restore message");
      const resumed = timing.startsWith("resume");
      expect(must(up.result.nodes[0]).status).toBe(resumed ? "resumed" : "attention_required");
      expect(row()).toMatchObject({ resume_token: rotated, resume_provenance: "hook",
        resume_rotated_from: resumed ? token : null });
      expect(identity?.verdict).toBe(resumed ? "verified" : "mismatch");
      // A resumed seat has nothing to clear; a /clear seat cannot be proved and stays in attention.
      expect(cleared.status).toBe(resumed ? 409 : 422);
      expect(clearBody).toMatchObject({ code: resumed ? "not_in_attention" : "not_demonstrably_responsive" });
      expect(sent.ok).toBe(true);
      expect(((sent as { warning?: string }).warning ?? "").includes("current conversation is unverified")).toBe(!resumed);
    },
  );
});
