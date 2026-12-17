// workspaces-goc1 U1+U2: Application service for the kernel host memory/swap watch.
// Runs at daemon load (deferred post-bind) and hourly across every OpenRig host, even when all project rigs are down.
// U1: observation, attribution, rotating JSONL log, and threshold alerting.
// U2 (lane=irreversible): narrow kill authority (rules (a)/(b), never-kill subtree veto, verified OS witness,
// per-PID start-time re-verified SIGTERM -> grace -> SIGKILL, on by default with OPENRIG_HOST_MEMORY_WATCH_KILL=0 off-switch).
// Pure orchestration: all OS, filesystem, process-table, signaling, and queue access arrives through outbound ports.
import {
  KILL_GRACE_MS,
  KILL_POLL_INTERVAL_MS,
  collectKillCandidateSubtreePids,
  planHostMemoryKillAlerts,
  planHostMemoryKills,
  refusalAlertDedupKey,
  type HostMemoryKillMode,
  type KillExecutionRecord,
  type KillPlan,
  type KillRefusalRecord,
  type KillTargetPid,
  type SignalOutcome,
  type VerifiedProcessSignaler,
} from "./host-memory-kill.js";
import {
  EMPTY_HOST_MEMORY_ALERT_STATE,
  HOST_MEMORY_WATCH_INTERVAL_MS,
  HOST_MEMORY_WATCH_SOURCE,
  HOST_MEMORY_WATCH_TAG,
  evaluateHostMemoryProcesses,
  formatGiB,
  isInterestingForTargetedProbes,
  parseMemoryWatchProcessTable,
  planHostMemoryAlerts,
  type HostMemoryAlertLedger,
  type HostMemoryAlertSink,
  type HostMemoryObservation,
  type HostMemoryOwnerLookup,
  type HostMemoryReader,
  type HostMemoryWatchLog,
  type HostMemoryWatchReport,
  type HostMemoryWatchTrigger,
  type HostProcessCwdsReader,
  type ObservedOrphanProcess,
  type ObservedProcessSummary,
  type ObservedRunawayHelper,
  type ProcessMemoryHeldReader,
  type ProcessMemoryHeldSample,
  type ProcessMemoryRow,
  type SentHostMemoryAlert,
} from "./host-memory-watch.js";
import { withTrueStartTimes } from "./process-start-clock.js";
import { UNAVAILABLE_PROCESS_TABLE, type ProcessTable } from "./process-table.js";
import type { MonotonicClock } from "./monotonic-clock.js";
import type { Clock, Instant } from "./time-values.js";
import type { TimerHandle } from "./timer-edge.js";
import type { ProcessCwds } from "./worktree-sweep.js";

export type { TimerHandle };

export interface HostMemoryWatchPorts {
  readonly hostname: string;
  readonly platform: string;
  readonly processTable?: ProcessTable;
  readonly memoryReader: HostMemoryReader;
  readonly memoryHeldReader: ProcessMemoryHeldReader;
  readonly processCwds: HostProcessCwdsReader;
  readonly ownerLookup: HostMemoryOwnerLookup;
  readonly watchLog: HostMemoryWatchLog;
  readonly alertLedger: HostMemoryAlertLedger;
  readonly alertSink: HostMemoryAlertSink;
  readonly defer: (run: () => void, ms: number) => TimerHandle;
  readonly scheduleInterval: (run: () => void, ms: number) => TimerHandle;
  readonly intervalMs?: number;
  readonly loadDelayMs?: number;
  readonly clock: Clock;
  readonly monotonicClock: MonotonicClock;
  readonly log: (line: string) => void;
  /** U2 kill authority ports (optional so U1 report-only tests stay clean without a signaler). */
  readonly signaler?: VerifiedProcessSignaler;
  readonly killEnabled?: boolean;
  readonly currentUid?: number | null;
  readonly daemonPid?: number;
  readonly killGraceMs?: number;
  readonly killPollIntervalMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export type HostMemorySweepOutcome =
  | { readonly ran: true; readonly report: HostMemoryWatchReport }
  | { readonly ran: false; readonly reason: "already_running" | "stopped" };

export class HostMemoryWatchService {
  private readonly ports: HostMemoryWatchPorts;
  private readonly processTable: ProcessTable;
  private readonly intervalMs: number;
  private readonly loadDelayMs: number;
  private readonly killGraceMs: number;
  private readonly killPollIntervalMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private started = false;
  private stopped = false;
  private running = false;
  private loadTimer: TimerHandle | null = null;
  private intervalTimer: TimerHandle | null = null;

  constructor(ports: HostMemoryWatchPorts) {
    this.ports = ports;
    this.processTable = ports.processTable ?? UNAVAILABLE_PROCESS_TABLE;
    this.intervalMs = ports.intervalMs ?? HOST_MEMORY_WATCH_INTERVAL_MS;
    this.loadDelayMs = ports.loadDelayMs ?? 0;
    this.killGraceMs = ports.killGraceMs ?? KILL_GRACE_MS;
    this.killPollIntervalMs = ports.killPollIntervalMs ?? KILL_POLL_INTERVAL_MS;
    this.sleep = ports.sleep ?? ((ms: number) => new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      t.unref();
    }));
  }

  /** Start deferred load sweep + repeating hourly sweep. Non-blocking and idempotent. */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.loadTimer = this.ports.defer(() => {
      this.loadTimer = null;
      void this.runOnce("load");
    }, this.loadDelayMs);
    this.intervalTimer = this.ports.scheduleInterval(() => {
      void this.runOnce("hourly");
    }, this.intervalMs);
  }

  /** Cancel scheduled sweeps on daemon shutdown. */
  stop(): void {
    this.stopped = true;
    this.loadTimer?.cancel();
    this.loadTimer = null;
    this.intervalTimer?.cancel();
    this.intervalTimer = null;
  }

  /** Run a single host memory/swap sweep. Single-flight; never throws. */
  async runOnce(trigger: HostMemoryWatchTrigger): Promise<HostMemorySweepOutcome> {
    if (this.stopped) return { ran: false, reason: "stopped" };
    if (this.running) return { ran: false, reason: "already_running" };
    this.running = true;
    const startMs = Date.parse(this.ports.clock.now());
    const killMode: HostMemoryKillMode = !this.ports.signaler
      ? "report_only"
      : this.ports.killEnabled === false
        ? "disabled_by_env"
        : "enabled";
    try {
      const memory = await this.readMemorySafe();
      const procRead = await this.readProcessesSafe();

      let top5Rss: readonly ObservedProcessSummary[] = [];
      let orphans: readonly ObservedOrphanProcess[] = [];
      let runawayHelpers: readonly ObservedRunawayHelper[] = [];
      let kills: KillExecutionRecord[] = [];
      let killRefusals: KillRefusalRecord[] = [];
      let cwdReadOk = false;
      let cwdReadReason: string | null = null;

      if (procRead.ok) {
        const currentUid = this.ports.currentUid ?? null;
        const rows = await this.enrichTargetedWitnesses(procRead.rows, currentUid);
        const memoryHeldByPid = await this.readMemoryHeldSafe(rows);
        const cwdResult = await this.readProcessCwdsSafe();
        cwdReadOk = cwdResult.ok;
        cwdReadReason = cwdResult.ok ? null : cwdResult.reason;
        const cwdsByPid: Map<number, string> = new Map();
        if (cwdResult.ok && cwdResult.processes) {
          for (const proc of cwdResult.processes) cwdsByPid.set(proc.pid, proc.cwd);
        }
        const owners = await this.readOwnerSnapshotSafe();
        const rowsByPid: Map<number, ProcessMemoryRow> = new Map();
        for (const row of rows) rowsByPid.set(row.pid, row);
        const attributionContext = {
          seats: owners.seats,
          worktrees: owners.worktrees,
          repoRoots: owners.repoRoots,
          cwdsByPid,
          rowsByPid,
        };
        const evalNowMs = Date.parse(this.ports.clock.now());

        const evaluated = evaluateHostMemoryProcesses({
          nowMs: evalNowMs,
          rows,
          memoryHeldByPid,
          attributionContext,
        });
        top5Rss = evaluated.top5Rss;
        orphans = evaluated.orphans;
        runawayHelpers = evaluated.runawayHelpers;

        // U2 kill planning & phased execution: requires a COMPLETE process table (skippedRows === 0).
        // If any row was unparseable and skipped, kill authority fails closed so an unseen process can never
        // breach the whole-subtree never-kill barrier or daemon/live-seat ancestry protection (workspaces-x7u4).
        const completeProcessTable = procRead.skippedRows === 0;
        if (this.ports.signaler && currentUid !== null && this.ports.daemonPid !== undefined) {
          const liveSeatPanePids = owners.seats
            .map((s) => s.panePid)
            .filter((pid): pid is number => pid !== null && pid > 1);
          const plannedKills = planHostMemoryKills({
            processTableOk: completeProcessTable,
            nowMs: evalNowMs,
            currentUid,
            daemonPid: this.ports.daemonPid,
            liveSeatPanePids,
            rows,
            memoryHeldByPid,
            attributionContext,
          });
          killRefusals = [...plannedKills.refusals];
          if (killMode === "disabled_by_env") {
            for (const plan of plannedKills.plans) {
              killRefusals.push({
                rule: plan.rule,
                rootPid: plan.rootPid,
                ucomm: plan.targetExecutable,
                startedAt: plan.targets[0]?.startedAt,
                reason: "disabled_by_env",
                rssBytes: plan.rssBytes,
                memoryHeldBytes: plan.memoryHeldBytes,
                firedMetric: plan.firedMetric,
                ageMs: plan.ageMs,
                owner: plan.owner,
              });
            }
          } else if (killMode === "enabled") {
            kills = await this.executeKillPlans(
              plannedKills.plans,
              this.ports.signaler,
              currentUid,
              plannedKills.protectedPids,
            );
          }
        }
      }

      const nowIso = this.ports.clock.now();
      const nowMs = Date.parse(nowIso);
      const prevState = this.readAlertStateSafe();
      const plannedPressure = planHostMemoryAlerts({
        nowMs,
        host: this.ports.hostname,
        trigger,
        memory,
        processTableOk: procRead.ok,
        processTableReason: procRead.ok ? null : procRead.reason,
        top5Rss,
        orphans,
        runawayHelpers,
        previousState: prevState,
        chiefOfStaff: (rigId) => this.ports.ownerLookup.chiefOfStaff(rigId),
      });
      const plannedKillAlerts = planHostMemoryKillAlerts({
        host: this.ports.hostname,
        kills,
        refusals: killRefusals,
        chiefOfStaff: (rigId) => this.ports.ownerLookup.chiefOfStaff(rigId),
        nowMs,
        previousRefusalAlerts: prevState.refusalAlerts,
      });

      const alertsSent: SentHostMemoryAlert[] = [];
      const deliveredKinds: Set<string> = new Set();
      const plannedKinds: Set<string> = new Set(plannedPressure.alerts.map((a) => a.kind));
      for (const alert of plannedPressure.alerts) {
        const filedRecipients = await this.fileAlertRecipients(alert, nowIso);
        if (filedRecipients.length > 0) {
          deliveredKinds.add(alert.kind);
          alertsSent.push({
            kind: alert.kind,
            recipients: filedRecipients,
            routingNote: alert.routingNote,
          });
        }
      }

      // Executed kill attempts always alert; every refusal kind alerts with dedup for standing repeats.
      const deliveredRefusalKeys: Set<string> = new Set();
      for (const killAlert of plannedKillAlerts) {
        const filedRecipients = await this.fileAlertRecipients(killAlert, nowIso);
        if (filedRecipients.length > 0) {
          if (killAlert.dedupKey) deliveredRefusalKeys.add(killAlert.dedupKey);
          alertsSent.push({
            kind: killAlert.kind,
            recipients: filedRecipients,
            routingNote: killAlert.routingNote,
          });
        }
      }

      // Compute next standing-refusal dedup ledger: keep only currently active refusals; advance timestamp only on delivery.
      const nextRefusalAlerts: Record<string, number> = {};
      for (const refusal of killRefusals) {
        const key = refusalAlertDedupKey(refusal);
        if (deliveredRefusalKeys.has(key)) {
          nextRefusalAlerts[key] = nowMs;
        } else if (prevState.refusalAlerts?.[key] !== undefined) {
          nextRefusalAlerts[key] = prevState.refusalAlerts[key];
        }
      }

      // Persist alert dedup state per condition: advance any condition that either planned no alert (steady/recovered)
      // or delivered to at least one recipient, so one refused recipient never causes endless re-alerts to accepted recipients.
      const nextSavedState = {
        swapHigh: !plannedKinds.has("swap_high") || deliveredKinds.has("swap_high")
          ? plannedPressure.nextState.swapHigh
          : prevState.swapHigh,
        freeLow: !plannedKinds.has("free_low") || deliveredKinds.has("free_low")
          ? plannedPressure.nextState.freeLow
          : prevState.freeLow,
        probeUnavailable: !plannedKinds.has("probe_unavailable") || deliveredKinds.has("probe_unavailable")
          ? plannedPressure.nextState.probeUnavailable
          : prevState.probeUnavailable,
        ...(Object.keys(nextRefusalAlerts).length > 0 ? { refusalAlerts: nextRefusalAlerts } : {}),
      };
      this.writeAlertStateSafe(nextSavedState);

      const report: HostMemoryWatchReport = {
        ts: nowIso,
        host: this.ports.hostname,
        platform: this.ports.platform,
        trigger,
        durationMs: Math.max(0, nowMs - startMs),
        memory,
        processTable: procRead.ok
          ? {
              ok: true,
              totalRows: procRead.rows.length,
              skippedRows: procRead.skippedRows,
              ...(procRead.skippedRows > 0
                ? {
                    skippedReasons: procRead.skippedReasons,
                    killsSuspendedReason: "partial_process_table" as const,
                  }
                : {}),
              cwdReadOk,
              cwdReadReason,
            }
          : { ok: false, totalRows: 0, reason: procRead.reason },
        top5Rss,
        orphans,
        runawayHelpers,
        killMode,
        kills,
        killRefusals,
        alertsSent,
      };

      try {
        await this.ports.watchLog.append(report);
      } catch (err) {
        this.ports.log(`[host-memory-watch] log append failed (non-fatal): ${errorMessage(err)}`);
      }
      this.ports.log(formatSummaryLine(report));
      return { ran: true, report };
    } finally {
      this.running = false;
    }
  }

  private async executeKillPlans(
    plans: readonly KillPlan[],
    signaler: VerifiedProcessSignaler,
    expectedUid: number,
    protectedPids: ReadonlySet<number>,
  ): Promise<KillExecutionRecord[]> {
    const records: KillExecutionRecord[] = [];
    for (const plan of plans) {
      const outcomes: SignalOutcome[] = [];
      const awaitingExit: KillTargetPid[] = [];

      // Phase 1: SIGTERM root first, then descendants, re-verifying every single PID right before signaling.
      for (const target of plan.targets) {
        const out = await signaler.reverifyAndSignal(target, "SIGTERM", expectedUid, protectedPids);
        outcomes.push(out);
        if (out.result === "signaled") {
          awaitingExit.push(target);
        }
      }

      // Grace window: poll remaining signaled PIDs until they exit (or identity changes) or grace expires.
      if (awaitingExit.length > 0) {
        const remaining = await this.waitForExitGrace(awaitingExit, signaler, expectedUid);
        // Phase 2: SIGKILL any PID still alive with the SAME verified identity, re-verifying right before SIGKILL.
        for (const target of remaining) {
          const out = await signaler.reverifyAndSignal(target, "SIGKILL", expectedUid, protectedPids);
          outcomes.push(out);
        }
      }

      records.push({
        rule: plan.rule,
        rules: plan.rules,
        rootPid: plan.rootPid,
        descendantPids: plan.targets.slice(1).map((t) => t.pid),
        targetExecutable: plan.targetExecutable,
        rssBytes: plan.rssBytes,
        memoryHeldBytes: plan.memoryHeldBytes,
        firedMetric: plan.firedMetric,
        ageMs: plan.ageMs,
        owner: plan.owner,
        outcomes,
      });
    }
    return records;
  }

  private async waitForExitGrace(
    targets: readonly KillTargetPid[],
    signaler: VerifiedProcessSignaler,
    expectedUid: number,
  ): Promise<KillTargetPid[]> {
    let stillAlive = [...targets];
    const deadlineMs = this.ports.monotonicClock.nowMs() + this.killGraceMs;
    while (stillAlive.length > 0) {
      const nextAlive: KillTargetPid[] = [];
      for (const target of stillAlive) {
        const probe = await signaler.isStillSameProcess(target, expectedUid);
        if (probe === "alive_same") nextAlive.push(target);
      }
      stillAlive = nextAlive;
      if (stillAlive.length === 0) break;
      const remainingMs = deadlineMs - this.ports.monotonicClock.nowMs();
      if (remainingMs <= 0) break;
      await this.sleep(Math.min(this.killPollIntervalMs, remainingMs));
    }
    return stillAlive;
  }

  private async fileAlertRecipients(
    alert: { readonly kind: string; readonly recipients: readonly string[]; readonly summary: string; readonly body: string },
    nowIso: Instant,
  ): Promise<string[]> {
    const filedRecipients: string[] = [];
    for (const recipient of alert.recipients) {
      try {
        await this.ports.alertSink.file({
          sourceSession: HOST_MEMORY_WATCH_SOURCE,
          destinationSession: recipient,
          summary: alert.summary,
          body: alert.body,
          evidenceRef: `${HOST_MEMORY_WATCH_TAG}:${this.ports.hostname}:${alert.kind}:${nowIso}`,
          tags: [HOST_MEMORY_WATCH_TAG, alert.kind],
          nudge: false,
        });
        filedRecipients.push(recipient);
      } catch (err) {
        this.ports.log(
          `[host-memory-watch] alert delivery failed (${alert.kind} -> ${recipient}): ${errorMessage(err)}`,
        );
      }
    }
    return filedRecipients;
  }

  private async readMemorySafe(): Promise<HostMemoryObservation> {
    try {
      return await this.ports.memoryReader.read();
    } catch (err) {
      return {
        ok: false,
        platform: this.ports.platform,
        source: "memory-reader",
        reason: errorMessage(err),
      };
    }
  }

  private async readProcessesSafe(): Promise<
    | {
        readonly ok: true;
        readonly rows: readonly ProcessMemoryRow[];
        readonly skippedRows: number;
        readonly skippedReasons: readonly string[];
      }
    | { readonly ok: false; readonly reason: string }
  > {
    try {
      const raw = await this.processTable.snapshot("memory-watch");
      const parsed = parseMemoryWatchProcessTable(raw);
      if (!parsed.ok) return parsed;
      const adjusted = await withTrueStartTimes(parsed.rows.map((row) => ({ ...row })));
      return {
        ok: true,
        rows: adjusted,
        skippedRows: parsed.skippedRows,
        skippedReasons: parsed.skippedReasons,
      };
    } catch (err) {
      return { ok: false, reason: errorMessage(err) };
    }
  }

  /** Query OS executable witnesses for top-5 RSS, rule (a)/(b) candidates, AND all candidate descendants. */
  private async enrichTargetedWitnesses(
    rows: readonly ProcessMemoryRow[],
    currentUid: number | null,
  ): Promise<readonly ProcessMemoryRow[]> {
    const targeted: Set<number> = new Set();
    for (const row of [...rows].sort((a, b) => (b.rssBytes - a.rssBytes) || (a.pid - b.pid)).slice(0, 5)) {
      targeted.add(row.pid);
    }
    for (const row of rows) {
      if (isInterestingForTargetedProbes(row)) targeted.add(row.pid);
    }
    for (const pid of collectKillCandidateSubtreePids(rows, currentUid)) {
      targeted.add(pid);
    }
    if (targeted.size === 0) return rows;
    let paths: Map<number, string>;
    try {
      paths = await this.processTable.executablePathsOf([...targeted]);
    } catch {
      return rows;
    }
    if (paths.size === 0) return rows;
    return rows.map((row) => {
      const exePath = paths.get(row.pid);
      return exePath ? { ...row, executablePath: exePath } : row;
    });
  }

  /** Query OS-specific memory held (darwin phys_footprint, linux VmRSS+VmSwap) for top-5 RSS + rule (a)/(b) candidates. */
  private async readMemoryHeldSafe(rows: readonly ProcessMemoryRow[]): Promise<ReadonlyMap<number, ProcessMemoryHeldSample>> {
    const top5Pids = new Set(
      [...rows]
        .sort((a, b) => (b.rssBytes - a.rssBytes) || (a.pid - b.pid))
        .slice(0, 5)
        .map((r) => r.pid),
    );
    const targeted = rows.filter((r) => top5Pids.has(r.pid) || isInterestingForTargetedProbes(r));
    if (targeted.length === 0) return new Map();
    try {
      return await this.ports.memoryHeldReader.readForPids(targeted);
    } catch {
      return new Map();
    }
  }

  private async readProcessCwdsSafe(): Promise<ProcessCwds> {
    try {
      return await this.ports.processCwds();
    } catch (err) {
      return { ok: false, reason: errorMessage(err) };
    }
  }

  private async readOwnerSnapshotSafe() {
    try {
      return await this.ports.ownerLookup.snapshot();
    } catch (err) {
      this.ports.log(`[host-memory-watch] owner lookup failed (degrading attribution): ${errorMessage(err)}`);
      return { seats: [], worktrees: [], repoRoots: [] };
    }
  }

  private readAlertStateSafe() {
    try {
      return this.ports.alertLedger.read();
    } catch {
      return EMPTY_HOST_MEMORY_ALERT_STATE;
    }
  }

  private writeAlertStateSafe(state: ReturnType<typeof planHostMemoryAlerts>["nextState"]): void {
    try {
      this.ports.alertLedger.write(state);
    } catch (err) {
      this.ports.log(`[host-memory-watch] alert state write failed (non-fatal): ${errorMessage(err)}`);
    }
  }
}

function formatSummaryLine(report: HostMemoryWatchReport): string {
  const memPart = report.memory.ok
    ? `swap=${report.memory.swapUsedPct.toFixed(1)}%(${formatGiB(report.memory.swapUsedBytes)}/${formatGiB(report.memory.swapTotalBytes)}) free=${report.memory.freePct.toFixed(1)}%`
      + (report.memory.memoryPressureLevel ? ` pressure=${report.memory.memoryPressureLevel}` : "")
    : `memory=UNAVAILABLE(${report.memory.reason})`;
  const skippedPart = report.processTable.ok && report.processTable.skippedRows != null && report.processTable.skippedRows > 0
    ? ` skipped=${String(report.processTable.skippedRows)}`
      + (report.processTable.killsSuspendedReason ? ` kills_suspended=${report.processTable.killsSuspendedReason}` : "")
    : "";
  const procPart = report.processTable.ok
    ? `procs=${String(report.processTable.totalRows)}${skippedPart} orphans=${String(report.orphans.length)} runaway16g=${String(report.runawayHelpers.length)}`
    : `procs=UNAVAILABLE(${report.processTable.reason})`;
  const killCount = report.kills?.length ?? 0;
  const refusalCount = report.killRefusals?.length ?? 0;
  const killPart = killCount > 0 || refusalCount > 0
    ? ` kills=${String(killCount)} refusals=${String(refusalCount)}`
    : "";
  const alertPart = report.alertsSent.length > 0
    ? ` alerts=${report.alertsSent.map((a) => `${a.kind}->${a.recipients.join(",")}`).join(";")}`
    : "";
  return `[host-memory-watch] trigger=${report.trigger} mode=${report.killMode ?? "report_only"} ${memPart} ${procPart}${killPart}${alertPart}`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
