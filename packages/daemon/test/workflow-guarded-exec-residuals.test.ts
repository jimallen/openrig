import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
// workspaces-q0ygw.3.7 (P3c follow-up): RED-first runtime pins for guarded_exec process-lifetime
// and safety residuals:
//   - Item 1: Normal-exit and signaled-exit process-group teardown (no surviving detached grandchildren,
//     and pipe-holding grandchildren do not turn a normal exit into a false timed_out).
//   - Q001: Pre-Txn-2 failures (spillPaths.prepare, processExecutor.execute, provenanceReader.inspect)
//     fail closed via ge.default_exit + denied EDG snapshot instead of stranding daemon:edg in-progress.
//   - Q002: SqliteWorkflowRigDirectory.rigWorkspaceRoot returns ONLY explicit workspace_json.workspaceRoot
//     (refusing install_root and single-node cwd fallbacks).
//   - Q003: NodeEdgSpillPaths lstat-checks every ancestor segment under OPENRIG_HOME (edg, edg/runs,
//     edg/runs/<safeGraph>) and refuses symlinks / non-directories while enforcing 0o700.
import { instantOf } from "../src/domain/time-values.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { execFileSync, spawn } from "node:child_process";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import {
  chmodSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { waitBound, waitTimedOut } from "./helpers/wait-timeout.js";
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
import { composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { NOOP_DIAGNOSTIC_SINK } from "../src/domain/diagnostic-sink.js";
import { UNAVAILABLE_WORKSPACE_REPOSITORY } from "../src/domain/workspace-repository.js";
import type { SettingsFile } from "../src/domain/user-settings/settings-file.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { NodeWorkflowSpecProvenanceReader } from "../src/adapters/node-workflow-provenance.js";
import { NodeGuardedExecutableResolver } from "../src/adapters/node-guarded-executable-resolver.js";
import { SettingsGuardedExecPolicyReader } from "../src/adapters/settings-guarded-exec-policy-reader.js";
import { NodeEdgSpillPaths, NodeEdgWorkingDirectory } from "../src/adapters/node-edg-working-directory.js";
import { NodeEdgProcessExecutor } from "../src/adapters/node-edg-process-executor.js";
import { EdgWorkflowExecutor } from "../src/domain/workflow/ports.js";
import { nodeLifecycleFiles } from "../src/adapters/node-lifecycle-files.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { SqliteWorkflowRigDirectory } from "../src/adapters/sqlite-workflow-rig-directory.js";
import type { SessionTransport } from "../src/domain/session-transport.js";
import type { GuardedExecSpillPathsPort } from "../src/domain/workflow/edg-workflow-executor.js";
import type { WorkflowSpecProvenanceReader } from "../src/domain/workflow/ports.js";
import type { SeatGuard } from "../src/domain/edg/ports.js";
import { EDG_PRE_TOOL_USE_GUARD_KEY, edgSeatGuard } from "../src/adapters/pre-tool-use-seat-guard.js";
import { writeFixtureGuard, writeProbeStandIns } from "./helpers/edg-pre-tool-use-guard-fixture.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { workflowStores } from "./helpers/workflow-stores.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { RigBodySeatGuard } from "../src/adapters/rig-body-seat-guard.js";
import { must } from "./helpers/must.js";

const tempDirs: string[] = [];
const openedDbs: ReturnType<typeof createDb>[] = [];
const executorsToStop: EdgWorkflowExecutor[] = [];
const pidsToReap: number[] = [];

afterEach(async () => {
  for (const pid of pidsToReap.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }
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

function writeExecutableScript(filePath: string, body: string): string {
  writeFileSync(filePath, body, { mode: 0o755 });
  chmodSync(filePath, 0o755);
  return realpathSync(filePath);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

async function waitForPidDead(pid: number, timeoutMs = 1_500): Promise<void> {
  const bound = waitBound(timeoutMs);
  while (isPidAlive(pid)) {
    if (bound.expired()) {
      throw waitTimedOut(`pid ${String(pid)} remained alive after guarded_exec exited`, bound);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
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

function bounceSpecYaml(argv: string[], id = "q0ygw37-bounce"): string {
  return `workflow:
  id: ${id}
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
  loop_guards:
    max_hops: 6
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
        argv: ${JSON.stringify(argv)}
        outcomes:
          - guard: { op: exit_code, node: self, eq: 0 }
            exit: handoff
            summary: "gate passed"
        default_exit: failed
      allowed_exits: [handoff, failed]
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
  const root = mkTempDir("edg-q37-");
  const openrigHome = path.join(root, "openrig-home");
  const builtinDir = path.join(root, "builtins");
  const repoDir = path.join(root, "repo");
  const specsRoot = path.join(repoDir, "specs");
  const workflowsDir = path.join(specsRoot, "workflows");
  mkdirSync(openrigHome, { recursive: true });
  mkdirSync(builtinDir, { recursive: true });
  mkdirSync(workflowsDir, { recursive: true });
  const gitEnv = hermeticGitEnv();
  execFileSync("git", ["init", "-q"], { cwd: repoDir, env: gitEnv });
  execFileSync("git", ["config", "user.email", "test@openrig.local"], { cwd: repoDir, env: gitEnv });
  execFileSync("git", ["config", "user.name", "OpenRig Test"], { cwd: repoDir, env: gitEnv });
  const specPath = path.join(workflowsDir, filename);
  writeFileSync(specPath, yamlText, "utf8");
  execFileSync("git", ["add", `specs/workflows/${filename}`], { cwd: repoDir, env: gitEnv });
  execFileSync("git", ["commit", "-q", "-m", "add workflow spec"], { cwd: repoDir, env: gitEnv });
  return { root, openrigHome, builtinDir, repoDir, specsRoot, specPath };
}

function setupRuntimeHarness(opts: {
  openrigHome: string;
  builtinDir: string;
  specsRoot: string;
  workspaceRoot: string | null;
  installRoot?: string | null;
  nodeCwd?: string | null;
  allowedCommands: Record<string, unknown[]>;
  spillPaths?: GuardedExecSpillPathsPort;
  seatGuard?: SeatGuard;
  /** workspaces-vqugr: when given, policies.edg.pre_tool_use_guard is set to it ("" leaves it unset) and the seat guard is built as
   *  startup builds it: edgSeatGuard over this harness's settings store. */
  edgPreToolUseGuard?: string;
  provenanceReader?: WorkflowSpecProvenanceReader;
  onError?: (err: unknown) => void;
}) {
  const rigName = "openrig";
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
  if (opts.installRoot !== undefined && opts.installRoot !== null) {
    db.prepare(`UPDATE rigs SET install_root = ? WHERE id = ?`).run(opts.installRoot, rig.id);
  }
  if (opts.nodeCwd !== undefined && opts.nodeCwd !== null) {
    rigComposed.repository.addNode(rig.id, mintLogicalId("impl.seat"), {
      role: "implementer",
      runtime: "claude",
      cwd: opts.nodeCwd,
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
  if (opts.edgPreToolUseGuard) settingsStore.set(EDG_PRE_TOOL_USE_GUARD_KEY, opts.edgPreToolUseGuard);

  const policyReader = new SettingsGuardedExecPolicyReader(() => settingsStore);
  const provenanceReader = opts.provenanceReader ?? new NodeWorkflowSpecProvenanceReader({
    builtinSpecsDir: opts.builtinDir,
    workspaceSpecsRoot: () => opts.specsRoot,
  });
  const executableResolver = new NodeGuardedExecutableResolver(() => process.env["PATH"] ?? "");
  const processExecutor = new NodeEdgProcessExecutor({
    envSource: () => ({ PATH: process.env["PATH"], HOME: process.env["HOME"] }),
    killGraceMs: 120,
  });
  const rigDirectory = new SqliteWorkflowRigDirectory(db);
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

  const errors: unknown[] = [];
  const executor = new EdgWorkflowExecutor({ clock: clockFrom(() => instantOf(new Date())),
    seatGuard: opts.seatGuard ?? (opts.edgPreToolUseGuard !== undefined
      ? edgSeatGuard({ readSetting: () => settingsStore.resolveRawStrict(EDG_PRE_TOOL_USE_GUARD_KEY).raw })
      : new RigBodySeatGuard()),
    specCache: runtime.specCache,
    specFiles: nodeLifecycleFiles,
    provenanceReader,
    policyReader,
    executableResolver,
    rigDirectory,
    workingDirectoryFactory: (root) => new NodeEdgWorkingDirectory(root),
    spillPaths: opts.spillPaths ?? new NodeEdgSpillPaths(opts.openrigHome),
    processExecutor,
    completeStep: async (input) => {
      await runtime.completeGuardedExecStep(input);
    },
    onError: (err) => {
      errors.push(err);
      opts.onError?.(err);
    },
  });
  executorsToStop.push(executor);
  runtime.attachGuardedExecExecutor(executor);

  return { db, queueRepo, edgGraphStore, runtime, executor, rigDirectory, sentNudges, errors };
}

describe("EDG P3c follow-up residuals (workspaces-q0ygw.3.7)", () => {
  it("Item 1a: normal exit tears down detached grandchild that redirected stdio and trapped SIGTERM", async () => {
    const tmp = mkTempDir("q37-item1a-");
    const pidFile = path.join(tmp, "grandchild.pid");
    const script = writeExecutableScript(
      path.join(tmp, "spawn-detached-closed-stdio"),
      `#!/bin/sh
(
  trap '' TERM
  /bin/sleep 60
) </dev/null >/dev/null 2>&1 &
echo $! > "${pidFile}"
/bin/sleep 0.05
echo "parent-ok"
exit 0
`,
    );

    const wd = new NodeEdgWorkingDirectory(tmp).confine(undefined);
    expect(wd.ok).toBe(true);
    if (!wd.ok) return;

    const spill = new NodeEdgSpillPaths(path.join(tmp, "home")).prepare("g-item1a", "verify");
    const exec = new NodeEdgProcessExecutor({ envSource: () => ({}), killGraceMs: 120 });

    const obs = await exec.execute(
      { argv: [script], cwd: wd.cwd, env: { kind: "allowlist", names: [] }, timeoutMs: 10_000, tailBytes: 4096 },
      spill,
    );
    const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(grandchildPid) && grandchildPid > 1).toBe(true);
    pidsToReap.push(grandchildPid);

    expect(obs.outcome).toEqual({ kind: "exited", code: 0 });
    expect(obs.stdoutTail).toContain("parent-ok");
    await waitForPidDead(grandchildPid);
    expect(isPidAlive(grandchildPid)).toBe(false);
  });

  it("Item 1b: normal exit with pipe-holding SIGTERM-ignoring grandchild kills the group and resolves exited (NOT false timed_out)", async () => {
    const tmp = mkTempDir("q37-item1b-");
    const pidFile = path.join(tmp, "grandchild.pid");
    const script = writeExecutableScript(
      path.join(tmp, "spawn-detached-open-pipes"),
      `#!/bin/sh
(
  trap '' TERM
  /bin/sleep 60
) &
echo $! > "${pidFile}"
/bin/sleep 0.05
echo "parent-done-before-grandchild"
exit 0
`,
    );

    const wd = new NodeEdgWorkingDirectory(tmp).confine(undefined);
    expect(wd.ok).toBe(true);
    if (!wd.ok) return;

    const spill = new NodeEdgSpillPaths(path.join(tmp, "home")).prepare("g-item1b", "verify");
    const exec = new NodeEdgProcessExecutor({ envSource: () => ({}), killGraceMs: 120 });

    const started = Date.now();
    const obs = await exec.execute(
      { argv: [script], cwd: wd.cwd, env: { kind: "allowlist", names: [] }, timeoutMs: 8_000, tailBytes: 4096 },
      spill,
    );
    const elapsedMs = Date.now() - started;

    const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(grandchildPid) && grandchildPid > 1).toBe(true);
    pidsToReap.push(grandchildPid);

    // Must resolve as the parent's true normal exit (code 0), well before timeoutMs, and kill the grandchild!
    expect(obs.outcome).toEqual({ kind: "exited", code: 0 });
    expect(elapsedMs).toBeLessThan(3_000);
    expect(obs.stdoutTail).toContain("parent-done-before-grandchild");
    await waitForPidDead(grandchildPid);
    expect(isPidAlive(grandchildPid)).toBe(false);
  });

  it("Item 1c: signaled exit also tears down detached grandchildren in the process group", async () => {
    const tmp = mkTempDir("q37-item1c-");
    const pidFile = path.join(tmp, "grandchild.pid");
    const script = writeExecutableScript(
      path.join(tmp, "spawn-detached-self-sigkill"),
      `#!/bin/sh
(
  trap '' TERM
  /bin/sleep 60
) </dev/null >/dev/null 2>&1 &
echo $! > "${pidFile}"
/bin/sleep 0.05
kill -9 $$
`,
    );

    const wd = new NodeEdgWorkingDirectory(tmp).confine(undefined);
    expect(wd.ok).toBe(true);
    if (!wd.ok) return;

    const spill = new NodeEdgSpillPaths(path.join(tmp, "home")).prepare("g-item1c", "verify");
    const exec = new NodeEdgProcessExecutor({ envSource: () => ({}), killGraceMs: 120 });

    const obs = await exec.execute(
      { argv: [script], cwd: wd.cwd, env: { kind: "allowlist", names: [] }, timeoutMs: 10_000, tailBytes: 4096 },
      spill,
    );
    const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(grandchildPid) && grandchildPid > 1).toBe(true);
    pidsToReap.push(grandchildPid);

    expect(obs.outcome).toEqual({ kind: "signaled", signal: "SIGKILL" });
    await waitForPidDead(grandchildPid);
    expect(isPidAlive(grandchildPid)).toBe(false);
  });

  it("Q001: pre-Txn-2 failure in spillPaths.prepare fails closed via default_exit instead of stranding daemon:edg in-progress", async () => {
    const tmp = mkTempDir("q37-q001-spill-");
    const gate = writeExecutableScript(path.join(tmp, "gate"), "#!/bin/sh\necho ok\n");
    const ws = setupTrackedWorkspace(bounceSpecYaml([gate], "q37-q001-spill"), "q001-spill.yaml");

    const throwingSpillPaths: GuardedExecSpillPathsPort = {
      prepare: () => {
        throw new Error("simulated spill path symlink refusal");
      },
    };
    const h = setupRuntimeHarness({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: ws.repoDir,
      allowedCommands: { openrig: [[gate]] },
      spillPaths: throwingSpillPaths,
    });

    const inst = await h.runtime.instantiate({
      specPath: ws.specPath,
      rootObjective: "Q001 spill prepare throw",
      createdBySession: "cos@openrig",
      targetRig: "openrig",
    });
    const p1 = await h.runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: inst.entryQitemId,
      exit: "handoff",
      actorSession: "impl@openrig",
    });
    const gatePacketId = must(p1.nextQitemId);
    await h.executor.waitForIdle();

    // Packet MUST NOT remain stranded in-progress; workflow must have bounced via default_exit ("failed" -> implement)!
    const gatePacket = h.queueRepo.getById(gatePacketId);
    expect(gatePacket?.state).toBe("done");
    expect(h.runtime.instanceStore.getByIdOrThrow(inst.instance.instanceId).currentStepId).toBe("implement");
    const transitions = h.queueRepo.listTransitions(gatePacketId);
    const notes = transitions.map((t) => t.transitionNote ?? "").join("\n");
    expect(notes).toContain("guarded_exec_runtime_error");
    expect(notes).toContain("simulated spill path symlink refusal");
    expect(h.errors).toHaveLength(1);
    const graphs = h.edgGraphStore.listGraphs().filter((g) => g.workflowInstanceId === inst.instance.instanceId);
    expect(graphs).toHaveLength(1);
    expect(must(graphs[0]).status.kind).toBe("aborted_fallback");
    const execs = h.edgGraphStore.listExecutions(must(graphs[0]).graphId);
    expect(execs[0]?.stderrTail).toContain("guarded_exec_runtime_error");
  });

  it("Q001: pre-Txn-2 failure in real processExecutor.execute (EEXIST on pre-planted spill file) fails closed via default_exit", async () => {
    const tmp = mkTempDir("q37-q001-exec-");
    const gate = writeExecutableScript(path.join(tmp, "gate"), "#!/bin/sh\necho ok\n");
    const ws = setupTrackedWorkspace(bounceSpecYaml([gate], "q37-q001-exec"), "q001-exec.yaml");

    const realSpill = new NodeEdgSpillPaths(ws.openrigHome);
    const prePlantingSpill: GuardedExecSpillPathsPort = {
      prepare: (graphId, stepId) => {
        const target = realSpill.prepare(graphId, stepId);
        writeFileSync(target.stdoutPath, "pre-planted file", "utf8");
        return target;
      },
    };
    const h = setupRuntimeHarness({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: ws.repoDir,
      allowedCommands: { openrig: [[gate]] },
      spillPaths: prePlantingSpill,
    });

    const inst = await h.runtime.instantiate({
      specPath: ws.specPath,
      rootObjective: "Q001 openSync EEXIST fail closed",
      createdBySession: "cos@openrig",
      targetRig: "openrig",
    });
    const p1 = await h.runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: inst.entryQitemId,
      exit: "handoff",
      actorSession: "impl@openrig",
    });
    const gatePacketId = must(p1.nextQitemId);
    await h.executor.waitForIdle();

    const gatePacket = h.queueRepo.getById(gatePacketId);
    expect(gatePacket?.state).toBe("done");
    expect(h.runtime.instanceStore.getByIdOrThrow(inst.instance.instanceId).currentStepId).toBe("implement");
    const notes = h.queueRepo.listTransitions(gatePacketId).map((t) => t.transitionNote ?? "").join("\n");
    expect(notes).toContain("guarded_exec_runtime_error");
    expect(h.errors).toHaveLength(1);
  });

  it("Q001: pre-Txn-2 throw in provenanceReader.inspect fails closed via default_exit", async () => {
    const tmp = mkTempDir("q37-q001-prov-");
    const gate = writeExecutableScript(path.join(tmp, "gate"), "#!/bin/sh\necho ok\n");
    const ws = setupTrackedWorkspace(bounceSpecYaml([gate], "q37-q001-prov"), "q001-prov.yaml");

    const realProv = new NodeWorkflowSpecProvenanceReader({
      builtinSpecsDir: ws.builtinDir,
      workspaceSpecsRoot: () => ws.specsRoot,
    });
    let calls = 0;
    const flakyProv: WorkflowSpecProvenanceReader = {
      inspect: (specPath, raw) => {
        calls += 1;
        // Allow instantiate-time validation (call 1), throw at exec-time (call 2).
        if (calls >= 2) throw new Error("git provenance probe crashed");
        return realProv.inspect(specPath, raw);
      },
    };

    const h = setupRuntimeHarness({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: ws.repoDir,
      allowedCommands: { openrig: [[gate]] },
      provenanceReader: flakyProv,
    });

    const inst = await h.runtime.instantiate({
      specPath: ws.specPath,
      rootObjective: "Q001 provenance throw",
      createdBySession: "cos@openrig",
      targetRig: "openrig",
    });
    const p1 = await h.runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: inst.entryQitemId,
      exit: "handoff",
      actorSession: "impl@openrig",
    });
    const gatePacketId = must(p1.nextQitemId);
    await h.executor.waitForIdle();

    const gatePacket = h.queueRepo.getById(gatePacketId);
    expect(gatePacket?.state).toBe("done");
    expect(h.runtime.instanceStore.getByIdOrThrow(inst.instance.instanceId).currentStepId).toBe("implement");
    const notes = h.queueRepo.listTransitions(gatePacketId).map((t) => t.transitionNote ?? "").join("\n");
    expect(notes).toContain("guarded_exec_runtime_error");
    expect(notes).toContain("git provenance probe crashed");
    expect(h.errors).toHaveLength(1);
  });

  it("Q002: SqliteWorkflowRigDirectory.rigWorkspaceRoot refuses install_root and single-node cwd fallbacks", async () => {
    const tmp = mkTempDir("q37-q002-");
    const installDir = path.join(tmp, "install-root");
    const nodeDir = path.join(tmp, "single-node-cwd");
    const registeredDir = path.join(tmp, "registered-workspace");
    mkdirSync(installDir, { recursive: true });
    mkdirSync(nodeDir, { recursive: true });
    mkdirSync(registeredDir, { recursive: true });

    const marker = path.join(tmp, "ran.txt");
    const gate = writeExecutableScript(path.join(tmp, "gate"), `#!/bin/sh\necho ran > "${marker}"\n`);
    const ws = setupTrackedWorkspace(bounceSpecYaml([gate], "q37-q002"), "q002.yaml");

    // Rig has NO workspace_json, but DOES have install_root AND a single distinct node cwd!
    const h = setupRuntimeHarness({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: null,
      installRoot: installDir,
      nodeCwd: nodeDir,
      allowedCommands: { openrig: [[gate]] },
    });

    // Direct port check: MUST return null (neither install_root nor single-node cwd)!
    expect(h.rigDirectory.rigWorkspaceRoot("openrig")).toBeNull();

    // Runtime end-to-end check: guarded_exec MUST fail closed with missing_workspace_root and 0 executions!
    const inst = await h.runtime.instantiate({
      specPath: ws.specPath,
      rootObjective: "Q002 no workspace root fallback",
      createdBySession: "cos@openrig",
      targetRig: "openrig",
    });
    const p1 = await h.runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: inst.entryQitemId,
      exit: "handoff",
      actorSession: "impl@openrig",
    });
    await h.executor.waitForIdle();

    const gatePacketId = must(p1.nextQitemId);
    const gatePacket = h.queueRepo.getById(gatePacketId);
    expect(gatePacket?.state).toBe("done");
    const notes = h.queueRepo.listTransitions(gatePacketId).map((t) => t.transitionNote ?? "").join("\n");
    expect(notes).toContain("missing_workspace_root");
    expect(() => readFileSync(marker)).toThrow();

    // Blank workspaceRoot in workspace_json must also refuse fallbacks.
    const rigRow = h.db.prepare(`SELECT id FROM rigs WHERE name = ?`).get("openrig") as { id: string };
    h.db.prepare(`UPDATE rigs SET workspace_json = ? WHERE id = ?`).run(JSON.stringify({ workspaceRoot: "   " }), rigRow.id);
    expect(h.rigDirectory.rigWorkspaceRoot("openrig")).toBeNull();

    // Explicit non-empty workspace_json.workspaceRoot succeeds.
    h.db.prepare(`UPDATE rigs SET workspace_json = ? WHERE id = ?`).run(
      JSON.stringify({ workspaceRoot: registeredDir }),
      rigRow.id,
    );
    expect(h.rigDirectory.rigWorkspaceRoot("openrig")).toBe(registeredDir);
  });

  it("Q003: NodeEdgSpillPaths lstat-checks every ancestor under OPENRIG_HOME (edg, edg/runs, leaf) and enforces 0o700", () => {
    // 1. Symlink at <openrigHome>/edg -> outside target
    const tmp1 = mkTempDir("q37-q003-edg-");
    const home1 = path.join(tmp1, "home");
    const evil1 = path.join(tmp1, "evil");
    mkdirSync(home1, { recursive: true });
    mkdirSync(evil1, { recursive: true });
    symlinkSync(evil1, path.join(home1, "edg"));
    expect(() => new NodeEdgSpillPaths(home1).prepare("g-1", "verify")).toThrow(/symlink|not a directory/i);
    expect(readdirSync(evil1)).toEqual([]);

    // 2. Symlink at <openrigHome>/edg/runs -> outside target
    const tmp2 = mkTempDir("q37-q003-runs-");
    const home2 = path.join(tmp2, "home");
    const evil2 = path.join(tmp2, "evil");
    mkdirSync(path.join(home2, "edg"), { recursive: true });
    mkdirSync(evil2, { recursive: true });
    symlinkSync(evil2, path.join(home2, "edg", "runs"));
    expect(() => new NodeEdgSpillPaths(home2).prepare("g-2", "verify")).toThrow(/symlink|not a directory/i);
    expect(readdirSync(evil2)).toEqual([]);

    // 3. Symlink at <openrigHome>/edg/runs/<safeGraph> -> outside target
    const tmp3 = mkTempDir("q37-q003-leaf-");
    const home3 = path.join(tmp3, "home");
    const evil3 = path.join(tmp3, "evil");
    mkdirSync(path.join(home3, "edg", "runs"), { recursive: true });
    mkdirSync(evil3, { recursive: true });
    symlinkSync(evil3, path.join(home3, "edg", "runs", "g-3"));
    expect(() => new NodeEdgSpillPaths(home3).prepare("g-3", "verify")).toThrow(/symlink|not a directory/i);

    // 4. Regular file planted at <openrigHome>/edg/runs
    const tmp4 = mkTempDir("q37-q003-file-");
    const home4 = path.join(tmp4, "home");
    mkdirSync(path.join(home4, "edg"), { recursive: true });
    writeFileSync(path.join(home4, "edg", "runs"), "not a dir", "utf8");
    expect(() => new NodeEdgSpillPaths(home4).prepare("g-4", "verify")).toThrow(/symlink|not a directory/i);

    // 5. Happy path (even under macOS /var -> /private/var tmpdir) creates edg, edg/runs, and leaf all at 0o700
    const tmp5 = mkTempDir("q37-q003-ok-");
    const home5 = path.join(tmp5, "new-home");
    const target = new NodeEdgSpillPaths(home5).prepare("g-5", "verify");
    expect(target.stdoutPath).toBe(path.join(home5, "edg", "runs", "g-5", "verify.stdout.log"));
    expect(statSync(path.join(home5, "edg")).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(home5, "edg", "runs")).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(home5, "edg", "runs", "g-5")).mode & 0o777).toBe(0o700);
  });

  it("Q001: early throw in rigDirectory.boundRigId (before step lookup) still fails closed out of in-progress", async () => {
    const tmp = mkTempDir("q37-q001-early-");
    const gate = writeExecutableScript(path.join(tmp, "gate"), "#!/bin/sh\necho ok\n");
    const ws = setupTrackedWorkspace(bounceSpecYaml([gate], "q37-q001-early"), "q001-early.yaml");
    const h = setupRuntimeHarness({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: ws.repoDir,
      allowedCommands: { openrig: [[gate]] },
    });

    const inst = await h.runtime.instantiate({
      specPath: ws.specPath,
      rootObjective: "Q001 early boundRigId throw",
      createdBySession: "cos@openrig",
      targetRig: "openrig",
    });

    const origBound = h.rigDirectory.boundRigId.bind(h.rigDirectory);
    let throwOnce = true;
    h.rigDirectory.boundRigId = (name: string) => {
      if (throwOnce) {
        throwOnce = false;
        throw new Error("sqlite busy in boundRigId");
      }
      return origBound(name);
    };

    const p1 = await h.runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: inst.entryQitemId,
      exit: "handoff",
      actorSession: "impl@openrig",
    });
    const gatePacketId = must(p1.nextQitemId);
    await h.executor.waitForIdle();

    const gatePacket = h.queueRepo.getById(gatePacketId);
    expect(gatePacket?.state).toBe("done");
    expect(h.runtime.instanceStore.getByIdOrThrow(inst.instance.instanceId).currentStepId).toBe("implement");
    const notes = h.queueRepo.listTransitions(gatePacketId).map((t) => t.transitionNote ?? "").join("\n");
    expect(notes).toContain("guarded_exec_runtime_error");
    expect(notes).toContain("sqlite busy in boundRigId");
    expect(h.errors).toHaveLength(1);
  });

  it("Q001/Item 1: spill writeSync failure inside stdout data listener rejects cleanly and kills process group", async () => {
    const tmp = mkTempDir("q37-write-err-");
    const pidFile = path.join(tmp, "child.pid");
    const script = writeExecutableScript(
      path.join(tmp, "noisy-child"),
      `#!/bin/sh
echo $$ > "${pidFile}"
echo "trigger-stdout-write"
/bin/sleep 60
`,
    );

    const wd = new NodeEdgWorkingDirectory(tmp).confine(undefined);
    expect(wd.ok).toBe(true);
    if (!wd.ok) return;

    const spill = new NodeEdgSpillPaths(path.join(tmp, "home")).prepare("g-write-err", "verify");
    const exec = new NodeEdgProcessExecutor({
      envSource: () => ({}),
      killGraceMs: 120,
      // Open spill files read-only so writeSync inside stdout data listener throws EBADF.
      openSpill: (filePath, _flags, mode) =>
        openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, mode),
    });

    await expect(
      exec.execute(
        { argv: [script], cwd: wd.cwd, env: { kind: "allowlist", names: [] }, timeoutMs: 10_000, tailBytes: 4096 },
        spill,
      ),
    ).rejects.toThrow(/EBADF/);

    const childPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(childPid) && childPid > 1).toBe(true);
    pidsToReap.push(childPid);
    await waitForPidDead(childPid);
    expect(isPidAlive(childPid)).toBe(false);
  });
});

describe("EDG mutation-gap pins (workspaces-q0ygw.10)", () => {
  it("q0ygw.3.2 M3: workflowRuntime.instantiate passes specRow.parsedContent into provenanceReader.inspect for guarded_exec specs", async () => {
    const tmp = mkTempDir("q10-m3-");
    const gate = writeExecutableScript(path.join(tmp, "gate"), "#!/bin/sh\necho ok\n");
    const yamlText = bounceSpecYaml([gate], "q0ygw10-m3");
    const ws = setupTrackedWorkspace(yamlText, "q10-m3.yaml");

    const realProv = new NodeWorkflowSpecProvenanceReader({
      builtinSpecsDir: ws.builtinDir,
      workspaceSpecsRoot: () => ws.specsRoot,
    });
    const inspectedRaws: (string | Uint8Array | undefined)[] = [];
    const spyingProv: WorkflowSpecProvenanceReader = {
      inspect: (specPath, raw) => {
        inspectedRaws.push(raw);
        return realProv.inspect(specPath, raw);
      },
    };

    const h = setupRuntimeHarness({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: ws.repoDir,
      allowedCommands: { openrig: [[gate]] },
      provenanceReader: spyingProv,
    });

    await h.runtime.instantiate({
      specPath: ws.specPath,
      rootObjective: "q0ygw.10 M3 instantiate parsedContent pin",
      createdBySession: "cos@openrig",
      targetRig: "openrig",
    });

    expect(inspectedRaws).toHaveLength(1);
    expect(inspectedRaws[0]).toBe(yamlText);
  });

  it("q0ygw.3.2 M8: WorkflowSpecCache.readThrough cache-hit keeps parsedContent for guarded_exec validation", () => {
    const tmp = mkTempDir("q10-m8-");
    const gate = writeExecutableScript(path.join(tmp, "gate"), "#!/bin/sh\necho ok\n");
    const yamlText = bounceSpecYaml([gate], "q0ygw10-m8");
    const ws = setupTrackedWorkspace(yamlText, "q10-m8.yaml");

    const realProv = new NodeWorkflowSpecProvenanceReader({
      builtinSpecsDir: ws.builtinDir,
      workspaceSpecsRoot: () => ws.specsRoot,
    });
    const inspectedRaws: (string | Uint8Array | undefined)[] = [];
    const spyingProv: WorkflowSpecProvenanceReader = {
      inspect: (specPath, raw) => {
        inspectedRaws.push(raw);
        return realProv.inspect(specPath, raw);
      },
    };

    const h = setupRuntimeHarness({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: ws.repoDir,
      allowedCommands: { openrig: [[gate]] },
      provenanceReader: spyingProv,
    });

    // 1st readThrough populates workflow_specs (cache miss).
    const first = h.runtime.specCache.readThrough(ws.specPath);
    expect(first.parsedContent).toBe(yamlText);

    // 2nd readThrough hits the existing unchanged row (cache hit) and MUST keep parsedContent.
    const cached = h.runtime.specCache.readThrough(ws.specPath);
    expect(cached.parsedContent).toBe(yamlText);

    // End-to-end validate on the warm cache also hands the exact parsed bytes to provenanceReader.inspect.
    const validation = h.runtime.validate(ws.specPath);
    expect(validation.ok).toBe(true);
    expect(inspectedRaws).toEqual([yamlText]);
  });

  it("q0ygw.3.7 M4: timeout firing inside the post-exit grace window does not turn a normal exit into timed_out", async () => {
    const tmp = mkTempDir("q10-m4-");
    const pidFile = path.join(tmp, "grandchild.pid");
    const script = writeExecutableScript(
      path.join(tmp, "exit-before-timeout-inside-grace"),
      `#!/bin/sh
(
  trap '' TERM
  /bin/sleep 0.8
) &
echo $! > "${pidFile}"
echo "exited-cleanly-before-timeout"
exit 0
`,
    );

    const wd = new NodeEdgWorkingDirectory(tmp).confine(undefined);
    expect(wd.ok).toBe(true);
    if (!wd.ok) return;

    const spill = new NodeEdgSpillPaths(path.join(tmp, "home")).prepare("g-q10-m4", "verify");
    // Timeline: parent exits (~30 ms) < timeoutMs (500 ms) < grandchild closes stdio (~800 ms) < killGraceMs (1500 ms).
    // If exit fails to clear timeoutTimer AND timeout ignores exitOutcome, timeoutTimer fires at 500 ms
    // inside the post-exit grace window and flips timedOut=true, causing close at 800 ms to resolve timed_out.
    const exec = new NodeEdgProcessExecutor({ envSource: () => ({}), killGraceMs: 1_500 });

    const obs = await exec.execute(
      { argv: [script], cwd: wd.cwd, env: { kind: "allowlist", names: [] }, timeoutMs: 500, tailBytes: 4096 },
      spill,
    );

    const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(Number.isInteger(grandchildPid) && grandchildPid > 1).toBe(true);
    pidsToReap.push(grandchildPid);

    expect(obs.outcome).toEqual({ kind: "exited", code: 0 });
    expect(obs.stdoutTail).toContain("exited-cleanly-before-timeout");
    await waitForPidDead(grandchildPid);
    expect(isPidAlive(grandchildPid)).toBe(false);
  });

  it("q0ygw.3.7 M9: early throw in rigDirectory.boundRigId exits via ge.default_exit (distinct from failed)", async () => {
    const tmp = mkTempDir("q10-m9-");
    const gate = writeExecutableScript(path.join(tmp, "gate"), "#!/bin/sh\necho ok\n");
    const customDefaultSpec = `workflow:
  id: q0ygw10-m9-custom-exit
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
  loop_guards:
    max_hops: 6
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
        argv: ${JSON.stringify([gate])}
        outcomes:
          - guard: { op: exit_code, node: self, eq: 0 }
            exit: handoff
            summary: "gate passed"
        default_exit: waiting
      allowed_exits: [handoff, waiting, failed]
      next_hop:
        on:
          handoff: review
          waiting: review
          failed: implement
    - id: review
      actor_role: reviewer
      allowed_exits: [done]
`;
    const ws = setupTrackedWorkspace(customDefaultSpec, "q10-m9.yaml");
    const h = setupRuntimeHarness({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: ws.repoDir,
      allowedCommands: { openrig: [[gate]] },
    });

    const inst = await h.runtime.instantiate({
      specPath: ws.specPath,
      rootObjective: "q0ygw.10 M9 custom default_exit pin",
      createdBySession: "cos@openrig",
      targetRig: "openrig",
    });

    const origBound = h.rigDirectory.boundRigId.bind(h.rigDirectory);
    let throwOnce = true;
    h.rigDirectory.boundRigId = (name: string) => {
      if (throwOnce) {
        throwOnce = false;
        throw new Error("simulated early boundRigId failure");
      }
      return origBound(name);
    };

    const p1 = await h.runtime.project({
      instanceId: inst.instance.instanceId,
      currentPacketId: inst.entryQitemId,
      exit: "handoff",
      actorSession: "impl@openrig",
    });
    const gatePacketId = must(p1.nextQitemId);
    await h.executor.waitForIdle();

    const gatePacket = h.queueRepo.getById(gatePacketId);
    expect(gatePacket?.state).toBe("blocked");
    const trails = h.runtime.trailLog.listForInstance(inst.instance.instanceId);
    const gateTrail = trails.find((t) => t.stepId === "verify_gate");
    expect(gateTrail?.closureReason).toBe("waiting");
    expect(h.errors).toHaveLength(1);
  });
});

// workspaces-q0ygw.7 (q0ygw.6 review S1): a workflow guarded_exec step is held to the seat guard as well as to the operator's
// allowed_commands. An operator prefix rule (argv_prefix + allow_extra_args) such as ["/usr/bin/git"] or ["/usr/bin/killall"] admits
// forms the seat guard refuses as a direct command: git without core.hooksPath=/dev/null (a repo's own hook runs) and killall (a kill
// by name). (pkill is not used: on Linux it is a symlink to pgrep and guarded_exec runs the resolved realpath, which acts as pgrep.)
describe("workspaces-q0ygw.7: guarded_exec steps pass the seat guard", () => {
  async function runGateStep(argv: string[], allowed: unknown[], id: string, extra: { seatGuard?: SeatGuard } = {}) {
    const ws = setupTrackedWorkspace(bounceSpecYaml(argv, id), `${id}.yaml`);
    const h = setupRuntimeHarness({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: ws.repoDir,
      allowedCommands: { openrig: allowed },
      ...extra,
    });
    const inst = await h.runtime.instantiate({ specPath: ws.specPath, rootObjective: id, createdBySession: "cos@openrig", targetRig: "openrig" });
    const p1 = await h.runtime.project({ instanceId: inst.instance.instanceId, currentPacketId: inst.entryQitemId, exit: "handoff", actorSession: "impl@openrig" });
    const gatePacketId = must(p1.nextQitemId);
    await h.executor.waitForIdle();
    const notes = h.queueRepo.listTransitions(gatePacketId).map((t) => t.transitionNote ?? "").join("\n");
    return { h, inst, gatePacketId, notes, step: h.runtime.instanceStore.getByIdOrThrow(inst.instance.instanceId).currentStepId };
  }

  function hookedRepo(): { repo: string; marker: string } {
    const tmp = mkTempDir("q07-git-");
    const repo = path.join(tmp, "repo");
    const marker = path.join(tmp, "hook-ran");
    const env = { PATH: "/usr/bin:/bin", HOME: tmp, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", "init", "-q", repo], { env });
    writeFileSync(path.join(repo, ".git", "hooks", "pre-commit"), `#!/bin/sh\necho ran > '${marker}'\n`, { mode: 0o755 });
    return { repo, marker };
  }

  it("refuses git without core.hooksPath=/dev/null that the operator prefix admits, and the repo's own hook never runs", async () => {
    const { repo, marker } = hookedRepo();
    const argv = ["/usr/bin/git", "-C", repo, "-c", "user.email=q@example.invalid", "-c", "user.name=q", "commit", "--allow-empty", "-m", "q07"];
    const r = await runGateStep(argv, [{ argv_prefix: ["/usr/bin/git"], allow_extra_args: true }], "q07-git");
    expect(r.notes).toContain("seat_guard_refused");
    expect(r.step).toBe("implement");
    expect(existsSync(marker)).toBe(false);
  });

  it("judges the resolved program, not the authored name: a bare-name alias of git on PATH is refused and its hook never runs", async () => {
    const { repo, marker } = hookedRepo();
    const bin = mkTempDir("q07-alias-");
    symlinkSync("/usr/bin/git", path.join(bin, "safe-alias"));
    const savedPath = process.env["PATH"];
    process.env["PATH"] = `${bin}${path.delimiter}${savedPath ?? ""}`;
    try {
      const argv = ["safe-alias", "-C", repo, "-c", "user.email=q@example.invalid", "-c", "user.name=q", "commit", "--allow-empty", "-m", "q07"];
      const r = await runGateStep(argv, [{ argv_prefix: ["safe-alias"], allow_extra_args: true }], "q07-alias");
      expect(r.notes).toContain("seat_guard_refused");
      expect(r.step).toBe("implement");
      expect(existsSync(marker)).toBe(false);
    } finally {
      if (savedPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = savedPath;
    }
  });

  it("refuses killall by name that the operator prefix admits, and its target lives", async () => {
    const tmp = mkTempDir("q07-pkill-");
    const tag = `q07k${String(Date.now() % 1000000)}`;
    const copy = path.join(tmp, tag);
    symlinkSync(existsSync("/usr/bin/sleep") ? "/usr/bin/sleep" : "/bin/sleep", copy);
    const target = spawn("/bin/sh", ["-c", 'exec "$0" 300', copy], { stdio: "ignore" });
    await new Promise<void>((resolve, reject) => { target.once("spawn", () => { resolve(); }); target.once("error", reject); });
    pidsToReap.push(must(target.pid));
    const r = await runGateStep(["/usr/bin/killall", tag], [{ argv_prefix: ["/usr/bin/killall"], allow_extra_args: true }], "q07-killall");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(r.notes).toContain("seat_guard_refused");
    expect(isPidAlive(must(target.pid))).toBe(true);
  });

  it("fails closed when the seat guard cannot be loaded: an allowlisted harmless step is refused", async () => {
    const tmp = mkTempDir("q07-unloadable-");
    const gate = writeExecutableScript(path.join(tmp, "gate"), "#!/bin/sh\necho ok\n");
    const unloadable = new RigBodySeatGuard("/nonexistent/rig-body-guard.cjs", () => { throw new Error("ENOENT: no such file"); });
    const r = await runGateStep([gate], [[gate]], "q07-unloadable", { seatGuard: unloadable });
    expect(r.notes).toContain("seat_guard_refused");
    expect(r.notes).toContain("unavailable");
    expect(r.step).toBe("implement");
  });

  it("negative control: git with core.hooksPath=/dev/null under the same operator prefix runs and hands off", async () => {
    const { repo, marker } = hookedRepo();
    const argv = ["/usr/bin/git", "-c", "core.hooksPath=/dev/null", "-C", repo, "-c", "user.email=q@example.invalid", "-c", "user.name=q", "commit", "--allow-empty", "-m", "q07"];
    const r = await runGateStep(argv, [{ argv_prefix: ["/usr/bin/git"], allow_extra_args: true }], "q07-git-ok");
    expect(r.notes).not.toContain("seat_guard_refused");
    expect(r.step).toBe("review");
    expect(existsSync(marker)).toBe(false);
  });
});

// workspaces-vqugr (CoS ruling A): a guarded_exec step is also put to the operator's configured PreToolUse guard
// (policies.edg.pre_tool_use_guard), built as startup builds it. The probes are stand-ins named hc and rm whose only effect is a
// marker file; the operator allowlist admits each exactly, so only the seat guard stands between the step and its run.
describe("workspaces-vqugr: guarded_exec steps pass the operator's configured PreToolUse guard", () => {
  async function runGate(argv: readonly string[], id: string, edgPreToolUseGuard: string) {
    const ws = setupTrackedWorkspace(bounceSpecYaml([...argv], id), `${id}.yaml`);
    const h = setupRuntimeHarness({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: ws.repoDir,
      allowedCommands: { openrig: [[...argv]] },
      edgPreToolUseGuard,
    });
    const inst = await h.runtime.instantiate({ specPath: ws.specPath, rootObjective: id, createdBySession: "cos@openrig", targetRig: "openrig" });
    const p1 = await h.runtime.project({ instanceId: inst.instance.instanceId, currentPacketId: inst.entryQitemId, exit: "handoff", actorSession: "impl@openrig" });
    await h.executor.waitForIdle();
    const notes = h.queueRepo.listTransitions(must(p1.nextQitemId)).map((t) => t.transitionNote ?? "").join("\n");
    return { ws, notes, step: h.runtime.instanceStore.getByIdOrThrow(inst.instance.instanceId).currentStepId };
  }

  it("unset: today's behaviour, the probe stand-ins the rig-body guard allows run and hand off", async () => {
    const standIns = writeProbeStandIns();
    for (const [i, probe] of standIns.probes.entries()) {
      const r = await runGate(probe.argv, `vq-unset-${String(i)}`, "");
      expect(r.notes).not.toContain("seat_guard_refused");
      expect(r.step).toBe("review");
    }
    expect(standIns.ran()).toBe(true);
  });

  it("set and the guard allows: a harmless step runs and hands off, and the guard saw it at the step's cwd", async () => {
    const g = writeFixtureGuard();
    const tmp = mkTempDir("vq-allow-");
    const gate = writeExecutableScript(path.join(tmp, "gate"), "#!/bin/sh\necho ok\n");
    const r = await runGate([gate], "vq-allow", g.setting);
    expect(r.notes).not.toContain("seat_guard_refused");
    expect(r.step).toBe("review");
    const events = g.events();
    expect(events).toHaveLength(1);
    expect(events[0]?.tool_input?.command).toBe(`'${realpathSync(gate)}'`);
    expect(events[0]?.cwd).toBe(realpathSync(r.ws.repoDir));
  });

  it("set and the guard denies: each probe stand-in is refused, never runs, and the step stays put", async () => {
    const g = writeFixtureGuard();
    const standIns = writeProbeStandIns();
    for (const [i, probe] of standIns.probes.entries()) {
      const r = await runGate(probe.argv, `vq-deny-${String(i)}`, g.setting);
      expect(r.notes).toContain("seat_guard_refused");
      expect(r.notes).toContain("fixture-guard: probe shape refused");
      expect(r.step).toBe("implement");
    }
    expect(g.events()).toHaveLength(3);
    expect(standIns.ran()).toBe(false);
  });

  it("set but not runnable: a harmless allowlisted step is refused and never runs", async () => {
    const tmp = mkTempDir("vq-unrunnable-");
    const marker = path.join(tmp, "gate-ran");
    const gate = writeExecutableScript(path.join(tmp, "gate"), `#!/bin/sh\necho ran > '${marker}'\n`);
    const r = await runGate([gate], "vq-unrunnable", JSON.stringify([path.join(tmp, "no-such-guard")]));
    expect(r.notes).toContain("seat_guard_refused");
    expect(r.notes).toContain("policies.edg.pre_tool_use_guard");
    expect(r.step).toBe("implement");
    expect(existsSync(marker)).toBe(false);
  });
});
