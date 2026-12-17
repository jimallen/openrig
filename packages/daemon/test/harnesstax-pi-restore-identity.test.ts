import { systemClock } from "../src/adapters/system-clock.js";
import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { instantOf } from "../src/domain/time-values.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { assessNativeResumeProbe } from "../src/domain/native-resume-probe.js";
import { piLiveIdentityMatchesResume, type PiSeatIdentityReader, type PiSeatLiveIdentity } from "../src/domain/provider/pi/pi-seat-identity.js";
import { classifyPaneRuntimeMatch, SeatIdentityReconciler } from "../src/domain/seat-identity-reconciler.js";
import { rebindAndVerifyPaneIdentity } from "../src/domain/seat-attention-reconciler.js";
import { PiRuntimeAdapter } from "../src/adapters/pi-runtime-adapter.js";
import { piSeatPaths } from "../src/adapters/pi-runner-protocol.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { SqliteSnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SqliteSeatIdentityRunningSeats } from "../src/adapters/sqlite-seat-identity-reconciler.js";
import { SqliteSeatRotationStore } from "../src/adapters/sqlite-seat-attention-reconciler.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { composeRestoreOrchestrator } from "../src/adapters/sqlite-restore-composition.js";
import { createDaemon } from "../src/startup.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { OPENRIG_HOME } from "../src/openrig-compat.js";
import { createFullTestDb, mockTmuxAdapter } from "./helpers/test-app.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { existingRigRoot } from "./helpers/existing-rig-root.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { rigId } from "../src/domain/rig-id.js";
import { logicalId } from "../src/domain/logical-id.js";
import { nodeId } from "../src/domain/node-id.js";
import { seatId } from "../src/domain/seat/seat.js";
import { sessionName } from "../src/domain/session-name.js";
import type { SeatTerminalSurface } from "../src/domain/seat-terminal.js";
import type { ArgvExecFn, TmuxAdapter } from "../src/adapters/tmux.js";
import type { PiResumeAdapter } from "../src/adapters/pi-resume.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
function buildPiRestoreOrchestrator(opts: {
  paneCommand: string;
  piIdentityReader?: PiSeatIdentityReader | undefined;
}) {
  const db = createFullTestDb();
  const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
  const sessionRecords = new SqliteSessionRecords(db);
  const sessionRegistry = new SessionRegistry(sessionRecords);
  const eventBus = new EventBus(new SqliteRigEventLog(db));
  const snapshotRepo = new SqliteSnapshotRepository(db);
  const checkpointStore = new SqliteCheckpointStore(db);
  const seatWriter = new SqliteSeatWriter(db, sessionRegistry);
  const continuityStates = new SqliteContinuityStates(db);
  const snapshotCapture = new SqliteSnapshotCapture({
    db,
    composedRigRepo: composeRigRepository(db),
    sessionRegistry,
    sessionRecords,
    eventBus,
    snapshotRepo,
    checkpointStore,
    continuityStates,
    podRepo: new SqlitePodRepository(db),
  });
  const host = fixedHostEnvironment();
  const createdSessions: Set<string> = new Set();
  const tmuxAdapter: TmuxAdapter = Object.assign(mockTmuxAdapter(), {
    hasSession: (name: string) => Promise.resolve(createdSessions.has(name)),
    probeSession: (name: string) => Promise.resolve(createdSessions.has(name) ? { state: "present" as const } : { state: "absent" as const }),
    listSessions: () => Promise.resolve([...createdSessions].map((name) => ({ name, windows: 1, attached: false, created: "0" }))),
    listPanes: () => Promise.resolve([{ id: "%1", index: 0, cwd: "/tmp", active: true, width: 120, height: 40 }]),
    getPanePid: () => Promise.resolve(4242),
    getPaneCommand: () => Promise.resolve(opts.paneCommand),
    capturePaneContent: () => Promise.resolve("[pi-runner] READY\n"),
    createSession: (name: string) => { createdSessions.add(name); return Promise.resolve({ ok: true as const }); },
    sendShellCommand: () => Promise.resolve({ ok: true as const }),
    sendKeys: () => Promise.resolve({ ok: true as const }),
    sendText: () => Promise.resolve({ ok: true as const }),
  });

  const nodeLauncher = composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, sessionRegistry, sessionRecords, seatWriter, launchGenerations: testLaunchGenerations(db), host, credentialFiles: TMP_CREDENTIAL_FILES, eventBus, tmuxAdapter, db });

  const piResume: Pick<PiResumeAdapter, "canResume" | "resume"> = {
    canResume: (resumeType, resumeToken) => resumeType === "pi_session_file" && Boolean(resumeToken),
    resume: () => Promise.resolve({ ok: true, method: "native_resume", paneReady: true }),
  };
  const claudeResume = new ClaudeResumeAdapter(tmuxAdapter);
  const codexResume = new CodexResumeAdapter(tmuxAdapter);

  const orchestrator = composeRestoreOrchestrator({ clock: systemClock,
    db,
    composedRigRepo,
    sessionRecords,
    eventBus,
    snapshotRepo,
    snapshotCapture,
    checkpointStore,
    nodeLauncher,
    tmuxAdapter,
    host,
    launchLines: tmuxAdapter,
    seatWriter,
    outboxPorts: testOutboxPorts(db),
    seatHistory: testSeatHistory(db),
    seatInventoryFacts: testSeatInventoryFacts(db),
    startupStore: testSeatStartupPorts(db).startupStore,
    continuityStates: new SqliteContinuityStates(db),
    nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
    launchObservations: new SqliteAppliedLaunchObservations(db),
    seatEffortReads: new SqliteSeatReader(db),
    claudeResume,
    codexResume,
    piResume,
    ...(opts.piIdentityReader ? { piIdentityReader: opts.piIdentityReader } : {}),
  }).orchestrator;

  return { db, rigRepo, sessionRegistry, eventBus, snapshotCapture, orchestrator, createdSessions };
}

describe("Roadmap #41 — Pi pane classification, domain identity proof & resume probe", () => {
  it("classifyPaneRuntimeMatch matches exact pi basename and rejects bare shells and foreign runtimes (N1, N2)", () => {
    expect(classifyPaneRuntimeMatch("pi", "pi")).toBe("match");
    expect(classifyPaneRuntimeMatch("/home/u/.local/bin/pi", "pi")).toBe("match");
    expect(classifyPaneRuntimeMatch("/opt/claude/bin/pi", "pi")).toBe("match");
    expect(classifyPaneRuntimeMatch("node", "pi")).toBe("match");
    expect(classifyPaneRuntimeMatch("zsh", "pi")).toBe("mismatch");
    expect(classifyPaneRuntimeMatch("-bash", "pi")).toBe("mismatch");
    expect(classifyPaneRuntimeMatch("claude", "pi")).toBe("mismatch");
    expect(classifyPaneRuntimeMatch("codex", "pi")).toBe("mismatch");
    // N2: substring "pi" inside another runtime/tool must not trigger the Pi positive branch.
    expect(classifyPaneRuntimeMatch("claude-spinner", "pi")).toBe("mismatch");
    expect(classifyPaneRuntimeMatch("codex-pipenv", "pi")).toBe("mismatch");
  });

  it("N1: SeatIdentityReconciler running-seat sweep flags a Pi pane sitting on a bare shell as mismatch", async () => {
    const db = createFullTestDb();
    try {
      const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
      const sessionRecords = new SqliteSessionRecords(db);
      const sessionRegistry = new SessionRegistry(sessionRecords);
      const rig = rigRepo.createRig("sweep-pi");
      const node = rigRepo.addNode(rig.id, logicalId("dev.pi"), { runtime: "pi", cwd: existingRigRoot("pi-sweep") });
      const sName = sessionName("dev-pi@sweep-pi");
      const sess = sessionRegistry.registerSession(node.id, sName);
      forceSessionStatus(sessionRegistry, sess.id, "running");
      seedSeatBinding(sessionRegistry, node.id, { tmuxSession: sName, tmuxPane: "%1" });

      let paneCmd = "zsh";
      const reconciler = new SeatIdentityReconciler({ clock: systemClock,
        runningSeats: new SqliteSeatIdentityRunningSeats(db),
        seatWriter: new SqliteSeatWriter(db, sessionRegistry),
        host: fixedHostEnvironment(),
        tmux: {
          listSessions: () => Promise.resolve([{ name: sName, windows: 1, attached: false, created: "0" }]),
          listPanes: () => Promise.resolve([{ id: "%1", index: 0, cwd: "/tmp", active: true, width: 120, height: 40 }]),
          getPanePid: () => Promise.resolve(9001),
          getPaneCommand: () => Promise.resolve(paneCmd),
        },
      });

      await reconciler.reconcileAll();
      const onShell = db.prepare("SELECT verdict, reason FROM seat_identity_verdicts WHERE node_id = ?").get(node.id) as { verdict: string; reason: string | null };
      expect(onShell).toEqual({ verdict: "mismatch", reason: "process_identity_mismatch" });

      paneCmd = "pi";
      await reconciler.reconcileAll();
      const onPi = db.prepare("SELECT verdict, reason FROM seat_identity_verdicts WHERE node_id = ?").get(node.id) as { verdict: string; reason: string | null };
      expect(onPi).toEqual({ verdict: "verified", reason: null });
    } finally {
      db.close();
    }
  });

  it("piLiveIdentityMatchesResume requires ready + alive + unexited + existing matching sessionFile (F3: no launchId)", () => {
    const good: PiSeatLiveIdentity = {
      ready: true,
      alive: true,
      exited: false,
      sessionFile: "/state/s1/sessions/abc.jsonl",
      sessionFileExists: true,
    };
    expect(piLiveIdentityMatchesResume(good, "/state/s1/sessions/abc.jsonl")).toBe(true);
    expect(piLiveIdentityMatchesResume(good, "/state/s1/sessions/other.jsonl")).toBe(false);
    expect(piLiveIdentityMatchesResume({ ...good, ready: false }, good.sessionFile)).toBe(false);
    expect(piLiveIdentityMatchesResume({ ...good, alive: false }, good.sessionFile)).toBe(false);
    expect(piLiveIdentityMatchesResume({ ...good, exited: true }, good.sessionFile)).toBe(false);
    expect(piLiveIdentityMatchesResume({ ...good, sessionFileExists: false }, good.sessionFile)).toBe(false);
    expect(piLiveIdentityMatchesResume(null, good.sessionFile)).toBe(false);
  });

  it("assessNativeResumeProbe handles Pi verified, unverified, exited, error, and bare-shell states", () => {
    expect(assessNativeResumeProbe({ runtime: "pi", paneCommand: "node", paneContent: "[pi-runner] READY", piResumeIdentityVerified: true }).status).toBe("resumed");
    expect(assessNativeResumeProbe({ runtime: "pi", paneCommand: "node", paneContent: "[pi-runner] READY", piResumeIdentityVerified: false }).status).toBe("inconclusive");
    expect(assessNativeResumeProbe({ runtime: "pi", paneCommand: "zsh", paneContent: "$ ", piResumeIdentityVerified: true }).status).toBe("failed");
    expect(assessNativeResumeProbe({ runtime: "pi", paneCommand: "node", paneContent: "[pi-runner] EXITED pi exited (code 1)", piResumeIdentityVerified: true }).status).toBe("failed");
    expect(assessNativeResumeProbe({ runtime: "pi", paneCommand: "node", paneContent: "[pi-runner] ERROR launch: boom", piResumeIdentityVerified: true }).status).toBe("failed");
  });

  it("rebindAndVerifyPaneIdentity proves Pi exact resume identity via the domain port and refuses without it", async () => {
    const db = createFullTestDb();
    try {
      const rId = rigId("rig-pi-41");
      const nId = nodeId("node-pi-41");
      const lId = logicalId("dev.pi");
      const sName = sessionName("dev-pi@rig");
      db.prepare("INSERT INTO rigs (id, name, created_at) VALUES (?, ?, ?)").run(rId, "rig", "2026-12-04T00:00:00Z");
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, created_at) VALUES (?, ?, ?, ?, ?)").run(nId, rId, lId, "pi", "2026-12-04T00:00:00Z");
      db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES (?, ?, 'tmux', ?, '%1')").run("b-1", nId, sName);

      const tmux: Pick<SeatTerminalSurface, "listPanes" | "getPanePid" | "getPaneCommand"> = {
        listPanes: () => Promise.resolve([{ id: "%1", index: 0, cwd: "/tmp", active: true, width: 120, height: 40 }]),
        getPanePid: () => Promise.resolve(4242),
        getPaneCommand: () => Promise.resolve("node"),
      };

      const expectedFile = "/state/dev-pi@rig/sessions/s1.jsonl";
      const sessionRecords = new SqliteSessionRecords(db);
      const baseInput = { clock: systemClock,
        rotationStore: new SqliteSeatRotationStore(db),
        sessionRecords,
        seatWriter: new SqliteSeatWriter(db, new SessionRegistry(sessionRecords)),
        tmux,
        seat: seatId(rId, lId),
        nodeId: nId,
        sessionName: sName,
        runtime: "pi",
        expectedResumeToken: expectedFile,
        requireExactResumeLineage: true,
      };

      const noReader = await rebindAndVerifyPaneIdentity(baseInput);
      expect(noReader.ok).toBe(false);

      const wrongSession = await rebindAndVerifyPaneIdentity({
        ...baseInput,
        piIdentityReader: () => ({
          ready: true, alive: true, exited: false, sessionFile: "/state/other.jsonl", sessionFileExists: true,
        }),
      });
      expect(wrongSession.ok).toBe(false);

      const verified = await rebindAndVerifyPaneIdentity({
        ...baseInput,
        piIdentityReader: () => ({
          ready: true, alive: true, exited: false, sessionFile: expectedFile, sessionFileExists: true,
        }),
      });
      expect(verified).toEqual({ ok: true, pane: "%1", pid: 4242, command: "node" });
    } finally {
      db.close();
    }
  });

  it("PiRuntimeAdapter.readLiveIdentity implements the port against runner-state.json", () => {
    const stateRoot = "/state/pi";
    const sName = "dev-pi@rig";
    const paths = piSeatPaths(stateRoot, sName);
    const sessionFile = `${paths.sessionsDir}/sess-1.jsonl`;
    const nowMs = Date.UTC(2026, 11, 4, 12, 0, 0);
    let files: Record<string, string> = {
      [paths.runnerStatePath]: JSON.stringify({
        ready: true,
        launchId: "l-9",
        sessionFile,
        updatedAt: new Date(nowMs).toISOString(),
        aliveAt: new Date(nowMs - 5_000).toISOString(),
      }),
      [sessionFile]: "{}\n",
    };
    const adapter = new PiRuntimeAdapter({
      tmux: mockTmuxAdapter(),
      fsOps: {
        readFile: (p) => { if (!(p in files)) throw new Error("ENOENT"); return must(files[p]); },
        writeFile: () => undefined,
        exists: (p) => p in files,
        mkdirp: () => undefined,
      },
      stateRoot,
      runnerEntryPath: "/fake/pi-runner.js",
      clock: { now: () => instantOf(new Date(nowMs)) },
    });

    expect(adapter.readLiveIdentity(sName)).toEqual({
      ready: true,
      alive: true,
      exited: false,
      sessionFile,
      sessionFileExists: true,
    });

    files = Object.fromEntries(Object.entries(files).filter(([name]) => name !== sessionFile));
    expect(adapter.readLiveIdentity(sName)?.sessionFileExists).toBe(false);
  });

  it.each(["node", "pi"])("F1: end-to-end Pi restore via finishJoinedResume returns resumed on matching sidecar, attention_required on mismatch/unreadable (pane=%s)", async (paneCommand) => {
    const expectedFile = "/state/pi/dev-pi@pi-e2e/sessions/s1.jsonl";

    const runRestore = async (reader: PiSeatIdentityReader | undefined) => {
      const env = buildPiRestoreOrchestrator({ paneCommand, piIdentityReader: reader });
      try {
        const rig = env.rigRepo.createRig("pi-e2e");
        const node = env.rigRepo.addNode(rig.id, logicalId("dev.pi"), { runtime: "pi", cwd: existingRigRoot("pi-e2e") });
        const sName = sessionName("dev-pi@pi-e2e");
        const sess = env.sessionRegistry.registerSession(node.id, sName);
        updateResumeToken(env.sessionRegistry, sess.id, "pi_session_file", expectedFile, "hook");
        forceSessionStatus(env.sessionRegistry, sess.id, "running");
        seedSeatBinding(env.sessionRegistry, node.id, { tmuxSession: sName, tmuxPane: "%1" });
        const snap = env.snapshotCapture.captureSnapshot(rig.id, "manual");
        forceSessionStatus(env.sessionRegistry, sess.id, "detached");
        const outcome = await env.orchestrator.restore(snap.id);
        if (!outcome.ok) throw new Error(`restore failed: ${outcome.code} ${outcome.message}`);
        return outcome.result.nodes.find((n) => n.nodeId === node.id);
      } finally {
        env.db.close();
      }
    };

    // Case 1: matching live sidecar -> resumed
    const matched = await runRestore(() => ({
      ready: true, alive: true, exited: false, sessionFile: expectedFile, sessionFileExists: true,
    }));
    expect(matched?.status).toBe("resumed");

    // Case 2: mismatched session file -> attention_required
    const mismatched = await runRestore(() => ({
      ready: true, alive: true, exited: false, sessionFile: "/state/pi/dev-pi@pi-e2e/sessions/wrong.jsonl", sessionFileExists: true,
    }));
    expect(mismatched?.status).toBe("attention_required");

    // Case 3: unreadable/missing sidecar -> attention_required
    const unreadable = await runRestore(() => null);
    expect(unreadable?.status).toBe("attention_required");

    // Control: dropping the reader fails closed even on an otherwise valid pane
    const withoutReader = await runRestore(undefined);
    expect(withoutReader?.status).toBe("attention_required");

    const failedReader = await runRestore(() => { throw new Error("identity probe unavailable"); });
    expect(failedReader).toMatchObject({ status: "failed", error: "identity probe unavailable; the launched session was left in place (not rolled back)" });
  });

  it("F2: reconcileNodeRuntimeTruth proves Pi sidecar lineage and refuses mismatched or missing sidecars", async () => {
    const expectedFile = "/state/pi/dev-pi@pi-rec/sessions/s1.jsonl";

    const runReconcile = async (reader: PiSeatIdentityReader | undefined) => {
      const env = buildPiRestoreOrchestrator({ paneCommand: "node", piIdentityReader: reader });
      try {
        const rig = env.rigRepo.createRig("pi-rec");
        const node = env.rigRepo.addNode(rig.id, logicalId("dev.pi"), { runtime: "pi", cwd: existingRigRoot("pi-rec") });
        const sName = sessionName("dev-pi@pi-rec");
        const sess = env.sessionRegistry.registerSession(node.id, sName);
        updateResumeToken(env.sessionRegistry, sess.id, "pi_session_file", expectedFile, "hook");
        forceSessionStatus(env.sessionRegistry, sess.id, "running");
        env.createdSessions.add(sName);
        seedSeatBinding(env.sessionRegistry, node.id, { tmuxSession: sName, tmuxPane: "%1" });
        env.eventBus.emit({ type: "restore.started", rigId: rig.id, snapshotId: "snap-1" });
        env.eventBus.emit({
          type: "restore.completed",
          rigId: rig.id,
          snapshotId: "snap-1",
          result: {
            snapshotId: "snap-1",
            preRestoreSnapshotId: null,
            rigResult: "partially_restored",
            nodes: [{ nodeId: node.id, logicalId: node.logicalId, status: "attention_required", error: "needs proof" }],
            warnings: [],
          },
        });
        return await env.orchestrator.reconcileNodeRuntimeTruth(rig.id, node.id);
      } finally {
        env.db.close();
      }
    };

    const ok = await runReconcile(() => ({
      ready: true, alive: true, exited: false, sessionFile: expectedFile, sessionFileExists: true,
    }));
    expect(ok).toMatchObject({ ok: true, from: "attention_required", to: "operator_recovered", evidence: { fgProcess: "pi", resumeTokenUsed: true } });

    const wrong = await runReconcile(() => ({
      ready: true, alive: true, exited: false, sessionFile: "/state/pi/dev-pi@pi-rec/sessions/other.jsonl", sessionFileExists: true,
    }));
    expect(wrong.ok).toBe(false);

    const missing = await runReconcile(() => null);
    expect(missing.ok).toBe(false);

    const noReader = await runReconcile(undefined);
    expect(noReader.ok).toBe(false);

    // Kills skipping the post-capture piLiveIdentityMatchesResume check inside reconcileNodeRuntimeTruth:
    // sidecar matches during rebind, then exits before the post-capture probe check.
    let reads = 0;
    const exitedMidReconcile = await runReconcile(() => {
      reads += 1;
      return {
        ready: true,
        alive: true,
        exited: reads > 1,
        sessionFile: expectedFile,
        sessionFileExists: true,
      };
    });
    expect(exitedMidReconcile).toMatchObject({ ok: false, code: "pane_not_usable" });
  });

  it("F2: production startup.ts wires PiRuntimeAdapter.readLiveIdentity into RestoreOrchestrator.reconcileNodeRuntimeTruth", async () => {
    expect(OPENRIG_HOME.includes("fixture"), `OPENRIG_HOME ${OPENRIG_HOME} must be a fixture home`).toBe(true);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "htax-u4-startup-"));
    const dbFile = path.join(dir, "openrig.sqlite");
    const rId = rigId("01RIGU4STARTUP000000000001");
    const nId = nodeId("01NODEU4STARTUP00000000001");
    const lId = logicalId("dev.pi");
    const sName = sessionName("dev-pi@u4-wired");
    const piRoot = path.join(OPENRIG_HOME, "state", "pi");
    const paths = piSeatPaths(piRoot, sName);
    const sessionFile = path.join(paths.sessionsDir, "wired-session.jsonl");
    const cwd = existingRigRoot("u4-wired");

    fs.mkdirSync(paths.sessionsDir, { recursive: true });
    fs.writeFileSync(sessionFile, '{"type":"session","id":"wired-1"}\n', "utf8");
    const nowIso = new Date().toISOString();
    fs.writeFileSync(paths.runnerStatePath, JSON.stringify({
      ready: true,
      busy: false,
      sessionFile,
      updatedAt: nowIso,
      aliveAt: nowIso,
    }), "utf8");

    const seeded = createDb(dbFile);
    migrate(seeded, ALL_MIGRATIONS);
    seeded.prepare("INSERT INTO rigs (id, name) VALUES (?, 'u4-wired')").run(rId);
    seeded.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES (?, ?, ?, 'pi', ?)").run(nId, rId, lId, cwd);
    seeded.prepare("INSERT INTO sessions (id, node_id, session_name, status, resume_type, resume_token, resume_provenance, created_at) VALUES ('s-u4', ?, ?, 'running', 'pi_session_file', ?, 'hook', '2026-12-04 10:00:00')").run(nId, sName, sessionFile);
    seeded.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('b-u4', ?, 'tmux', ?, '%1')").run(nId, sName);
    seeded.close();

    const argvExec: ArgvExecFn = (argv) => {
      const sub = argv[1];
      if (sub === "has-session") return Promise.resolve("");
      if (sub === "list-sessions") return Promise.resolve(`${sName}\n`);
      if (sub === "list-panes") return Promise.resolve(`%1|0|${cwd}|1|120|40\n`);
      if (sub === "display-message") {
        const fmt = argv[argv.length - 1] ?? "";
        if (fmt.includes("pane_pid")) return Promise.resolve("4242\n");
        if (fmt.includes("pane_current_command")) return Promise.resolve("node\n");
      }
      if (sub === "capture-pane") return Promise.resolve("[pi-runner] READY\n");
      return Promise.resolve("");
    };

    const daemon = await createDaemon({ dbPath: dbFile, argvExec });
    try {
      daemon.db.prepare("UPDATE sessions SET status = 'running' WHERE id = 's-u4'").run();
      const eventBus = new EventBus(new SqliteRigEventLog(daemon.db));
      eventBus.emit({ type: "restore.started", rigId: rId, snapshotId: "snap-u4" });
      eventBus.emit({
        type: "restore.completed",
        rigId: rId,
        snapshotId: "snap-u4",
        result: {
          snapshotId: "snap-u4",
          preRestoreSnapshotId: null,
          rigResult: "partially_restored",
          nodes: [{ nodeId: nId, logicalId: lId, status: "attention_required", error: "awaiting proof" }],
          warnings: [],
        },
      });

      const reconciled = await daemon.deps.restoreOrchestrator.orchestrator.reconcileNodeRuntimeTruth(rId, nId);
      expect(reconciled).toMatchObject({
        ok: true,
        from: "attention_required",
        to: "operator_recovered",
        evidence: { fgProcess: "pi", resumeTokenUsed: true },
      });
    } finally {
      daemon.hcCoreWatch?.stop();
      daemon.eventLoopMonitor.stop();
      daemon.db.close();
      if (fs.existsSync(paths.runnerStatePath)) fs.unlinkSync(paths.runnerStatePath);
      if (fs.existsSync(sessionFile)) fs.unlinkSync(sessionFile);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
