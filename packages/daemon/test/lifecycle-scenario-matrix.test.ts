import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { SqlitePsProjectionFacts } from "../src/adapters/sqlite-ps-projection-facts.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeRestoreOrchestrator } from "../src/adapters/sqlite-restore-composition.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
// Tier 1 in-process foundation proof for the lifecycle reboot/recovery
// scenario matrix. One suite per scenario. Mocks tmuxExec at the
// adapter boundary; in-memory SQLite via createDaemon/createFullTestDb.
//
// Slice packet:
//   <shared-docs>/missions/primitive-hardening/
//   slices/lifecycle-reboot-recovery-scenario-matrix/

import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { createDaemon } from "../src/startup.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { bindingsSessionsSchema } from "../src/db/migrations/002_bindings_sessions.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { nodeSpecFieldsSchema } from "../src/db/migrations/007_node_spec_fields.js";
import { checkpointsSchema } from "../src/db/migrations/005_checkpoints.js";
import { agentspecRebootSchema } from "../src/db/migrations/014_agentspec_reboot.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteSnapshotCapture as SnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { TmuxAdapter, type ExecFn } from "../src/adapters/tmux.js";
import type { ResumeResult } from "../src/adapters/claude-resume.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { PsProjectionService } from "../src/domain/ps-projection.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment, launchHostOf } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function seedDbWithStaleSessions(
  dbPath: string,
  rigs: { rigName: string; logicalId: string; sessionName: string }[],
): void {
  const db = createDb(dbPath);
  migrate(db, [
    coreSchema,
    bindingsSessionsSchema,
    eventsSchema,
    nodeSpecFieldsSchema,
    checkpointsSchema,
    agentspecRebootSchema,
  ]);
  const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
  const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
  for (const r of rigs) {
    const rig = rigRepo.createRig(r.rigName);
    const node = rigRepo.addNode(rig.id, mintLogicalId(r.logicalId));
    const session = sessionRegistry.registerSession(node.id, mintSessionName(r.sessionName));
    // Seed the old schema directly; createDaemon must apply newer migrations.
    db.prepare("UPDATE sessions SET status = 'running', last_seen_at = datetime('now') WHERE id = ?").run(session.id);
  }
  db.close();
}


function captureLog<T>(fn: () => Promise<T>): Promise<{ value: T; lines: string[] }> {
  const lines: string[] = [];
  const logSpy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  });
  return (async () => {
    try {
      const value = await fn();
      return { value, lines };
    } finally {
      logSpy.mockRestore();
    }
  })();
}

function mockTmuxForRestoreMembers(overrides?: Partial<{
  hasSession: boolean | (() => Promise<boolean>);
  paneCommand: string;
  paneContent: string;
}>) {
  const hasSessionVal = overrides?.hasSession ?? true;
  const hasSessionFn = typeof hasSessionVal === "function"
    ? hasSessionVal
    : () => Promise.resolve(hasSessionVal);
  return {
    createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
    sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
    sendShellCommand: vi.fn(() => Promise.resolve({ ok: true as const })),
    sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    getPaneCommand: vi.fn(() => Promise.resolve(overrides?.paneCommand ?? "claude")),
    capturePaneContent: vi.fn(() => Promise.resolve(overrides?.paneContent ?? "")),
    hasSession: vi.fn(hasSessionFn),
    probeSession: vi.fn(async () =>
      (await hasSessionFn()) ? { state: "present" as const } : { state: "absent" as const }
    ),
    listSessions: () => Promise.resolve([]),
    listWindows: () => Promise.resolve([]),
    listPanes: () => Promise.resolve([]),
  };
}

function mockTmuxForRestore(overrides?: Parameters<typeof mockTmuxForRestoreMembers>[0]): TmuxAdapter {
  return stubOf<TmuxAdapter>(mockTmuxForRestoreMembers(overrides));
}

function mockClaudeResumeReturning(result: ResumeResult): ClaudeResumeAdapter {
  return stubOf<ClaudeResumeAdapter>({
    canResume: vi.fn((type: string | null) => type === "claude_name" || type === "claude_id"),
    resume: vi.fn(() => Promise.resolve(result)),
  });
}

function mockCodexResumeReturning(result: ResumeResult): CodexResumeAdapter {
  return stubOf<CodexResumeAdapter>({
    canResume: vi.fn((type: string | null) => type === "codex_id" || type === "codex_last"),
    resume: vi.fn(() => Promise.resolve(result)),
  });
}

// ---------------------------------------------------------------------------
// Scenario suites
// ---------------------------------------------------------------------------

describe("Lifecycle reboot/recovery scenario matrix (Tier 1)", () => {
  describe("Scenario 1: Clean start (empty DB, no rigs)", () => {
    it("daemon comes up; reconciliation summary line reads rigs=0 checked=0 detached=0 errors=0", async () => {
      const tmuxExec: ExecFn = () => Promise.resolve("");

      const { value, lines } = await captureLog(async () =>
        createDaemon({ tmuxExec }),
      );

      const summary = lines.find((line) => line.startsWith("startup reconcile:"));
      expect(summary).toBeDefined();
      expect(summary).toMatch(/rigs=0\b/);
      expect(summary).toMatch(/checked=0\b/);
      expect(summary).toMatch(/detached=0\b/);
      expect(summary).toMatch(/errors=0\b/);

      // No spurious session.detached events on a clean start.
      const detachedEvents = value.db
        .prepare("SELECT type FROM events WHERE type = 'session.detached'")
        .all();
      expect(detachedEvents).toHaveLength(0);

      value.db.close();
    });
  });

  describe("Scenario 2: Warm resume (daemon restart, tmux still alive)", () => {
    it("live tmux session is NOT marked detached; summary shows detached=0", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-matrix-warm-"));
      const dbPath = path.join(tmpDir, "warm.sqlite");
      seedDbWithStaleSessions(dbPath, [
        { rigName: "r01", logicalId: "dev1-impl", sessionName: "r01-dev1-impl" },
      ]);

      // tmux is alive; has-session returns success (stdout empty, no throw).
      const tmuxExec: ExecFn = () => Promise.resolve("");

      const { value, lines } = await captureLog(async () =>
        createDaemon({ dbPath, tmuxExec }),
      );

      const sessions = value.db
        .prepare("SELECT status FROM sessions")
        .all() as { status: string }[];
      expect(sessions).toHaveLength(1);
      expect(must(sessions[0]).status).toBe("running");

      const detachedEvents = value.db
        .prepare("SELECT type FROM events WHERE type = 'session.detached'")
        .all();
      expect(detachedEvents).toHaveLength(0);

      const summary = lines.find((line) => line.startsWith("startup reconcile:"));
      expect(summary).toMatch(/detached=0\b/);
      expect(summary).toMatch(/errors=0\b/);

      value.db.close();
      fs.rmSync(tmpDir, { recursive: true });
    });
  });

  describe("Scenario 3: Host reboot / tmux socket absence (postmortem fixes #1, #2)", () => {
    // Each absence-class error must classify as missing session, NOT crash and
    // NOT silently leave the row marked running.
    it.each([
      ["error connecting to /private/tmp/tmux-501/default (No such file or directory)"],
      ["error connecting to /private/tmp/tmux-501/default (Connection refused)"],
      ["no server running on /private/tmp/tmux-501/default"],
      ["can't find session: r01-dev1-impl"],
      ["session not found"],
    ])("classifies %s as absence; session marked detached and event emitted", async (errMsg) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-matrix-reboot-"));
      const dbPath = path.join(tmpDir, "reboot.sqlite");
      seedDbWithStaleSessions(dbPath, [
        { rigName: "r01", logicalId: "dev1-impl", sessionName: "r01-dev1-impl" },
      ]);

      const tmuxExec: ExecFn = (cmd: string) => {
        if (cmd.includes("has-session")) return Promise.reject(new Error(errMsg));
        return Promise.resolve("");
      };

      const { db } = await createDaemon({ dbPath, tmuxExec });

      const sessions = db.prepare("SELECT status FROM sessions").all() as { status: string }[];
      expect(sessions).toHaveLength(1);
      expect(must(sessions[0]).status).toBe("detached");

      const detachedEvents = db
        .prepare("SELECT type FROM events WHERE type = 'session.detached'")
        .all();
      expect(detachedEvents).toHaveLength(1);

      db.close();
      fs.rmSync(tmpDir, { recursive: true });
    });

    // Negative case: permission-denied tmux probe must NOT be classified as
    // absence. Session stays running (fail-closed) and the unexpected probe
    // error is recorded in the summary's errors=N count plus a warning line.
    it("permission-denied tmux probe stays NOT-detached (fail-closed) and surfaces warning", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rigged-matrix-permerr-"));
      const dbPath = path.join(tmpDir, "permerr.sqlite");
      seedDbWithStaleSessions(dbPath, [
        { rigName: "r02", logicalId: "dev2-impl", sessionName: "r02-dev2-impl" },
      ]);

      const tmuxExec: ExecFn = (cmd: string) => {
        if (cmd.includes("has-session")) {
          return Promise.reject(new Error("error: permission denied (EACCES)"));
        }
        return Promise.resolve("");
      };

      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => { return; });
      const { value, lines } = await captureLog(async () =>
        createDaemon({ dbPath, tmuxExec }),
      );

      try {
        // Session must NOT be marked detached on ambiguous probe failure.
        const sessions = value.db
          .prepare("SELECT status FROM sessions")
          .all() as { status: string }[];
        expect(sessions).toHaveLength(1);
        expect(must(sessions[0]).status).toBe("running");

        // No detached event.
        const detached = value.db
          .prepare("SELECT type FROM events WHERE type = 'session.detached'")
          .all();
        expect(detached).toHaveLength(0);

        // Summary records the error count.
        const summary = lines.find((line) => line.startsWith("startup reconcile:"));
        expect(summary).toMatch(/errors=1\b/);
        expect(summary).toMatch(/detached=0\b/);

        // Per-session warning line emitted.
        const warnCalls = warnSpy.mock.calls.map((c) => String(c[0] ?? ""));
        const sessWarn = warnCalls.find((line) =>
          line.startsWith("startup reconcile warning:") && line.includes("session="),
        );
        expect(sessWarn).toBeDefined();
        expect(sessWarn).toContain("permission denied");

        value.db.close();
      } finally {
        warnSpy.mockRestore();
        fs.rmSync(tmpDir, { recursive: true });
      }
    });
  });

  describe("Scenario 4: Provider auth loss", () => {
    // Helper: build orchestrator + seed a snapshot with a Claude node that
    // requests resume via claude_name (legacy resume path).
    function setupClaudeAttentionRequiredScenario(opts: {
      claudeResult: ResumeResult;
    }) {
      const db = createFullTestDb();
      const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
      const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const snapshotRepo = new SqliteSnapshotRepository(db);
      const checkpointStore = new SqliteCheckpointStore(db);
      const snapshotCapture = new SnapshotCapture({
        db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore,
        continuityStates: new SqliteContinuityStates(db),
      });
      const tmux = mockTmuxForRestore({ hasSession: false }); // session does not exist yet
      const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
      const orchestrator = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
        db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture,
        checkpointStore, nodeLauncher, tmuxAdapter: tmux,
        claudeResume: mockClaudeResumeReturning(opts.claudeResult),
        codexResume: mockCodexResumeReturning({ ok: true }),
      })).orchestrator;

      // Seed rig + node + snapshot with a resumable session.
      const rig = rigRepo.createRig("r88");
      const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code", cwd: "/tmp" });
      const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
      // Patch the persisted snapshot to embed a resume_token so the orchestrator
      // exercises the legacy resume path with non-pod-aware nodes.
      const fullSnap = must(snapshotRepo.getSnapshot(snap.id));
      const data = JSON.parse(JSON.stringify(fullSnap.data)) as Record<string, unknown>;
      data["sessions"] = [{
        id: "sess-1",
        nodeId: node.id,
        sessionName: "r88-worker",
        status: "running",
        resumeType: "claude_name",
        resumeToken: "tok-abc",
        restorePolicy: "resume_if_possible",
      }];
      data["activeSessionIdByNode"] = { [node.id]: "sess-1" };
      data["activeOccupantsByNode"] = { [node.id]: { kind: "resolved", sessionId: "sess-1" } };
      db.prepare("UPDATE snapshots SET data = ? WHERE id = ?")
        .run(JSON.stringify(data), snap.id);

      return { db, rigRepo, sessionRegistry, eventBus, snapshotRepo, orchestrator, rig, node, snapshotId: snap.id };
    }

    it("Claude resume returning attention_required → node status=attention_required with prompt evidence", async () => {
      const ctx = setupClaudeAttentionRequiredScenario({
        claudeResult: {
          ok: false,
          code: "attention_required",
          message: "Claude is at a resume-selection prompt; an operator must choose the conversation to continue.",
          evidence: "Choose a conversation to resume:\n  1. project-foo\n  2. project-bar",
        },
      });

      const outcome = await ctx.orchestrator.restore(ctx.snapshotId);
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) throw new Error(`restore failed: ${outcome.code}`);

      // Per-node status carries attention_required (NOT failed).
      const workerNode = outcome.result.nodes.find((n) => n.nodeId === ctx.node.id);
      expect(workerNode?.status).toBe("attention_required");
      // Evidence is preserved on the node result.
      expect(workerNode?.attentionEvidence).toBeDefined();
      expect(workerNode?.attentionEvidence).toContain("Choose a conversation");

      // Rig-level rollup: any attention_required (with at least one
      // not-failed) yields partially_restored, NOT failed.
      expect(outcome.result.rigResult).toBe("partially_restored");

      ctx.db.close();
    });

    // workspaces-o9o.3: the resume's pane evidence is copied into attentionEvidence and the whole RestoreResult is persisted in
    // the restore.completed event. At d0303ca8 a secret-shaped token in that pane reached the events table verbatim.
    it("Claude resume attention evidence is redacted on the node result and in the persisted restore.completed event (workspaces-o9o.3)", async () => {
      const token = "sk-ant-api03-" + "0123456789abcdefXYZ";
      const slackToken = "xoxb-" + "1234567890-1234567890123-AbCdEfGhIjKlMnOpQrStUvWx";
      const ctx = setupClaudeAttentionRequiredScenario({
        claudeResult: {
          ok: false,
          code: "attention_required",
          message: "Claude is at a resume-selection prompt; an operator must choose the conversation to continue.",
          evidence: `ANTHROPIC_API_KEY=${token}\nslack ${slackToken}\nChoose a conversation to resume:\n  1. project-foo`,
        },
      });

      const outcome = await ctx.orchestrator.restore(ctx.snapshotId);
      if (!outcome.ok) throw new Error(`restore failed: ${outcome.code}`);
      const workerNode = outcome.result.nodes.find((n) => n.nodeId === ctx.node.id);
      expect(workerNode?.attentionEvidence).toBe("ANTHROPIC_API_KEY=[REDACTED]\nslack [REDACTED]\nChoose a conversation to resume:\n  1. project-foo");
      const payloads = (ctx.db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").all() as { payload: string }[]).map((r) => r.payload);
      expect(payloads).toHaveLength(1);
      expect(payloads[0]).toContain("[REDACTED]");
      expect(payloads[0]).not.toContain(token);
      expect(payloads[0]).not.toContain("xox" + "b-");

      ctx.db.close();
    });

    // workspaces-o9o.3 review (verify-sec, attempt 2): a token tmux soft-wrapped across two pane rows is two fragments in an
    // unjoined capture. Each fragment is too short for the redactor, so the stored attention evidence keeps them, and
    // removing the newline gives the token back. The real resume adapters, driven through a real TmuxAdapter whose exec
    // answers like tmux (rows without -J, logical lines with -J), into the persisted restore.completed event.
    describe("resume attention evidence is never stored with a soft-wrapped secret in pieces (workspaces-o9o.3)", () => {
      const TOKEN = "xox" + "b-1234567890-abcdefghijklmnop";
      const paneOf = (screen: string[]) => ({
        wrapped: [`pasted ${TOKEN.slice(0, 9)}`, TOKEN.slice(9), ...screen].join("\n"),
        joined: [`pasted ${TOKEN}`, ...screen].join("\n"),
      });

      function restoreThroughRealResume(runtime: "claude-code" | "codex", paneCommand: string, screen: string[]) {
        const db = createFullTestDb();
        const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
        const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
        const eventBus = new EventBus(new SqliteRigEventLog(db));
        const snapshotRepo = new SqliteSnapshotRepository(db);
        const checkpointStore = new SqliteCheckpointStore(db);
        const snapshotCapture = new SnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });
        const tmux = mockTmuxForRestore({ hasSession: false });
        const resumeTmux = mockTmuxForRestore({ paneCommand });
        const pane = paneOf(screen);
        const capture = new TmuxAdapter((cmd: string) => Promise.resolve((cmd.includes(" -J ") ? pane.joined : pane.wrapped)));
        resumeTmux.capturePaneContent = capture.capturePaneContent.bind(capture);
        const fast = { pollMs: 1, maxWaitMs: 1, settleMs: 0, sleep: async () => { await Promise.resolve(); } };
        const orchestrator = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
          db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture,
          checkpointStore, nodeLauncher: composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db }), tmuxAdapter: tmux,
          claudeResume: runtime === "claude-code" ? new ClaudeResumeAdapter(resumeTmux, fast) : mockClaudeResumeReturning({ ok: true }),
          codexResume: runtime === "codex" ? new CodexResumeAdapter(resumeTmux, fast) : mockCodexResumeReturning({ ok: true }),
        })).orchestrator;
        const rig = rigRepo.createRig("r86");
        const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime, cwd: "/tmp" });
        const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
        const data = JSON.parse(JSON.stringify(must(snapshotRepo.getSnapshot(snap.id)).data)) as Record<string, unknown>;
        data["sessions"] = [{ id: "sess-1", nodeId: node.id, sessionName: "r86-worker", status: "running",
          resumeType: runtime === "codex" ? "codex_id" : "claude_id", resumeToken: "tok-abc", restorePolicy: "resume_if_possible" }];
        data["activeSessionIdByNode"] = { [node.id]: "sess-1" };
        data["activeOccupantsByNode"] = { [node.id]: { kind: "resolved", sessionId: "sess-1" } };
        db.prepare("UPDATE snapshots SET data = ? WHERE id = ?").run(JSON.stringify(data), snap.id);
        return { db, orchestrator, node, snapshotId: snap.id };
      }

      it.each([
        ["claude-code", "claude", ["How would you like to resume?", "❯ Resume from summary", "  Resume full session as-is"], "How would you like to resume?"],
        ["codex", "zsh", ["$ codex resume tok-abc", "Error: Your access token could not be refreshed because you have since", "logged out or signed in to another account. Please sign in again."], "Please sign in again"],
      ] as const)("%s: the stored evidence is redacted and the token cannot be put back together", async (runtime, paneCommand, screen, shown) => {
        const ctx = restoreThroughRealResume(runtime, paneCommand, [...screen]);
        const outcome = await ctx.orchestrator.restore(ctx.snapshotId);
        if (!outcome.ok) throw new Error(`restore failed: ${outcome.code}`);
        const node = outcome.result.nodes.find((n) => n.nodeId === ctx.node.id);
        expect(node?.status).toBe("attention_required");
        expect(node?.attentionEvidence).toContain(shown);
        expect(node?.attentionEvidence?.replace(/\n/g, "")).not.toContain(TOKEN);
        const payloads = (ctx.db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").all() as { payload: string }[]).map((r) => r.payload);
        expect(payloads).toHaveLength(1);
        expect(payloads[0]).toContain("[REDACTED]");
        expect(must(payloads[0]).replace(/\\n/g, "")).not.toContain(TOKEN);
        ctx.db.close();
      });
    });

    // Codex side — closes the false-positive `resumed` shape that fire-and-
    // forget left open. Driver patch (this slice) added Codex verifyResume
    // mirroring Claude using existing native-resume-probe Codex outcomes.
    describe("Codex verifyResume (driver patch in this slice)", () => {
      // Use the real CodexResumeAdapter against a controlled tmux mock so we
      // verify the patch wires probe + tmux honestly. No new probe patterns.
      const fastOptions = { pollMs: 1, maxWaitMs: 5, sleep: async () => { await Promise.resolve(); } };

      it("probe sees an interactive Codex prompt → {ok: true}", async () => {
        const tmux = mockTmuxForRestore({ paneCommand: "codex", paneContent: "OpenAI Codex (v0.0.0)\n› Ask Codex to do anything" });
        const adapter = new CodexResumeAdapter(tmux, fastOptions);

        const r = await adapter.resume(mintSessionName("r99-worker"), "codex_id", "tok-abc", "/tmp");

        expect(Reflect.get(tmux, "sendShellCommand")).toHaveBeenCalledWith("r99-worker", "codex -s workspace-write '-c' 'check_for_update_on_startup=false' '-c' 'allow_login_shell=false' resume 'tok-abc'", undefined, { asTerminalProgram: true });
        expect(Reflect.get(tmux, "sendText")).not.toHaveBeenCalled();
        expect(r).toEqual({
          ok: true,
          appliedLaunch: {
            runtime: "codex",
            axis: "sandbox",
            state: "observed",
            value: "workspace-write",
            reason: "emitted_launch_arguments",
          },
        });
      });

      it("a Codex process with no interactive prompt is not a successful resume", async () => {
        const tmux = mockTmuxForRestore({ paneCommand: "codex", paneContent: "" });
        const adapter = new CodexResumeAdapter(tmux, fastOptions);
        const result = await adapter.resume(mintSessionName("r99-worker"), "codex_id", "tok-abc", "/tmp");
        expect(result).toMatchObject({ ok: false, code: "resume_failed" });
      });

      it("probe sees `No saved session found` → {ok:false, code:'retry_fresh'} (NOT silent ok:true)", async () => {
        const tmux = mockTmuxForRestore({
          paneCommand: "codex",
          paneContent: "Error: No saved session found for that token.",
        });
        const adapter = new CodexResumeAdapter(tmux, fastOptions);

        const r = await adapter.resume(mintSessionName("r99-worker"), "codex_id", "tok-abc", "/tmp");

        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.code).toBe("retry_fresh");
      });

      it("pane returns to shell → {ok:false, code:'retry_fresh'} (NOT silent ok:true)", async () => {
        const tmux = mockTmuxForRestore({ paneCommand: "zsh", paneContent: "" });
        const adapter = new CodexResumeAdapter(tmux, fastOptions);

        const r = await adapter.resume(mintSessionName("r99-worker"), "codex_id", "tok-abc", "/tmp");

        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.code).toBe("retry_fresh");
      });

      // Codex auth-refusal → attention_required end-to-end. Closes the
      // deferral previously documented in this file. Implemented by the
      // codex-auth-refusal-attention-required slice via:
      //   (a) `looksLikeCodexAuthRefusal` in native-resume-probe.ts;
      //   (b) `attention_required` pass-through in codex-resume.ts;
      //   (c) Codex-branch translation in restore-orchestrator.ts:944-960.
      // The runtime-agnostic per-node mapping at restore-orchestrator.ts:725-735
      // emits `status: "attention_required"` with `attentionEvidence` for
      // both runtimes — no further wiring needed.
      it("Codex auth-refusal → node status=attention_required with auth-refusal pane evidence", async () => {
        const db = createFullTestDb();
        const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
        const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
        const eventBus = new EventBus(new SqliteRigEventLog(db));
        const snapshotRepo = new SqliteSnapshotRepository(db);
        const checkpointStore = new SqliteCheckpointStore(db);
        const snapshotCapture = new SnapshotCapture({
          db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore,
          continuityStates: new SqliteContinuityStates(db),
        });
        const tmux = mockTmuxForRestore({ hasSession: false });
        const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });

        // Codex adapter stub returns the same shape the real adapter would
        // emit for auth-refusal: { ok: false, code: "attention_required",
        // message, evidence } where evidence is the last 12 lines of pane
        // content. Exercises restore-orchestrator's Codex branch translation
        // patched in this slice.
        const refusalEvidence = [
          "$ codex resume tok-codex",
          "Error: Your access token could not be refreshed because you have since",
          "logged out or signed in to another account. Please sign in again.",
        ].join("\n");
        const codexAttentionResult: ResumeResult = {
          ok: false,
          code: "attention_required",
          message: "Codex could not refresh the stored access token. Ask the operator to run `codex login` in the Codex home that supplies this seat on this host, then relaunch the seat. A saved auth snapshot or copied auth.json may contain a stale refresh token; do not recover by copying or switching one.",
          evidence: refusalEvidence,
        };
        const orchestrator = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
          db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture,
          checkpointStore, nodeLauncher, tmuxAdapter: tmux,
          claudeResume: mockClaudeResumeReturning({ ok: true }),
          codexResume: mockCodexResumeReturning(codexAttentionResult),
        })).orchestrator;

        const rig = rigRepo.createRig("r97");
        const node = rigRepo.addNode(rig.id, mintLogicalId("codex-worker"), { role: "worker", runtime: "codex", cwd: "/tmp" });
        const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
        const fullSnap = must(snapshotRepo.getSnapshot(snap.id));
        const data = JSON.parse(JSON.stringify(fullSnap.data)) as Record<string, unknown>;
        data["sessions"] = [{
          id: "sess-codex-1",
          nodeId: node.id,
          sessionName: "r97-codex-worker",
          status: "running",
          resumeType: "codex_id",
          resumeToken: "tok-codex",
          restorePolicy: "resume_if_possible",
        }];
        data["activeSessionIdByNode"] = { [node.id]: "sess-codex-1" };
        data["activeOccupantsByNode"] = { [node.id]: { kind: "resolved", sessionId: "sess-codex-1" } };
        db.prepare("UPDATE snapshots SET data = ? WHERE id = ?")
          .run(JSON.stringify(data), snap.id);

        const outcome = await orchestrator.restore(snap.id);
        expect(outcome.ok).toBe(true);
        if (!outcome.ok) throw new Error(`restore failed: ${outcome.code}`);

        // Per-node status: attention_required (NOT failed, NOT resumed).
        const codexNode = outcome.result.nodes.find((n) => n.nodeId === node.id);
        expect(codexNode?.status).toBe("attention_required");
        // Evidence preserved on the node result via the runtime-agnostic
        // mapping at restore-orchestrator.ts:725-735.
        expect(codexNode?.attentionEvidence).toBeDefined();
        expect(codexNode?.attentionEvidence).toContain("access token could not be refreshed");
        expect(codexNode?.attentionEvidence).toContain("Please sign in again");

        // Rig-level rollup: single attention_required node → partially_restored
        // (NOT failed). Aggregation at restore-orchestrator.ts:65 already
        // includes attention_required in the mixed-status set; this test
        // confirms Codex participates honestly.
        expect(outcome.result.rigResult).toBe("partially_restored");

        db.close();
      });

      // Pod-aware Codex auth-refusal end-to-end. The production resume path
      // for pod-aware Codex nodes flows through `launchHarness` →
      // `verifyResumeLaunch` → probe → `recovery: "attention_required"` →
      // startup-orchestrator returns `startupStatus: "attention_required"` →
      // restore-orchestrator's hoisted pod-aware mapping surfaces
      // `status: "attention_required"` with `attentionEvidence`.
      // Closes the gap guard caught in revision 1 (commit 63ee206 only
      // covered the legacy CodexResumeAdapter path).
      it("pod-aware Codex auth-refusal → node status=attention_required (production path)", async () => {
        const db = createFullTestDb();
        const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
        const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
        const eventBus = new EventBus(new SqliteRigEventLog(db));
        const snapshotRepo = new SqliteSnapshotRepository(db);
        const checkpointStore = new SqliteCheckpointStore(db);
        const snapshotCapture = new SnapshotCapture({
          db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore,
          continuityStates: new SqliteContinuityStates(db),
        });
        const tmux = mockTmuxForRestore();
        const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });

        const rig = rigRepo.createRig("r96");
        // Pod-aware setup mirrors restore-orchestrator.test.ts:1296-1362
        // pattern (pods row + node.podId + node_startup_context + snapshot).
        db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)")
          .run("pod-codex-attention", rig.id, "Codex");
        const node = rigRepo.addNode(rig.id, mintLogicalId("dev.qa"), {
          role: "worker", runtime: "codex", podId: "pod-codex-attention",
        });
        const session = sessionRegistry.registerSession(node.id, mintSessionName("dev-qa@r96"));
        forceSessionStatus(sessionRegistry, session.id, "running");
        updateResumeToken(sessionRegistry, session.id, "codex_id", "stale-codex-token");
        db.prepare(
          "INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)"
        ).run(node.id, "[]", "[]", "[]", "codex");
        const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
        // Reset to "exited" so restore actually attempts launch.
        forceSessionStatus(sessionRegistry, session.id, "exited");
        db.prepare("DELETE FROM bindings WHERE node_id = ?").run(node.id);

        // The Codex runtime adapter's launchHarness returns the new shape
        // landed in this revision: ok:false with recovery: "attention_required"
        // and last-12-line pane evidence.
        const refusalEvidence = [
          "$ codex resume stale-codex-token",
          "Error: Your access token could not be refreshed because you have since",
          "logged out or signed in to another account. Please sign in again.",
        ].join("\n");
        const codexLaunchAttentionResult = {
          ok: false as const,
          error: "Codex could not refresh the stored access token. Ask the operator to run `codex login` in the Codex home that supplies this seat on this host, then relaunch the seat. A saved auth snapshot or copied auth.json may contain a stale refresh token; do not recover by copying or switching one.",
          recovery: "attention_required" as const,
          evidence: refusalEvidence,
        };
        const launchHarness = vi.fn().mockResolvedValue(codexLaunchAttentionResult);
        const mockCodexAdapter = {
          runtime: "codex",
          listInstalled: vi.fn(() => Promise.resolve([])),
          project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
          deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
          checkReady: vi.fn(() => Promise.resolve({ ready: true })),
          launchHarness,
        };

        const orchestrator = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
          db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture,
          checkpointStore, nodeLauncher, tmuxAdapter: tmux,
          claudeResume: mockClaudeResumeReturning({ ok: true }),
          codexResume: mockCodexResumeReturning({ ok: true }),
        })).orchestrator;

        const outcome = await orchestrator.restore(snap.id, {
          adapters: { codex: mockCodexAdapter },
        });

        expect(outcome.ok).toBe(true);
        if (!outcome.ok) throw new Error(`restore failed: ${outcome.code}`);

        const codexNode = outcome.result.nodes.find((n) => n.nodeId === node.id);
        expect(codexNode?.status).toBe("attention_required");
        expect(codexNode?.attentionEvidence).toBeDefined();
        expect(codexNode?.attentionEvidence).toContain("access token could not be refreshed");
        expect(codexNode?.attentionEvidence).toContain("Please sign in again");

        // Rig-level rollup: single attention_required node → partially_restored.
        expect(outcome.result.rigResult).toBe("partially_restored");

        // launchHarness called ONCE — fresh-fallback was NOT triggered for
        // attention_required (auth-refusal is operator-recoverable, not a
        // stale-token signal). The startup orchestrator's new branch
        // distinguishes recovery: "attention_required" from "retry_fresh".
        expect(launchHarness).toHaveBeenCalledTimes(1);

        db.close();
      });
    });
  });

  describe("Scenario 5: Partial boot", () => {
    function buildOrchestratorWithMixedNodes() {
      const db = createFullTestDb();
      const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
      const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const snapshotRepo = new SqliteSnapshotRepository(db);
      const checkpointStore = new SqliteCheckpointStore(db);
      const snapshotCapture = new SnapshotCapture({
        db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore,
        continuityStates: new SqliteContinuityStates(db),
      });

      // Mocked Claude returns attention_required for one node, success for
      // another. Codex returns failed for the third. We seed three nodes
      // sharing one snapshot.
      const tmux = stubOf<TmuxAdapter>({
        ...mockTmuxForRestoreMembers({ hasSession: false }),
        listPanes: vi.fn(() => Promise.resolve([{ id: "%1", index: 0, cwd: "/", width: 80, height: 24, active: true }])),
        getPanePid: vi.fn(() => Promise.resolve(1234)),
      });
      const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
      // Dispatch by sessionName so test doesn't depend on iteration order.
      const claudeStub = stubOf<ClaudeResumeAdapter>({
        canResume: vi.fn((type: string | null) => type === "claude_name" || type === "claude_id"),
        resume: vi.fn((sessionName: string) => {
          if (sessionName.includes("claude-ok")) return Promise.resolve({ ok: true as const });
          return Promise.resolve({
            ok: false as const,
            code: "attention_required",
            message: "Claude resume-selection prompt",
            evidence: "Choose a conversation:\n  1. foo",
          });
        }),
      });
      const codexStub = stubOf<CodexResumeAdapter>({
        canResume: vi.fn((type: string | null) => type === "codex_id" || type === "codex_last"),
        resume: vi.fn(() => Promise.resolve({
          ok: false as const,
          code: "resume_failed",
          message: "Codex resume failed: timed out",
        })),
      });

      const orchestrator = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
        db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture,
        checkpointStore, nodeLauncher, tmuxAdapter: tmux,
        claudeResume: claudeStub, codexResume: codexStub,
        listProcesses: () => Promise.resolve([
          { pid: 1234, ppid: 1, command: "zsh" },
          { pid: 5678, ppid: 1234, command: "claude --resume t1" },
        ]),
      })).orchestrator;

      const rig = rigRepo.createRig("r77");
      const claudeOk = rigRepo.addNode(rig.id, mintLogicalId("claude-ok"), { role: "worker", runtime: "claude-code", cwd: "/tmp" });
      const claudeAtt = rigRepo.addNode(rig.id, mintLogicalId("claude-att"), { role: "worker", runtime: "claude-code", cwd: "/tmp" });
      const codexFail = rigRepo.addNode(rig.id, mintLogicalId("codex-fail"), { role: "worker", runtime: "codex", cwd: "/tmp" });
      const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
      const fullSnap = must(snapshotRepo.getSnapshot(snap.id));
      const data = JSON.parse(JSON.stringify(fullSnap.data)) as Record<string, unknown>;
      data["sessions"] = [
        { id: "s-ok", nodeId: claudeOk.id, sessionName: "r77-claude-ok",
          status: "running", resumeType: "claude_name", resumeToken: "t1",
          restorePolicy: "resume_if_possible" },
        { id: "s-att", nodeId: claudeAtt.id, sessionName: "r77-claude-att",
          status: "running", resumeType: "claude_name", resumeToken: "t2",
          restorePolicy: "resume_if_possible" },
        { id: "s-fail", nodeId: codexFail.id, sessionName: "r77-codex-fail",
          status: "running", resumeType: "codex_id", resumeToken: "t3",
          restorePolicy: "resume_if_possible" },
      ];
      data["activeSessionIdByNode"] = {
        [claudeOk.id]: "s-ok",
        [claudeAtt.id]: "s-att",
        [codexFail.id]: "s-fail",
      };
      data["activeOccupantsByNode"] = {
        [claudeOk.id]: { kind: "resolved", sessionId: "s-ok" },
        [claudeAtt.id]: { kind: "resolved", sessionId: "s-att" },
        [codexFail.id]: { kind: "resolved", sessionId: "s-fail" },
      };
      db.prepare("UPDATE snapshots SET data = ? WHERE id = ?")
        .run(JSON.stringify(data), snap.id);

      return { db, orchestrator, rig, snapshotId: snap.id, nodeIds: { claudeOk: claudeOk.id, claudeAtt: claudeAtt.id, codexFail: codexFail.id } };
    }

    it("mixed resumed + attention_required + failed → rigResult=partially_restored", async () => {
      const ctx = buildOrchestratorWithMixedNodes();

      const outcome = await ctx.orchestrator.restore(ctx.snapshotId);
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) throw new Error(`restore failed: ${outcome.code}`);

      expect(outcome.result.rigResult).toBe("partially_restored");

      // Per-node statuses preserved in the restore.completed payload.
      const map = Object.fromEntries(outcome.result.nodes.map((n) => [n.nodeId, n.status]));
      expect(map[ctx.nodeIds.claudeOk]).toBe("resumed");
      expect(map[ctx.nodeIds.claudeAtt]).toBe("attention_required");
      // OPR.0.3.4.2: a CONCLUDED resume failure rolls back to zero sessions
      // and reports awaiting-decision (the stop-and-ask), not failed.
      expect(map[ctx.nodeIds.codexFail]).toBe("awaiting-decision");

      // restore.completed event payload preserves per-node discrimination.
      const completedRow = ctx.db
        .prepare("SELECT payload FROM events WHERE type = 'restore.completed' ORDER BY seq DESC LIMIT 1")
        .get() as { payload: string };
      const parsed = JSON.parse(completedRow.payload) as { result: { rigResult: string; nodes: { nodeId: string; status: string }[] } };
      expect(parsed.result.rigResult).toBe("partially_restored");
      expect(parsed.result.nodes.find((n) => n.nodeId === ctx.nodeIds.claudeAtt)?.status).toBe("attention_required");

      ctx.db.close();
    });

    it("all resume-failures stop-and-ask → rigResult=partially_restored (awaiting-decision is not failed)", async () => {
      const db = createFullTestDb();
      const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
      const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const snapshotRepo = new SqliteSnapshotRepository(db);
      const checkpointStore = new SqliteCheckpointStore(db);
      const snapshotCapture = new SnapshotCapture({
        db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore,
        continuityStates: new SqliteContinuityStates(db),
      });
      const tmux = mockTmuxForRestore({ hasSession: false });
      const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
      const orchestrator = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
        db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture,
        checkpointStore, nodeLauncher, tmuxAdapter: tmux,
        claudeResume: mockClaudeResumeReturning({ ok: false, code: "resume_failed", message: "boom" }),
        codexResume: mockCodexResumeReturning({ ok: true }),
      })).orchestrator;

      const rig = rigRepo.createRig("r66");
      const a = rigRepo.addNode(rig.id, mintLogicalId("a"), { role: "worker", runtime: "claude-code", cwd: "/tmp" });
      const b = rigRepo.addNode(rig.id, mintLogicalId("b"), { role: "worker", runtime: "claude-code", cwd: "/tmp" });
      const snap = snapshotCapture.captureSnapshot(rig.id, "manual");
      const fullSnap = must(snapshotRepo.getSnapshot(snap.id));
      const data = JSON.parse(JSON.stringify(fullSnap.data)) as Record<string, unknown>;
      data["sessions"] = [
        { id: "s-a", nodeId: a.id, sessionName: "r66-a", status: "running",
          resumeType: "claude_name", resumeToken: "ta", restorePolicy: "resume_if_possible" },
        { id: "s-b", nodeId: b.id, sessionName: "r66-b", status: "running",
          resumeType: "claude_name", resumeToken: "tb", restorePolicy: "resume_if_possible" },
      ];
      data["activeSessionIdByNode"] = { [a.id]: "s-a", [b.id]: "s-b" };
      data["activeOccupantsByNode"] = {
        [a.id]: { kind: "resolved", sessionId: "s-a" },
        [b.id]: { kind: "resolved", sessionId: "s-b" },
      };
      db.prepare("UPDATE snapshots SET data = ? WHERE id = ?")
        .run(JSON.stringify(data), snap.id);

      const outcome = await orchestrator.restore(snap.id);
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) throw new Error(`restore failed: ${outcome.code}`);
      // OPR.0.3.4.2: concluded resume failures are awaiting-decision (zero
      // session, operator must choose) - not failed - so the rig rolls up
      // partially_restored. Genuine all-harness-failure rollup stays covered
      // by the launch-failure tests.
      expect(outcome.result.rigResult).toBe("partially_restored");

      db.close();
    });
  });

  describe("Scenario 6: Operator recovery (reconcileNodeRuntimeTruth)", () => {
    function setupForReconcile(opts: {
      runtime: "claude-code" | "codex";
      restoreOutcome: "failed" | "attention_required";
      withResumeToken?: boolean;
      withNativeChild?: boolean;
      paneCommand?: string;
      paneContent?: string;
      hasSession?: boolean;
    }) {
      const db = createFullTestDb();
      const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
      const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const snapshotRepo = new SqliteSnapshotRepository(db);
      const checkpointStore = new SqliteCheckpointStore(db);
      const snapshotCapture = new SnapshotCapture({
        db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore,
        continuityStates: new SqliteContinuityStates(db),
      });
      const tmux = mockTmuxForRestore({
        hasSession: opts.hasSession ?? true,
        paneCommand: opts.paneCommand ?? (opts.runtime === "codex" ? "codex" : "claude"),
        paneContent: opts.paneContent ?? "",
      });
      tmux.listPanes = vi.fn(() => Promise.resolve([{ id: "%1", index: 0, cwd: "/", width: 80, height: 24, active: true }]));
      tmux.getPanePid = vi.fn(() => Promise.resolve(1234));
      const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
      const orchestrator = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
        db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture,
        checkpointStore, nodeLauncher, tmuxAdapter: tmux,
        claudeResume: mockClaudeResumeReturning({ ok: true }),
        codexResume: mockCodexResumeReturning({ ok: true }),
        // Full ps columns: Codex identity requires the pane's foreground process group, start
        // time and executable name (native-process-lineage selectCodexProcess); pid/ppid/command
        // alone is deliberately insufficient positive proof.
        listProcesses: () => Promise.resolve([
          { pid: 1234, ppid: 1, pgid: 1234, tpgid: opts.withNativeChild === false ? 1234 : 5678, executableName: "zsh", startedAt: "Sat Jan  1 12:00:00 2000", command: "zsh" },
          ...(opts.withNativeChild === false ? [] : [{
            pid: 5678,
            ppid: 1234,
            pgid: 5678,
            tpgid: 5678,
            executableName: opts.runtime === "codex" ? "codex" : "claude",
            startedAt: "Sat Jan  1 12:00:00 2000",
            command: opts.runtime === "codex" ? "codex resume tok-abc" : "claude --resume tok-abc",
          }]),
        ]),
      })).orchestrator;

      const rig = rigRepo.createRig(`r${String(Math.floor(Math.random() * 90) + 10)}`);
      const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: opts.runtime });
      seedSeatBinding(sessionRegistry, node.id, { tmuxSession: `${rig.name}-worker` });
      const sess = sessionRegistry.registerSession(node.id, mintSessionName(`${rig.name}-worker`));
      if (opts.withResumeToken ?? true) {
        db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ? WHERE id = ?").run(
          opts.runtime === "codex" ? "codex_id" : "claude_id",
          "tok-abc",
          sess.id,
        );
      }
      eventBus.emit({ type: "restore.started", rigId: rig.id, snapshotId: "snap-recon" });
      eventBus.emit({
        type: "restore.completed",
        rigId: rig.id,
        snapshotId: "snap-recon",
        result: {
          snapshotId: "snap-recon",
          preRestoreSnapshotId: null,
          rigResult: "partially_restored",
          nodes: [{ nodeId: node.id, logicalId: mintLogicalId("worker"), status: opts.restoreOutcome }],
          warnings: [],
        },
      });

      return { db, orchestrator, rig, nodeId: node.id };
    }

    it("upgrades failed → operator_recovered when ALL four preconditions hold; emits restore.outcome_reconciled", async () => {
      const ctx = setupForReconcile({
        runtime: "claude-code",
        restoreOutcome: "failed",
        paneContent: "Claude Code v2.1.89\n ❯ accept edits on",
      });
      const result = await ctx.orchestrator.reconcileNodeRuntimeTruth(ctx.rig.id, ctx.nodeId);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.from).toBe("failed");
        expect(result.to).toBe("operator_recovered");
        expect(result.evidence).toEqual({
          tmux: true, fgProcess: "claude", resumeTokenUsed: true, paneState: "usable",
        });
      }

      const reconciled = ctx.db
        .prepare("SELECT type FROM events WHERE rig_id = ? AND type = 'restore.outcome_reconciled'")
        .all(ctx.rig.id);
      expect(reconciled).toHaveLength(1);

      // Original failure event NOT mutated/deleted (load-bearing invariant).
      const completed = ctx.db
        .prepare("SELECT payload FROM events WHERE rig_id = ? AND type = 'restore.completed'")
        .all(ctx.rig.id) as { payload: string }[];
      expect(completed).toHaveLength(1);
      const parsed = JSON.parse(must(completed[0]).payload) as { result: { nodes: { status: string }[] } };
      expect(must(parsed.result.nodes[0]).status).toBe("failed");

      ctx.db.close();
    });

    // Codex foreground recognition is load-bearing per planner research gap
    // (`paneCommand.startsWith("codex")` at restore-orchestrator.ts:1038).
    it("recognizes Codex foreground process: paneCommand='codex' → operator_recovered with fgProcess='codex'", async () => {
      const ctx = setupForReconcile({
        runtime: "codex",
        restoreOutcome: "failed",
        paneCommand: "codex",
        paneContent: "OpenAI Codex (v0.42.0)\n  ›  ready\n  gpt-5 · context",
      });
      const result = await ctx.orchestrator.reconcileNodeRuntimeTruth(ctx.rig.id, ctx.nodeId);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.evidence.fgProcess).toBe("codex");
      }

      ctx.db.close();
    });

    it("NEVER produces 'ready' as terminal outcome; only operator_recovered", async () => {
      const ctx = setupForReconcile({
        runtime: "claude-code",
        restoreOutcome: "failed",
        paneContent: "Claude Code v2.1.89\n ❯ accept edits on",
      });
      const result = await ctx.orchestrator.reconcileNodeRuntimeTruth(ctx.rig.id, ctx.nodeId);
      if (result.ok) {
        expect(result.to).toBe("operator_recovered");
        expect((result.to as string)).not.toBe("ready");
      }
      const rows = ctx.db
        .prepare("SELECT payload FROM events WHERE type = 'restore.outcome_reconciled'")
        .all() as { payload: string }[];
      for (const row of rows) {
        const parsed = JSON.parse(row.payload) as { to: string };
        expect(parsed.to).toBe("operator_recovered");
      }
      ctx.db.close();
    });

    // Per-precondition refusal codes (load-bearing for honest UX).
    it("refuses upgrade with code=tmux_session_missing when tmux probe says false", async () => {
      const ctx = setupForReconcile({
        runtime: "claude-code", restoreOutcome: "failed", hasSession: false,
      });
      const result = await ctx.orchestrator.reconcileNodeRuntimeTruth(ctx.rig.id, ctx.nodeId);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("tmux_session_missing");
      ctx.db.close();
    });

    it("refuses upgrade with code=process_lineage_mismatch when pane is in shell", async () => {
      const ctx = setupForReconcile({
        runtime: "claude-code", restoreOutcome: "failed",
        paneCommand: "zsh", paneContent: "$ ", withNativeChild: false,
      });
      const original = ctx.db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").all();
      const result = await ctx.orchestrator.reconcileNodeRuntimeTruth(ctx.rig.id, ctx.nodeId);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("process_lineage_mismatch");
      expect(ctx.db.prepare("SELECT verdict FROM seat_identity_verdicts WHERE node_id = ?").get(ctx.nodeId)).toEqual({ verdict: "mismatch" });
      expect(ctx.db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").all()).toEqual(original);
      expect(ctx.db.prepare("SELECT * FROM events WHERE type = 'restore.outcome_reconciled'").all()).toEqual([]);
      ctx.db.close();
    });

    it("refuses upgrade with code=pane_not_usable for exact native Claude with a shell screen", async () => {
      const ctx = setupForReconcile({
        runtime: "claude-code", restoreOutcome: "failed",
        paneCommand: "zsh", paneContent: "$ ",
      });
      const original = ctx.db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").all();
      const result = await ctx.orchestrator.reconcileNodeRuntimeTruth(ctx.rig.id, ctx.nodeId);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("pane_not_usable");
      expect(ctx.db.prepare("SELECT verdict FROM seat_identity_verdicts WHERE node_id = ?").get(ctx.nodeId)).toEqual({ verdict: "verified" });
      expect(ctx.db.prepare("SELECT payload FROM events WHERE type = 'restore.completed'").all()).toEqual(original);
      expect(ctx.db.prepare("SELECT * FROM events WHERE type = 'restore.outcome_reconciled'").all()).toEqual([]);
      ctx.db.close();
    });

    it("refuses upgrade with code=resume_token_not_used when no token recorded", async () => {
      const ctx = setupForReconcile({
        runtime: "claude-code", restoreOutcome: "failed",
        withResumeToken: false,
        paneContent: "Claude Code v2.1.89\n ❯ accept edits on",
      });
      const result = await ctx.orchestrator.reconcileNodeRuntimeTruth(ctx.rig.id, ctx.nodeId);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("resume_token_not_used");
      ctx.db.close();
    });

    it("refuses upgrade with code=pane_not_usable when pane is at Claude resume-selection prompt", async () => {
      const ctx = setupForReconcile({
        runtime: "claude-code", restoreOutcome: "attention_required",
        paneContent: "Choose a conversation to resume:\n  1. project-foo\n  2. project-bar",
      });
      const result = await ctx.orchestrator.reconcileNodeRuntimeTruth(ctx.rig.id, ctx.nodeId);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("pane_not_usable");
      ctx.db.close();
    });

    it("refuses upgrade with code=outcome_not_upgradable for an already-resumed outcome", async () => {
      const db = createFullTestDb();
      const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
      const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const snapshotRepo = new SqliteSnapshotRepository(db);
      const checkpointStore = new SqliteCheckpointStore(db);
      const snapshotCapture = new SnapshotCapture({
        db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore,
        continuityStates: new SqliteContinuityStates(db),
      });
      const tmux = mockTmuxForRestore();
      const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
      const orchestrator = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
        db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture,
        checkpointStore, nodeLauncher, tmuxAdapter: tmux,
        claudeResume: mockClaudeResumeReturning({ ok: true }),
        codexResume: mockCodexResumeReturning({ ok: true }),
      })).orchestrator;

      const rig = rigRepo.createRig("r55");
      const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
      seedSeatBinding(sessionRegistry, node.id, { tmuxSession: "r55-worker" });
      eventBus.emit({ type: "restore.started", rigId: rig.id, snapshotId: "snap-x" });
      eventBus.emit({
        type: "restore.completed",
        rigId: rig.id,
        snapshotId: "snap-x",
        result: {
          snapshotId: "snap-x",
          preRestoreSnapshotId: null,
          rigResult: "fully_restored",
          nodes: [{ nodeId: node.id, logicalId: mintLogicalId("worker"), status: "resumed" }],
          warnings: [],
        },
      });

      const result = await orchestrator.reconcileNodeRuntimeTruth(rig.id, node.id);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("outcome_not_upgradable");

      db.close();
    });

    it("refuses upgrade with code=no_attempt when no restore.started exists for the rig", async () => {
      const db = createFullTestDb();
      const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
      const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const snapshotRepo = new SqliteSnapshotRepository(db);
      const checkpointStore = new SqliteCheckpointStore(db);
      const snapshotCapture = new SnapshotCapture({
        db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, checkpointStore,
        continuityStates: new SqliteContinuityStates(db),
      });
      const tmux = mockTmuxForRestore();
      const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db });
      const orchestrator = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
        db, composedRigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, snapshotRepo, snapshotCapture,
        checkpointStore, nodeLauncher, tmuxAdapter: tmux,
        claudeResume: mockClaudeResumeReturning({ ok: true }),
        codexResume: mockCodexResumeReturning({ ok: true }),
      })).orchestrator;

      const rig = rigRepo.createRig("r44");
      const node = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });

      const result = await orchestrator.reconcileNodeRuntimeTruth(rig.id, node.id);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("no_attempt");

      db.close();
    });
  });
});

// ===================================================================
// SLICE-05 items 5+6 — cross-contract invariant RED (the item-6 regression).
// INVARIANT: a seat whose live tmux session is gone — PROVEN by driving the REAL
// SessionTransport.send AND .capture (both return { ok:false, reason:"session_missing" }
// through the tmuxAdapter.probeSession gate, on POSITIVE absence evidence only;
// OPR.0.5.4.2) — must NEVER be concurrently reported running by ps. ps.runningCount reads raw persisted sessions.status='running' and never consults
// live tmux, so the invariant is violated today. ONE shared db + ONE shared tmux adapter
// with per-session hasSession truth. Row (b) is LOAD-BEARING: the last/only session, where
// the reconciler emits tmux_unavailable (not session_missing) on the empty census — so a
// verdict-only demotion cannot satisfy it; the fix must honor the definitive send/capture
// liveness. Outcome-level (fix-agnostic); no invented production seam.
// ===================================================================
describe("Slice-05 items 5+6 — real send/capture vs ps running (cross-contract regression)", () => {
  function seedSeat(db: Database.Database, rigId: string, node: string, sessionName: string, pane: string): void {
    db.prepare("INSERT OR IGNORE INTO rigs (id, name) VALUES (?, ?)").run(rigId, rigId);
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES (?, ?, ?, 'claude-code', '/tmp')").run(node, rigId, `pod.${node}`);
    db.prepare(
      "INSERT INTO sessions (id, node_id, session_name, status, startup_status, created_at) VALUES (?, ?, ?, 'running', 'ready', '2026-07-02 12:00:00')",
    ).run(`sess-${node}`, node, sessionName);
    db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES (?, ?, 'tmux', ?, ?)").run(`bind-${node}`, node, sessionName, pane);
  }
  function tmuxWithLive(live: Set<string>): TmuxAdapter {
    return stubOf<TmuxAdapter>({
      hasSession: (name: string) => Promise.resolve(live.has(name)),
      probeSession: (name: string) =>
        Promise.resolve(live.has(name) ? { state: "present" as const } : { state: "absent" as const }),
      sendText: () => Promise.resolve({ ok: true as const }),
      sendKeys: () => Promise.resolve({ ok: true as const }),
      capturePaneContent: () => Promise.resolve("idle\n> "),
      createSession: () => Promise.resolve({ ok: true as const }),
      killSession: () => Promise.resolve({ ok: true as const }),
      listSessions: () => Promise.resolve([]),
      listWindows: () => Promise.resolve([]),
      listPanes: () => Promise.resolve([]),
      startPipePane: () => Promise.resolve({ ok: true as const }),
      stopPipePane: () => Promise.resolve({ ok: true as const }),
      getPanePid: () => Promise.resolve(null),
      getPaneCommand: () => Promise.resolve(null),
    });
  }
  function transportFor(db: Database.Database, tmux: TmuxAdapter): SessionTransport {
    return new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db),  seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), sessionRecords: new SqliteSessionRecords(db), tmuxAdapter: tmux });
  }

  it("RED (another session remains): send+capture session_missing must not coexist with ps running", async () => {
    const db = createFullTestDb();
    try {
      seedSeat(db, "rig-1", "n1", "s1@rig", "%1"); // dead seat
      seedSeat(db, "rig-1", "n2", "s2@rig", "%2"); // another live seat remains
      const transport = transportFor(db, tmuxWithLive(new Set(["s2@rig"]))); // s1 gone, s2 live
      const send = await transport.send("s1@rig", "hi");
      const cap = await transport.capture("s1@rig");
      expect(send.ok).toBe(false);
      expect(send.reason).toBe("session_missing");
      expect(cap.ok).toBe(false);
      expect(cap.reason).toBe("session_missing");
      // INVARIANT: ps must not report running the seat send+capture just declared missing.
      const rig = must(new PsProjectionService({ now: () => Date.now(), facts: new SqlitePsProjectionFacts(db), inventory: inventoryOver(db) }).getEntries()[0]);
      expect(rig.runningCount).toBe(1); // <-- RED: currently 2 (s1 fabricated running)
    } finally {
      db.close();
    }
  });

  it("RED (LOAD-BEARING last/only session): send+capture session_missing must not coexist with ps running", async () => {
    const db = createFullTestDb();
    try {
      seedSeat(db, "rig-1", "n1", "s1@rig", "%1"); // the ONLY seat
      const transport = transportFor(db, tmuxWithLive(new Set())); // no live sessions (empty census)
      const send = await transport.send("s1@rig", "hi");
      const cap = await transport.capture("s1@rig");
      expect(send.ok).toBe(false);
      expect(send.reason).toBe("session_missing");
      expect(cap.ok).toBe(false);
      expect(cap.reason).toBe("session_missing");
      const entry = must(new PsProjectionService({ now: () => Date.now(), facts: new SqlitePsProjectionFacts(db), inventory: inventoryOver(db) }).getEntries()[0]);
      expect(entry.runningCount).toBe(0); // <-- RED: currently 1 despite the definitive session_missing
      expect(entry.status).not.toBe("running"); // <-- RED
    } finally {
      db.close();
    }
  });
});
