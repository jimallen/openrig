// Must stay first: pins the daemon cwd before any module evaluates a path.
import "./daemon-cwd-anchor.js";
import "./daemon-logging-bootstrap.js";
import { systemClock } from "./adapters/system-clock.js";
import { nodeHumanRegistryFiles } from "./adapters/node-human-registry-files.js";
import { nodeDispatchBufferFiles } from "./adapters/node-dispatch-buffer-files.js";
import { nodeSlackConfigFiles } from "./adapters/node-slack-config-files.js";
import { nodeCredentialFileReader } from "./adapters/node-credential-file-reader.js";
import { nodeInitializationFs } from "./adapters/node-initialization-fs.js";
import { runTimerTask } from "./domain/timer-edge.js";
import { serve, type ServerType } from "@hono/node-server";
import os from "node:os";
import path from "node:path";
import { enableRealSimctlIfAllowed } from "./domain/simulator-lifecycle.js";
import { nodeSimctlExec } from "./adapters/node-simctl.js";
import { osResolvedPath } from "./adapters/os-resolved-path.js";
import { pathToFileURL } from "node:url";
import { closeHttpServer, createDaemonShutdown, DAEMON_SHUTDOWN_RECEIPT, openHttpRequests, trackHttpServerResponses } from "./daemon-shutdown.js";
import { readOpenRigEnv, OPENRIG_HOME, getOpenRigHome, getDefaultOpenRigPath } from "./openrig-compat.js";
import { loadHumanRegistry } from "./domain/gateway/human-registry.js";
import { makeOperatorDeliveryEngine } from "./domain/gateway/operator-delivery-engine.js";
import { resolveDaemonDbPath } from "./daemon-db-path.js";
import { createDaemon, logStartupPhase } from "./startup.js";
import { installProcessStartClock } from "./domain/process-start-clock.js";
import { createProcessStartClock } from "./adapters/linux-proc-start-clock.js";
import { BOOT_INSTANT_FILE, FileBootInstantStore } from "./adapters/boot-instant-file-store.js";
import { scrubLaunchingSessionFromProcessEnv } from "./adapters/launching-session-env.js";
import { listenerAddressProblem, resolveBindPlan, tailnetListenerToOpen, withTailnetListener, WAITING_FOR_TAILNET_REASON, type BindPlan } from "./domain/network/bind-plan.js";
import { isDefaultOpenRigHome } from "./domain/default-home.js";
import { currentAccount, privateInstanceOnAccountCoreRefusal, type CoreAccount } from "./adapters/hc-client.js";
import { RETENTION_SWEEP_INTERVAL_MS } from "./domain/queue/queue-retention.js";
import { buildDaemonRetentionPolicy, type DaemonRetentionNumericKey } from "./domain/retention/retention-policy.js";
import { RetentionSweepService } from "./domain/retention/retention-sweep-service.js";
import { SqliteStorageRetentionAdapter } from "./adapters/sqlite-storage-retention.js";
import { sqliteRunningTmuxSeats } from "./adapters/sqlite-structural-activity-seats.js";
import {
  createStuckSweepStatus,
  resolveStuckSweepIntervalSeconds,
  runStuckSweep,
} from "./domain/queue/queue-stuck-sweep.js";
import {
  createWakeLadderStatus,
  resolveWakeRetryIntervalSeconds,
  WAKE_SUSPEND_OVERRIDE_ENV,
  WakeLadderScheduler,
} from "./domain/queue-wake-ladder.js";
import {
  composePromptStateReader,
  composeRunWakeLadderTick,
} from "./adapters/sqlite-wake-ladder-composition.js";
import {
  detectTailnetAddresses,
  detectTailscaleInterface,
} from "./middleware/peer-trust-gate.js";
import type { SlowOperationInstrumentation } from "./domain/slow-op-recorder.js";
import type { ProviderService } from "./domain/provider/provider-service.js";
import { openSettingsStore } from "./adapters/node-settings-file.js";
import { nodeInstancePrivacy } from "./adapters/instance-privacy-fs.js";
import { configuredPathConflict, dbOutsideHome, securePrivateDb, securePrivateRoot } from "./domain/instance-privacy.js";
import { claimDaemonDatabase, sweepOwnershipLocksCooperatively } from "./daemon-database-claim.js";
import { instantOf } from "./domain/time-values.js";
import { nodeLoopYield } from "./adapters/node-loop-yield.js";
import { nodeRequestListener } from "./adapters/node-request-arrival.js";
import {
  ensureOpenRigInstance,
  formatInstanceInitializationConflicts,
} from "./domain/instance-initialization.js";

/** Report failures without flooding the startup log; the complete failure list remains on the privacy result. */
function reportPrivacyFailures(root: string, failures: readonly { path: string; error: string }[]): void {
  const first = failures[0];
  if (!first) return;
  if (failures.length === 1) {
    console.error(`[instance-privacy] could not remove group/other access from ${first.path}: ${first.error}`);
    return;
  }
  console.error(`[instance-privacy] could not remove group/other access from ${root}: ${String(failures.length)} entries failed; first ${first.path}: ${first.error}`);
}

/** OPR.0.4.3.21 (51elv2) — bound the graceful-shutdown recorder drain. */
export const SLOW_OP_SHUTDOWN_DRAIN_TIMEOUT_MS = 5_000;
/** P7 — lifecycle heartbeat cadence; last-seen granularity = this interval. */
export const HEARTBEAT_INTERVAL_MS = 5_000;

/**
 * OPR.0.4.3.21 (51elv2) — drain + close the slow-operation recorder on graceful
 * shutdown and report the process exit code. Returns 0 when the recorder closes
 * cleanly (or is absent), 1 when the drain rejects, times out, or the recorder
 * is in a terminal-failure state — an unproven/lost drain must never look like a
 * clean exit. Bounded by ONE finite timer that stays REFERENCED until the drain
 * settles or times out — it is the only handle that can enforce the bound once
 * the servers and recorder Worker are unreferenced — and is cleared after
 * settlement; adds no retry, queue repair, migration, or supervisor machinery.
 */
export async function drainSlowOpRecorderOnShutdown(
  recorder: Pick<SlowOperationInstrumentation, "flush" | "close"> | undefined,
  opts?: { timeoutMs?: number; log?: (message: string, error?: unknown) => void },
): Promise<number> {
  const drain = recorder?.close ?? recorder?.flush;
  if (!recorder || !drain) return 0;
  const log = opts?.log ?? ((message: string, error?: unknown) => { console.error(message, error); });
  const timeoutMs = opts?.timeoutMs ?? SLOW_OP_SHUTDOWN_DRAIN_TIMEOUT_MS;

  let drainError: unknown;
  // Track rejection independently of its value: a Promise may reject with a
  // falsey value (undefined / null / false / 0 / ""), which is still a failure.
  const drainState = { settled: false, rejected: false };
  const isSettled = (): boolean => drainState.settled;
  const isRejected = (): boolean => drainState.rejected;
  const drainPromise = Promise.resolve()
    .then(() => drain.call(recorder))
    .then(
      () => { drainState.settled = true; },
      (error: unknown) => { drainError = error; drainState.rejected = true; drainState.settled = true; },
    );

  // This finite timer is the ONLY thing keeping shutdown alive long enough to
  // enforce the bound once the servers + recorder Worker are unreferenced, so
  // it must stay referenced (do NOT unref it); it is cleared after settlement.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise: Promise<void> = new Promise((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });

  await Promise.race([drainPromise, timeoutPromise]);
  if (timer) clearTimeout(timer);

  if (!isSettled()) {
    log("[slow-operation] shutdown drain timed out; instrumentation records may be lost");
    return 1;
  }
  if (isRejected()) {
    log("[slow-operation] shutdown drain failed; instrumentation records may be lost", drainError);
    return 1;
  }
  return 0;
}

/** OPR.0.3.4.9 — extracted for testability. Starts the periodic snapshot
 *  scheduler and updates the ps-projection status when enabled. */
export function startPeriodicSnapshotScheduler(deps: {
  periodicSnapshotScheduler?: { start(intervalMs: number, retentionKeep: number): void };
  psProjectionService: { setPeriodicSnapshotState(active: boolean, intervalSeconds: number): void };
  settingsStore?: { resolveOne(key: string): { value: unknown } };
}): void {
  if (!deps.periodicSnapshotScheduler) return;
  const settingsStore = deps.settingsStore;
  const enabled = settingsStore ? settingsStore.resolveOne("snapshots.periodic.enabled").value === true : true;
  if (!enabled) return;
  const intervalS = settingsStore ? (settingsStore.resolveOne("snapshots.periodic.interval_seconds").value as number) : 300;
  const retentionKeep = settingsStore ? (settingsStore.resolveOne("snapshots.periodic.retention_keep").value as number) : 10;
  deps.periodicSnapshotScheduler.start(intervalS * 1000, retentionKeep);
  deps.psProjectionService.setPeriodicSnapshotState(true, intervalS);
}

/** OPR.0.4.6.FS-1 W2 — start the queue-retention maintenance sweep (arch D3): a
 *  boot sweep + a daily tick that archives aged terminal `queue_transitions`
 *  (never-delete) and prunes `watchdog_history`, both in bounded batches with
 *  event-loop yields. Reads the `retention.*` settings (baked defaults via
 *  RETENTION_DEFAULTS). Fire-and-forget with error logging — a sweep failure must
 *  never crash the daemon. Returns the daily interval handle (cleared on
 *  shutdown), or null when disabled.
 *  `db` is the daemon's connection, handed in by the composition root (workspaces-yn3o.1; it was read off the rig repository). */
export function startQueueRetentionScheduler(db: import("better-sqlite3").Database, deps: {
  settingsStore?: { resolveOne(key: string): { value: unknown } };
}): ReturnType<typeof setInterval> | null {
  const store = deps.settingsStore;
  const enabled = store ? store.resolveOne("retention.enabled").value === true : true;
  if (!enabled) return null;
  const sweepService = new RetentionSweepService(new SqliteStorageRetentionAdapter(db));
  const num = (key: DaemonRetentionNumericKey, fallback: number): number => {
    const v = store ? store.resolveOne(key).value : fallback;
    return typeof v === "number" ? v : fallback;
  };
  const runOnce = (): void => {
    const policy = buildDaemonRetentionPolicy(num);
    void sweepService.runSweep(policy, new Date().toISOString()).catch((err: unknown) => {
      console.error(`[queue-retention] sweep error: ${err instanceof Error ? err.message : String(err)}`);
    });
  };
  runOnce(); // boot sweep (fire-and-forget)
  const DAILY_MS = RETENTION_SWEEP_INTERVAL_MS;
  return setInterval(runOnce, DAILY_MS);
}

/** S02 (OPR.0.5.5.2) — start the STANDING STUCK SWEEP: both halves of "is anything
 *  silently stuck" (claimed-never-closed; sender-believed-delivered-never-woken) plus the
 *  unclaimed-obligation net and the dangling-closure custody class, on the config-keyed
 *  cadence (`queue.stuck_sweep_interval_seconds`). Findings route as durable rows to the
 *  owning seats; a clean sweep records only the healthz heartbeat; a failing sweep is loud
 *  on that surface and the log, never a silent skip. Boot sweep + interval, retention
 *  pattern. Returns the interval handle (cleared on shutdown), or null when the queue
 *  repository is absent (direct-construction harnesses).
 */
export function startStuckSweepScheduler(deps: {
  queueRepo?: import("./domain/queue-repository.js").QueueRepository | undefined;
  stuckSweepStatus?: import("./domain/queue/queue-stuck-sweep.js").StuckSweepStatus;
}): ReturnType<typeof setInterval> | null {
  const queueRepo = deps.queueRepo;
  if (!queueRepo) return null;
  const status = createStuckSweepStatus(systemClock);
  deps.stuckSweepStatus = status; // healthz reads this snapshot
  let running = false;
  const runOnce = (): void => {
    // A pass gives the loop its turn between rows, so the next tick can come while it still runs: two passes would file one finding twice.
    if (running) return;
    running = true;
    // runStuckSweep never throws (failure is recorded loudly on the status surface);
    // the catch is the never-crash-the-daemon belt for the promise chain itself.
    void runStuckSweep({ clock: systemClock, loopYield: nodeLoopYield, queueRepo, status, credentialFiles: nodeCredentialFileReader, hostRegistryPath: () => getDefaultOpenRigPath("hosts.yaml"), settings: openSettingsStore() }).catch((err: unknown) => {
      console.error(`[stuck-sweep] scheduler error: ${err instanceof Error ? err.message : String(err)}`);
    }).finally(() => { running = false; });
  };
  runOnce(); // boot sweep (fire-and-forget)
  return setInterval(runOnce, resolveStuckSweepIntervalSeconds(openSettingsStore()) * 1000);
}

/** S01 (OPR.0.5.5.1) — start the WAKE-OR-ESCALATE ladder: batons whose wake failed retry
 *  on the config-keyed cadence up to the cap, then escalate through recorded rungs
 *  (destination's orchestrator — aggregated per destination — then the operator surface).
 *  Ladder state derives entirely from the row's transitions, so a daemon restart resumes
 *  every ladder at its exact position with no recovery step. Returns the scheduler
 *  (stopped on shutdown), or null when the queue repository is absent.
 *  `db` is the daemon's connection, handed in by the composition root (workspaces-yn3o.1; it was read off the rig repository). */
export function startWakeLadderScheduler(db: import("better-sqlite3").Database, deps: {
  queueRepo?: import("./domain/queue-repository.js").QueueRepository | undefined;
  wakeLadderStatus?: import("./domain/queue-wake-ladder.js").WakeLadderStatus;
  providerService?: Pick<ProviderService, "getReadModel">;
  usageLimitJitterSeconds?: number;
  seatActivityService?: Pick<import("./domain/seat-activity-service.js").SeatActivityService, "getSeatState">;
  agentActivityStore?: Pick<import("./domain/agent-activity-store.js").AgentActivityStore, "getLatestForNode">;
  gatewaySubsystem?: { dispatch: (op: string, entityBindingRef: string, payload: unknown, opts?: { decisionId?: string }) => import("./domain/gateway/dispatcher.js").DispatchResult };
}): WakeLadderScheduler | null {
  const queueRepo = deps.queueRepo;
  if (!queueRepo) return null;
  const status = createWakeLadderStatus(systemClock);
  deps.wakeLadderStatus = status; // healthz reads this snapshot
  // OPR.0.5.6.1 (R2/R1 B-2): the PRODUCTION operator rung dispatches through the
  // engine — the port is built from the live gateway subsystem, which exists by
  // the time the scheduler starts (post-bind). Absence (a gateway-less daemon
  // variant) keeps the honest unwired floor, never a silent green.
  const gatewaySubsystem = deps.gatewaySubsystem;
  const deliveryEngine = gatewaySubsystem
    ? makeOperatorDeliveryEngine({
        humanFiles: nodeHumanRegistryFiles,
        bufferFiles: nodeDispatchBufferFiles,
        home: OPENRIG_HOME,
        slackFiles: nodeSlackConfigFiles,
        queueRepo,
        dispatch: (op, ref, payload, opts) => gatewaySubsystem.dispatch(op, ref, payload, opts),
      })
    : undefined;
  const scheduler = new WakeLadderScheduler({
    runTick: () => {
      const providerService = deps.providerService;
      return composeRunWakeLadderTick({
        clock: systemClock,
        settings: openSettingsStore(),
        loadHumanRegistry: () => loadHumanRegistry(getOpenRigHome(), nodeHumanRegistryFiles),
        wakeSuspendOverride: process.env[WAKE_SUSPEND_OVERRIDE_ENV],
        db,
        queueRepo,
        status,
        ...(deliveryEngine ? { deliveryEngine } : {}),
        readPromptState: composePromptStateReader({
          db, sessionNames: queueRepo.sessionNames,
          getSeatState: (nodeId) => deps.seatActivityService?.getSeatState(nodeId),
          getLatestHook: (sessionName) => deps.agentActivityStore?.getLatestForNode({ sessionName }),
        }),
        ...(providerService
          ? { getProviderReadModel: () => providerService.getReadModel() }
          : {}),
        ...(deps.usageLimitJitterSeconds !== undefined
          ? { usageLimitJitterSeconds: deps.usageLimitJitterSeconds }
          : {}),
      });
    },
    tickIntervalMs: resolveWakeRetryIntervalSeconds(openSettingsStore()) * 1000,
  });
  scheduler.start();
  return scheduler;
}

/** workspaces-annq: how often a default bind listening on loopback only looks for its tailnet address again. */
export const TAILNET_RECHECK_INTERVAL_MS = 15_000;

/**
 * workspaces-annq: a default bind that started before its tailnet address existed listens on loopback only, and other hosts cannot
 * reach it. While the plan is `waiting`, re-check the address on a timer; when it appears, open that listener, and stop once it is up.
 * A listener that fails to open is retried on the next tick. Returns null (no timer) for an explicit bind or one already on the tailnet.
 */
export function startTailnetListenerWatch(input: {
  plan: () => BindPlan;
  observeTailnetIp: () => string | null;
  openListener: (host: string) => Promise<boolean>;
  onListening: (host: string) => void;
  intervalMs?: number;
}): ReturnType<typeof setInterval> | null {
  if (input.plan().tailnet !== "waiting") return null;
  const intervalMs = input.intervalMs ?? TAILNET_RECHECK_INTERVAL_MS;
  let opening = false;
  const timer = setInterval(() => {
    if (opening) return;
    const host = tailnetListenerToOpen(input.plan(), input.observeTailnetIp());
    if (!host) return;
    opening = true;
    // runTimerTask (workspaces-8w5l): a rejection here is logged and the next re-check still runs, never an unhandled rejection.
    runTimerTask("bind", () => input.openListener(host).then((listening) => {
      if (listening) {
        input.onListening(host);
        clearInterval(timer);
      } else {
        console.error(`[bind] the tailnet listener on ${host} did not open; trying again in ${String(intervalMs / 1000)} s`);
      }
    }).finally(() => { opening = false; }));
  }, intervalMs);
  timer.unref();
  return timer;
}

/** workspaces-4t07: the OS-resolved form of a path, or its lexical form when the OS cannot resolve it (so it never counts as another path). */
function resolvedOrLexical(p: string): string {
  try { return osResolvedPath(p); } catch { return path.resolve(p); }
}

/** workspaces-4t07: why this daemon must not start on the account's hc core (privateInstanceOnAccountCoreRefusal), or null. The
 *  default-home rule is the bind plan's (domain/default-home.ts); here a path the OS cannot resolve counts as itself, never as the
 *  default, so a symlinked default home is still the default and an unresolvable one is judged as a private home. */
export function accountCoreRefusalAtStart(env: NodeJS.ProcessEnv, openrigHome: string, account: CoreAccount | null): string | null {
  return privateInstanceOnAccountCoreRefusal(env, {
    openrigHome,
    defaultHome: account !== null && isDefaultOpenRigHome({ userHome: account.home, openrigHome, realPath: resolvedOrLexical }),
  }, account, osResolvedPath);
}

export async function startServer(port?: number, opts?: { realSimctl?: boolean }): Promise<ServerType | null> {
  logStartupPhase("start begin");
  // workspaces-4t07: before anything is written, refuse an instance with its own OPENRIG_HOME whose seats would run on the account's
  // hc core.
  const accountCoreRefusal = accountCoreRefusalAtStart(process.env, OPENRIG_HOME, currentAccount());
  if (accountCoreRefusal) throw new Error(accountCoreRefusal);
  const p = port ?? parseInt(readOpenRigEnv("OPENRIG_PORT", "RIGGED_PORT") ?? "7433", 10);
  // D15 — anchor the default db under OPENRIG_HOME, never a bare CWD-relative
  // filename (which could open the shared fleet db). Explicit OPENRIG_DB wins.
  const dbPath = resolveDaemonDbPath(readOpenRigEnv("OPENRIG_DB", "RIGGED_DB"), OPENRIG_HOME);
  const instanceConfig = openSettingsStore().resolveConfig();
  const instancePrivacy = nodeInstancePrivacy();
  const rawTranscriptsRoot = readOpenRigEnv("OPENRIG_TRANSCRIPTS_PATH", "RIGGED_TRANSCRIPTS_PATH");
  const transcriptsRoot = rawTranscriptsRoot !== undefined && rawTranscriptsRoot.length > 0 ? rawTranscriptsRoot : undefined;
  for (const [name, folder] of [["database", dbPath === ":memory:" ? undefined : path.dirname(dbPath)], ["transcripts", transcriptsRoot]] as const) {
    if (!folder) continue;
    const conflict = configuredPathConflict(folder, instancePrivacy);
    if (conflict) throw new Error(`Configured ${name} folder resolves to ${conflict.lexical} lexically and ${conflict.physical} in operating-system order; choose an unambiguous path`);
  }
  const initialization = ensureOpenRigInstance({
    home: OPENRIG_HOME,
    fs: nodeInitializationFs(),
    workspaceRoot: instanceConfig.workspaceRoot,
    contextRoot: instanceConfig.contextRoot,
    skillsRoot: instanceConfig.skillsRoot,
    topologyRoot: instanceConfig.topologyRoot,
    privacy: instancePrivacy,
  });
  if (!initialization.ok) {
    throw new Error(`OpenRig instance initialization blocked: ${formatInstanceInitializationConflicts(initialization)}`);
  }
  // workspaces-o9o.36: the instance, and a transcripts root configured outside it, are private to their owner.
  // A home that is the user's home or above it was refused above; here, say when privacy could not be kept, and
  // never block start for it.
  let transcriptsPrivacy: ReturnType<typeof securePrivateRoot> | undefined;
  if (transcriptsRoot) {
    transcriptsPrivacy = securePrivateRoot(transcriptsRoot, instancePrivacy);
    if (transcriptsPrivacy.status === "refused") {
      console.error(`[instance-privacy] transcripts path ${transcriptsRoot} is the user's home or above it; its modes were left alone`);
    }
  }
  reportPrivacyFailures(OPENRIG_HOME, initialization.privacy?.failures ?? []);
  if (transcriptsRoot) reportPrivacyFailures(transcriptsRoot, transcriptsPrivacy?.failures ?? []);

  // OPR.0.5.5.20 — bind intent rides ONLY the dedicated OPENRIG_BIND_HOST surface. The overloaded routing env (OPENRIG_HOST/RIGGED_HOST)
  // is observed for the provenance line below and NEVER selects the bind branch: a managed environment's injected endpoint is
  // byte-indistinguishable from opt-in (operator baton qitem-20260827070400).
  // workspaces-06u5: the daemon listens only on this host's tailnet address (D1, D6), or on loopback for a test home (D2).
  const bindPlanResult = resolveBindPlan({
    bindHostEnv: process.env["OPENRIG_BIND_HOST"],
    routingHostEnv: readOpenRigEnv("OPENRIG_HOST", "RIGGED_HOST"),
    tailscaleIp: detectTailscaleInterface(),
    hostTailnetAddresses: detectTailnetAddresses(),
    testListenerEnv: process.env["OPENRIG_TEST_LISTENER"],
    defaultHome: isDefaultOpenRigHome({ userHome: os.userInfo().homedir, openrigHome: OPENRIG_HOME, realPath: osResolvedPath }),
  });
  if (!bindPlanResult.ok) throw new Error(`[bind] ${bindPlanResult.reason}`);
  const bindPlan = bindPlanResult.plan;
  if (bindPlan.ignoredRoutingHost) {
    console.error(
      `[bind-provenance] OPENRIG_HOST=${bindPlan.ignoredRoutingHost} is ROUTING env and was ignored for bind policy — ` +
      `binding default ${bindPlan.hosts.length > 0 ? bindPlan.hosts.join(" + ") : "(no tailnet address yet)"}. Declare bind intent via --host, the daemon.host config key (file), or OPENRIG_BIND_HOST.`,
    );
  }
  // workspaces-06u5 (Jim, 2026-12-03: "Trust the tailnet"): the daemon holds no token; the peer-trust gate decides by the socket.
  const bindHosts = bindPlan.hosts;

  // OF-220: dates processes by the OS boot clock where there is one (Linux), so a stored start time names the true second.
  installProcessStartClock(createProcessStartClock(process.platform, new FileBootInstantStore(path.join(OPENRIG_HOME, BOOT_INSTANT_FILE))));

  // workspaces-annq: the plan as it is now; a late tailnet listener updates it, and healthz reads it per request.
  let currentBindPlan: BindPlan = bindPlan;
  // workspaces-s4jl: own the database before createDaemon opens it, so nothing moves or removes it while this daemon runs.
  logStartupPhase("database ownership claim begin");
  const ownedIdentity = claimDaemonDatabase(dbPath);
  logStartupPhase("database ownership claim complete");
  logStartupPhase("daemon assembly begin");
  const { app, contextMonitor, db, deps, eventLoopMonitor, hcCoreWatch, listenerOptions } = await createDaemon({
    dbPath,
    // S20 — the effective bind plan rides the health surface so adoption gates verify
    // listeners from BINDING EVIDENCE (probe each host) instead of config echo.
    bindPlan,
    bindStatus: () => currentBindPlan,
    listenPort: p,
  });

  // workspaces-o9o.74: a db configured outside the home (db.path -> OPENRIG_DB) is private to its owner too. After createDaemon, so the
  // files SQLite just created are included. Its folder is secured only when it is OpenRig's own; a shared one is named, never changed.
  // workspaces-g0ec: inside or outside is judged where the OS opens the db's folder and the home, not on the spelling: `<home>/link/..`
  // reads as inside the home while the OS opens a folder outside it.
  if (dbOutsideHome(dbPath, OPENRIG_HOME, instancePrivacy)) {
    const dbPrivacy = securePrivateDb(dbPath, instancePrivacy);
    const dbFolder = dbPrivacy.dir ?? path.dirname(dbPath);
    if (dbPrivacy.folder === "shared") {
      console.error(`[instance-privacy] the db folder ${dbFolder} also holds ${dbPrivacy.others?.length ? dbPrivacy.others.join(", ") : "entries it could not list"}; its mode was left alone (the db files are 0600)`);
    } else if (dbPrivacy.folder === "refused") {
      console.error(`[instance-privacy] the db folder ${dbFolder} is the user's home or above it; its mode was left alone (the db files are 0600)`);
    } else if (dbPrivacy.folder === "unresolvable") {
      console.error(`[instance-privacy] the db folder ${path.dirname(dbPath)} cannot be resolved as the operating system would (a dangling link, a loop, or a \`..\` in a part that does not exist); nothing was secured`);
    }
    for (const link of dbPrivacy.symlinks) {
      console.error(`[instance-privacy] ${link} is a symlink; its target was not secured; point OPENRIG_DB at a real file`);
    }
    reportPrivacyFailures(dbFolder, dbPrivacy.failures);
  }

  // OF-208 — real `xcrun simctl` is off unless this is the production entrypoint (direct run) AND the daemon of the user's own
  // default state directory, never under a test runner. A createDaemon child, a scenario daemon (private OPENRIG_HOME) and an
  // imported startServer all keep the service disabled: it runs no simctl and starts no timer. See simulator-lifecycle.ts.
  enableRealSimctlIfAllowed(deps.simulatorLifecycle, {
    requested: opts?.realSimctl, env: process.env, userHome: os.userInfo().homedir, openrigHome: OPENRIG_HOME,
  }, nodeSimctlExec);

  // Multi-bind via N serve() instances sharing the same Hono app.
  // Hono's serve() targets a single host:port; for multi-bind we spawn
  // one per host. The contextMonitor + watchdog scheduler only start
  // once after the first successful bind callback fires.
  let monitorsStarted = false;
  let retentionTimer: ReturnType<typeof setInterval> | null = null;
  let stuckSweepTimer: ReturnType<typeof setInterval> | null = null;
  let simulatorSweepTimer: ReturnType<typeof setInterval> | null = null;
  let wakeLadderScheduler: WakeLadderScheduler | null = null;
  // P7 — lifecycle heartbeat: advance last-seen every tick while running.
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  const servers: ServerType[] = [];
  const listen = (host: string): ServerType => {
    const srv = serve({ fetch: app.fetch, port: p, hostname: host, ...(listenerOptions ? listenerOptions() : {}) }, (info) => {
      // workspaces-06u5: the plan decided where to listen; the address actually bound must agree (fail closed).
      const listenProblem = listenerAddressProblem(currentBindPlan, info.address);
      if (listenProblem) {
        console.error(listenProblem);
        process.exit(1);
      }
      logStartupPhase("listener ready");
      console.log(`OpenRig daemon listening on http://${host}:${String(info.port)}`);
      if (!monitorsStarted) {
        monitorsStarted = true;
        contextMonitor.start();
        // PL-004 Phase C: start watchdog scheduler. Joins the supervision
        // tree post-bind so the HTTP surface is ready before the first
        // tick (matches contextMonitor pattern).
        deps.watchdogScheduler?.start();
        // S10 — start the gateway subsystem's NETWORK services (replay, outbound poll,
        // Socket Mode inbound) post-bind, contextMonitor pattern: the composed wire is
        // already active; only its dial-out half waits for the supervision tree.
        deps.gatewaySubsystem?.startServices();
        // Slice 15 — start the seat-activity scheduler (1Hz default).
        // Polls every running tmux-bound seat's window_activity timestamp so
        // PsProjectionService + node-inventory enrichment serve
        // fresh data on each request.
        deps.seatActivityService?.start(deps.seatInventoryFacts);
        // 5b82324b — the structural pane-activity cache, on the same 1Hz cadence.
        deps.seatStructuralActivityService?.start(sqliteRunningTmuxSeats(db));
        // OPR.0.4.3.19 — start the liveness identity reconciler (5s default).
        // Persists the per-seat pane PID/command verdict so node-inventory
        // gates the running/active projection on verified process identity.
        deps.seatIdentityReconciler?.start();
        // OF-286 — tell the rig's Chief of Staff when a Pi or OMP seat starts and stops looping on model errors.
        deps.seatModelErrorLoopNotifier?.start();
        // workspaces-ja6y — tell the rig's Chief of Staff when a watched seat has been idle with no work (off until configured).
        deps.idleSeatAlertNotifier?.start();
        deps.pendingRenewalRunner?.start();
        // workspaces-gy8r PR-C — tell the rig's Chief of Staff when a live seat has had no open task for N minutes (off until configured; removes nothing).
        deps.unrepresentedSeatPromptNotifier?.start();
        // workspaces-o2ic U2 — sweep each rig's worktrees after a daemon start, a restore or a seat launch (report only; never waits).
        deps.worktreeSweep?.start();
        // workspaces-goc1 U1 — host-wide memory/swap watch (deferred load sweep + hourly; report & alert only in U1).
        deps.hostMemoryWatch?.start();
        deps.hostInotifyWatch?.start();
        // workspaces-l6g3 (b) — tell the rig when a seat's conversation moved to a Claude background session.
        deps.backgroundHeldSeatNotifier?.start();
        // workspaces-9oyay — find a running Claude seat launched without the accept setting before a message is sent to it.
        deps.acceptSettingWatch?.start();
        // workspaces-q0ygw.3.4 (EDG P3e) — origin-polls-far-daemon observer for cross-host --on-receipt continuations.
        deps.edgCrossHostContinuationObserver?.start();
        startPeriodicSnapshotScheduler(deps);
        // OPR.0.4.6.FS-1 W2 — boot sweep + daily retention tick (bounded,
        // yields between batches; a sweep failure is logged, never fatal).
        retentionTimer = startQueueRetentionScheduler(db, deps);
        // S02 — the standing stuck sweep: nobody has to remember to run the verbs.
        stuckSweepTimer = startStuckSweepScheduler(deps);
        // OF-208 — the simulator size-cap sweep (boot sweep, then every 10 minutes; never started off darwin).
        simulatorSweepTimer = deps.simulatorLifecycle?.startSweepTimer() ?? null;
        // S01 — wake-or-escalate on batons: a failed baton wake retries on schedule,
        // then escalates through recorded rungs; never a silent park.
        wakeLadderScheduler = startWakeLadderScheduler(db, deps);
        // P7 — lifecycle heartbeat (advances last-seen). A write failure logs and
        // continues (the render degrades to an older last-seen honestly); the
        // store guards not-stopped so a tick can never pass stopped_at.
        heartbeatTimer = setInterval(() => {
          try {
            deps.daemonLifecycleStore.recordHeartbeat(instantOf(new Date()));
          } catch (err) {
            console.error("[lifecycle-heartbeat] write failed (non-fatal)", err);
          }
        }, HEARTBEAT_INTERVAL_MS);
      }
    });
    trackHttpServerResponses(srv, deps.requestPhaseObserver ? nodeRequestListener(deps.requestPhaseObserver) : undefined);
    servers.push(srv);
    return srv;
  };
  logStartupPhase("listener bind begin");
  for (const host of bindHosts) listen(host);
  // workspaces-lwpv: remove the identity lock files nobody holds, once per start, after this daemon's claim and off the startup path.
  setImmediate(() => {
    void sweepOwnershipLocksCooperatively(ownedIdentity ? [ownedIdentity] : []).catch((err: unknown) => {
      console.error(`[db-owner] lock sweep failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  });

  // workspaces-annq: a default bind with no tailnet address at start listens on loopback only. Say so, and open the tailnet listener
  // when the address appears (the host's own wait for Tailscale gives up after a bound, and nothing rebound before this).
  if (currentBindPlan.tailnet === "waiting") {
    console.error(`[bind] ${WAITING_FOR_TAILNET_REASON} Re-checking every ${String(TAILNET_RECHECK_INTERVAL_MS / 1000)} s.`);
  }
  const tailnetWatch = startTailnetListenerWatch({
    plan: () => currentBindPlan,
    observeTailnetIp: detectTailscaleInterface,
    openListener: (host) => new Promise<boolean>((resolve) => {
      const srv = listen(host);
      srv.once("listening", () => { resolve(true); });
      srv.once("error", (err: Error) => {
        console.error(`[bind] the tailnet listener on ${host} failed: ${err.message}`);
        servers.splice(servers.indexOf(srv), 1);
        resolve(false);
      });
    }),
    onListening: (host) => {
      currentBindPlan = withTailnetListener(currentBindPlan, host);
    },
  });

  // PL-004 Phase C: graceful shutdown — stop scheduler before process
  // exit so any in-flight policy evaluation completes (or is awaited).
  // Multi-bind: close every serve() instance in parallel.
  deps.healthDiagnosis?.start();
  const shutdown = createDaemonShutdown({
    receiptPath: path.join(OPENRIG_HOME, DAEMON_SHUTDOWN_RECEIPT),
    phases: [
      ["timers", () => {
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        if (retentionTimer) clearInterval(retentionTimer);
        if (stuckSweepTimer) clearInterval(stuckSweepTimer);
        if (simulatorSweepTimer) clearInterval(simulatorSweepTimer);
        if (tailnetWatch) clearInterval(tailnetWatch);
      }],
      ["proof-source-watch", () => deps.proofSourceWatch?.close()],
      ["health-diagnosis", () => deps.healthDiagnosis?.stop()],
      ["watchdog", () => deps.watchdogScheduler?.stop()],
      ["seat-activity", () => deps.seatActivityService?.stop()],
      ["seat-structural-activity", () => deps.seatStructuralActivityService?.stop()],
      ["seat-identity", () => deps.seatIdentityReconciler?.stop()],
      ["seat-model-error-loop-notice", () => deps.seatModelErrorLoopNotifier?.stop()],
      ["idle-seat-alert-notice", () => deps.idleSeatAlertNotifier?.stop()],
      ["pending-renewal", () => deps.pendingRenewalRunner?.stop()],
      ["unrepresented-seat-prompt-notice", () => deps.unrepresentedSeatPromptNotifier?.stop()],
      ["worktree-sweep", () => deps.worktreeSweep?.stop()],
      ["host-memory-watch", () => deps.hostMemoryWatch?.stop()],
      ["host-inotify-watch", () => deps.hostInotifyWatch?.stop()],
      ["background-held-seat-notice", () => deps.backgroundHeldSeatNotifier?.stop()],
      ["accept-setting-watch", () => deps.acceptSettingWatch?.stop()],
      ["edg-cross-host-continuation-observer", () => deps.edgCrossHostContinuationObserver?.stop()],
      ["periodic-snapshot", () => deps.periodicSnapshotScheduler?.stop()],
      ["gateway", () => deps.gatewaySubsystem?.stop()],
      ["wake-ladder", () => wakeLadderScheduler?.stop()],
      // Before the monitor: its tick is what tells the witness that the thread is moving.
      ["event-loop-block-recorder", () => deps.eventLoopBlockRecorder?.stop()],
      ["event-loop-monitor", () => { eventLoopMonitor.stop(); }],
      // The watch holds a socket and reconnect timers; stopping it is not a statement about the core or its seats.
      ["hc-core-watch", () => hcCoreWatch?.stop()],
      // workspaces-wcwk: a seat's open AskUserQuestion holds POST /api/activity/question-wait 55 s at a time; its hook asks again, so it hears `wait` now.
      ["seat-questions", () => deps.seatQuestions?.stop()],
      ["edg-workflow-executor", () => deps.edgWorkflowExecutor?.stop()],
      ["connections", () => Promise.all(servers.map((srv) => closeHttpServer(srv)))],
      ["recorder", async () => {
        deps.requestPhaseObserver?.close();
        if (await drainSlowOpRecorderOnShutdown(deps.slowOpRecorder) !== 0) {
          throw new Error("slow-operation recorder drain incomplete; records may be lost");
        }
      }],
    ],
    // A timeout during connections names what was still open (workspaces-wcwk).
    openWork: (phase) => (phase === "connections" ? servers.flatMap((srv) => openHttpRequests(srv)) : []),
    // A service failure, open connection, or lost recorder drain is never clean.
    markClean: () => { deps.daemonLifecycleStore.recordStop(deps.daemonBootEpoch, instantOf(new Date())); },
  });
  // Repeated signals join the first shutdown instead of bypassing its evidence.
  process.on("SIGINT", () => { shutdown("SIGINT"); });
  process.on("SIGTERM", () => { shutdown("SIGTERM"); });

  // Backward-compatible single-server return (callers that just need a handle reference; multi-bind shutdown is wired via signal
  // handlers). workspaces-06u5: null while a default bind waits for its tailnet address (no listener yet).
  return servers[0] ?? null;
}

// Only start the server when this file is executed directly (not imported).
// pathToFileURL normalizes argv[1] (backslash paths on Windows) into the same
// shape as import.meta.url — a plain `file://${argv[1]}` never matches on win32,
// which made the daemon exit silently with code 0.
const isDirectRun =
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  // Before anything spawns: the tmux server this daemon starts passes its
  // environment to every seat, so drop the launching session's identity.
  const removed = scrubLaunchingSessionFromProcessEnv();
  if (removed.length) console.log(`[openrig] Seats will not inherit the launching session's ${removed.join(", ")}.`);
  void startServer(undefined, { realSimctl: true });
}
