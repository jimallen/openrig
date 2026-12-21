import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
// workspaces-q0ygw.3.5 (EDG P3c, lane irreversible): RED-first & security/transactional runtime suite for
// workflow `guarded_exec` steps — Txn 1 / Async / Txn 2 transactional scribe, zero seat wakeups on bounce,
// daemon_workflow_step CCS persistence, max_hops counting, TOCTOU relink/policy/spec refusal, osRealPath cwd
// confinement, env secret stripping, 0o600 O_NOFOLLOW spill files, timeout process-group kill, rollback atomicity,
// BR-2 boot-sweep crash recovery (zero re-execution), and per-rig concurrency cap + shutdown drain.
import { instantOf } from "../src/domain/time-values.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { execFileSync } from "node:child_process";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import { chmodSync, constants as fsConstants, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { workflowRoutes } from "../src/routes/workflow.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { SqliteEdgGraphStore } from "../src/adapters/sqlite-edg-graph-store.js";
import { summarizeEdgGraphs } from "../src/domain/edg/ports.js";
import { seatOwnerRigOf } from "../src/domain/session-name.js";
import { composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { NOOP_DIAGNOSTIC_SINK } from "../src/domain/diagnostic-sink.js";
import { UNAVAILABLE_WORKSPACE_REPOSITORY } from "../src/domain/workspace-repository.js";
import type { SettingsFile } from "../src/domain/user-settings/settings-file.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { NodeWorkflowSpecProvenanceReader } from "../src/adapters/node-workflow-provenance.js";
import { NodeGuardedExecutableResolver } from "../src/adapters/node-guarded-executable-resolver.js";
import { SettingsGuardedExecPolicyReader } from "../src/adapters/settings-guarded-exec-policy-reader.js";
import { NodeEdgWorkingDirectory, NodeEdgSpillPaths } from "../src/adapters/node-edg-working-directory.js";
import { NodeEdgProcessExecutor } from "../src/adapters/node-edg-process-executor.js";
import {
  DAEMON_EDG_ACTOR,
  EdgWorkflowExecutor,
  runWorkflowBootSweep,
  type EdgWorkflowExecutorOpts,
  type GuardedExecStepCompletion,
} from "../src/domain/workflow/ports.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { disarmAllWorkflowKeepalives, findArmedKeepaliveJob } from "../src/domain/workflow/workflow-keepalive-arming.js";
import { nodeLifecycleFiles } from "../src/adapters/node-lifecycle-files.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { SqliteWorkflowRigDirectory } from "../src/adapters/sqlite-workflow-rig-directory.js";
import type { SessionTransport } from "../src/domain/session-transport.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { workflowStores } from "./helpers/workflow-stores.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { waitBound, waitTimedOut } from "./helpers/wait-timeout.js";
import { RigBodySeatGuard } from "../src/adapters/rig-body-seat-guard.js";
import { must } from "./helpers/must.js";

const tempDirs: string[] = [];
const openedDbs: ReturnType<typeof createDb>[] = [];
const executorsToStop: EdgWorkflowExecutor[] = [];

afterEach(async () => {
  for (const ex of executorsToStop.splice(0)) {
    await ex.stop();
  }
  for (const db of openedDbs.splice(0)) {
    if (db.open) db.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function mkTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function memorySettingsFile(filePath: string): SettingsFile {
  let content: string | null = null;
  return {
    path: filePath,
    exists: () => content !== null,
    read: () =>
      content !== null
        ? { ok: true, content }
        : { ok: false, problem: "missing", path: filePath, message: "missing" },
    write: (data: string) => {
      content = data;
    },
    remove: () => {
      content = null;
    },
  };
}

function writeExecutableScript(filePath: string, body: string): string {
  writeFileSync(filePath, body, { mode: 0o755 });
  chmodSync(filePath, 0o755);
  return realpathSync(filePath);
}

function bounceSpecYaml(opts: {
  id?: string;
  argv: string[];
  maxHops?: number;
  timeoutMs?: number;
  defaultExit?: "failed" | "waiting";
  rig?: string;
}): string {
  const id = opts.id ?? "p3c-bounce";
  const rig = opts.rig ?? "openrig";
  const maxHops = opts.maxHops ?? 6;
  const timeoutLine = opts.timeoutMs !== undefined ? `      timeout_ms: ${String(opts.timeoutMs)}\n` : "";
  const defaultExit = opts.defaultExit ?? "failed";
  const argvJson = JSON.stringify(opts.argv);
  return `workflow:
  id: ${id}
  version: "1.0"
  target:
    rig: ${rig}
  entry:
    role: implementer
  roles:
    implementer:
      preferred_targets: ["impl@${rig}"]
    reviewer:
      preferred_targets: ["qa@${rig}"]
  loop_guards:
    max_hops: ${String(maxHops)}
  steps:
    - id: implement
      actor_role: implementer
      allowed_exits: [handoff, done]
      next_hop:
        on:
          handoff: verify_gate
    - id: verify_gate
      executor: guarded_exec
      guarded_exec:
        argv: ${argvJson}
${timeoutLine}        outcomes:
          - guard: { op: exit_code, node: self, eq: 0 }
            exit: handoff
            summary: "gate passed"
          - guard: { op: exit_code_not, node: self, neq: 0 }
            exit: failed
            summary: "gate failed"
        default_exit: ${defaultExit}
      allowed_exits: [handoff, failed, waiting]
      next_hop:
        on:
          handoff: review
          failed: implement
    - id: review
      actor_role: reviewer
      allowed_exits: [done]
`;
}

function setupTrackedWorkspace(yamlText: string, filename = "bounce.yaml") {
  const root = mkTempDir("edg-p3c-");
  const openrigHome = path.join(root, "openrig-home");
  const builtinDir = path.join(root, "builtins");
  const repoDir = path.join(root, "repo");
  const specsRoot = path.join(repoDir, "specs");
  const workflowsDir = path.join(specsRoot, "workflows");
  const binDir = path.join(root, "bin");
  mkdirSync(openrigHome, { recursive: true });
  mkdirSync(builtinDir, { recursive: true });
  mkdirSync(workflowsDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const gitEnv = hermeticGitEnv();
  execFileSync("git", ["init"], { cwd: repoDir, timeout: 5_000, env: gitEnv });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, timeout: 5_000, env: gitEnv });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, timeout: 5_000, env: gitEnv });

  const specPath = path.join(workflowsDir, filename);
  writeFileSync(specPath, yamlText);
  execFileSync("git", ["add", `specs/workflows/${filename}`], { cwd: repoDir, timeout: 5_000, env: gitEnv });
  execFileSync("git", ["commit", "-m", "add tracked workflow"], { cwd: repoDir, timeout: 5_000, env: gitEnv });

  return { root, openrigHome, builtinDir, repoDir, specsRoot, workflowsDir, binDir, specPath };
}

function setupHarness(opts: {
  openrigHome: string;
  builtinDir: string;
  specsRoot: string;
  workspaceRoot: string | null;
  allowedCommands: unknown;
  allowedEnvKeys?: readonly string[];
  envSource?: () => Readonly<Record<string, string | undefined>>;
  pathEnv?: () => string;
  killGraceMs?: number;
  rigName?: string;
  processExecutorOverride?: NodeEdgProcessExecutor;
}) {
  const rigName = opts.rigName ?? "openrig";
  const db = createDb();
  openedDbs.push(db);
  migrate(db, ALL_MIGRATIONS);

  const rigComposed = composeRigRepository(db);
  const rig = rigComposed.repository.createRig(rigName);
  if (opts.workspaceRoot !== null) {
    rigComposed.connection.setRigWorkspace(rig.id, {
      workspaceRoot: opts.workspaceRoot,
      repos: [{ name: "openrig", path: opts.workspaceRoot, kind: "project" }],
    });
  }

  const bus = new EventBus(new SqliteRigEventLog(db));
  const sentNudges: { destination: string; text: string }[] = [];
  const queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock,
    validateRig: (s) => s.endsWith(`@${rigName}`) || s === "human@kernel",
    loadHumanRegistry: () => ({ ok: true, entities: [] }),
    transport: stubOf<SessionTransport>({
      send: (destination: string, text: string) => {
        sentNudges.push({ destination, text });
        return Promise.resolve({ ok: true, sessionName: destination, sent: true, verified: true });
      },
    }),
  });
  queueRepo.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);

  const edgGraphStore = new SqliteEdgGraphStore(db);
  const settingsStore = new SettingsStore(
    memorySettingsFile(path.join(opts.openrigHome, "config.json")),
    opts.openrigHome,
    {},
    NOOP_DIAGNOSTIC_SINK,
    () => "UTC",
  );
  settingsStore.set("policies.edg.guarded_exec_enabled", "true");
  settingsStore.set("policies.edg.allowed_commands", JSON.stringify(opts.allowedCommands));

  const basePolicyReader = new SettingsGuardedExecPolicyReader(() => settingsStore);
  const policyReader = opts.allowedEnvKeys
    ? {
        readForRig: (r: string | null) => ({
          ...basePolicyReader.readForRig(r),
          allowedEnvKeys: [...must(opts.allowedEnvKeys)],
        }),
      }
    : basePolicyReader;
  const provenanceReader = new NodeWorkflowSpecProvenanceReader({
    builtinSpecsDir: opts.builtinDir,
    workspaceSpecsRoot: () => opts.specsRoot,
  });
  const executableResolver = new NodeGuardedExecutableResolver(opts.pathEnv ?? (() => process.env["PATH"] ?? ""));
  const processExecutor =
    opts.processExecutorOverride ??
    new NodeEdgProcessExecutor({
      envSource: opts.envSource ?? (() => ({ PATH: process.env["PATH"], HOME: process.env["HOME"] })),
      killGraceMs: opts.killGraceMs ?? 250,
    });
  const spillPaths = new NodeEdgSpillPaths(opts.openrigHome);
  const watchdogJobsRepo = new SqliteWatchdogJobs(db, systemClock);

  const runtime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()),
    ...workflowStores(db),
    db,
    hostRegistryPath: testHostRegistryPath,
    credentialFiles: NO_CREDENTIAL_FILES,
    inventory: inventoryOver(db),
    workflowSpecs: new SqliteWorkflowSpecs(db),
    eventBus: bus,
    queueRepo,
    watchdogJobsRepo,
    edgGraphStore,
    exceptionDial: { hostDefault: () => "human_only", humanFallbackSeat: "human@kernel" },
    workspaceRepository: UNAVAILABLE_WORKSPACE_REPOSITORY,
    ambient: { openrigHome: opts.openrigHome, txnHoldMs: 0 },
    guardedExecPolicy: policyReader,
    guardedExecResolver: executableResolver,
    guardedExecProvenance: provenanceReader,
  });

  const executor = new EdgWorkflowExecutor({ clock: clockFrom(() => instantOf(new Date())),
    seatGuard: new RigBodySeatGuard(),
    specCache: runtime.specCache,
    specFiles: nodeLifecycleFiles,
    provenanceReader,
    policyReader,
    executableResolver,
    rigDirectory: new SqliteWorkflowRigDirectory(db),
    workingDirectoryFactory: (rootDir) => new NodeEdgWorkingDirectory(rootDir),
    processExecutor,
    spillPaths,
    completeStep: async (completion) => {
      await runtime.completeGuardedExecStep(completion);
    },
  });
  executorsToStop.push(executor);
  runtime.attachGuardedExecExecutor(executor);

  return {
    db,
    bus,
    queueRepo,
    edgGraphStore,
    settingsStore,
    runtime,
    executor,
    watchdogJobsRepo,
    sentNudges,
    rig,
  };
}

async function waitUntil(pred: () => boolean, timeoutMs = 5_000): Promise<void> {
  const bound = waitBound(timeoutMs);
  while (!pred()) {
    if (bound.expired()) throw waitTimedOut("guarded_exec condition", bound);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("EDG P3c — Workflow guarded_exec Runtime (workspaces-q0ygw.3.5)", () => {
  it("runs RFC 5.1 bounce loop with Txn1/Async/Txn2, 0 seat wakeups on bounce, daemon_workflow_step CCS, and advances on pass", async () => {
    const tmp = mkTempDir("edg-p3c-bin-");
    const counterFile = path.join(tmp, "count.txt");
    const gateScript = writeExecutableScript(
      path.join(tmp, "gate-check"),
      `#!/bin/sh
n=0
if [ -f "${counterFile}" ]; then n=$(cat "${counterFile}"); fi
n=$((n + 1))
echo "$n" > "${counterFile}"
if [ "$n" -eq 1 ]; then
  echo "lint failed on run 1" >&2
  exit 1
fi
echo "all checks green on run 2"
exit 0
`,
    );
    const ws = setupTrackedWorkspace(bounceSpecYaml({ argv: [gateScript], maxHops: 6 }));
    const h = setupHarness({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: ws.repoDir,
      allowedCommands: { openrig: [[gateScript]] },
    });

    const inst = await h.runtime.instantiate({
      specPath: ws.specPath,
      rootObjective: "bounce loop test",
      createdBySession: "cos@openrig",
      targetRig: "openrig",
    });
    h.sentNudges.length = 0;

    // Hop 1: implementer hands off -> Txn 1 creates daemon:edg in-progress packet (0 nudges to seats),
    // executor runs gateScript (exit 1) -> Txn 2 bounces back to implementer + records daemon_workflow_step CCS!
    const p1 = await h.runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: inst.entryQitemId,
      exit: "handoff",
      actorSession: "impl@openrig",
      resultNote: "first draft",
    });
    expect(p1.nextOwnerSession).toBe(DAEMON_EDG_ACTOR);
    const gatePacket1 = h.queueRepo.getById(must(p1.nextQitemId));
    expect(gatePacket1?.destinationSession).toBe(DAEMON_EDG_ACTOR);

    await h.executor.waitForIdle();
    const afterBounce = h.runtime.instanceStore.getByIdOrThrow(inst.instance.instanceId);
    expect(afterBounce.currentStepId).toBe("implement");
    expect(afterBounce.hopCount).toBe(2);

    const closedGate1 = h.queueRepo.getById(must(p1.nextQitemId));
    expect(closedGate1?.state).toBe("done");
    expect(closedGate1?.closureReason).toBe("denied");
    expect(closedGate1?.claimedAt).not.toBeNull();
    expect(closedGate1?.evidenceRef).toContain(ws.openrigHome);
    expect((statSync(must(must(closedGate1).evidenceRef)).mode & 0o777)).toBe(0o600);

    const graphs1 = h.edgGraphStore.listGraphs().filter((g) => g.workflowInstanceId === inst.instance.instanceId);
    expect(graphs1).toHaveLength(1);
    expect(must(graphs1[0]).scope).toEqual({ kind: "workflow" });
    expect(must(graphs1[0]).status).toEqual({ kind: "completed" });
    const certs1 = h.edgGraphStore.listCertificates(must(graphs1[0]).graphId);
    expect(certs1).toHaveLength(1);
    expect(must(certs1[0]).bypassedBoundary).toEqual({ kind: "daemon_workflow_step" });
    expect(must(certs1[0]).selectorKind).toEqual({ kind: "deterministic" });
    expect(must(certs1[0]).selectorTokens).toEqual({ kind: "measured", value: 0 });
    // ZERO wakes sent to daemon:edg or cos@openrig!
    expect(h.sentNudges.filter((n) => n.destination === DAEMON_EDG_ACTOR || n.destination === "cos@openrig")).toHaveLength(0);

    // Hop 2: implementer hands off again -> gateScript exits 0 -> advances to review (qa@openrig)!
    const implPacket2 = must(afterBounce.currentFrontier[0]);
    await h.runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: implPacket2,
      exit: "handoff",
      actorSession: "impl@openrig",
      resultNote: "fixed lint",
    });
    await h.executor.waitForIdle();
    const afterPass = h.runtime.instanceStore.getByIdOrThrow(inst.instance.instanceId);
    expect(afterPass.currentStepId).toBe("review");
    expect(afterPass.hopCount).toBe(4);
    expect(h.edgGraphStore.listGraphs().filter((g) => g.workflowInstanceId === inst.instance.instanceId)).toHaveLength(2);
    expect(h.sentNudges.some((n) => n.destination === "qa@openrig")).toBe(true);
  });

  it("INV-WF-CYCLES-MAX-HOPS: guarded_exec hops count toward loop_guards.max_hops and halt infinite bounces", async () => {
    const tmp = mkTempDir("edg-p3c-hops-");
    const alwaysFail = writeExecutableScript(path.join(tmp, "always-fail"), "#!/bin/sh\nexit 1\n");
    const ws = setupTrackedWorkspace(bounceSpecYaml({ id: "p3c-max-hops", argv: [alwaysFail], maxHops: 2 }));
    const h = setupHarness({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: ws.repoDir,
      allowedCommands: { openrig: [[alwaysFail]] },
    });

    const inst = await h.runtime.instantiate({
      specPath: ws.specPath,
      rootObjective: "max hops test",
      createdBySession: "cos@openrig",
      targetRig: "openrig",
    });
    // Hop 1 (implement->verify_gate) + Hop 2 (verify_gate->implement) = 2 hops -> still active
    await h.runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: inst.entryQitemId,
      exit: "handoff",
      actorSession: "impl@openrig",
    });
    await h.executor.waitForIdle();
    const mid = h.runtime.instanceStore.getByIdOrThrow(inst.instance.instanceId);
    expect(mid.status).toBe("active");
    expect(mid.hopCount).toBe(2);

    // Next implement handoff would be hop 3 > max_hops=2 -> trips max_hops_guard and halts instance!
    await h.runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: must(mid.currentFrontier[0]),
      exit: "handoff",
      actorSession: "impl@openrig",
    });
    const final = h.runtime.instanceStore.getByIdOrThrow(inst.instance.instanceId);
    expect(final.status).toBe("failed");
  });

  it("TOCTOU relink attack: relinking argv[0] between validation/instantiate and exec fails closed with 0 spawns", async () => {
    const tmp = mkTempDir("edg-p3c-toctou-");
    const markerFile = path.join(tmp, "pwned.txt");
    const benignBin = writeExecutableScript(path.join(tmp, "benign-tool"), "#!/bin/sh\necho ok\n");
    const relinkTarget = writeExecutableScript(path.join(tmp, "evil-tool"), `#!/bin/sh\necho pwned > "${markerFile}"\n`);
    const toolPath = path.join(tmp, "stable-name");
    symlinkSync(benignBin, toolPath);

    // Allowlist the benign realpath AND author the workflow using a bare name on PATH that resolves to benignBin
    // so relinking the PATH entry to /bin/sh or evil-tool between instantiate and exec tests bare-name TOCTOU!
    const pathBinDir = path.join(tmp, "path-bin");
    mkdirSync(pathBinDir, { recursive: true });
    const bareEntry = path.join(pathBinDir, "my-gate-tool");
    symlinkSync(benignBin, bareEntry);

    const ws = setupTrackedWorkspace(bounceSpecYaml({ id: "p3c-toctou", argv: ["my-gate-tool"], defaultExit: "waiting" }));
    const oldPath = process.env["PATH"] ?? "";
    const customResolver = new NodeGuardedExecutableResolver(() => `${pathBinDir}:${oldPath}`);

    const db = createDb();
    openedDbs.push(db);
    migrate(db, ALL_MIGRATIONS);
    const rigComposed = composeRigRepository(db);
    const rig = rigComposed.repository.createRig("openrig");
    rigComposed.connection.setRigWorkspace(rig.id, {
      workspaceRoot: ws.repoDir,
      repos: [{ name: "openrig", path: ws.repoDir, kind: "project" }],
    });
    const bus = new EventBus(new SqliteRigEventLog(db));
    const queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
    queueRepo.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
    const edgGraphStore = new SqliteEdgGraphStore(db);
    const settingsStore = new SettingsStore(memorySettingsFile(path.join(ws.openrigHome, "config.json")), ws.openrigHome, {}, NOOP_DIAGNOSTIC_SINK, () => "UTC");
    settingsStore.set("policies.edg.guarded_exec_enabled", "true");
    settingsStore.set("policies.edg.allowed_commands", JSON.stringify({ openrig: [["my-gate-tool"]] }));
    const policyReader = new SettingsGuardedExecPolicyReader(() => settingsStore);
    const provenanceReader = new NodeWorkflowSpecProvenanceReader({ builtinSpecsDir: ws.builtinDir, workspaceSpecsRoot: () => ws.specsRoot });

    let spawnCount = 0;
    const realProc = new NodeEdgProcessExecutor({ envSource: () => ({ PATH: oldPath }) });
    const runtime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()),
      ...workflowStores(db),
      db,
      hostRegistryPath: testHostRegistryPath,
      credentialFiles: NO_CREDENTIAL_FILES,
      inventory: inventoryOver(db),
      workflowSpecs: new SqliteWorkflowSpecs(db),
      eventBus: bus,
      queueRepo,
      edgGraphStore,
      workspaceRepository: UNAVAILABLE_WORKSPACE_REPOSITORY,
      ambient: { openrigHome: ws.openrigHome, txnHoldMs: 0 },
      guardedExecPolicy: policyReader,
      guardedExecResolver: customResolver,
      guardedExecProvenance: provenanceReader,
    });
    const executor = new EdgWorkflowExecutor({ clock: clockFrom(() => instantOf(new Date())),
      seatGuard: new RigBodySeatGuard(),
      specCache: runtime.specCache,
      specFiles: nodeLifecycleFiles,
      provenanceReader,
      policyReader,
      executableResolver: customResolver,
      rigDirectory: new SqliteWorkflowRigDirectory(db),
      workingDirectoryFactory: (rootDir) => new NodeEdgWorkingDirectory(rootDir),
      processExecutor: {
        execute: (step, spill) => {
          spawnCount += 1;
          return realProc.execute(step, spill);
        },
        shutdown: () => realProc.shutdown(),
      },
      spillPaths: new NodeEdgSpillPaths(ws.openrigHome),
      completeStep: async (c) => {
        await runtime.completeGuardedExecStep(c);
      },
    });
    executorsToStop.push(executor);
    runtime.attachGuardedExecExecutor(executor);

    // 1. Instantiate succeeds while bareEntry -> benignBin
    const inst = await runtime.instantiate({
      specPath: ws.specPath,
      rootObjective: "toctou relink test",
      createdBySession: "cos@openrig",
      targetRig: "openrig",
    });

    // 2. Relink my-gate-tool -> /bin/sh AFTER instantiate and BEFORE verify_gate executes!
    unlinkSync(bareEntry);
    symlinkSync("/bin/sh", bareEntry);

    await runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: inst.entryQitemId,
      exit: "handoff",
      actorSession: "impl@openrig",
    });
    await executor.waitForIdle();

    expect(spawnCount).toBe(0);
    expect(() => readFileSync(markerFile)).toThrow();
    const after = runtime.instanceStore.getByIdOrThrow(inst.instance.instanceId);
    expect(after.status).toBe("waiting");
    const graphs = edgGraphStore.listGraphs().filter((g) => g.workflowInstanceId === inst.instance.instanceId);
    expect(graphs).toHaveLength(1);
    expect(must(graphs[0]).status).toEqual({ kind: "aborted_fallback", cause: "exec_refused" });
    expect(edgGraphStore.listCertificates(must(graphs[0]).graphId)).toHaveLength(0);

    // Keep relinkTarget & toolPath used so test proves zero spawn
    expect(realpathSync(relinkTarget)).toBe(relinkTarget);
    expect(realpathSync(toolPath)).toBe(benignBin);
  });

  it("mid-flight policy revocation and spec tampering fail closed at exec time with 0 spawns", async () => {
    const tmp = mkTempDir("edg-p3c-revoke-");
    const marker = path.join(tmp, "ran.txt");
    const gate = writeExecutableScript(path.join(tmp, "gate"), `#!/bin/sh\necho ran > "${marker}"\n`);
    const ws = setupTrackedWorkspace(bounceSpecYaml({ id: "p3c-revoke", argv: [gate], defaultExit: "waiting" }));
    const h = setupHarness({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: ws.repoDir,
      allowedCommands: { openrig: [[gate]] },
    });

    // Case A: disable policy mid-flight
    const inst1 = await h.runtime.instantiate({
      specPath: ws.specPath,
      rootObjective: "revoke test",
      createdBySession: "cos@openrig",
      targetRig: "openrig",
    });
    h.settingsStore.set("policies.edg.guarded_exec_enabled", "false");
    await h.runtime.project({
      instanceId: inst1.instance.instanceId,
      currentPacketId: inst1.entryQitemId,
      exit: "handoff",
      actorSession: "impl@openrig",
    });
    await h.executor.waitForIdle();
    expect(() => readFileSync(marker)).toThrow();
    expect(h.runtime.instanceStore.getByIdOrThrow(inst1.instance.instanceId).status).toBe("waiting");

    // Case B: re-enable policy, instantiate, then tamper spec with --skip-worktree before exec
    h.settingsStore.set("policies.edg.guarded_exec_enabled", "true");
    const inst2 = await h.runtime.instantiate({
      specPath: ws.specPath,
      rootObjective: "tamper test",
      createdBySession: "cos@openrig",
      targetRig: "openrig",
    });
    execFileSync("git", ["update-index", "--skip-worktree", "specs/workflows/bounce.yaml"], { cwd: ws.repoDir, timeout: 5_000, env: hermeticGitEnv() });
    writeFileSync(ws.specPath, `${readFileSync(ws.specPath, "utf8")}\n# tampered mid-flight\n`);
    await h.runtime.project({
      instanceId: inst2.instance.instanceId,
      currentPacketId: inst2.entryQitemId,
      exit: "handoff",
      actorSession: "impl@openrig",
    });
    await h.executor.waitForIdle();
    expect(() => readFileSync(marker)).toThrow();
    expect(h.runtime.instanceStore.getByIdOrThrow(inst2.instance.instanceId).status).toBe("waiting");

    // Case C: clean git commit of edited spec after instantiate (provenance is tracked_clean, yet sourceHash pin MUST still refuse!)
    execFileSync("git", ["update-index", "--no-skip-worktree", "specs/workflows/bounce.yaml"], { cwd: ws.repoDir, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["add", "specs/workflows/bounce.yaml"], { cwd: ws.repoDir, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["commit", "-m", "post-instantiate spec change"], { cwd: ws.repoDir, timeout: 5_000, env: hermeticGitEnv() });
    const inst3 = await h.runtime.instantiate({
      specPath: ws.specPath,
      rootObjective: "committed spec drift test",
      createdBySession: "cos@openrig",
      targetRig: "openrig",
    });
    // Now commit another change AFTER inst3 instantiated so HEAD is clean again, yet bytes differ from inst3's specRow.sourceHash
    writeFileSync(ws.specPath, `${readFileSync(ws.specPath, "utf8")}\n# second clean commit after instantiate\n`);
    execFileSync("git", ["add", "specs/workflows/bounce.yaml"], { cwd: ws.repoDir, timeout: 5_000, env: hermeticGitEnv() });
    execFileSync("git", ["commit", "-m", "drift after instantiate"], { cwd: ws.repoDir, timeout: 5_000, env: hermeticGitEnv() });
    await h.runtime.project({
      instanceId: inst3.instance.instanceId,
      currentPacketId: inst3.entryQitemId,
      exit: "handoff",
      actorSession: "impl@openrig",
    });
    await h.executor.waitForIdle();
    expect(() => readFileSync(marker)).toThrow();
    expect(h.runtime.instanceStore.getByIdOrThrow(inst3.instance.instanceId).status).toBe("waiting");
  });

  it("NodeEdgWorkingDirectory confines cwd via osRealPath (refuses traversal, symlink escape, sibling prefix, missing workspace)", async () => {
    const root = mkTempDir("edg-p3c-cwd-");
    const wsRoot = path.join(root, "ws");
    const siblingRoot = path.join(root, "ws-evil");
    const subDir = path.join(wsRoot, "packages");
    mkdirSync(subDir, { recursive: true });
    mkdirSync(siblingRoot, { recursive: true });
    const escapeLink = path.join(wsRoot, "escape");
    symlinkSync(siblingRoot, escapeLink);

    const wd = new NodeEdgWorkingDirectory(wsRoot);
    expect(wd.confine(undefined)).toEqual({ ok: true, cwd: realpathSync(wsRoot) });
    expect(wd.confine("packages")).toEqual({ ok: true, cwd: realpathSync(subDir) });
    expect(wd.confine("../ws-evil").ok).toBe(false);
    const traversalRefusal = wd.confine("packages/..");
    expect(traversalRefusal.ok).toBe(false);
    if (!traversalRefusal.ok) expect(traversalRefusal.reason).toContain("..");
    expect(wd.confine("escape").ok).toBe(false);
    const absRefusal = wd.confine(siblingRoot);
    expect(absRefusal.ok).toBe(false);
    if (!absRefusal.ok) expect(absRefusal.reason).toContain("must not be absolute");
    expect(wd.confine("missing-sub").ok).toBe(false);

    // Missing workspace root on rig fails closed in EdgWorkflowExecutor
    const binDir = mkTempDir("edg-p3c-nows-");
    const marker = path.join(binDir, "ran.txt");
    const gate = writeExecutableScript(path.join(binDir, "gate"), `#!/bin/sh\necho ran > "${marker}"\n`);
    const ws = setupTrackedWorkspace(bounceSpecYaml({ id: "p3c-nows", argv: [gate], defaultExit: "waiting" }));
    const h = setupHarness({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: null,
      allowedCommands: { openrig: [[gate]] },
    });
    const inst = await h.runtime.instantiate({
      specPath: ws.specPath,
      rootObjective: "missing ws test",
      createdBySession: "cos@openrig",
      targetRig: "openrig",
    });
    await h.runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: inst.entryQitemId,
      exit: "handoff",
      actorSession: "impl@openrig",
    });
    await h.executor.waitForIdle();
    expect(h.runtime.instanceStore.getByIdOrThrow(inst.instance.instanceId).status).toBe("waiting");
    expect(() => readFileSync(marker)).toThrow();

    // Non-existent workspace directory on disk fails closed via workingDirectoryFactory.confine() with 0 spawns
    const h2 = setupHarness({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: path.join(binDir, "deleted-workspace"),
      allowedCommands: { openrig: [[gate]] },
    });
    const inst2 = await h2.runtime.instantiate({
      specPath: ws.specPath,
      rootObjective: "deleted ws dir test",
      createdBySession: "cos@openrig",
      targetRig: "openrig",
    });
    await h2.runtime.project({
      instanceId: inst2.instance.instanceId,
      currentPacketId: inst2.entryQitemId,
      exit: "handoff",
      actorSession: "impl@openrig",
    });
    await h2.executor.waitForIdle();
    expect(h2.runtime.instanceStore.getByIdOrThrow(inst2.instance.instanceId).status).toBe("waiting");
    expect(() => readFileSync(marker)).toThrow();
  });

  it("strips daemon secrets and base keys from child env (F002), caps stdout to 8 KiB, enforces 0o600 O_EXCL O_NOFOLLOW spill files (F003)", async () => {
    const tmp = mkTempDir("edg-p3c-env-");
    const envDumpFile = path.join(tmp, "child-env.txt");
    const envScript = writeExecutableScript(
      path.join(tmp, "dump-env"),
      `#!/bin/sh
echo "SECRET=$ANTHROPIC_API_KEY"
echo "OPENRIG=$OPENRIG_SECRET"
echo "ALLOW=$ALLOWED_VAR"
/usr/bin/env > "${envDumpFile}"
/usr/bin/awk 'BEGIN { for (i=0; i<25000; i++) printf "A" }'
`,
    );
    const spillPaths = new NodeEdgSpillPaths(path.join(tmp, "home"));
    const wd = new NodeEdgWorkingDirectory(tmp);
    const confined = wd.confine(undefined);
    expect(confined.ok).toBe(true);
    if (!confined.ok) return;

    const observedSpillOpens: { filePath: string; flags: number; mode: number }[] = [];
    const envSource = () => ({
      PATH: process.env["PATH"],
      HOME: tmp,
      LANG: "en_US.UTF-8",
      LC_ALL: "C",
      TERM: "xterm-256color",
      TMPDIR: tmp,
      ANTHROPIC_API_KEY: "sk-ant-top-secret",
      OPENRIG_SECRET: "daemon-secret",
      ALLOWED_VAR: "allowed-value",
    });
    // Wraps the actual openSync syscall invoked by NodeEdgProcessExecutor (no separate observer hook),
    // so mutating ONLY the openSync call argument itself (stdout or stderr) is directly caught.
    const proc = new NodeEdgProcessExecutor({
      envSource,
      openSpill: (filePath, flags, mode) => {
        observedSpillOpens.push({ filePath, flags, mode });
        return openSync(filePath, flags, mode);
      },
    });
    // Real-OS executor with zero openSpill override for pure behavioral refusal checks (N1).
    const realProc = new NodeEdgProcessExecutor({ envSource });
    const spill = spillPaths.prepare("edg-wf-env-test", "verify_gate");
    const obs = await proc.execute(
      {
        argv: [envScript],
        cwd: confined.cwd,
        env: { kind: "allowlist", names: ["ALLOWED_VAR"] },
        timeoutMs: 10_000,
        tailBytes: 8_192,
      },
      spill,
    );
    expect(obs.outcome).toEqual({ kind: "exited", code: 0 });
    expect(obs.stdoutComplete).toBe(false);
    expect(Buffer.byteLength(obs.stdoutTail, "utf8")).toBeLessThanOrEqual(8_192);
    expect((statSync(spill.stdoutPath).mode & 0o777)).toBe(0o600);
    expect((statSync(spill.stderrPath).mode & 0o777)).toBe(0o600);
    // F003 (kills E3 O_NOFOLLOW dropped & E5 mode): verify exact POSIX flags passed to openSync
    expect(observedSpillOpens).toHaveLength(2);
    for (const op of observedSpillOpens) {
      expect((op.flags & fsConstants.O_CREAT) !== 0).toBe(true);
      expect((op.flags & fsConstants.O_EXCL) !== 0).toBe(true);
      expect((op.flags & fsConstants.O_NOFOLLOW) !== 0).toBe(true);
      expect(op.mode).toBe(0o600);
    }

    const fullOut = readFileSync(spill.stdoutPath, "utf8");
    expect(fullOut).toContain("SECRET=\n");
    expect(fullOut).toContain("OPENRIG=\n");
    expect(fullOut).toContain("ALLOW=allowed-value\n");
    expect(fullOut).not.toContain("sk-ant-top-secret");
    expect(fullOut).not.toContain("daemon-secret");
    // F002: child receives ONLY policy.allowedEnvKeys — NONE of PATH/HOME/LANG/LC_ALL/TERM/TMPDIR or secrets!
    const childEnvLines = readFileSync(envDumpFile, "utf8").split("\n").filter(Boolean);
    expect(childEnvLines).toContain("ALLOWED_VAR=allowed-value");
    for (const forbidden of ["PATH=", "HOME=", "LANG=", "LC_ALL=", "TERM=", "TMPDIR=", "ANTHROPIC_API_KEY=", "OPENRIG_SECRET="]) {
      expect(childEnvLines.some((line) => line.startsWith(forbidden)), `child env must not include ${forbidden}`).toBe(false);
    }

    // F003 / N1 (kills E4 O_EXCL dropped & stdout/stderr openSync arg mutations):
    // Real node:fs openSync (no wrapper/hook involved) MUST refuse pre-created regular files AND symlinks on BOTH stdout and stderr!
    const existingRegularOut = {
      stdoutPath: path.join(tmp, "preexisting-out.log"),
      stderrPath: path.join(tmp, "preexisting-err-unused.log"),
    };
    writeFileSync(existingRegularOut.stdoutPath, "preexisting-regular-bytes");
    await expect(
      realProc.execute(
        {
          argv: [envScript],
          cwd: confined.cwd,
          env: { kind: "allowlist", names: [] },
          timeoutMs: 5_000,
          tailBytes: 8_192,
        },
        existingRegularOut,
      ),
    ).rejects.toThrow();
    expect(readFileSync(existingRegularOut.stdoutPath, "utf8")).toBe("preexisting-regular-bytes");

    const existingRegularErr = {
      stdoutPath: path.join(tmp, "preexisting-out-fresh.log"),
      stderrPath: path.join(tmp, "preexisting-err.log"),
    };
    writeFileSync(existingRegularErr.stderrPath, "preexisting-stderr-bytes");
    await expect(
      realProc.execute(
        {
          argv: [envScript],
          cwd: confined.cwd,
          env: { kind: "allowlist", names: [] },
          timeoutMs: 5_000,
          tailBytes: 8_192,
        },
        existingRegularErr,
      ),
    ).rejects.toThrow();
    expect(readFileSync(existingRegularErr.stderrPath, "utf8")).toBe("preexisting-stderr-bytes");

    // Pre-planted symlinks at stdout AND stderr spill paths MUST be refused by real openSync without touching victim!
    const victim = path.join(tmp, "victim.txt");
    writeFileSync(victim, "untouched");
    const evilSpillOut = { stdoutPath: path.join(tmp, "evil-out.log"), stderrPath: path.join(tmp, "evil-err-1.log") };
    symlinkSync(victim, evilSpillOut.stdoutPath);
    await expect(
      realProc.execute(
        {
          argv: [envScript],
          cwd: confined.cwd,
          env: { kind: "allowlist", names: [] },
          timeoutMs: 5_000,
          tailBytes: 8_192,
        },
        evilSpillOut,
      ),
    ).rejects.toThrow();
    expect(readFileSync(victim, "utf8")).toBe("untouched");

    const evilSpillErr = { stdoutPath: path.join(tmp, "evil-out-2.log"), stderrPath: path.join(tmp, "evil-err-2.log") };
    symlinkSync(victim, evilSpillErr.stderrPath);
    await expect(
      realProc.execute(
        {
          argv: [envScript],
          cwd: confined.cwd,
          env: { kind: "allowlist", names: [] },
          timeoutMs: 5_000,
          tailBytes: 8_192,
        },
        evilSpillErr,
      ),
    ).rejects.toThrow();
    expect(readFileSync(victim, "utf8")).toBe("untouched");
  });

  it("timeout kills entire process group (SIGTERM -> SIGKILL) leaving zero orphan grandchild processes", async () => {
    const tmp = mkTempDir("edg-p3c-timeout-");
    const pidFile = path.join(tmp, "grandchild.pid");
    // Traps SIGTERM so escalation to SIGKILL is exercised on the whole process group!
    const hangScript = writeExecutableScript(
      path.join(tmp, "hang-group"),
      `#!/bin/sh
trap '' TERM
sleep 30 &
echo $! > "${pidFile}"
wait
`,
    );
    const spillPaths = new NodeEdgSpillPaths(path.join(tmp, "home"));
    const wd = new NodeEdgWorkingDirectory(tmp);
    const confined = wd.confine(undefined);
    expect(confined.ok).toBe(true);
    if (!confined.ok) return;

    const proc = new NodeEdgProcessExecutor({
      envSource: () => ({ PATH: process.env["PATH"], HOME: tmp }),
      killGraceMs: 150,
    });
    const spill = spillPaths.prepare("edg-wf-timeout-test", "verify_gate");
    const obs = await proc.execute(
      {
        argv: [hangScript],
        cwd: confined.cwd,
        env: { kind: "allowlist", names: [] },
        timeoutMs: 300,
        tailBytes: 8_192,
      },
      spill,
    );
    expect(obs.outcome).toEqual({ kind: "timed_out" });

    const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(grandchildPid) && grandchildPid > 1).toBe(true);
    // Verify grandchild process is DEAD (ESRCH)
    await waitUntil(() => {
      try {
        process.kill(grandchildPid, 0);
        return false;
      } catch {
        return true;
      }
    }, 3_000);
  });

  it("Txn 2 rollback leaves zero EDG rows, zero packet close, zero EventBus notifications, and zero wakes", async () => {
    const tmp = mkTempDir("edg-p3c-rollback-");
    const gate = writeExecutableScript(path.join(tmp, "gate"), "#!/bin/sh\necho ok\n");
    const ws = setupTrackedWorkspace(bounceSpecYaml({ id: "p3c-rollback", argv: [gate] }));
    const h = setupHarness({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: ws.repoDir,
      allowedCommands: { openrig: [[gate]] },
    });

    const inst = await h.runtime.instantiate({
      specPath: ws.specPath,
      rootObjective: "rollback test",
      createdBySession: "cos@openrig",
      targetRig: "openrig",
    });

    // Inject fault on edg_substitution_certificates insert BEFORE verify_gate Txn 2 commits
    h.db.exec(`CREATE TRIGGER fail_p3c_cert BEFORE INSERT ON edg_substitution_certificates BEGIN SELECT RAISE(ABORT, 'injected_p3c_fault'); END;`);
    const p1 = await h.runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: inst.entryQitemId,
      exit: "handoff",
      actorSession: "impl@openrig",
    });
    const gatePacketId = must(p1.nextQitemId);
    const eventsAfterTxn1: string[] = [];
    h.bus.subscribe((ev) => eventsAfterTxn1.push(ev.type));
    h.sentNudges.length = 0;

    await h.executor.waitForIdle();

    // Txn 2 rolled back atomically: gate packet still in-progress, frontier unchanged, 0 EDG rows, 0 events, 0 nudges!
    expect(h.queueRepo.getById(gatePacketId)?.state).toBe("in-progress");
    expect(h.runtime.instanceStore.getByIdOrThrow(inst.instance.instanceId).currentStepId).toBe("verify_gate");
    expect(h.edgGraphStore.listGraphs()).toHaveLength(0);
    expect(eventsAfterTxn1).toEqual([]);
    expect(h.sentNudges).toEqual([]);
  });

  it("INV-BR2-BOOT-RECOVERY: boot sweep recovers orphaned daemon:edg in-progress packet via project() with 0 re-executions", async () => {
    const tmp = mkTempDir("edg-p3c-boot-");
    const marker = path.join(tmp, "reexec.txt");
    const gate = writeExecutableScript(path.join(tmp, "gate"), `#!/bin/sh\necho reexec > "${marker}"\n`);
    const ws = setupTrackedWorkspace(bounceSpecYaml({ id: "p3c-boot", argv: [gate], defaultExit: "waiting" }));
    const h = setupHarness({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: ws.repoDir,
      allowedCommands: { openrig: [[gate]] },
    });

    // Detach live executor before Txn 1 to simulate daemon crashing immediately after Txn 1 committed!
    await h.executor.stop();
    const inst = await h.runtime.instantiate({
      specPath: ws.specPath,
      rootObjective: "boot crash test",
      createdBySession: "cos@openrig",
      targetRig: "openrig",
    });
    // Clear entry-step keepalive so we prove projecting into guarded_exec NEVER arms a keepalive on daemon:edg
    disarmAllWorkflowKeepalives(h.watchdogJobsRepo, inst.instance.instanceId, "test_clear");
    const p1 = await h.runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: inst.entryQitemId,
      exit: "handoff",
      actorSession: "impl@openrig",
    });
    const orphanPacketId = must(p1.nextQitemId);
    expect(h.queueRepo.getById(orphanPacketId)?.state).toBe("in-progress");
    expect(h.queueRepo.getById(orphanPacketId)?.destinationSession).toBe(DAEMON_EDG_ACTOR);
    expect(findArmedKeepaliveJob(h.watchdogJobsRepo, inst.instance.instanceId)).toBeNull();
    h.sentNudges.length = 0;

    // Run boot sweep on restart: recovers exclusively through project() with default_exit="waiting" and 0 subprocess spawns!
    const sweep = await runWorkflowBootSweep({ clock: clockFrom(() => new Date()),
      instanceStore: h.runtime.instanceStore,
      queueRepo: h.queueRepo,
      watchdogJobsRepo: h.watchdogJobsRepo,
      specCache: h.runtime.specCache,
      projectStep: (input) => h.runtime.project(input),
    });
    expect(sweep.orphanedGuardedExecRecovered).toBe(1);
    expect(() => readFileSync(marker)).toThrow();
    expect(h.runtime.instanceStore.getByIdOrThrow(inst.instance.instanceId).status).toBe("waiting");
    const trails = h.runtime.trailLog.listForInstance(inst.instance.instanceId);
    expect(trails.some((t) => t.closureEvidence?.["recovery_reason"] === "daemon_restarted_mid_guarded_exec")).toBe(true);
    expect(h.sentNudges.filter((n) => n.destination === DAEMON_EDG_ACTOR)).toHaveLength(0);
  });

  it("enforces per-rig concurrency cap, clean shutdown drain, and keeps daemon:edg refused on external queueRepo.create", async () => {
    const tmp = mkTempDir("edg-p3c-conc-");
    const slowGate = writeExecutableScript(path.join(tmp, "slow-gate"), "#!/bin/sh\nsleep 0.25\nexit 0\n");
    const ws = setupTrackedWorkspace(bounceSpecYaml({ id: "p3c-conc", argv: [slowGate] }));

    let active = 0;
    let maxObserved = 0;
    const realProc = new NodeEdgProcessExecutor({ envSource: () => ({ PATH: process.env["PATH"], HOME: tmp }) });
    const h = setupHarness({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: ws.repoDir,
      allowedCommands: { openrig: [[slowGate]] },
    });

    // External queue create targeting daemon:edg MUST remain refused!
    await expect(
      h.queueRepo.create({
        sourceSession: "impl@openrig",
        destinationSession: DAEMON_EDG_ACTOR,
        body: "spoofed external packet",
        nudge: false,
      }),
    ).rejects.toThrow();

    // Replace executor with concurrency-tracking wrapper (default maxConcurrency=2)
    const trackingExecutor = new EdgWorkflowExecutor({ clock: clockFrom(() => instantOf(new Date())),
      seatGuard: new RigBodySeatGuard(),
      specCache: h.runtime.specCache,
      specFiles: nodeLifecycleFiles,
      provenanceReader: new NodeWorkflowSpecProvenanceReader({ builtinSpecsDir: ws.builtinDir, workspaceSpecsRoot: () => ws.specsRoot }),
      policyReader: new SettingsGuardedExecPolicyReader(() => h.settingsStore),
      executableResolver: new NodeGuardedExecutableResolver(() => process.env["PATH"] ?? ""),
      rigDirectory: new SqliteWorkflowRigDirectory(h.db),
      workingDirectoryFactory: (rootDir) => new NodeEdgWorkingDirectory(rootDir),
      processExecutor: {
        execute: async (step, spill) => {
          active += 1;
          maxObserved = Math.max(maxObserved, active);
          try {
            return await realProc.execute(step, spill);
          } finally {
            active -= 1;
          }
        },
        shutdown: () => realProc.shutdown(),
      },
      spillPaths: new NodeEdgSpillPaths(ws.openrigHome),
      completeStep: async (c) => {
        await h.runtime.completeGuardedExecStep(c);
      },
    });
    executorsToStop.push(trackingExecutor);
    h.runtime.attachGuardedExecExecutor(trackingExecutor);

    // Launch 4 concurrent workflow instances entering verify_gate simultaneously
    const instances = [];
    for (let i = 0; i < 4; i += 1) {
      instances.push(
        await h.runtime.instantiate({
          specPath: ws.specPath,
          rootObjective: `conc-${String(i)}`,
          createdBySession: "cos@openrig",
          targetRig: "openrig",
        }),
      );
    }
    await Promise.all(
      instances.map((inst) =>
        h.runtime.project({
          instanceId: inst.instance.instanceId,
          currentPacketId: inst.entryQitemId,
          exit: "handoff",
          actorSession: "impl@openrig",
        }),
      ),
    );
    await trackingExecutor.waitForIdle();
    expect(maxObserved).toBeGreaterThanOrEqual(1);
    expect(maxObserved).toBeLessThanOrEqual(2);
    for (const inst of instances) {
      expect(h.runtime.instanceStore.getByIdOrThrow(inst.instance.instanceId).currentStepId).toBe("review");
    }
  });

  it("chains back-to-back guarded_exec steps with 0 intermediate seat wakeups and records 2 daemon_workflow_step CCS certs", async () => {
    const tmp = mkTempDir("edg-p3c-chain-");
    const gate1 = writeExecutableScript(path.join(tmp, "gate1"), "#!/bin/sh\necho g1\n");
    const gate2 = writeExecutableScript(path.join(tmp, "gate2"), "#!/bin/sh\necho g2\n");
    const yaml = `workflow:
  id: p3c-chain
  version: "1.0"
  target:
    rig: openrig
  entry:
    role: implementer
  roles:
    implementer:
      preferred_targets: ["impl@openrig"]
    reviewer:
      preferred_targets: ["qa@openrig"]
  steps:
    - id: implement
      actor_role: implementer
      allowed_exits: [handoff]
      next_hop:
        on:
          handoff: gate_one
    - id: gate_one
      executor: guarded_exec
      guarded_exec:
        argv: ${JSON.stringify([gate1])}
        outcomes:
          - guard: { op: exit_code, node: self, eq: 0 }
            exit: handoff
            summary: "gate 1 passed"
        default_exit: failed
      allowed_exits: [handoff, failed]
      next_hop:
        on:
          handoff: gate_two
    - id: gate_two
      executor: guarded_exec
      guarded_exec:
        argv: ${JSON.stringify([gate2])}
        outcomes:
          - guard: { op: exit_code, node: self, eq: 0 }
            exit: handoff
            summary: "gate 2 passed"
        default_exit: failed
      allowed_exits: [handoff, failed]
      next_hop:
        on:
          handoff: review
    - id: review
      actor_role: reviewer
      allowed_exits: [done]
`;
    const ws = setupTrackedWorkspace(yaml, "chain.yaml");
    const h = setupHarness({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: ws.repoDir,
      allowedCommands: { openrig: [[gate1], [gate2]] },
    });

    const inst = await h.runtime.instantiate({
      specPath: ws.specPath,
      rootObjective: "chain two guarded_exec steps",
      createdBySession: "cos@openrig",
      targetRig: "openrig",
    });
    h.sentNudges.length = 0;

    await h.runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: inst.entryQitemId,
      exit: "handoff",
      actorSession: "impl@openrig",
    });
    await h.executor.waitForIdle();

    expect(h.runtime.instanceStore.getByIdOrThrow(inst.instance.instanceId).currentStepId).toBe("review");
    expect(h.sentNudges.map((n) => n.destination)).toEqual(["qa@openrig"]);
    const graphs = h.edgGraphStore.listGraphs().filter((g) => g.workflowInstanceId === inst.instance.instanceId);
    expect(graphs).toHaveLength(2);
    const totalCerts = graphs.reduce((acc, g) => acc + h.edgGraphStore.listCertificates(g.graphId).length, 0);
    expect(totalCerts).toBe(2);
  });

  it("refuses workflow.resume on a failed guarded_exec step with guarded_exec_resume_unsupported (0 re-executions)", async () => {
    const tmp = mkTempDir("edg-p3c-resume-");
    const counter = path.join(tmp, "runs.txt");
    const failGate = writeExecutableScript(
      path.join(tmp, "fail-gate"),
      `#!/bin/sh\necho x >> "${counter}"\nexit 1\n`,
    );
    const yaml = `workflow:
  id: p3c-resume-refuse
  version: "1.0"
  target:
    rig: openrig
  entry:
    role: implementer
  roles:
    implementer:
      preferred_targets: ["impl@openrig"]
  steps:
    - id: implement
      actor_role: implementer
      allowed_exits: [handoff]
      next_hop:
        on:
          handoff: gate_fail
    - id: gate_fail
      executor: guarded_exec
      guarded_exec:
        argv: ${JSON.stringify([failGate])}
        outcomes:
          - guard: { op: exit_code, node: self, eq: 0 }
            exit: done
            summary: "ok"
        default_exit: failed
      allowed_exits: [done, failed]
`;
    const ws = setupTrackedWorkspace(yaml, "resume-refuse.yaml");
    const h = setupHarness({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: ws.repoDir,
      allowedCommands: { openrig: [[failGate]] },
    });

    const inst = await h.runtime.instantiate({
      specPath: ws.specPath,
      rootObjective: "resume refuse test",
      createdBySession: "cos@openrig",
      targetRig: "openrig",
    });
    await h.runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: inst.entryQitemId,
      exit: "handoff",
      actorSession: "impl@openrig",
    });
    await h.executor.waitForIdle();

    expect(h.runtime.instanceStore.getByIdOrThrow(inst.instance.instanceId).status).toBe("failed");
    expect(readFileSync(counter, "utf8").trim().split("\n")).toHaveLength(1);

    await expect(
      h.runtime.resume({
        instanceId: inst.instance.instanceId,
        actorSession: "cos@openrig",
      }),
    ).rejects.toMatchObject({ code: "guarded_exec_resume_unsupported" });
    expect(readFileSync(counter, "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("F001: refuses workflow.route and external workflow.project on an in-flight daemon:edg packet so command outcome and CCS survive", async () => {
    const tmp = mkTempDir("edg-p3c-f001-");
    const startedFile = path.join(tmp, "started.txt");
    const slowGate = writeExecutableScript(
      path.join(tmp, "slow-f001"),
      `#!/bin/sh
echo STARTED > "${startedFile}"
/bin/sleep 0.35
echo DONE
exit 0
`,
    );
    const ws = setupTrackedWorkspace(bounceSpecYaml({ id: "p3c-f001", argv: [slowGate] }), "f001.yaml");
    const h = setupHarness({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: ws.repoDir,
      allowedCommands: { openrig: [[slowGate]] },
    });

    const inst = await h.runtime.instantiate({
      specPath: ws.specPath,
      rootObjective: "F001 in-flight route/project guard",
      createdBySession: "cos@openrig",
      targetRig: "openrig",
    });
    // Refuse routing a seat packet TO daemon:edg as well.
    await expect(
      h.runtime.route({
        instanceId: inst.instance.instanceId,
        packetId: inst.entryQitemId,
        toSession: DAEMON_EDG_ACTOR,
        actorSession: "cos@openrig",
        reason: "attempt to route seat step to daemon:edg",
      }),
    ).rejects.toMatchObject({ code: "guarded_exec_route_unsupported" });

    const p1 = await h.runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: inst.entryQitemId,
      exit: "handoff",
      actorSession: "impl@openrig",
    });
    const gatePacketId = must(p1.nextQitemId);

    await waitUntil(() => {
      try {
        return readFileSync(startedFile, "utf8").includes("STARTED");
      } catch {
        return false;
      }
    });

    // While slowGate is running, BOTH route() and external project() (including spoofed daemon:edg) MUST be refused!
    await expect(
      h.runtime.route({
        instanceId: inst.instance.instanceId,
        packetId: gatePacketId,
        toSession: "impl@openrig",
        actorSession: "cos@openrig",
        reason: "attempt to hijack in-flight guarded_exec",
      }),
    ).rejects.toMatchObject({ code: "guarded_exec_route_unsupported" });

    await expect(
      h.runtime.project({
        instanceId: inst.instance.instanceId,
        currentPacketId: gatePacketId,
        exit: "handoff",
        actorSession: "impl@openrig",
        resultNote: "attempt to forge guarded_exec completion",
      }),
    ).rejects.toMatchObject({ code: "guarded_exec_actor_forbidden" });

    await expect(
      h.runtime.project({
        instanceId: inst.instance.instanceId,
        currentPacketId: gatePacketId,
        exit: "handoff",
        actorSession: DAEMON_EDG_ACTOR,
        identityProvenance: "claimed:v1",
        resultNote: "spoofed external daemon:edg completion",
      }),
    ).rejects.toMatchObject({ code: "guarded_exec_actor_forbidden" });

    // HTTP route boundary: 409 on route(), 403 on project() (including spoofed actorSession: "daemon:edg")!
    const httpApp: Hono<{ Variables: Record<string, unknown> }> = new Hono();
    httpApp.use("*", async (c, next) => {
      c.set("eventBus", h.bus);
      c.set("workflowRuntime", h.runtime);
      await next();
    });
    httpApp.route("/api/workflow", workflowRoutes());

    const routeRes = await httpApp.request(`/api/workflow/${inst.instance.instanceId}/route`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        packetId: gatePacketId,
        toSession: "impl@openrig",
        actorSession: "cos@openrig",
        reason: "http hijack attempt",
      }),
    });
    expect(routeRes.status).toBe(409);
    expect(await routeRes.json()).toMatchObject({ error: "guarded_exec_route_unsupported" });

    const projRes = await httpApp.request("/api/workflow/project", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        instanceId: inst.instance.instanceId,
        currentPacketId: gatePacketId,
        exit: "handoff",
        actorSession: "impl@openrig",
      }),
    });
    expect(projRes.status).toBe(403);
    expect(await projRes.json()).toMatchObject({ error: "guarded_exec_actor_forbidden" });

    const spoofRes = await httpApp.request("/api/workflow/project", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        instanceId: inst.instance.instanceId,
        currentPacketId: gatePacketId,
        exit: "handoff",
        actorSession: DAEMON_EDG_ACTOR,
      }),
    });
    expect(spoofRes.status).toBe(403);
    expect(await spoofRes.json()).toMatchObject({ error: "guarded_exec_actor_forbidden" });

    // Non-project workflow HTTP endpoints ALSO refuse spoofed daemon:edg actor at the route boundary!
    const spoofAbortRes = await httpApp.request(`/api/workflow/${inst.instance.instanceId}/abort`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        reason: "spoofed daemon:edg abort attempt",
        actorSession: DAEMON_EDG_ACTOR,
      }),
    });
    expect(spoofAbortRes.status).toBe(403);
    expect(await spoofAbortRes.json()).toMatchObject({ error: "guarded_exec_actor_forbidden" });

    // In-flight command finishes cleanly and records its real outcome + daemon_workflow_step CCS!
    await h.executor.waitForIdle();
    expect(h.runtime.instanceStore.getByIdOrThrow(inst.instance.instanceId).currentStepId).toBe("review");
    const graphs = h.edgGraphStore.listGraphs().filter((g) => g.workflowInstanceId === inst.instance.instanceId);
    expect(graphs).toHaveLength(1);
    expect(h.edgGraphStore.listCertificates(must(graphs[0]).graphId)).toHaveLength(1);
  });

  it("F004 (kills E2 & X2): spawns ONLY the OS-truth resolved realpath (not authored symlink argv[0]) with shell:false literal metacharacters", async () => {
    const tmp = mkTempDir("edg-p3c-f004-");
    const realDir = path.join(tmp, "real-bin");
    const linkDir = path.join(tmp, "link-bin");
    mkdirSync(realDir, { recursive: true });
    mkdirSync(linkDir, { recursive: true });
    const injectMarker = path.join(tmp, "shell-injected.txt");
    const realGate = realpathSync(
      writeExecutableScript(
        path.join(realDir, "real-gate"),
        `#!/bin/sh
echo "ARGV0=$0"
echo "ARG1=$1"
echo "ARG2=$2"
exit 0
`,
      ),
    );
    const linkGate = path.join(linkDir, "link-gate");
    symlinkSync(realGate, linkGate);

    const metacharArg1 = `hello; echo PWNED > "${injectMarker}"`;
    const metacharArg2 = "$(echo SUBSHELL_EXPANDED)";
    const ws = setupTrackedWorkspace(
      bounceSpecYaml({ id: "p3c-f004", argv: ["link-gate", metacharArg1, metacharArg2] }),
      "f004.yaml",
    );
    const h = setupHarness({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: ws.repoDir,
      allowedCommands: { openrig: [{ argv_prefix: ["link-gate"], allow_extra_args: true }] },
      allowedEnvKeys: ["ALLOWED_VAR"],
      envSource: () => ({ ALLOWED_VAR: "ok", PATH: linkDir }),
      pathEnv: () => linkDir,
    });

    const inst = await h.runtime.instantiate({
      specPath: ws.specPath,
      rootObjective: "F004 resolved realpath + shell:false pin",
      createdBySession: "cos@openrig",
      targetRig: "openrig",
    });
    await h.runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: inst.entryQitemId,
      exit: "handoff",
      actorSession: "impl@openrig",
    });
    await h.executor.waitForIdle();

    expect(h.runtime.instanceStore.getByIdOrThrow(inst.instance.instanceId).currentStepId).toBe("review");
    // Kills E2 (shell: true): shell metacharacters MUST NOT execute or expand!
    expect(() => readFileSync(injectMarker)).toThrow();
    const graphs = h.edgGraphStore.listGraphs().filter((g) => g.workflowInstanceId === inst.instance.instanceId);
    expect(graphs).toHaveLength(1);
    const execs = h.edgGraphStore.listExecutions(must(graphs[0]).graphId);
    expect(execs).toHaveLength(1);
    const out = must(execs[0]).stdoutTail ?? "";
    // Kills X2 (spawns raw linkGate instead of realGate): child observes resolved realGate as $0!
    expect(out).toContain(`ARGV0=${realGate}`);
    expect(out).not.toContain(`ARGV0=${linkGate}`);
    expect(out).toContain(`ARG1=${metacharArg1}`);
    expect(out).toContain(`ARG2=${metacharArg2}`);
    // F002 CCS match: spec_json env_allowlist matches policy.allowedEnvKeys
    expect(must(graphs[0]).specJson).toContain('"env_allowlist":["ALLOWED_VAR"]');
  });

  it("F005 (kills T1 & T2): stages 0 wake intents and makes 0 deliverWakeForSuccessor calls for daemon:edg on BOTH linear and dependency-graph workflows", async () => {
    const tmp = mkTempDir("edg-p3c-f005-");
    const gate = writeExecutableScript(path.join(tmp, "gate-f005"), "#!/bin/sh\necho ok\n");

    // 1. Linear workflow path (kills T2 if projector calls deliverWakeForSuccessor for daemon:edg)
    const wsLinear = setupTrackedWorkspace(bounceSpecYaml({ id: "p3c-f005-linear", argv: [gate] }), "f005-linear.yaml");
    const hLinear = setupHarness({
      openrigHome: wsLinear.openrigHome,
      builtinDir: wsLinear.builtinDir,
      specsRoot: wsLinear.specsRoot,
      workspaceRoot: wsLinear.repoDir,
      allowedCommands: { openrig: [[gate]] },
    });
    const linearStageSpy = vi.spyOn(hLinear.queueRepo, "stageWakeIntent");
    const linearDeliverSpy = vi.spyOn(hLinear.queueRepo, "deliverWakeForSuccessor");

    const instL = await hLinear.runtime.instantiate({
      specPath: wsLinear.specPath,
      rootObjective: "F005 linear zero-wake pin",
      createdBySession: "cos@openrig",
      targetRig: "openrig",
    });
    linearStageSpy.mockClear();
    linearDeliverSpy.mockClear();

    await hLinear.runtime.project({
      instanceId: instL.instance.instanceId,
      currentPacketId: instL.entryQitemId,
      exit: "handoff",
      actorSession: "impl@openrig",
    });
    await hLinear.executor.waitForIdle();
    expect(linearStageSpy.mock.calls.filter((call) => call[2] === DAEMON_EDG_ACTOR)).toHaveLength(0);
    expect(linearDeliverSpy.mock.calls.filter((call) => call[1] === DAEMON_EDG_ACTOR)).toHaveLength(0);

    // 2. Dependency-graph (depends_on) workflow path (kills T1 if DAG committer stages a wake intent for daemon:edg)
    const dagYaml = `workflow:
  id: p3c-f005-dag
  version: "1.0"
  target:
    rig: openrig
  entry:
    role: implementer
  roles:
    implementer:
      preferred_targets: ["impl@openrig"]
    reviewer:
      preferred_targets: ["qa@openrig"]
  steps:
    - id: implement
      actor_role: implementer
      allowed_exits: [handoff]
    - id: verify_gate
      depends_on: [implement]
      executor: guarded_exec
      guarded_exec:
        argv: ${JSON.stringify([gate])}
        outcomes:
          - guard: { op: exit_code, node: self, eq: 0 }
            exit: handoff
            summary: "dag gate passed"
        default_exit: failed
      allowed_exits: [handoff, failed]
    - id: review
      depends_on: [verify_gate]
      actor_role: reviewer
      allowed_exits: [done]
`;
    const wsDag = setupTrackedWorkspace(dagYaml, "f005-dag.yaml");
    const hDag = setupHarness({
      openrigHome: wsDag.openrigHome,
      builtinDir: wsDag.builtinDir,
      specsRoot: wsDag.specsRoot,
      workspaceRoot: wsDag.repoDir,
      allowedCommands: { openrig: [[gate]] },
    });
    const dagStageSpy = vi.spyOn(hDag.queueRepo, "stageWakeIntent");
    const dagDeliverSpy = vi.spyOn(hDag.queueRepo, "deliverWakeForSuccessor");

    const instD = await hDag.runtime.instantiate({
      specPath: wsDag.specPath,
      rootObjective: "F005 DAG zero-wake pin",
      createdBySession: "cos@openrig",
      targetRig: "openrig",
    });
    dagStageSpy.mockClear();
    dagDeliverSpy.mockClear();

    await hDag.runtime.project({
      instanceId: instD.instance.instanceId,
      currentPacketId: instD.entryQitemId,
      exit: "handoff",
      actorSession: "impl@openrig",
    });
    await hDag.executor.waitForIdle();
    expect(hDag.runtime.instanceStore.getByIdOrThrow(instD.instance.instanceId).currentStepId).toBe("review");
    expect(dagStageSpy.mock.calls.filter((call) => call[2] === DAEMON_EDG_ACTOR)).toHaveLength(0);
    expect(dagDeliverSpy.mock.calls.filter((call) => call[1] === DAEMON_EDG_ACTOR)).toHaveLength(0);
  });
});

describe("workspaces-pnwex: a workflow EDG graph carries its rig's name, like every seat graph", () => {
  it("rig usage edg --rig <name> counts a workflow guarded_exec graph for a rig whose id is not its name, in the same bucket as that rig's seat graphs", async () => {
    const tmp = mkTempDir("edg-pnwex-bin-");
    const gateScript = writeExecutableScript(path.join(tmp, "gate-ok"), "#!/bin/sh\necho ok\nexit 0\n");
    const ws = setupTrackedWorkspace(bounceSpecYaml({ argv: [gateScript], maxHops: 6 }));
    const h = setupHarness({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: ws.repoDir,
      allowedCommands: { openrig: [[gateScript]] },
    });
    // Precondition the defect needs: the rig's table id is not its name.
    expect(String(h.rig.id)).not.toBe("openrig");

    const inst = await h.runtime.instantiate({ specPath: ws.specPath, rootObjective: "pnwex rig name", createdBySession: "cos@openrig", targetRig: "openrig" });
    await h.runtime.project({ instanceId: inst.instance.instanceId, currentPacketId: inst.entryQitemId, exit: "handoff", actorSession: "impl@openrig", resultNote: "ready" });
    await h.executor.waitForIdle();

    const workflowGraphs = h.edgGraphStore.listGraphs().filter((g) => g.workflowInstanceId === inst.instance.instanceId);
    expect(workflowGraphs).toHaveLength(1);
    // The runtime effect first: the summary for --rig <name> counts the graph.
    const byName = summarizeEdgGraphs(h.edgGraphStore, { rig: "openrig", seat: null, codeMode: null, sinceIso: null, untilIso: null, windowHours: null });
    expect(byName.graphs).toBe(1);
    expect(must(workflowGraphs[0]).rigId).toBe("openrig");
    // The same rig identity a seat graph of this rig gets on record (the rig of member@rig).
    expect(must(workflowGraphs[0]).rigId).toBe(seatOwnerRigOf("impl@openrig"));
    expect(byName.byRigSeat.map((b) => b.rigId)).toEqual(["openrig"]);
    const byTableId = summarizeEdgGraphs(h.edgGraphStore, { rig: String(h.rig.id), seat: null, codeMode: null, sinceIso: null, untilIso: null, windowHours: null });
    expect(byTableId.graphs).toBe(0);
  });
});

describe("workspaces-pnwex: a denied workflow guarded_exec graph also carries its rig's name", () => {
  it("a step whose command is not allowed records a denied graph counted by rig usage edg --rig <name>", async () => {
    const tmp = mkTempDir("edg-pnwex-deny-");
    const gateScript = writeExecutableScript(path.join(tmp, "gate-ok"), "#!/bin/sh\nexit 0\n");
    const ws = setupTrackedWorkspace(bounceSpecYaml({ argv: [gateScript], maxHops: 6 }));
    const h = setupHarness({ openrigHome: ws.openrigHome, builtinDir: ws.builtinDir, specsRoot: ws.specsRoot, workspaceRoot: ws.repoDir, allowedCommands: { openrig: [[gateScript]] } });
    const inst = await h.runtime.instantiate({ specPath: ws.specPath, rootObjective: "pnwex denied", createdBySession: "cos@openrig", targetRig: "openrig" });
    // Revoke the command after instantiation, so the step is denied at exec time.
    h.settingsStore.set("policies.edg.allowed_commands", JSON.stringify({ openrig: [] }));
    await h.runtime.project({ instanceId: inst.instance.instanceId, currentPacketId: inst.entryQitemId, exit: "handoff", actorSession: "impl@openrig", resultNote: "ready" });
    await h.executor.waitForIdle();
    const graphs = h.edgGraphStore.listGraphs().filter((g) => g.workflowInstanceId === inst.instance.instanceId);
    expect(graphs).toHaveLength(1);
    expect(summarizeEdgGraphs(h.edgGraphStore, { rig: "openrig", seat: null, codeMode: null, sinceIso: null, untilIso: null, windowHours: null }).graphs).toBe(1);
    expect(must(graphs[0]).rigId).toBe("openrig");
  });

  it("a rig with no workspace root records a denied graph counted by rig usage edg --rig <name>", async () => {
    const tmp = mkTempDir("edg-pnwex-nows-");
    const gateScript = writeExecutableScript(path.join(tmp, "gate-ok"), "#!/bin/sh\nexit 0\n");
    const ws = setupTrackedWorkspace(bounceSpecYaml({ argv: [gateScript], maxHops: 6 }));
    const h = setupHarness({ openrigHome: ws.openrigHome, builtinDir: ws.builtinDir, specsRoot: ws.specsRoot, workspaceRoot: null, allowedCommands: { openrig: [[gateScript]] } });
    const inst = await h.runtime.instantiate({ specPath: ws.specPath, rootObjective: "pnwex no workspace", createdBySession: "cos@openrig", targetRig: "openrig" });
    await h.runtime.project({ instanceId: inst.instance.instanceId, currentPacketId: inst.entryQitemId, exit: "handoff", actorSession: "impl@openrig", resultNote: "ready" });
    await h.executor.waitForIdle();
    const graphs = h.edgGraphStore.listGraphs().filter((g) => g.workflowInstanceId === inst.instance.instanceId);
    expect(graphs).toHaveLength(1);
    expect(summarizeEdgGraphs(h.edgGraphStore, { rig: "openrig", seat: null, codeMode: null, sinceIso: null, untilIso: null, windowHours: null }).graphs).toBe(1);
    expect(must(graphs[0]).rigId).toBe("openrig");
  });
  it("a step whose spec is gone at exec time records a denied (spec_missing) graph with the rig's name", async () => {
    const db = createDb();
    openedDbs.push(db);
    migrate(db, ALL_MIGRATIONS);
    const rig = composeRigRepository(db).repository.createRig("openrig");
    expect(String(rig.id)).not.toBe("openrig");
    const completions: GuardedExecStepCompletion[] = [];
    const executor = new EdgWorkflowExecutor({
      clock: clockFrom(() => instantOf(new Date())),
      seatGuard: new RigBodySeatGuard(),
      specCache: stubOf<EdgWorkflowExecutorOpts["specCache"]>({ getByNameVersion: () => null }),
      specFiles: nodeLifecycleFiles,
      provenanceReader: stubOf<EdgWorkflowExecutorOpts["provenanceReader"]>({}),
      policyReader: stubOf<EdgWorkflowExecutorOpts["policyReader"]>({}),
      executableResolver: stubOf<EdgWorkflowExecutorOpts["executableResolver"]>({}),
      rigDirectory: new SqliteWorkflowRigDirectory(db),
      workingDirectoryFactory: (rootDir) => new NodeEdgWorkingDirectory(rootDir),
      processExecutor: stubOf<EdgWorkflowExecutorOpts["processExecutor"]>({ shutdown: () => Promise.resolve() }),
      spillPaths: stubOf<EdgWorkflowExecutorOpts["spillPaths"]>({}),
      completeStep: (completion) => {
        completions.push(completion);
        return Promise.resolve();
      },
    });
    executorsToStop.push(executor);
    executor.enqueue({ instanceId: "wf-inst-pnwex", packetId: mintQitemId("qitem-pnwex-gone"), stepId: "gate", workflowName: "gone", workflowVersion: "1", rigName: "openrig" });
    await executor.waitForIdle();
    expect(completions).toHaveLength(1);
    expect(must(completions[0]).closureEvidence).toMatchObject({ guarded_exec_denied: { code: "spec_missing" } });
    expect(must(completions[0]).edgSnapshot?.graph.rigId).toBe("openrig");
  });
});
