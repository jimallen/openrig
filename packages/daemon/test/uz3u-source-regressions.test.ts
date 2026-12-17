import { queueClock } from "./helpers/queue-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { composeNodeLauncher } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { EventBus } from "../src/domain/event-bus.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { scopesRoutes } from "../src/routes/scopes.js";
import { JudgmentError, resolveProofScope, type ProofReadFs } from "../src/domain/proof/judgments.js";
import { nodeProofFs, recordNodeJudgment } from "../src/adapters/node-proof-fs.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeRestoreOrchestrator } from "../src/adapters/sqlite-restore-composition.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSnapshotRepository } from "../src/adapters/sqlite-snapshot-repository.js";
import { SqliteCheckpointStore } from "../src/adapters/sqlite-checkpoint-store.js";
import { migrate } from "../src/db/migrate.js";
import { queueItemSummarySchema } from "../src/db/migrations/044_queue_item_summary.js";
import { SqliteSnapshotCapture } from "../src/adapters/sqlite-snapshot-capture.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { SqliteRigTeardownStorage, nodeRigTeardownFiles } from "../src/adapters/sqlite-rig-teardown.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { SqliteContinuityStates } from "../src/adapters/sqlite-continuity-states.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { fixedHostEnvironment, launchHostOf } from "./helpers/host-environment.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import type { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { mergeManagedBlock } from "../src/domain/managed-blocks.js";
import { nodeExecutionViewFiles } from "../src/adapters/node-execution-view-files.js";
import { buildExecutionView } from "../src/domain/execution-view.js";
import { sqliteQueuePorts } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteExecutionViewSessions } from "../src/adapters/sqlite-execution-view-sessions.js";
import { SqliteWorkflowInstances } from "../src/adapters/sqlite-workflow-instances.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { WorkflowSpecCache } from "../src/domain/workflow/workflow-spec-cache.js";
import { nodeLifecycleFiles } from "../src/adapters/node-lifecycle-files.js";
import { codexSeatHomePath, ensureCodexSeatHome } from "../src/domain/provider/codex/codex-seat-home.js";
import { SqliteOperatingPostureRecords } from "../src/adapters/sqlite-operating-posture-records.js";
import { SqliteReviewRecords } from "../src/adapters/sqlite-review-records.js";
import { SqliteSliceIndexes } from "../src/adapters/sqlite-slice-indexes.js";
import { SqliteSliceDetailRigs } from "../src/adapters/sqlite-slice-detail-rigs.js";
import { SqliteWorkflowStepTrails } from "../src/adapters/sqlite-workflow-step-trails.js";
import { SqliteWhoamiRecords } from "../src/adapters/sqlite-whoami-records.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { checkMirrorDriftSafe } from "../src/adapters/node-skill-mirror-drift.js";
import { sqliteSeatLifecycleStore } from "../src/adapters/sqlite-seat-lifecycle-ports.js";
import { PluginVendorService, type PluginVendorFs } from "../src/domain/plugin-vendor-service.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { seatPersistence, testLifecycleDeps } from "./helpers/seat-persistence.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { must } from "./helpers/must.js";

const ASSETS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../assets");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: hermeticGitEnv() }).trim();
}

describe("workspaces-uz3u source regression pins (R1-R12)", () => {
  let tmpRoot: string;
  const openedDbs: Database.Database[] = [];

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "uz3u-reg-"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const db of openedDbs.splice(0)) {
      if (db.open) db.close();
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function openMigratedDb(): Database.Database {
    const db = createFullTestDb();
    openedDbs.push(db);
    return db;
  }

  describe("R1: POST /api/up restore errors propagate to app error handler instead of returning 400", () => {
    it.each([
      { lookup: "byId" as const, fault: "plain" as const },
      { lookup: "byName" as const, fault: "plain" as const },
      { lookup: "byId" as const, fault: "busy" as const },
      { lookup: "byName" as const, fault: "busy" as const },
    ])("restore failure ($lookup, $fault) does not return 400 with raw fault message", async ({ lookup, fault }) => {
      const db = createFullTestDb();
      openedDbs.push(db);
      const { app, rigRepo, snapshotRepo } = createTestApp(db);
      const rig = rigRepo.createRig("uz3u-r1-rig");
      vi.spyOn(snapshotRepo, "selectRestoreUsable").mockImplementation(() => {
        if (fault === "busy") {
          throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
        }
        throw new Error("uz3u-probe-plain-fault");
      });

      const sourceRef = lookup === "byId" ? rig.id : rig.name;
      const res = await app.request("/api/up", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sourceRef }),
      });
      const text = await res.text();
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(res.status).not.toBe(400);
      expect(text).not.toContain("uz3u-probe-plain-fault");
    });
  });

  describe("R2: Pi rig-body-guard fails closed at load time when shared guard cannot load", () => {
    it("throws MODULE_NOT_FOUND at module load when ../hooks/scripts/rig-body-guard.cjs is missing", () => {
      const piDir = path.join(tmpRoot, "pi");
      fs.mkdirSync(piDir, { recursive: true });
      const copied = path.join(piDir, "rig-body-guard.cjs");
      fs.copyFileSync(path.join(ASSETS_DIR, "plugins/openrig-core/pi/rig-body-guard.cjs"), copied);

      const res = spawnSync(
        process.execPath,
        [
          "-e",
          "const fn = require(process.argv[1]); let h; fn({ on(_e, cb) { h = cb; } }); Promise.resolve(h({ toolName: 'bash', input: { command: 'rig send exec-cos@openrig \"$(cat /etc/hostname)\"' } })).then((r) => { console.log(JSON.stringify(r ?? null)); });",
          copied,
        ],
        { encoding: "utf8" },
      );

      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("MODULE_NOT_FOUND");
    });

    it("positive control: blocks command substitution when shared guard is present", () => {
      const res = spawnSync(
        process.execPath,
        [
          "-e",
          "const fn = require(process.argv[1]); let h; fn({ on(_e, cb) { h = cb; } }); Promise.resolve(h({ toolName: 'bash', input: { command: 'rig send exec-cos@openrig \"$(cat /etc/hostname)\"' } })).then((r) => { console.log(JSON.stringify(r ?? null)); });",
          path.join(ASSETS_DIR, "plugins/openrig-core/pi/rig-body-guard.cjs"),
        ],
        { encoding: "utf8" },
      );

      expect(res.status).toBe(0);
      expect(JSON.parse(res.stdout.trim())).toMatchObject({ block: true });
    });
  });

  describe("R3: proof/judgments contained() never falls back to lexical path.resolve", () => {
    it("resolveProofScope refuses symlink escape with path_escape when io lacks realpath", () => {
      const ws = path.join(tmpRoot, "ws");
      const outside = path.join(tmpRoot, "outside");
      fs.mkdirSync(ws, { recursive: true });
      fs.mkdirSync(outside, { recursive: true });
      fs.symlinkSync(outside, path.join(ws, "escape"));

      const ioWithoutRealpath = stubOf<ProofReadFs>({
        exists: (p) => fs.existsSync(p),
        isDirectory: (p) => fs.statSync(p).isDirectory(),
      });

      let caught: unknown;
      try {
        resolveProofScope(ws, "escape", ioWithoutRealpath);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(JudgmentError);
      expect((caught as JudgmentError).code).toBe("path_escape");
    });

    it("GET /api/scopes/slice rejects an accepted judgment whose evidence was swapped to an outside symlink", async () => {
      const ws = path.join(tmpRoot, "project");
      const outside = path.join(tmpRoot, "outside-evidence.md");
      const sliceDir = path.join(ws, "missions", "m1", "slices", "01-thing");
      fs.mkdirSync(path.join(sliceDir, "proof"), { recursive: true });
      fs.writeFileSync(path.join(ws, "project.yaml"), "name: p\nproofPolicy:\n  judges:\n    - judge@r\n");
      fs.writeFileSync(
        path.join(sliceDir, "README.md"),
        "---\nid: S1\n---\n\n# Slice\n\n## Proof contract\n\n- [ ] Evidence stays inside workspace\n",
      );
      const evidencePath = path.join(sliceDir, "proof", "evidence.md");
      fs.writeFileSync(evidencePath, "verified bytes\n");
      fs.writeFileSync(outside, "verified bytes\n");

      const item = must((await import("../src/domain/proof/judgments.js")).readSliceReadiness(sliceDir, nodeProofFs).items[0]);
      recordNodeJudgment(
        path.join(ws, "missions"),
        {
          scope: "m1/slices/01-thing",
          item: item.id,
          verdict: "accept",
          reason: "verified",
          evidence: ["proof/evidence.md"],
          expectedRevision: item.revision,
          expectedPrevious: item.judgment?.id ?? null,
        },
        "judge@r",
        "test",
        ws,
      );

      const app: Hono<{ Variables: Record<string, unknown> }> = new Hono();
      app.use("*", async (c, next) => {
        c.set("sliceIndexer", { isReady: () => true, slicesRoot: path.join(ws, "missions") });
        await next();
      });
      app.route("/api/scopes", scopesRoutes());

      // Positive control: genuine in-workspace evidence reads as accepted/ready through routes/scopes realFs.
      const beforeRes = await app.request("/api/scopes/slice?mission=m1&slice=01-thing");
      expect(beforeRes.status).toBe(200);
      const beforeBody = (await beforeRes.json()) as { readiness: { state: string; items: { state: string }[] } };
      expect(must(beforeBody.readiness.items[0]).state).toBe("accepted");
      expect(beforeBody.readiness.state).toBe("ready");

      // Replace the evidence file with a symlink pointing outside the workspace with identical bytes.
      fs.unlinkSync(evidencePath);
      fs.symlinkSync(outside, evidencePath);

      const res = await app.request("/api/scopes/slice?mission=m1&slice=01-thing");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { readiness: { state: string; items: { state: string }[] } };
      expect(must(body.readiness.items[0]).state).toBe("unknown");
      expect(body.readiness.state).toBe("unknown");
    });
  });

  describe("R4: restore re-creating missing guidance runs git hygiene on disk", () => {
    it("composeRestoreOrchestrator runs excludeNewGeneratedFiles against the seat git repo when re-creating CLAUDE.md", async () => {
      const db = createFullTestDb();
      openedDbs.push(db);
      const repoDir = path.join(tmpRoot, "seat-repo");
      const srcDir = path.join(tmpRoot, "sources");
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(srcDir, { recursive: true });
      git(repoDir, "init", "-q");
      const roleSrc = path.join(srcDir, "role.md");
      fs.writeFileSync(roleSrc, "You lead this team.\n");

      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const composedRigRepo = composeRigRepository(db);
      const rigRepo = composedRigRepo.repository;
      const sessionRecords = new SqliteSessionRecords(db);
      const sessionRegistry = new SessionRegistry(sessionRecords);
      const snapshotRepo = new SqliteSnapshotRepository(db);
      const checkpointStore = new SqliteCheckpointStore(db);
      const snapshotCapture = new SqliteSnapshotCapture({
        db,
        podRepo: new SqlitePodRepository(db),
        composedRigRepo: composeRigRepository(db),
        sessionRegistry,
        sessionRecords,
        eventBus,
        snapshotRepo,
        checkpointStore,
        continuityStates: new SqliteContinuityStates(db),
      });
      const workspaceRepository = createNodeWorkspaceRepository();
      const topLevelSpy = vi.spyOn(workspaceRepository, "topLevel");
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => { return; });

      const tmux = stubOf<TmuxAdapter>({
        createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
        killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
        sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
        sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
        getPaneCommand: vi.fn(() => Promise.resolve("claude")),
        getPanePid: vi.fn(() => Promise.resolve(1234)),
        capturePaneContent: vi.fn(() => Promise.resolve("")),
        listSessions: () => Promise.resolve([]),
        listWindows: () => Promise.resolve([]),
        listPanes: () => Promise.resolve([{ id: "%1", index: 0, cwd: repoDir, width: 80, height: 24, active: true }]),
        hasSession: () => Promise.resolve(false),
      });
      const claudeResume = stubOf<ClaudeResumeAdapter>({
        canResume: vi.fn((type: string | null) => type === "claude_name" || type === "claude_id"),
        resume: vi.fn(() => Promise.resolve({ ok: true as const })),
      });
      const codexResume = stubOf<CodexResumeAdapter>({ canResume: vi.fn(() => false), resume: vi.fn() });

      const rig = rigRepo.createRig("uz3u-r4-rig");
      const node = rigRepo.addNode(rig.id, mintLogicalId("lead"), { role: "lead", runtime: "claude-code", cwd: repoDir });
      const sess = sessionRegistry.registerSession(node.id, mintSessionName("lead@uz3u-r4-rig"));
      forceSessionStatus(sessionRegistry, sess.id, "running");
      db.prepare("UPDATE sessions SET resume_type = ?, resume_token = ?, restore_policy = ? WHERE id = ?")
        .run("claude_name", "tok-r4", "resume_if_possible", sess.id);

      const claudeMd = path.join(repoDir, "CLAUDE.md");
      mergeManagedBlock(
        {
          exists: (p) => fs.existsSync(p),
          readFile: (p) => fs.readFileSync(p, "utf-8"),
          writeFile: (p, c) => { fs.writeFileSync(p, c); },
          mkdirp: (p) => fs.mkdirSync(p, { recursive: true }),
        },
        claudeMd,
        "lead-role",
        "You lead this team.\n",
      );
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
        .run(
          node.id,
          JSON.stringify([{ effectiveId: "lead-role", category: "guidance", mergeStrategy: "managed_block", sourceSpec: "agent", sourcePath: srcDir, resourcePath: "role.md", absolutePath: roleSrc }]),
          JSON.stringify([]),
          JSON.stringify([]),
          "claude-code",
        );

      const down = await new RigTeardownOrchestrator({ platform: process.platform,
        sessionRecords: new SqliteSessionRecords(db),
        storage: new SqliteRigTeardownStorage(db),
        files: nodeRigTeardownFiles,
        rigRepo,
        rigRecords: new SqliteRigRecords(db, composedRigRepo),
        tmuxAdapter: tmux,
        snapshotCapture,
        eventBus,
      }).teardown(mintRigId(rig.id));
      expect(down.snapshotId).toBeTruthy();
      expect(fs.existsSync(claudeMd)).toBe(false);

      topLevelSpy.mockClear();
      warnSpy.mockClear();

      const restore = composeRestoreOrchestrator(withSeatEffortReads({
        launchObservations: new SqliteAppliedLaunchObservations(db),
        seatHistory: testSeatHistory(db),
        seatInventoryFacts: testSeatInventoryFacts(db),
        nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)),
        ...testSeatStartupPorts(db),
        seatWriter: new SqliteSeatWriter(db, sessionRegistry),
        outboxPorts: testOutboxPorts(db),
        host: fixedHostEnvironment(),
        db,
        composedRigRepo,
        sessionRecords,
        eventBus,
        snapshotRepo,
        snapshotCapture,
        checkpointStore,
        workspaceRepository,
        nodeLauncher: composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: launchHostOf(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords, eventBus, tmuxAdapter: tmux, db }),
        tmuxAdapter: tmux,
        claudeResume,
        codexResume,
        listProcesses: () => Promise.resolve([
          { pid: 1234, ppid: 1, command: "zsh" },
          { pid: 1235, ppid: 1234, command: "claude --resume tok-r4" },
        ]),
      })).orchestrator;

      const adapter = stubOf<RuntimeAdapter>({
        runtime: "claude-code",
        listInstalled: vi.fn(() => Promise.resolve([])),
        project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
        deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
        checkReady: vi.fn(() => Promise.resolve({ ready: true })),
        launchHarness: vi.fn(() => Promise.resolve({ ok: true as const, resumeToken: "tok-r4", resumeType: "claude_id" as const })),
      });
      const res = await restore.restore(must(down.snapshotId), { adapters: { "claude-code": adapter } });
      expect(res.ok).toBe(true);
      expect(fs.existsSync(claudeMd)).toBe(true);
      expect(topLevelSpy).toHaveBeenCalled();
      expect(warnSpy.mock.calls.some((args) => String(args[0]).includes("CLAUDE.md") && String(args[0]).includes("exclude"))).toBe(true);
    });
  });

  describe("R5: execution-view project_readiness follows symlinked mission folders", () => {
    it("includes a symlinked mission directory in project_readiness", async () => {
      const db = openMigratedDb();
      migrate(db, [queueItemSummarySchema]);
      const ws = path.join(tmpRoot, "exec-ws");
      const missionsRoot = path.join(ws, "missions");
      const targetMission = path.join(missionsRoot, ".targets", "real-mission");
      const sliceDir = path.join(targetMission, "slices", "01-alpha");
      fs.mkdirSync(missionsRoot, { recursive: true });
      fs.mkdirSync(sliceDir, { recursive: true });
      fs.writeFileSync(path.join(ws, "project.yaml"), "name: p\nproofPolicy:\n  judges:\n    - judge@r\n");
      fs.writeFileSync(
        path.join(sliceDir, "README.md"),
        "---\nid: S1\n---\n\n# Alpha\n\n## Proof contract\n\n- [ ] Works\n",
      );
      fs.symlinkSync(targetMission, path.join(missionsRoot, "linked-mission"));

      const ports = sqliteQueuePorts(db);
      const view = await buildExecutionView(
        { clock: queueClock(() => new Date()),
          queueItems: ports.items,
          queueTransitions: ports.transitions,
          queueWakes: ports.wakes,
          watchdogJobs: stubOf<Parameters<typeof buildExecutionView>[0]["watchdogJobs"]>({ scheduleOf: () => null }),
          sessions: new SqliteExecutionViewSessions(db),
          specCache: new WorkflowSpecCache(new SqliteWorkflowSpecs(db), nodeLifecycleFiles, clockFrom(() => new Date())),
          workflowInstances: new SqliteWorkflowInstances(db),
          files: nodeExecutionViewFiles,
          slicesRoot: () => missionsRoot,
          rigsRoot: () => tmpRoot,
          repository: createNodeWorkspaceRepository(),
        },
        { mission: "linked-mission" },
      );

      const projectReadiness = view["project_readiness"] as { missions?: { name: string }[] } | null;
      expect(projectReadiness).not.toBeNull();
      expect(must(projectReadiness).missions?.map((m) => m.name)).toContain("linked-mission");
    });
  });

  describe("R6: ensureCodexSeatHome reverts symlink refusal to base behaviour", () => {
    it("allows an existing symlinked CODEX_HOME directory as at base d39a0a07d", async () => {
      const openrigHome = path.join(tmpRoot, "openrig");
      const shared = path.join(tmpRoot, "shared-codex");
      const realSeatDir = path.join(tmpRoot, "real-seat-dir");
      fs.mkdirSync(shared, { recursive: true });
      fs.mkdirSync(realSeatDir, { recursive: true });
      const sname = mintSessionName("dev@r6");
      const seatHome = codexSeatHomePath(openrigHome, sname);
      fs.mkdirSync(path.dirname(seatHome), { recursive: true });
      fs.symlinkSync(realSeatDir, seatHome);

      const res = await ensureCodexSeatHome(sname, {
        host: fixedHostEnvironment(),
        credentialFiles: TMP_CREDENTIAL_FILES,
        fs: nodeCodexSeatHomeFs,
        clock: systemClock,
        openrigHome,
        sharedCodexHome: shared,
        log: () => { return; },
      });
      expect(res.path).toBe(seatHome);
    });
  });

  describe("R7: restored same-connection guards across the 5 multi-port SQLite adapters (zero HEX-002 leak)", () => {
    it("SqliteOperatingPostureRecords refuses sessionNames, items, and workflowInstances on a foreign connection", () => {
      const db = openMigratedDb();
      const other = openMigratedDb();
      const wfGood = new SqliteWorkflowInstances(db);
      const wfBad = new SqliteWorkflowInstances(other);
      const qGood = sqliteQueuePorts(db).items;
      const qBad = sqliteQueuePorts(other).items;
      const namesGood = new SqliteSessionNameLookup(db);
      const namesBad = new SqliteSessionNameLookup(other);

      expect(() => new SqliteOperatingPostureRecords(db, { sessionNames: namesBad, items: qGood, workflowInstances: wfGood })).toThrow(/same database connection/i);
      expect(() => new SqliteOperatingPostureRecords(db, { sessionNames: namesGood, items: qBad, workflowInstances: wfGood })).toThrow(/same database connection/i);
      expect(() => new SqliteOperatingPostureRecords(db, { sessionNames: namesGood, items: qGood, workflowInstances: wfBad })).toThrow(/same database connection/i);
    });

    it("SqliteReviewRecords refuses queueItems and queueTransitions on a foreign connection", () => {
      const db = openMigratedDb();
      const other = openMigratedDb();
      const good = sqliteQueuePorts(db);
      const bad = sqliteQueuePorts(other);

      expect(() => new SqliteReviewRecords(db, { queueItems: bad.items, queueTransitions: good.transitions })).toThrow(/same db handle/i);
      expect(() => new SqliteReviewRecords(db, { queueItems: good.items, queueTransitions: bad.transitions })).toThrow(/same db handle/i);
    });

    it("SqliteSliceIndexes refuses queueItems on a foreign connection", () => {
      const db = openMigratedDb();
      const other = openMigratedDb();
      expect(() => new SqliteSliceIndexes(db, { queueItems: sqliteQueuePorts(other).items })).toThrow(/same database connection/i);
    });

    it("SqliteSliceDetailRigs refuses workflowInstances, workflowStepTrails, and items on a foreign connection", () => {
      const db = openMigratedDb();
      const other = openMigratedDb();
      const good = sqliteQueuePorts(db);
      const bad = sqliteQueuePorts(other);
      const wfGood = new SqliteWorkflowInstances(db);
      const wfBad = new SqliteWorkflowInstances(other);
      const trGood = new SqliteWorkflowStepTrails(db);
      const trBad = new SqliteWorkflowStepTrails(other);

      expect(() => new SqliteSliceDetailRigs(db, { items: good.items, workflowInstances: wfBad, workflowStepTrails: trGood })).toThrow(/same database connection/i);
      expect(() => new SqliteSliceDetailRigs(db, { items: good.items, workflowInstances: wfGood, workflowStepTrails: trBad })).toThrow(/same database connection/i);
      expect(() => new SqliteSliceDetailRigs(db, { items: bad.items, workflowInstances: wfGood, workflowStepTrails: trGood })).toThrow(/same database connection/i);
    });

    it("SqliteWhoamiRecords refuses sessionNames and podRepo on a foreign connection", () => {
      const db = openMigratedDb();
      const other = openMigratedDb();

      expect(() => new SqliteWhoamiRecords(db, { sessionNames: new SqliteSessionNameLookup(other), podRepo: new SqlitePodRepository(db) })).toThrow(/same db handle/i);
      expect(() => new SqliteWhoamiRecords(db, { sessionNames: new SqliteSessionNameLookup(db), podRepo: new SqlitePodRepository(other) })).toThrow(/same db handle/i);
    });
  });

  describe("R8 INVARIANT (committed-before-heard & atomic rollback, S28): in-place restart persistEvent appends via appendEventInTransaction without notifying before commit or on rollback", () => {
    it("rolls back on outer abort with 0 notifications and delivers strictly post-commit when notified", async () => {
      const db = openMigratedDb();
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const composedRigRepo = composeRigRepository(db);
      const sessionRecords = new SqliteSessionRecords(db);
      const sessionRegistry = new SessionRegistry(sessionRecords);
      const seatWriter = new SqliteSeatWriter(db, sessionRegistry);
      const lifecycle = sqliteSeatLifecycleStore(db, { composedRigRepo, sessionRecords, eventBus, seatWriter });
      const restarter = lifecycle.ports.inPlaceRestart.restarter({ clock: systemClock, daemonStartedAt: new Date(Date.now() - process.uptime() * 1000),
        sessionRecords,
        seatWriter,
        eventBus,
        tmux: stubOf<TmuxAdapter>({}),
        host: fixedHostEnvironment(),
        codex: stubOf<Parameters<typeof lifecycle.ports.inPlaceRestart.restarter>[0]["codex"]>({}),
      });
      const restarterDeps = Reflect.get(restarter, "deps") as { store: { persistEvent: (e: unknown) => { seq: number; type: string } | null } };

      const heard: { type: string; inTransaction: boolean }[] = [];
      eventBus.subscribe((ev) => { heard.push({ type: ev.type, inTransaction: db.inTransaction }); });

      const sampleEvent = {
        type: "seat.in_place_restart_started",
        rigId: mintRigId("rig-r8"),
        nodeId: mintNodeId("node-r8"),
        logicalId: mintLogicalId("seat-a"),
        sessionName: mintSessionName("seat-a@r8"),
        pane: "%1",
        paneShape: "single",
        oldPid: 100,
        oldStartedAt: 1000,
        codexHome: "/tmp/codex",
        reason: "test",
        operator: "test",
      };

      // 1. Rolled-back outer transaction: 0 events committed and 0 notifications (kills emit-before-commit).
      const beforeRollback = Buffer.from(db.serialize());
      expect(() =>
        db.transaction(() => {
          restarterDeps.store.persistEvent(sampleEvent);
          expect(heard).toEqual([]);
          throw new Error("outer-rollback");
        })(),
      ).toThrow("outer-rollback");
      await Promise.resolve();
      expect(Buffer.from(db.serialize()).equals(beforeRollback)).toBe(true);
      expect(heard).toEqual([]);

      // 2. Committed persistEvent writes the row with 0 pre-commit notifications, then post-commit notifySubscribers delivers it.
      const persisted = restarterDeps.store.persistEvent(sampleEvent);
      expect(heard).toEqual([]);
      expect(persisted).not.toBeNull();
      eventBus.notifySubscribers(persisted as Parameters<typeof eventBus.notifySubscribers>[0]);
      expect(heard).toEqual([{ type: "seat.in_place_restart_started", inTransaction: false }]);
    });
  });

  describe("R9: all 10 shipped .cjs assets work when process.getBuiltinModule is absent (Node 22.0-22.2)", () => {
    const preloadCode = "delete process.getBuiltinModule;";
    const hookAssets = [
      "claude-statusline-context.cjs",
      "claude-team-permissions.cjs",
      "plugins/openrig-core/hooks/scripts/activity-relay.cjs",
      "plugins/openrig-core/hooks/scripts/ask-in-modal-guard.cjs",
      "plugins/openrig-core/hooks/scripts/compaction-restore-bridge.cjs",
      "plugins/openrig-core/hooks/scripts/question-wait.cjs",
      "plugins/openrig-core/hooks/scripts/refocus-health.cjs",
      "plugins/openrig-core/hooks/scripts/refocus.cjs",
      "plugins/openrig-core/hooks/scripts/rig-body-guard.cjs",
      "plugins/openrig-core/pi/rig-body-guard.cjs",
    ];

    it.each(hookAssets)("loads %s without crashing when process.getBuiltinModule is undefined", (rel) => {
      const preload = path.join(tmpRoot, "no-get-builtin.cjs");
      fs.writeFileSync(preload, preloadCode);
      const assetPath = path.join(ASSETS_DIR, rel);

      if (rel.endsWith("refocus.cjs") || rel.endsWith("claude-statusline-context.cjs")) {
        const res = spawnSync(process.execPath, ["--require", preload, assetPath], {
          input: "{}",
          env: { ...process.env, OPENRIG_REFOCUS_ENABLED: "0" },
          encoding: "utf8",
        });
        expect(res.stderr).not.toContain("getBuiltinModule");
        expect(res.status).toBe(0);
        return;
      }

      if (rel.endsWith("hooks/scripts/rig-body-guard.cjs")) {
        const res = spawnSync(
          process.execPath,
          [
            "--require",
            preload,
            "-e",
            "const { checkReplCode } = require(process.argv[1]); console.log(JSON.stringify(checkReplCode('const x = 1;')));",
            assetPath,
          ],
          { encoding: "utf8" },
        );
        expect(res.status, res.stderr).toBe(0);
        expect(JSON.parse(res.stdout.trim())).toMatchObject({ block: false });
        return;
      }

      if (rel.endsWith("pi/rig-body-guard.cjs")) {
        const res = spawnSync(
          process.execPath,
          [
            "--require",
            preload,
            "-e",
            "const fn = require(process.argv[1]); let h; fn({ on(_e, cb) { h = cb; } }); Promise.resolve(h({ toolName: 'bash', input: { command: 'rig send exec-cos@openrig \"$(cat /etc/hostname)\"' } })).then((r) => { console.log(JSON.stringify(r ?? null)); });",
            assetPath,
          ],
          { encoding: "utf8" },
        );
        expect(res.status, res.stderr).toBe(0);
        expect(JSON.parse(res.stdout.trim())).toMatchObject({ block: true });
        return;
      }

      const res = spawnSync(
        process.execPath,
        ["--require", preload, "-e", "require(process.argv[1]);", assetPath],
        { encoding: "utf8" },
      );
      expect(res.status, res.stderr).toBe(0);
      expect(res.stderr).not.toContain("getBuiltinModule");
    });
  });

  describe("R10: question-wait.cjs and refocus.cjs load sibling helpers eagerly at module scope", () => {
    it("question-wait.cjs throws MODULE_NOT_FOUND at load when activity-relay.cjs is missing", () => {
      const dir = path.join(tmpRoot, "qw");
      fs.mkdirSync(dir, { recursive: true });
      const copied = path.join(dir, "question-wait.cjs");
      fs.copyFileSync(path.join(ASSETS_DIR, "plugins/openrig-core/hooks/scripts/question-wait.cjs"), copied);

      const res = spawnSync(process.execPath, ["-e", "require(process.argv[1]);", copied], { encoding: "utf8" });
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("MODULE_NOT_FOUND");
    });

    it("refocus.cjs fails at load before writing any state files when refocus-health.cjs is missing", () => {
      const dir = path.join(tmpRoot, "rf");
      const home = path.join(tmpRoot, "rf-home");
      fs.mkdirSync(dir, { recursive: true });
      fs.mkdirSync(home, { recursive: true });
      const copied = path.join(dir, "refocus.cjs");
      fs.copyFileSync(path.join(ASSETS_DIR, "plugins/openrig-core/hooks/scripts/refocus.cjs"), copied);

      const res = spawnSync(process.execPath, [copied], {
        input: JSON.stringify({ hook_event_name: "PostToolUse", session_id: "sess-1" }),
        env: { ...process.env, OPENRIG_HOME: home, OPENRIG_REFOCUS_ENABLED: "1", OPENRIG_SESSION_NAME: "seat@r10" },
        encoding: "utf8",
      });
      expect(res.status).not.toBe(0);
      expect(res.stderr).toContain("MODULE_NOT_FOUND");
      expect(fs.existsSync(path.join(home, "refocus"))).toBe(false);
    });
  });

  describe("R11 (KEPT-INTENDED): child-process mirror-drift check matches in-process checkModeAbsolute on clean mirror scripts", () => {
    it("produces the same audit result as direct in-process import for clean and drifted fixtures", async () => {
      const repoRoot = path.join(tmpRoot, "r11-repo");
      const sourceDir = path.join(repoRoot, "packages/daemon/specs/agents/shared/skills");
      const targetDir = path.join(repoRoot, "skills/_canonical");
      const scriptPath = path.join(repoRoot, "scripts/mirror-skills.mjs");
      fs.mkdirSync(path.join(sourceDir, "core/demo"), { recursive: true });
      fs.mkdirSync(path.join(targetDir, "core/demo"), { recursive: true });
      fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
      fs.writeFileSync(path.join(sourceDir, "core/demo/SKILL.md"), "same\n");
      fs.writeFileSync(path.join(targetDir, "core/demo/SKILL.md"), "same\n");
      fs.writeFileSync(
        scriptPath,
        [
          'import { readFileSync } from "node:fs";',
          'import { join } from "node:path";',
          "export function checkModeAbsolute(src, dst) {",
          '  const a = readFileSync(join(src, "core/demo/SKILL.md"), "utf8");',
          '  const b = readFileSync(join(dst, "core/demo/SKILL.md"), "utf8");',
          '  return a === b ? { stale: false, changes: [] } : { stale: true, changes: ["core/demo/SKILL.md"] };',
          "}",
          "",
        ].join("\n"),
      );

      const inProcess = (await import(pathToFileURL(scriptPath).href)) as {
        checkModeAbsolute: (src: string, dst: string) => { stale: boolean; changes: string[] };
      };
      const expectedClean = inProcess.checkModeAbsolute(sourceDir, targetDir);
      expect(await checkMirrorDriftSafe(repoRoot)).toEqual({
        ok: true,
        skipped: false,
        stale: expectedClean.stale,
        changes: expectedClean.changes,
      });

      fs.writeFileSync(path.join(targetDir, "core/demo/SKILL.md"), "drifted\n");
      const expectedDrifted = inProcess.checkModeAbsolute(sourceDir, targetDir);
      expect(await checkMirrorDriftSafe(repoRoot)).toEqual({
        ok: true,
        skipped: false,
        stale: expectedDrifted.stale,
        changes: expectedDrifted.changes,
      });
    });

    it("fails the audit when a mirror script prints a stray stdout line, while stderr output does not fail it", async () => {
      const makeFixture = (name: string, extraLine: string): string => {
        const repoRoot = path.join(tmpRoot, name);
        const sourceDir = path.join(repoRoot, "packages/daemon/specs/agents/shared/skills");
        const targetDir = path.join(repoRoot, "skills/_canonical");
        const scriptPath = path.join(repoRoot, "scripts/mirror-skills.mjs");
        fs.mkdirSync(sourceDir, { recursive: true });
        fs.mkdirSync(targetDir, { recursive: true });
        fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
        fs.writeFileSync(
          scriptPath,
          [
            "export function checkModeAbsolute() {",
            `  ${extraLine}`,
            "  return { stale: false, changes: [] };",
            "}",
            "",
          ].join("\n"),
        );
        return repoRoot;
      };

      const stdoutRepo = makeFixture("r11-stray-stdout", 'process.stdout.write("stray stdout line\\n");');
      const stdoutRes = await checkMirrorDriftSafe(stdoutRepo);
      expect(stdoutRes.ok).toBe(false);
      if (!stdoutRes.ok) {
        expect(stdoutRes.reason).toContain("Mirror drift check failed:");
      }

      const stderrRepo = makeFixture("r11-stderr-ok", 'process.stderr.write("diagnostic stderr line\\n");');
      expect(await checkMirrorDriftSafe(stderrRepo)).toEqual({
        ok: true,
        skipped: false,
        stale: false,
        changes: [],
      });
    });
  });

  describe("R12: ensureVendored and seat-lifecycle wrappers preserve raw non-Error rejections", () => {
    function makeNonErrorFault(label: string): Error {
      const value = new Error(label);
      Object.setPrototypeOf(value, Object.prototype);
      return value;
    }

    it("PluginVendorService.ensureVendored rejects with raw non-Error thrown value", async () => {
      const rawFault = makeNonErrorFault("raw-vendor-fault");
      expect(rawFault instanceof Error).toBe(false);
      const throwingFs = stubOf<PluginVendorFs>({
        exists: () => {
          throw rawFault;
        },
      });
      const svc = new PluginVendorService({ processIdentity: { pid: process.pid, now: () => Date.now() },
        vendoredAssetsDir: tmpRoot,
        userPluginsDir: tmpRoot,
        fs: throwingFs,
        httpClient: () => Promise.resolve({ ok: false, status: 404 }),
      });

      await expect(svc.ensureVendored("openrig-core")).rejects.toBe(rawFault);
    });

    it("SeatLifecycleService setModel, setMcpServer, and applySpec reject with raw non-Error thrown values", async () => {
      const db = createFullTestDb();
      openedDbs.push(db);
      const composed = composeRigRepository(db);
      const rigRepo = composed.repository;
      const sessionRecords = new SqliteSessionRecords(db);
      const sessionRegistry = new SessionRegistry(sessionRecords);
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const inventory = inventoryOver(db);
      const lifecycleDeps = testLifecycleDeps({
        ...seatPersistence(db),
        ...testSeatStartupPorts(db),
        seatWriter: new SqliteSeatWriter(db, sessionRegistry),
        sessionRecords,
        host: fixedHostEnvironment(),
        inventory,
        rigRepo,
        eventBus,
        tmuxAdapter: stubOf<TmuxAdapter>({}),
      });
      const service = new SeatLifecycleService(lifecycleDeps);
      const rawFault = makeNonErrorFault("raw-lifecycle-fault");
      expect(rawFault instanceof Error).toBe(false);

      vi.spyOn(lifecycleDeps.store.rigRepo, "findRigByIdText").mockImplementation(() => {
        throw rawFault;
      });

      await expect(service.setModel({ seatRef: "lead@r", model: "x", reason: "test" })).rejects.toBe(rawFault);
      await expect(service.setMcpServer({ seatRef: "lead@r", server: "s", state: "on", reason: "test", actor: "a" })).rejects.toBe(rawFault);
      await expect(service.applySpec({ seatRef: "lead@r", yes: false, actor: "a" })).rejects.toBe(rawFault);
    });
  });
});
