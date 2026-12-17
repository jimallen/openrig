import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
// workspaces-q0ygw.3.6 (EDG P3f Part 2): Mandatory RFC §6.3 end-to-end artery conformance suite.
// Exercises real HTTP routes (/api/workflow/*, /api/queue/*, /api/graphs/*), real SQLite DBs
// (including on-disk close + reopen across daemon restart), real NodeEdgProcessExecutor +
// EdgWorkflowExecutor + EdgContinuationService + runWorkflowBootSweep with zero mocked domain logic:
//   Scenario 1: Happy-path guarded_exec bounce loop (0 CoS wakes, factual daemon_workflow_step CCS)
//   Scenario 2: Guard-miss fallback (done without required verdict AND failed receipt -> aborted_fallback + author wake)
//   Scenario 3: Daemon restart mid-guarded_exec (BR-2 boot sweep recovers via project() with 0 duplicate executions)
//   Scenario 4: loop_guards.max_hops trips on repeated guarded_exec failures (honest failed + max_hops_guard evidence)
//   Scenario 5: Local + cross-host --on-receipt continuations across two real local HTTP daemons (origin + far host):
//               chain_of_record, seat_wakeup CCS, 0 author wakes, and fail-closed author wake on remote timeout/unreachable
//   Scenario 6: 51-02 YAML conformance (all edg-*.yaml + all 20 existing scenarios pass validateScenario)
import { instantOf } from "../src/domain/time-values.js";
import { execFileSync } from "node:child_process";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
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
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { SqliteWorkflowRigDirectory } from "../src/adapters/sqlite-workflow-rig-directory.js";
import { SqliteWorkflowStepTrails } from "../src/adapters/sqlite-workflow-step-trails.js";
import { composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import { composeEdgContinuationService } from "../src/adapters/sqlite-edg-continuation-composition.js";
import { NOOP_DIAGNOSTIC_SINK } from "../src/domain/diagnostic-sink.js";
import { UNAVAILABLE_WORKSPACE_REPOSITORY } from "../src/domain/workspace-repository.js";
import type { SettingsFile } from "../src/domain/user-settings/settings-file.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { NodeWorkflowSpecProvenanceReader } from "../src/adapters/node-workflow-provenance.js";
import { NodeGuardedExecutableResolver } from "../src/adapters/node-guarded-executable-resolver.js";
import { SettingsGuardedExecPolicyReader } from "../src/adapters/settings-guarded-exec-policy-reader.js";
import { NodeEdgWorkingDirectory, NodeEdgSpillPaths } from "../src/adapters/node-edg-working-directory.js";
import { NodeEdgProcessExecutor } from "../src/adapters/node-edg-process-executor.js";
import { nodeLifecycleFiles } from "../src/adapters/node-lifecycle-files.js";
import { DAEMON_EDG_ACTOR, EdgWorkflowExecutor, runWorkflowBootSweep } from "../src/domain/workflow/ports.js";
import type { SessionTransport } from "../src/domain/session-transport.js";
import type { QitemId } from "../src/domain/qitem-id.js";
import type { ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import type { RigRepository } from "../src/domain/rig-repository.js";
import type { WorkflowRuntime } from "../src/domain/workflow/workflow-runtime.js";
import type { EdgGraphStore } from "../src/domain/edg/ports.js";
import {
  CrossHostContinuationObserver,
  crossHostContinuationGraphIdOf,
  type EdgContinuationService,
} from "../src/domain/edg-continuation/ports.js";
import { nodeRemoteDaemonClient } from "../src/adapters/remote-daemon-http.js";
import type { HostRegistryLoadResult, HttpHostEntry, RemoteDaemonClient } from "../src/domain/hosts/ports.js";
import { deriveCrossHostSuccessorId } from "../src/domain/queue/ports.js";
import type { QueueItem } from "../src/domain/queue-repository.js";
import { workflowRoutes } from "../src/routes/workflow.js";
import { queueRoutes } from "../src/routes/queue.js";
import { graphRoutes } from "../src/routes/graphs.js";

interface TestAppEnv {
  Variables: {
    eventBus: EventBus;
    queueRepo: ComposedQueueRepository;
    rigRepo: RigRepository;
    workflowRuntime: WorkflowRuntime;
    edgGraphStore: EdgGraphStore;
    edgContinuationService: EdgContinuationService<QueueItem>;
    hostRegistryLoader?: () => HostRegistryLoadResult;
  };
}
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { workflowStores } from "./helpers/workflow-stores.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { waitBound, waitTimedOut } from "./helpers/wait-timeout.js";
import { validateScenario } from "./helpers/scenario-schema.js";
import { defaultHostDaemon, runScenarioFile } from "./helpers/scenario-pipeline.js";
import { RigBodySeatGuard } from "../src/adapters/rig-body-seat-guard.js";
import { must } from "./helpers/must.js";

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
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

function initTrackedSpecRepo(yamlText: string, filename = "workflow.yaml") {
  const root = mkTempDir("edg-p3f-");
  const openrigHome = path.join(root, "openrig-home");
  const builtinDir = path.join(root, "builtins");
  const repoDir = path.join(root, "repo");
  const specsRoot = path.join(repoDir, "specs");
  const workflowsDir = path.join(specsRoot, "workflows");
  mkdirSync(openrigHome, { recursive: true });
  mkdirSync(builtinDir, { recursive: true });
  mkdirSync(workflowsDir, { recursive: true });

  const gitEnv = hermeticGitEnv();
  execFileSync("git", ["init"], { cwd: repoDir, timeout: 5_000, env: gitEnv });
  execFileSync("git", ["config", "user.email", "edg-p3f@test.local"], { cwd: repoDir, timeout: 5_000, env: gitEnv });
  execFileSync("git", ["config", "user.name", "EDG P3f Test"], { cwd: repoDir, timeout: 5_000, env: gitEnv });
  const specPath = path.join(workflowsDir, filename);
  writeFileSync(specPath, yamlText);
  execFileSync("git", ["add", `specs/workflows/${filename}`], { cwd: repoDir, timeout: 5_000, env: gitEnv });
  execFileSync("git", ["commit", "-m", "add tracked workflow spec"], { cwd: repoDir, timeout: 5_000, env: gitEnv });
  return { root, openrigHome, builtinDir, repoDir, specsRoot, specPath };
}

function bounceWorkflowYaml(opts: {
  id: string;
  argv: string[];
  maxHops?: number;
  defaultExit?: "failed" | "waiting";
  timeoutMs?: number;
}): string {
  const timeoutLine = opts.timeoutMs !== undefined ? `        timeout_ms: ${String(opts.timeoutMs)}\n` : "";
  return `workflow:
  id: ${opts.id}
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
    max_hops: ${String(opts.maxHops ?? 6)}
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
        argv: ${JSON.stringify(opts.argv)}
${timeoutLine}        outcomes:
          - guard: { op: exit_code, node: self, eq: 0 }
            exit: handoff
            summary: "gate passed"
          - guard: { op: exit_code_not, node: self, neq: 0 }
            exit: failed
            summary: "gate failed"
        default_exit: ${opts.defaultExit ?? "failed"}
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

interface SentWake {
  readonly destination: string;
  readonly text: string;
}

function bootDaemonStack(opts: {
  dbPath?: string;
  openrigHome: string;
  builtinDir: string;
  specsRoot: string;
  workspaceRoot: string;
  allowedCommands: Record<string, string[][]>;
  seedRig?: boolean;
  hostRegistry?: () => HostRegistryLoadResult;
  remoteClient?: RemoteDaemonClient;
  observerConfig?: {
    readonly requestDeadlineMs?: number;
    readonly maxWatchTtlMs?: number;
    readonly notFoundGraceMs?: number;
    readonly minPollSpacingMs?: number;
  };
}) {
  const db = opts.dbPath ? createDb(opts.dbPath) : createDb();
  migrate(db, ALL_MIGRATIONS);

  const rigComposed = composeRigRepository(db);
  const rigRepo = rigComposed.repository;
  if (opts.seedRig !== false) {
    const rig = rigRepo.createRig("openrig");
    rigComposed.connection.setRigWorkspace(rig.id, {
      workspaceRoot: opts.workspaceRoot,
      repos: [{ name: "openrig", path: opts.workspaceRoot, kind: "project" }],
    });
    db.prepare("INSERT OR IGNORE INTO rigs (id, name) VALUES ('kernel', 'kernel')").run();
  }

  const bus = new EventBus(new SqliteRigEventLog(db));
  const sentWakes: SentWake[] = [];
  const transport = stubOf<SessionTransport>({
    send: (destination: string, text: string) => {
      sentWakes.push({ destination, text });
      return Promise.resolve({ ok: true, sessionName: destination, sent: true, verified: true });
    },
  });

  const queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock,
    validateRig: (s) => s.endsWith("@openrig") || s === "human@kernel",
    loadHumanRegistry: () => ({ ok: true, entities: [] }),
    transport,
  });
  queueRepo.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);

  const edgGraphStore = new SqliteEdgGraphStore(db);
  const watchdogJobsRepo = new SqliteWatchdogJobs(db, systemClock);
  const workflowStepTrails = new SqliteWorkflowStepTrails(db);

  const settingsStore = new SettingsStore(
    memorySettingsFile(path.join(opts.openrigHome, "config.json")),
    opts.openrigHome,
    {},
    NOOP_DIAGNOSTIC_SINK,
    () => "UTC",
  );
  settingsStore.set("policies.edg.guarded_exec_enabled", "true");
  settingsStore.set("policies.edg.allowed_commands", JSON.stringify(opts.allowedCommands));

  const policyReader = new SettingsGuardedExecPolicyReader(() => settingsStore);
  const provenanceReader = new NodeWorkflowSpecProvenanceReader({
    builtinSpecsDir: opts.builtinDir,
    workspaceSpecsRoot: () => opts.specsRoot,
  });
  const executableResolver = new NodeGuardedExecutableResolver(() => process.env["PATH"] ?? "");
  const processExecutor = new NodeEdgProcessExecutor({
    envSource: () => ({ PATH: process.env["PATH"], HOME: opts.openrigHome }),
    killGraceMs: 150,
  });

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
    spillPaths: new NodeEdgSpillPaths(opts.openrigHome),
    completeStep: async (completion) => {
      await runtime.completeGuardedExecStep(completion);
    },
  });

  const continuationService = composeEdgContinuationService({ clock: clockFrom(() => instantOf(new Date())),
    db,
    queueRepo,
    edgGraphStore,
    workflowStepTrails,
    workflowRuntime: runtime,
    sessionTransport: transport,
    eventBus: bus,
    remoteClient: opts.remoteClient,
    hostRegistry: opts.hostRegistry,
  });
  const unsubCont = continuationService.subscribeToEventBus(bus);

  const observer =
    opts.remoteClient && opts.hostRegistry
      ? new CrossHostContinuationObserver({ clock: clockFrom(() => instantOf(new Date())),
          continuationService,
          remoteClient: opts.remoteClient,
          hostRegistry: opts.hostRegistry,
          config: opts.observerConfig,
        })
      : null;

  const app: Hono<TestAppEnv> = new Hono();
  app.use("*", async (c, next) => {
    c.set("eventBus", bus);
    c.set("queueRepo", queueRepo);
    c.set("rigRepo", rigRepo);
    c.set("workflowRuntime", runtime);
    c.set("edgGraphStore", edgGraphStore);
    c.set("edgContinuationService", continuationService);
    if (opts.hostRegistry) c.set("hostRegistryLoader", opts.hostRegistry);
    await next();
  });
  app.route("/api/workflow", workflowRoutes());
  app.route("/api/queue", queueRoutes());
  app.route("/api/graphs", graphRoutes(edgGraphStore, { clock: systemClock }));

  let closed = false;
  const shutdown = async () => {
    if (closed) return;
    closed = true;
    unsubCont();
    await executor.stop();
    if (db.open) db.close();
  };
  cleanups.push(shutdown);

  return {
    db,
    app,
    queueRepo,
    edgGraphStore,
    watchdogJobsRepo,
    runtime,
    executor,
    continuationService,
    observer,
    sentWakes,
    shutdown,
  };
}

/** Host a Hono daemon app over real loopback TCP so two daemons communicate via real nodeRemoteDaemonClient HTTP. */
async function startLoopbackDaemonHttp(
  app: Hono<TestAppEnv>,
  hooks?: {
    readonly shouldHangGetQueue?: () => boolean;
    readonly onRequest?: (method: string, url: string) => void;
  },
): Promise<{ url: string; close: () => Promise<void> }> {
  const openSockets: Set<Socket> = new Set();
  const pendingTimers: Set<ReturnType<typeof setTimeout>> = new Set();
  const server = http.createServer((req, res) => {
    const method = req.method ?? "GET";
    const reqUrl = req.url ?? "/";
    hooks?.onRequest?.(method, reqUrl);

    if (method === "GET" && reqUrl.startsWith("/api/queue/") && hooks?.shouldHangGetQueue?.()) {
      const timer = setTimeout(() => {
        pendingTimers.delete(timer);
        if (!res.writableEnded) {
          res.statusCode = 504;
          res.end("simulated hang");
        }
      }, 10_000);
      pendingTimers.add(timer);
      res.on("close", () => {
        clearTimeout(timer);
        pendingTimers.delete(timer);
      });
      return;
    }

    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === "string") headers[k] = v;
        }
        const rawBody = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
        const response = await app.request(reqUrl, {
          method,
          headers,
          ...(rawBody && method !== "GET" && method !== "HEAD" ? { body: rawBody } : {}),
        });
        res.statusCode = response.status;
        response.headers.forEach((v, k) => res.setHeader(k, v));
        res.end(await response.text());
      })();
    });
  });
  server.on("connection", (sock) => {
    openSockets.add(sock);
    sock.on("close", () => openSockets.delete(sock));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => { resolve(); }));
  const addr = server.address() as { port: number };
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    for (const t of pendingTimers) clearTimeout(t);
    pendingTimers.clear();
    for (const sock of openSockets) sock.destroy();
    openSockets.clear();
    await new Promise<void>((resolve) => server.close(() => { resolve(); }));
  };
  cleanups.push(close);
  return { url: `http://127.0.0.1:${String(addr.port)}`, close };
}

async function httpJson(
  app: Hono<TestAppEnv>,
  method: "GET" | "POST",
  url: string,
  body?: unknown,
  session?: string,
): Promise<{ status: number; data: unknown }> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (session) headers["x-openrig-session"] = session;
  const res = await app.request(url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data: unknown = await res.json();
  return { status: res.status, data };
}

async function waitUntil(pred: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const bound = waitBound(timeoutMs);
  while (!pred()) {
    if (bound.expired()) throw waitTimedOut(label, bound);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("EDG P3f — RFC §6.3 Mandatory Artery Conformance Scenarios (workspaces-q0ygw.3.6)", () => {
  it("Scenario 1: happy-path guarded_exec bounce loop completes with 0 CoS wakes and factual daemon_workflow_step CCS", async () => {
    const binDir = mkTempDir("edg-p3f-s1-bin-");
    const counterFile = path.join(binDir, "count.txt");
    const gate = writeExecutableScript(
      path.join(binDir, "gate-s1"),
      `#!/bin/sh
n=0
if [ -f "${counterFile}" ]; then n=$(cat "${counterFile}"); fi
n=$((n + 1))
echo "$n" > "${counterFile}"
if [ "$n" -eq 1 ]; then
  echo "unit tests failed on attempt 1" >&2
  exit 1
fi
echo "unit tests passed on attempt 2"
exit 0
`,
    );
    const ws = initTrackedSpecRepo(bounceWorkflowYaml({ id: "p3f-s1-bounce", argv: [gate] }));
    const d = bootDaemonStack({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: ws.repoDir,
      allowedCommands: { openrig: [[gate]] },
    });
    d.runtime.attachGuardedExecExecutor(d.executor);

    const instRes = (await httpJson(
      d.app, "POST", "/api/workflow/instantiate",
      { specPath: ws.specPath, rootObjective: "RFC 6.3 S1", createdBySession: "cos@openrig", targetRig: "openrig" },
      "cos@openrig",
    )) as { status: number; data: { instance: { instanceId: string }; entryQitemId: string } };
    expect(instRes.status).toBe(201);
    const instanceId = instRes.data.instance.instanceId;
    d.sentWakes.length = 0;

    // Attempt 1: implement -> verify_gate (fails exit 1) -> bounces back to implement
    const p1 = (await httpJson(
      d.app, "POST", "/api/workflow/project",
      { instanceId, currentPacketId: instRes.data.entryQitemId, exit: "handoff", actorSession: "impl@openrig", resultNote: "try 1" },
      "impl@openrig",
    )) as { status: number; data: { nextQitemId: string } };
    expect(p1.status).toBe(200);
    await d.executor.waitForIdle();

    const show1 = (await httpJson(
      d.app, "GET", `/api/workflow/${instanceId}`,
    )) as { status: number; data: { status: string; currentStepId: string; currentFrontier: string[] } };
    expect(show1.status).toBe(200);
    expect(show1.data.status).toBe("active");
    expect(show1.data.currentStepId).toBe("implement");
    expect(d.sentWakes.filter((w) => w.destination === "cos@openrig")).toHaveLength(0);
    expect(d.sentWakes.filter((w) => w.destination === DAEMON_EDG_ACTOR)).toHaveLength(0);
    expect(d.sentWakes.some((w) => w.destination === "impl@openrig")).toBe(true);

    // Attempt 2: implement -> verify_gate (passes exit 0) -> routes to review (qa@openrig)
    const p2 = (await httpJson(
      d.app, "POST", "/api/workflow/project",
      { instanceId, currentPacketId: must(show1.data.currentFrontier[0]), exit: "handoff", actorSession: "impl@openrig", resultNote: "try 2" },
      "impl@openrig",
    )) as { status: number; data: { nextQitemId: string } };
    expect(p2.status).toBe(200);
    await d.executor.waitForIdle();

    const show2 = (await httpJson(d.app, "GET", `/api/workflow/${instanceId}`)) as { status: number; data: { status: string; currentStepId: string } };
    expect(show2.data.currentStepId).toBe("review");
    expect(Number(readFileSync(counterFile, "utf8").trim())).toBe(2);
    expect(d.sentWakes.filter((w) => w.destination === "cos@openrig")).toHaveLength(0);
    expect(d.sentWakes.filter((w) => w.destination === DAEMON_EDG_ACTOR)).toHaveLength(0);
    expect(d.sentWakes.some((w) => w.destination === "qa@openrig")).toBe(true);

    // Factual /api/graphs/summary + /api/graphs/:id CCS verification (no synthetic "tokens saved")
    const summary = (await httpJson(d.app, "GET", "/api/graphs/summary")) as { status: number; data: {
      graphs: number;
      executions: number;
      certificates: number;
      fallbackGraphs: number;
      bypassesByBoundary: Record<string, number>;
    } };
    expect(summary.status).toBe(200);
    // N2: matchObject stays forward-compatible with additive summary keys from workspaces-aw5h9.
    expect(summary.data).toMatchObject({
      graphs: 2,
      executions: 2,
      certificates: 2,
      fallbackGraphs: 0,
      bypassesByBoundary: { daemon_workflow_step: 2 },
    });
    const storedGraphs = d.edgGraphStore.listGraphs().filter((g) => g.workflowInstanceId === instanceId);
    expect(storedGraphs).toHaveLength(2);
    for (const g of storedGraphs) {
      const snap = (await httpJson(d.app, "GET", `/api/graphs/${g.graphId}`)) as { status: number; data: {
        graph: { status: string };
        certificates: { bypassedBoundary: string; selectorKind: string; selectorTokens: number }[];
      } };
      expect(snap.status).toBe(200);
      expect(snap.data.graph.status).toBe("completed");
      expect(snap.data.certificates).toHaveLength(1);
      expect(must(snap.data.certificates[0]).bypassedBoundary).toBe("daemon_workflow_step");
      expect(must(snap.data.certificates[0]).selectorKind).toBe("deterministic");
      expect(must(snap.data.certificates[0]).selectorTokens).toBe(0);
    }
  });

  it("Scenario 2: --on-receipt guard miss and watched failure transition to aborted_fallback and wake author with compact diagnostic", async () => {
    const ws = initTrackedSpecRepo(bounceWorkflowYaml({ id: "p3f-s2-unused", argv: ["/bin/true"] }));
    const d = bootDaemonStack({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: ws.repoDir,
      allowedCommands: {},
    });

    const onReceiptGraph = {
      version: 1,
      label: "p3f-s2-guard-miss",
      nodes: [
        {
          id: "handoff_qa",
          kind: "rig_action",
          guard: {
            op: "and",
            guards: [
              { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
              { op: "acceptance_verdict_in", qitem_id: "$root", verdicts: ["PASS"] },
            ],
          },
          action: { verb: "queue.handoff", qitem_id: "$root", to: "qa@openrig", note: "forward" },
        },
      ],
    };

    // Variant 2a: watched item closes "done" but has no PASS verdict -> guard misses -> aborted_fallback + wakes cos@openrig
    const rootA = await d.queueRepo.create({
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "root 2a",
      nudge: false,
    });
    const hA = (await httpJson(
      d.app, "POST", `/api/queue/${rootA.qitemId}/handoff`,
      { toSession: "impl@openrig", body: "impl 2a", onReceipt: onReceiptGraph },
      "cos@openrig",
    )) as { status: number; data: { created: { qitemId: string }; continuation: { graphId: string } } };
    expect(hA.status).toBe(201);
    d.sentWakes.length = 0;

    const uA = await httpJson(
      d.app, "POST", `/api/queue/${hA.data.created.qitemId}/update`,
      { state: "done", closureReason: "no-follow-on", transitionNote: "done without verdict" },
      "impl@openrig",
    );
    expect(uA.status).toBe(200);
    await waitUntil(() => d.edgGraphStore.getGraph(hA.data.continuation.graphId)?.status.kind !== "active", "S2a continuation settled");

    const gA = (await httpJson(
      d.app, "GET", `/api/graphs/${hA.data.continuation.graphId}`,
    )) as { status: number; data: { graph: { status: string }; certificates: unknown[] } };
    expect(gA.data.graph.status).toBe("aborted_fallback");
    expect(gA.data.certificates).toHaveLength(0);
    expect(d.sentWakes.some((w) => w.destination === "cos@openrig" && w.text.includes(hA.data.continuation.graphId))).toBe(true);
    expect(d.queueRepo.list({}).filter((q) => q.destinationSession === "qa@openrig")).toHaveLength(0);

    // Variant 2b: watched item ends "failed" -> aborted_fallback + wakes cos@openrig
    const rootB = await d.queueRepo.create({
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "root 2b",
      nudge: false,
    });
    const hB = (await httpJson(
      d.app, "POST", `/api/queue/${rootB.qitemId}/handoff`,
      { toSession: "impl@openrig", body: "impl 2b", onReceipt: onReceiptGraph },
      "cos@openrig",
    )) as { status: number; data: { created: { qitemId: string }; continuation: { graphId: string } } };
    expect(hB.status).toBe(201);
    d.sentWakes.length = 0;

    const uB = await httpJson(
      d.app, "POST", `/api/queue/${hB.data.created.qitemId}/update`,
      { state: "failed", transitionNote: "tests crashed" },
      "impl@openrig",
    );
    expect(uB.status).toBe(200);
    await waitUntil(() => d.edgGraphStore.getGraph(hB.data.continuation.graphId)?.status.kind !== "active", "S2b continuation settled");

    const gB = (await httpJson(
      d.app, "GET", `/api/graphs/${hB.data.continuation.graphId}`,
    )) as { status: number; data: { graph: { status: string }; certificates: unknown[] } };
    expect(gB.data.graph.status).toBe("aborted_fallback");
    expect(gB.data.certificates).toHaveLength(0);
    expect(d.sentWakes.some((w) => w.destination === "cos@openrig" && w.text.includes(hB.data.continuation.graphId))).toBe(true);

    const summary = (await httpJson(d.app, "GET", "/api/graphs/summary")) as { status: number; data: { fallbackGraphs: number; certificates: number } };
    expect(summary.data.fallbackGraphs).toBe(2);
    expect(summary.data.certificates).toBe(0);
  });

  it("Scenario 3: real on-disk daemon restart mid-guarded_exec recovers via workflow-boot-sweep with 0 duplicate executions", async () => {
    const binDir = mkTempDir("edg-p3f-s3-bin-");
    const sentinel = path.join(binDir, "exec-sentinel.log");
    // Appends one line immediately on exec, then sleeps so daemon boot #1 can crash mid-execution!
    const slowGate = writeExecutableScript(
      path.join(binDir, "slow-gate-s3"),
      `#!/bin/sh
echo "RUN" >> "${sentinel}"
sleep 20
exit 0
`,
    );
    const ws = initTrackedSpecRepo(
      bounceWorkflowYaml({ id: "p3f-s3-restart", argv: [slowGate], defaultExit: "waiting", timeoutMs: 30_000 }),
    );
    const dbPath = path.join(ws.root, "daemon.db");

    // Boot #1: launch guarded_exec, confirm subprocess started (sentinel count === 1), then crash/stop before Txn 2 commits
    const boot1 = bootDaemonStack({
      dbPath,
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: ws.repoDir,
      allowedCommands: { openrig: [[slowGate]] },
      seedRig: true,
    });
    boot1.runtime.attachGuardedExecExecutor(boot1.executor);

    const instRes = (await httpJson(
      boot1.app, "POST", "/api/workflow/instantiate",
      { specPath: ws.specPath, rootObjective: "RFC 6.3 S3 restart", createdBySession: "cos@openrig", targetRig: "openrig" },
      "cos@openrig",
    )) as { status: number; data: { instance: { instanceId: string }; entryQitemId: string } };
    expect(instRes.status).toBe(201);
    const instanceId = instRes.data.instance.instanceId;

    const projRes = (await httpJson(
      boot1.app, "POST", "/api/workflow/project",
      { instanceId, currentPacketId: instRes.data.entryQitemId, exit: "handoff", actorSession: "impl@openrig" },
      "impl@openrig",
    )) as { status: number; data: { nextQitemId: QitemId } };
    expect(projRes.status).toBe(200);
    const gatePacketId = projRes.data.nextQitemId;

    await waitUntil(() => existsSync(sentinel) && readFileSync(sentinel, "utf8").trim().split("\n").length === 1, "sentinel written by boot #1");
    // Simulate daemon shutdown/crash mid-guarded_exec (stops executor without projecting Txn 2, closes SQLite DB)
    await boot1.shutdown();
    expect(readFileSync(sentinel, "utf8").trim().split("\n")).toHaveLength(1);

    // Boot #2: reopen the EXACT SAME on-disk SQLite DB, run boot sweep BEFORE attaching executor / serving work
    const boot2 = bootDaemonStack({
      dbPath,
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: ws.repoDir,
      allowedCommands: { openrig: [[slowGate]] },
      seedRig: false,
    });
    expect(boot2.queueRepo.getById(gatePacketId)?.state).toBe("in-progress");
    expect(boot2.queueRepo.getById(gatePacketId)?.destinationSession).toBe(DAEMON_EDG_ACTOR);

    const sweep = await runWorkflowBootSweep({ clock: clockFrom(() => new Date()),
      instanceStore: boot2.runtime.instanceStore,
      queueRepo: boot2.queueRepo,
      watchdogJobsRepo: boot2.watchdogJobsRepo,
      specCache: boot2.runtime.specCache,
      projectStep: (input) => boot2.runtime.project(input),
    });
    boot2.runtime.attachGuardedExecExecutor(boot2.executor);
    await boot2.executor.waitForIdle();

    expect(sweep.orphanedGuardedExecRecovered).toBe(1);
    // CRITICAL INVARIANT: sentinel file STILL has exactly 1 line -> ZERO duplicate command execution across restart!
    expect(readFileSync(sentinel, "utf8").trim().split("\n")).toHaveLength(1);
    expect(boot2.sentWakes.filter((w) => w.destination === DAEMON_EDG_ACTOR)).toHaveLength(0);

    const showAfter = (await httpJson(boot2.app, "GET", `/api/workflow/${instanceId}`)) as { status: number; data: { status: string } };
    expect(showAfter.data.status).toBe("waiting");
    const traceAfter = (await httpJson(
      boot2.app, "GET", `/api/workflow/${instanceId}/trace`,
    )) as { status: number; data: { trail: { closureEvidence?: Record<string, unknown> | null }[] } };
    expect(traceAfter.data.trail.some((t) => t.closureEvidence?.["recovery_reason"] === "daemon_restarted_mid_guarded_exec")).toBe(true);
  });

  it("Scenario 4: loop_guards.max_hops trips on repeated guarded_exec failures and terminates honestly as failed with max_hops_guard evidence", async () => {
    const binDir = mkTempDir("edg-p3f-s4-bin-");
    const counterFile = path.join(binDir, "fail-count.txt");
    const alwaysFail = writeExecutableScript(
      path.join(binDir, "always-fail-s4"),
      `#!/bin/sh
echo "FAIL" >> "${counterFile}"
exit 1
`,
    );
    const ws = initTrackedSpecRepo(
      bounceWorkflowYaml({ id: "p3f-s4-max-hops", argv: [alwaysFail], maxHops: 3 }),
    );
    const d = bootDaemonStack({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: ws.repoDir,
      allowedCommands: { openrig: [[alwaysFail]] },
    });
    d.runtime.attachGuardedExecExecutor(d.executor);

    const instRes = (await httpJson(
      d.app, "POST", "/api/workflow/instantiate",
      { specPath: ws.specPath, rootObjective: "RFC 6.3 S4 max_hops", createdBySession: "cos@openrig", targetRig: "openrig" },
      "cos@openrig",
    )) as { status: number; data: { instance: { instanceId: string }; entryQitemId: string } };
    const instanceId = instRes.data.instance.instanceId;

    // Hop 1: implement -> verify_gate (hop 2, fails -> bounces to implement)
    await httpJson(
      d.app, "POST", "/api/workflow/project",
      { instanceId, currentPacketId: instRes.data.entryQitemId, exit: "handoff", actorSession: "impl@openrig" },
      "impl@openrig",
    );
    await d.executor.waitForIdle();
    const mid = (await httpJson(d.app, "GET", `/api/workflow/${instanceId}`)) as { status: number; data: { status: string; currentFrontier: string[] } };
    expect(mid.data.status).toBe("active");

    // Hop 3: implement -> verify_gate (hop 4 > max_hops 3 -> terminates honestly as failed with max_hops_guard!)
    await httpJson(
      d.app, "POST", "/api/workflow/project",
      { instanceId, currentPacketId: must(mid.data.currentFrontier[0]), exit: "handoff", actorSession: "impl@openrig" },
      "impl@openrig",
    );
    await d.executor.waitForIdle();

    const finalShow = (await httpJson(d.app, "GET", `/api/workflow/${instanceId}`)) as { status: number; data: { status: string } };
    expect(finalShow.data.status).toBe("failed");
    expect(readFileSync(counterFile, "utf8").trim().split("\n")).toHaveLength(2);

    const trace = (await httpJson(
      d.app, "GET", `/api/workflow/${instanceId}/trace`,
    )) as { status: number; data: { trail: { closureReason?: string | null; closureEvidence?: Record<string, unknown> | null }[] } };
    expect(
      trace.data.trail.some((t) => {
        const guard = t.closureEvidence?.["max_hops_guard"];
        return (
          typeof guard === "object" &&
          guard !== null &&
          (guard as { code?: unknown }).code === "max_hops_exceeded"
        );
      }),
    ).toBe(true);
    expect(d.queueRepo.list({}).filter((q) => q.destinationSession === "human@kernel").length).toBeGreaterThanOrEqual(1);
  });

  it("Scenario 5 (local half): --on-receipt continuation fires queue.handoff preserving chain_of_record and seat_wakeup CCS with 0 author wakes", async () => {
    const ws = initTrackedSpecRepo(bounceWorkflowYaml({ id: "p3f-s5-unused", argv: ["/bin/true"] }));
    const d = bootDaemonStack({
      openrigHome: ws.openrigHome,
      builtinDir: ws.builtinDir,
      specsRoot: ws.specsRoot,
      workspaceRoot: ws.repoDir,
      allowedCommands: {},
    });

    const rootItem = await d.queueRepo.create({
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "RFC 6.3 S5 root task",
      nudge: false,
    });
    const contGraph = {
      version: 1,
      label: "p3f-s5-chain",
      nodes: [
        {
          id: "handoff_qa",
          kind: "rig_action",
          guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
          action: {
            verb: "queue.handoff",
            qitem_id: "$root",
            to: "qa@openrig",
            body: "verify impl deliverable",
            summary: "EDG continuation handoff to QA",
            note: "deterministic continuation",
          },
        },
      ],
    };

    const handoffRes = (await httpJson(
      d.app, "POST", `/api/queue/${rootItem.qitemId}/handoff`,
      { toSession: "impl@openrig", body: "implement deliverable", onReceipt: contGraph },
      "cos@openrig",
    )) as { status: number; data: { created: { qitemId: string }; continuation: { graphId: string } } };
    expect(handoffRes.status).toBe(201);
    const watchedId = handoffRes.data.created.qitemId;
    const graphId = handoffRes.data.continuation.graphId;
    d.sentWakes.length = 0;

    // impl closes watched item done -> continuation fires deterministically to qa@openrig
    const closeRes = await httpJson(
      d.app, "POST", `/api/queue/${watchedId}/update`,
      { state: "done", closureReason: "no-follow-on", transitionNote: "implemented" },
      "impl@openrig",
    );
    expect(closeRes.status).toBe(200);
    await waitUntil(() => d.edgGraphStore.getGraph(graphId)?.status.kind !== "active", "S5 continuation settled");

    const qaItems = d.queueRepo.list({}).filter((q) => q.destinationSession === "qa@openrig");
    expect(qaItems).toHaveLength(1);
    expect(must(qaItems[0]).chainOfRecord).toEqual([rootItem.qitemId, watchedId]);
    // Author seat (cos@openrig) received ZERO wakes — seat wakeup was bypassed deterministically!
    expect(d.sentWakes.filter((w) => w.destination === "cos@openrig")).toHaveLength(0);

    const graphSnap = (await httpJson(d.app, "GET", `/api/graphs/${graphId}`)) as { status: number; data: {
      graph: { status: string };
      certificates: { bypassedBoundary: string; selectorKind: string; selectorTokens: number }[];
    } };
    expect(graphSnap.status).toBe(200);
    expect(graphSnap.data.graph.status).toBe("completed");
    expect(graphSnap.data.certificates).toHaveLength(1);
    expect(must(graphSnap.data.certificates[0]).bypassedBoundary).toBe("seat_wakeup");
    expect(must(graphSnap.data.certificates[0]).selectorKind).toBe("deterministic");
    expect(must(graphSnap.data.certificates[0]).selectorTokens).toBe(0);

    const summary = (await httpJson(
      d.app, "GET", "/api/graphs/summary",
    )) as { status: number; data: { bypassesByBoundary: Record<string, number>; fallbackGraphs: number } };
    expect(summary.data.bypassesByBoundary["seat_wakeup"]).toBe(1);
    expect(summary.data.fallbackGraphs).toBe(0);
  });

  it("Scenario 5 (cross-host happy path): two real loopback HTTP daemons (origin + far host) run --on-receipt continuation preserving chain_of_record, seat_wakeup CCS, and 0 author wakes", async () => {
    const wsOrigin = initTrackedSpecRepo(bounceWorkflowYaml({ id: "p3f-s5x-origin", argv: ["/bin/true"] }));
    const wsFar = initTrackedSpecRepo(bounceWorkflowYaml({ id: "p3f-s5x-far", argv: ["/bin/true"] }));

    const farDaemon = bootDaemonStack({
      openrigHome: wsFar.openrigHome,
      builtinDir: wsFar.builtinDir,
      specsRoot: wsFar.specsRoot,
      workspaceRoot: wsFar.repoDir,
      allowedCommands: {},
    });
    const farRequests: { method: string; url: string }[] = [];
    const farHttp = await startLoopbackDaemonHttp(farDaemon.app, {
      onRequest: (method, url) => farRequests.push({ method, url }),
    });

    const farHostEntry: HttpHostEntry = {
      id: "far-host",
      hostId: "far-host",
      transport: "http",
      url: farHttp.url,
    };
    const hostRegistry = (): HostRegistryLoadResult => ({
      ok: true,
      registry: { hosts: [farHostEntry] },
    });

    const originDaemon = bootDaemonStack({
      openrigHome: wsOrigin.openrigHome,
      builtinDir: wsOrigin.builtinDir,
      specsRoot: wsOrigin.specsRoot,
      workspaceRoot: wsOrigin.repoDir,
      allowedCommands: {},
      hostRegistry,
      remoteClient: nodeRemoteDaemonClient(),
      observerConfig: { minPollSpacingMs: 0, requestDeadlineMs: 2_000 },
    });

    const rootItem = await originDaemon.queueRepo.create({
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "RFC 6.3 S5 cross-host root baton",
      nudge: false,
    });
    const expectedFarQitemId = deriveCrossHostSuccessorId(rootItem.qitemId, "impl@openrig", "far-host");
    const contGraph = {
      version: 1,
      label: "p3f-s5-cross-host-chain",
      nodes: [
        {
          id: "handoff_qa_local",
          kind: "rig_action",
          guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
          action: {
            verb: "queue.handoff",
            qitem_id: "$root",
            to: "qa@openrig",
            body: "verify cross-host deliverable",
            summary: "cross-host continuation handoff to local QA",
            note: "origin polled far daemon done",
          },
        },
      ],
    };

    // 1. Origin hands off across real HTTP to far-host with --on-receipt continuation
    const handoffRes = (await httpJson(
      originDaemon.app,
      "POST",
      `/api/queue/${rootItem.qitemId}/handoff`,
      {
        toSession: "impl@openrig",
        hostId: "far-host",
        nudge: false,
        body: "implement cross-host feature",
        onReceipt: contGraph,
      },
      "cos@openrig",
    )) as { status: number; data: {
      closed: { state: string; closureTarget: string };
      continuation: { graphId: string; status: string };
    } };
    expect(handoffRes.status).toBe(201);
    expect(handoffRes.data.closed.state).toBe("handed-off");
    expect(handoffRes.data.closed.closureTarget).toBe(`${expectedFarQitemId}@far-host`);
    const graphId = handoffRes.data.continuation.graphId;
    expect(graphId).toBe(crossHostContinuationGraphIdOf(expectedFarQitemId));
    expect(handoffRes.data.continuation.status).toBe("active");

    // Far daemon actually persisted the deterministic successor item with chain_of_record=[root]!
    const farItem = farDaemon.queueRepo.getById(expectedFarQitemId);
    expect(farItem).toBeDefined();
    expect(farItem?.destinationSession).toBe("impl@openrig");
    expect(farItem?.chainOfRecord).toEqual([rootItem.qitemId]);
    originDaemon.sentWakes.length = 0;

    // 2. Origin polls far daemon over real HTTP while item is still pending -> stays active, 0 QA handoffs, 0 author wakes
    await must(originDaemon.observer).pollOnce();
    expect(originDaemon.edgGraphStore.getGraph(graphId)?.status).toEqual({ kind: "active" });
    expect(originDaemon.queueRepo.list({}).filter((q) => q.destinationSession === "qa@openrig")).toHaveLength(0);

    // 3. Far-host seat closes farItem as "done" on farDaemon
    const farUpdate = await httpJson(
      farDaemon.app,
      "POST",
      `/api/queue/${expectedFarQitemId}/update`,
      { state: "done", closureReason: "no-follow-on", transitionNote: "far-host impl complete" },
      "impl@openrig",
    );
    expect(farUpdate.status).toBe(200);

    // 4. Origin polls far daemon over real HTTP -> observes "done" -> fires local queue.handoff to qa@openrig!
    await must(originDaemon.observer).pollOnce();
    const qaItems = originDaemon.queueRepo.list({}).filter((q) => q.destinationSession === "qa@openrig");
    expect(qaItems).toHaveLength(1);
    expect(must(qaItems[0]).chainOfRecord).toEqual([rootItem.qitemId, expectedFarQitemId]);
    expect(must(qaItems[0]).handedOffFrom).toBe(expectedFarQitemId);

    // Author seat (cos@openrig) received ZERO wakes and ZERO fallback items!
    expect(originDaemon.sentWakes.filter((w) => w.destination === "cos@openrig")).toHaveLength(0);
    expect(originDaemon.queueRepo.list({ destinationSession: "cos@openrig", tag: "edg:continuation-fallback" })).toHaveLength(0);

    // Origin /api/graphs/:id & /api/graphs/summary record deterministic seat_wakeup CCS
    const graphSnap = (await httpJson(originDaemon.app, "GET", `/api/graphs/${graphId}`)) as { status: number; data: {
      graph: { status: string };
      certificates: { bypassedBoundary: string; selectorKind: string; selectorTokens: number }[];
    } };
    expect(graphSnap.status).toBe(200);
    expect(graphSnap.data.graph.status).toBe("completed");
    expect(graphSnap.data.certificates).toHaveLength(1);
    expect(must(graphSnap.data.certificates[0]).bypassedBoundary).toBe("seat_wakeup");
    expect(must(graphSnap.data.certificates[0]).selectorKind).toBe("deterministic");
    expect(must(graphSnap.data.certificates[0]).selectorTokens).toBe(0);

    const summary = (await httpJson(
      originDaemon.app,
      "GET",
      "/api/graphs/summary",
    )) as { status: number; data: { bypassesByBoundary: Record<string, number>; fallbackGraphs: number } };
    expect(summary.data.bypassesByBoundary["seat_wakeup"]).toBe(1);
    expect(summary.data.fallbackGraphs).toBe(0);

    // N1: explicitly pin that farDaemon's loopback TCP HTTP server observed BOTH the cross-host POST
    // handoff creation AND the remote status poll GET before completion.
    expect(farRequests.some((r) => r.method === "POST" && r.url.startsWith("/api/queue"))).toBe(true);
    expect(farRequests.some((r) => r.method === "GET" && r.url.includes(expectedFarQitemId))).toBe(true);

    // 5. Subsequent pollOnce after completion sends ZERO further HTTP requests to farDaemon!
    const pollsBefore = farRequests.length;
    await must(originDaemon.observer).pollOnce();
    expect(farRequests.length).toBe(pollsBefore);
  });

  it("Scenario 5 (cross-host remote-timeout & unreachable fail-closed fallback): hung or downed far daemon transitions to aborted_fallback with 0 certs and durable author wake", async () => {
    const wsOrigin = initTrackedSpecRepo(bounceWorkflowYaml({ id: "p3f-s5f-origin", argv: ["/bin/true"] }));
    const wsFar = initTrackedSpecRepo(bounceWorkflowYaml({ id: "p3f-s5f-far", argv: ["/bin/true"] }));

    let hangReads = false;
    const farDaemon = bootDaemonStack({
      openrigHome: wsFar.openrigHome,
      builtinDir: wsFar.builtinDir,
      specsRoot: wsFar.specsRoot,
      workspaceRoot: wsFar.repoDir,
      allowedCommands: {},
    });
    const farHttp = await startLoopbackDaemonHttp(farDaemon.app, {
      shouldHangGetQueue: () => hangReads,
    });

    const farHostEntry: HttpHostEntry = {
      id: "far-host",
      hostId: "far-host",
      transport: "http",
      url: farHttp.url,
    };
    const hostRegistry = (): HostRegistryLoadResult => ({
      ok: true,
      registry: { hosts: [farHostEntry] },
    });

    const originDaemon = bootDaemonStack({
      openrigHome: wsOrigin.openrigHome,
      builtinDir: wsOrigin.builtinDir,
      specsRoot: wsOrigin.specsRoot,
      workspaceRoot: wsOrigin.repoDir,
      allowedCommands: {},
      hostRegistry,
      remoteClient: nodeRemoteDaemonClient(),
      observerConfig: { minPollSpacingMs: 0, requestDeadlineMs: 150 },
    });

    const contGraph = {
      version: 1,
      label: "p3f-s5-cross-host-fallback",
      nodes: [
        {
          id: "handoff_qa_local",
          kind: "rig_action",
          guard: { op: "queue_exit_eq", qitem_id: "$root", state: "done" },
          action: { verb: "queue.handoff", qitem_id: "$root", to: "qa@openrig", note: "should not fire on timeout/unreachable" },
        },
      ],
    };

    // Part A: Real TCP remote-timeout fail-closed fallback
    const rootTimeout = await originDaemon.queueRepo.create({
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "cross-host timeout test",
      nudge: false,
    });
    const expectedFarTimeoutId = deriveCrossHostSuccessorId(rootTimeout.qitemId, "impl@openrig", "far-host");
    const hTimeout = (await httpJson(
      originDaemon.app,
      "POST",
      `/api/queue/${rootTimeout.qitemId}/handoff`,
      { toSession: "impl@openrig", hostId: "far-host", nudge: false, body: "far task A", onReceipt: contGraph },
      "cos@openrig",
    )) as { status: number; data: { continuation: { graphId: string } } };
    expect(hTimeout.status).toBe(201);
    const timeoutGraphId = hTimeout.data.continuation.graphId;
    originDaemon.sentWakes.length = 0;

    hangReads = true;
    await must(originDaemon.observer).pollOnce();
    hangReads = false;

    const gTimeout = (await httpJson(
      originDaemon.app,
      "GET",
      `/api/graphs/${timeoutGraphId}`,
    )) as { status: number; data: { graph: { status: string }; certificates: unknown[] } };
    expect(gTimeout.data.graph.status).toBe("aborted_fallback");
    expect(gTimeout.data.certificates).toHaveLength(0);
    expect(originDaemon.queueRepo.list({}).filter((q) => q.destinationSession === "qa@openrig")).toHaveLength(0);
    const timeoutFallbacks = originDaemon.queueRepo.list({
      destinationSession: "cos@openrig",
      tag: "edg:continuation-fallback",
    });
    expect(timeoutFallbacks).toHaveLength(1);
    expect(must(timeoutFallbacks[0]).body).toContain("remote_timeout");
    expect(must(timeoutFallbacks[0]).body).toContain(`${expectedFarTimeoutId}@far-host`);
    expect(originDaemon.sentWakes.some((w) => w.destination === "cos@openrig")).toBe(true);

    // Part B: Real TCP remote-unreachable fail-closed fallback (shut down far daemon completely!)
    const rootUnreach = await originDaemon.queueRepo.create({
      sourceSession: "cos@openrig",
      destinationSession: "cos@openrig",
      body: "cross-host unreachable test",
      nudge: false,
    });
    const expectedFarUnreachId = deriveCrossHostSuccessorId(rootUnreach.qitemId, "impl@openrig", "far-host");
    const hUnreach = (await httpJson(
      originDaemon.app,
      "POST",
      `/api/queue/${rootUnreach.qitemId}/handoff`,
      { toSession: "impl@openrig", hostId: "far-host", nudge: false, body: "far task B", onReceipt: contGraph },
      "cos@openrig",
    )) as { status: number; data: { continuation: { graphId: string } } };
    expect(hUnreach.status).toBe(201);
    const unreachGraphId = hUnreach.data.continuation.graphId;
    originDaemon.sentWakes.length = 0;

    // Shut down far daemon TCP listener so subsequent poll hits ECONNREFUSED!
    await farHttp.close();
    await must(originDaemon.observer).pollOnce();

    const gUnreach = (await httpJson(
      originDaemon.app,
      "GET",
      `/api/graphs/${unreachGraphId}`,
    )) as { status: number; data: { graph: { status: string }; certificates: unknown[] } };
    expect(gUnreach.data.graph.status).toBe("aborted_fallback");
    expect(gUnreach.data.certificates).toHaveLength(0);
    expect(originDaemon.queueRepo.list({}).filter((q) => q.destinationSession === "qa@openrig")).toHaveLength(0);
    const allFallbacks = originDaemon.queueRepo.list({
      destinationSession: "cos@openrig",
      tag: "edg:continuation-fallback",
    });
    expect(allFallbacks).toHaveLength(2);
    expect(
      allFallbacks.some(
        (f) => f.body.includes("remote_unreachable") && f.body.includes(`${expectedFarUnreachId}@far-host`),
      ),
    ).toBe(true);
    expect(originDaemon.sentWakes.some((w) => w.destination === "cos@openrig")).toBe(true);

    const summary = (await httpJson(
      originDaemon.app,
      "GET",
      "/api/graphs/summary",
    )) as { status: number; data: { fallbackGraphs: number; certificates: number } };
    expect(summary.data.fallbackGraphs).toBe(2);
    expect(summary.data.certificates).toBe(0);
  });

  it("Scenario 6: all 5 new edg-*.yaml scenarios and all 20 existing 51-02 scenarios pass validateScenario", () => {
    const scenariosDir = path.resolve(import.meta.dirname, "../../test-system/scenarios");
    const files = readdirSync(scenariosDir)
      .filter((f) => f.endsWith(".yaml") && !f.endsWith("-stub.yaml"))
      .sort();
    const edgFiles = files.filter((f) => f.startsWith("edg-"));
    expect(edgFiles).toEqual([
      "edg-continuation-chain-of-record.yaml",
      "edg-continuation-guard-miss-fallback.yaml",
      "edg-guarded-exec-bounce.yaml",
      "edg-guarded-exec-max-hops.yaml",
      "edg-guarded-exec-restart-no-dup.yaml",
    ]);
    expect(files.length).toBeGreaterThanOrEqual(25);
    for (const file of files) {
      const doc = parseYaml(readFileSync(path.join(scenariosDir, file), "utf8")) as unknown;
      const res = validateScenario(doc);
      expect(res, `scenario ${file} must pass validateScenario`).toMatchObject({ ok: true });
      if (file.startsWith("edg-") && res.ok) {
        for (const step of res.scenario.steps) {
          const wf = step["workflow"] as { spec?: unknown } | undefined;
          if (typeof wf?.spec === "string") {
            const fullSpec = path.resolve(scenariosDir, wf.spec);
            expect(existsSync(fullSpec), `${file} references missing workflow spec ${wf.spec}`).toBe(true);
            expect(parseYaml(readFileSync(fullSpec, "utf8"))).toBeTruthy();
          }
          const qh = step["queue_handoff"] as { on_receipt?: unknown } | undefined;
          if (typeof qh?.on_receipt === "string") {
            const fullCont = path.resolve(scenariosDir, qh.on_receipt);
            expect(existsSync(fullCont), `${file} references missing continuation ${qh.on_receipt}`).toBe(true);
            expect(parseYaml(readFileSync(fullCont, "utf8"))).toBeTruthy();
          }
        }
      }
    }
  });
});

describe("EDG P3f — Real runScenarioFile e2e conformance for all 5 edg-*.yaml scenarios (workspaces-q0ygw.3.6)", () => {
  const scenariosDir = path.resolve(import.meta.dirname, "../../test-system/scenarios");
  const rigBin = path.resolve(import.meta.dirname, "../../cli/dist/bin-wrapper.js");
  const hermeticBaseEnv: Record<string, string | undefined> = {
    HOME: "/nonexistent-edg-p3f-home-guard",
    PATH: process.env["PATH"],
    TERM: process.env["TERM"] ?? "xterm-256color",
  };

  const edgScenarioFiles = [
    "edg-guarded-exec-bounce.yaml",
    "edg-continuation-guard-miss-fallback.yaml",
    "edg-guarded-exec-restart-no-dup.yaml",
    "edg-guarded-exec-max-hops.yaml",
    "edg-continuation-chain-of-record.yaml",
  ] as const;

  for (const file of edgScenarioFiles) {
    it(
      `executes ${file} end-to-end through the real runScenarioFile runner with verdict PASS`,
      async () => {
        const res = await runScenarioFile(path.join(scenariosDir, file), {
          rigBin,
          daemon: defaultHostDaemon,
          baseEnv: hermeticBaseEnv,
        });
        expect(res.diff ?? "", `${file} failed at step ${String(res.failedStep)}: ${res.diff ?? ""}`).toBe("");
        expect(res.verdict).toBe("PASS");
      },
      90_000,
    );
  }
});
