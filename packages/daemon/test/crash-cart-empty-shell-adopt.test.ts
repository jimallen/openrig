// workspaces-43k2.56 (F418): after a reboot the terminal host restores an EMPTY shell under each seat's name (OF-259). The
// crash-cart fleet restore must not adopt that shell as the surviving seat: adopting it reports the rig fully_restored while no
// agent runs. These rows drive the REAL crash-cart route with the REAL RestoreOrchestrator over a real database, so the liveness
// decision is the one the daemon makes. The one fake is the session reconciler, which adopts any present terminal (the real one
// records a pane command that does not match the runtime as drift and still adopts: session-reconciler.ts, "runtime unverified").
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { crashCartRoutes, __resetFleetAttempts } from "../src/routes/crash-cart.js";
import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeRestoreOrchestrator } from "../src/adapters/sqlite-restore-composition.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import type { TmuxAdapter, SessionProbe, TmuxResult } from "../src/adapters/tmux.js";
import type { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import type { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { senderAlias } from "./helpers/sender-alias.js";
import { hostOfAdapter, launchHostOf } from "./helpers/host-environment.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { mockShellCommand } from "./helpers/shell-command-mock.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { sessionRecordsContext } from "./helpers/activity-route-context.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { waitBound, waitTimedOut } from "./helpers/wait-timeout.js";

interface ProcessRow { pid: number; ppid: number; command: string }
const SEAT = "dev-w@shellrig";
// The process shapes measured on a private hc 0.1.18 core (restore-orchestrator.test.ts, OF-259): the terminal's pid is 1234.
const BASH: ProcessRow = { pid: 1234, ppid: 1, command: "-bash" };

describe("crash-cart fleet restore after a reboot: an empty agent shell is not a surviving seat (43k2.56, F418)", () => {
  let db: Database.Database;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;

  beforeEach(() => {
    __resetFleetAttempts();
    db = createFullTestDb();
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    eventBus = new EventBus(new SqliteRigEventLog(db));
  });
  afterEach(() => { db.close(); });

  /** A terminal host whose seat terminal is present until it is ended, answering with `paneCommand` over `rows`. */
  function seatHost(paneCommand: string, rows: ProcessRow[], unreadable = false) {
    let ended = false;
    const killSession = vi.fn((): Promise<TmuxResult> => { ended = true; return Promise.resolve({ ok: true }); });
    const tmux = mockShellCommand(stubOf<TmuxAdapter>({
      createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
      killSession,
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
      get sendKeystrokes() { return senderAlias(this, "sendKeys"); },
      sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
      getPaneCommand: vi.fn(() => Promise.resolve(paneCommand)),
      getPanePid: vi.fn(() => Promise.resolve(1234)),
      capturePaneContent: vi.fn(() => Promise.resolve("")),
      listSessions: () => Promise.resolve([]),
      listWindows: () => Promise.resolve([]),
      listPanes: () => Promise.resolve([{ id: "%1", index: 0, cwd: "/", width: 80, height: 24, active: true }]),
      hasSession: (name: string) => unreadable ? Promise.reject(new Error("terminal host did not answer (injected)")) : Promise.resolve(name === SEAT && !ended),
      probeSession: (name: string): Promise<SessionProbe> => unreadable ? Promise.reject(new Error("terminal host did not answer (injected)")) : Promise.resolve({ state: name === SEAT && !ended ? "present" : "absent" }),
    }));
    return { tmux, killSession, listProcesses: () => Promise.resolve(rows) };
  }

  async function runFleet(runtime: string, paneCommand: string, rows: ProcessRow[], unreadable = false) {
    const composedRigRepo = composeRigRepository(db);
    const rigRepo = composedRigRepo.repository;
    const sessionRecords = sessionRegistry.sessionRecords;
    const snapshotRepo = new SqliteSnapshotRepository(db);
    const checkpointStore = new SqliteCheckpointStore(db);
    const snapshotCapture = new SqliteSnapshotCapture({ db, podRepo: new SqlitePodRepository(db), composedRigRepo: composeRigRepository(db), sessionRegistry, sessionRecords, eventBus, snapshotRepo, checkpointStore, continuityStates: new SqliteContinuityStates(db) });

    const rig = rigRepo.createRig("shellrig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("w"), { role: "worker", runtime });
    const session = sessionRegistry.registerSession(node.id, mintSessionName(SEAT));
    forceSessionStatus(sessionRegistry, session.id, "running");
    snapshotCapture.captureSnapshot(rig.id, "manual");

    const host = seatHost(paneCommand, rows, unreadable);
    const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords, eventBus, tmuxAdapter: host.tmux, host: launchHostOf(host.tmux), db });
    const restoreOrchestrator = composeRestoreOrchestrator(withSeatEffortReads({ launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), ...testSeatStartupPorts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), startupSleep: () => Promise.resolve(), outboxPorts: testOutboxPorts(db),
      db, composedRigRepo, sessionRecords, eventBus, snapshotRepo, snapshotCapture,
      checkpointStore, nodeLauncher, tmuxAdapter: host.tmux, host: hostOfAdapter(host.tmux),
      claudeResume: stubOf<ClaudeResumeAdapter>({ canResume: vi.fn(() => false), resume: vi.fn(() => Promise.resolve({ ok: true as const })) }),
      codexResume: stubOf<CodexResumeAdapter>({ canResume: vi.fn(() => false), resume: vi.fn(() => Promise.resolve({ ok: true as const })) }),
      listProcesses: host.listProcesses,
    })).orchestrator;

    const adopted: string[] = [];
    const app: Hono<{ Variables: Record<string, unknown> }> = new Hono();
    app.use("*", sessionRecordsContext(sessionRecords));
    app.use("*", async (c, next) => {
      c.set("rigRepo", rigRepo);
      c.set("snapshotRepo", snapshotRepo);
      c.set("restoreOrchestrator", restoreOrchestrator);
      c.set("runtimeAdapters", {});
      c.set("sessionRegistry", sessionRegistry);
      c.set("tmuxAdapter", host.tmux);
      c.set("sessionReconciler", { reconcileSession: ({ sessionName }: { sessionName: string }) => { adopted.push(sessionName); return Promise.resolve({ ok: true }); } });
      await next();
    });
    app.route("/api/crash-cart", crashCartRoutes);

    const started = await app.request("/api/crash-cart/restore-fleet", { method: "POST" });
    expect(started.status).toBe(202);
    const { fleetAttemptId } = (await started.json()) as { fleetAttemptId: string };
    const bound = waitBound(2000);
    for (let i = 0; i < bound.attempts(2000); i++) {
      const body = (await (await app.request(`/api/crash-cart/restore-fleet/${fleetAttemptId}`)).json()) as { done: boolean; rollup: { sequence: { outcome: string }[] } };
      if (body.done) return { adopted, killSession: host.killSession, outcome: body.rollup.sequence[0]?.outcome };
      await new Promise((r) => setTimeout(r, 1));
    }
    throw waitTimedOut("fleet restore never reported done", bound);
  }

  it.each([["claude-code"], ["codex"], ["pi"]])(
    "a %s seat whose terminal came back as an empty shell is not adopted: the restore path ends the shell so the seat can launch",
    async (runtime) => {
      const run = await runFleet(runtime, "bash", [BASH]);
      expect(run.adopted).toEqual([]);
      expect(run.killSession).toHaveBeenCalledWith(SEAT);
    },
  );

  it("control: Claude running under its pane shell survived the crash and is adopted, nothing ended", async () => {
    const run = await runFleet("claude-code", "bash", [BASH, { pid: 1300, ppid: 1234, command: "/bin/bash -l" }, { pid: 1301, ppid: 1300, command: "claude" }]);
    expect(run.adopted).toEqual([SEAT]);
    expect(run.killSession).not.toHaveBeenCalled();
    expect(run.outcome).toBe("fully_restored");
  });

  it("control: a terminal-runtime seat IS a shell, so its bare shell is the seat surviving and is adopted", async () => {
    const run = await runFleet("terminal", "bash", [BASH]);
    expect(run.adopted).toEqual([SEAT]);
    expect(run.killSession).not.toHaveBeenCalled();
  });

  it("a terminal the host cannot read is never adopted, and nothing is ended (fail-closed)", async () => {
    const run = await runFleet("claude-code", "claude", [BASH], true);
    expect(run.adopted).toEqual([]);
    expect(run.killSession).not.toHaveBeenCalled();
  });
});
