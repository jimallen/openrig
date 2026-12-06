// workspaces-goc1 U1: Application service for the kernel host memory/swap watch.
// Runs at daemon load (deferred post-bind) and hourly across every OpenRig host, even when all project rigs are down.
// Report & alert only in U1 (zero process signaling; narrow kill authority arrives in U2, lane=irreversible).
// Pure orchestration: all OS, filesystem, process-table, and queue access arrives through outbound ports.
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
import type { ProcessCwds } from "./worktree-sweep.js";

export interface TimerHandle {
  cancel(): void;
}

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
  readonly now: () => Date;
  readonly log: (line: string) => void;
}

export type HostMemorySweepOutcome =
  | { readonly ran: true; readonly report: HostMemoryWatchReport }
  | { readonly ran: false; readonly reason: "already_running" | "stopped" };

export class HostMemoryWatchService {
  private readonly processTable: ProcessTable;
  private readonly intervalMs: number;
  private readonly loadDelayMs: number;
  private started = false;
  private stopped = false;
  private running = false;
  private loadTimer: TimerHandle | null = null;
  private intervalTimer: TimerHandle | null = null;

  constructor(private readonly ports: HostMemoryWatchPorts) {
    this.processTable = ports.processTable ?? UNAVAILABLE_PROCESS_TABLE;
    this.intervalMs = ports.intervalMs ?? HOST_MEMORY_WATCH_INTERVAL_MS;
    this.loadDelayMs = ports.loadDelayMs ?? 0;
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
    const startMs = this.ports.now().getTime();
    try {
      const memory = await this.readMemorySafe();
      const procRead = await this.readProcessesSafe();

      let top5Rss: readonly ObservedProcessSummary[] = [];
      let orphans: readonly ObservedOrphanProcess[] = [];
      let runawayHelpers: readonly ObservedRunawayHelper[] = [];
      let cwdReadOk = false;
      let cwdReadReason: string | null = null;

      if (procRead.ok) {
        const rows = await this.enrichTargetedWitnesses(procRead.rows);
        const memoryHeldByPid = await this.readMemoryHeldSafe(rows);
        const cwdResult = await this.readProcessCwdsSafe();
        cwdReadOk = cwdResult.ok;
        cwdReadReason = cwdResult.ok ? null : cwdResult.reason;
        const cwdsByPid = new Map<number, string>();
        if (cwdResult.ok && cwdResult.processes) {
          for (const proc of cwdResult.processes) cwdsByPid.set(proc.pid, proc.cwd);
        }
        const owners = await this.readOwnerSnapshotSafe();
        const rowsByPid = new Map<number, ProcessMemoryRow>();
        for (const row of rows) rowsByPid.set(row.pid, row);

        const evaluated = evaluateHostMemoryProcesses({
          nowMs: this.ports.now().getTime(),
          rows,
          memoryHeldByPid,
          attributionContext: {
            seats: owners.seats,
            worktrees: owners.worktrees,
            repoRoots: owners.repoRoots,
            cwdsByPid,
            rowsByPid,
          },
        });
        top5Rss = evaluated.top5Rss;
        orphans = evaluated.orphans;
        runawayHelpers = evaluated.runawayHelpers;
      }

      const nowDate = this.ports.now();
      const nowMs = nowDate.getTime();
      const prevState = this.readAlertStateSafe();
      const planned = planHostMemoryAlerts({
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

      const alertsSent: SentHostMemoryAlert[] = [];
      const deliveredKinds = new Set<string>();
      const plannedKinds = new Set<string>(planned.alerts.map((a) => a.kind));
      for (const alert of planned.alerts) {
        const filedRecipients: string[] = [];
        for (const recipient of alert.recipients) {
          try {
            await this.ports.alertSink.file({
              sourceSession: HOST_MEMORY_WATCH_SOURCE,
              destinationSession: recipient,
              summary: alert.summary,
              body: alert.body,
              evidenceRef: `${HOST_MEMORY_WATCH_TAG}:${this.ports.hostname}:${alert.kind}:${nowDate.toISOString()}`,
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
        if (filedRecipients.length > 0) {
          deliveredKinds.add(alert.kind);
          alertsSent.push({
            kind: alert.kind,
            recipients: filedRecipients,
            routingNote: alert.routingNote,
          });
        }
      }
      // Persist alert dedup state per condition: advance any condition that either planned no alert (steady/recovered)
      // or delivered to at least one recipient, so one refused recipient never causes endless re-alerts to accepted recipients.
      const nextSavedState = {
        swapHigh: !plannedKinds.has("swap_high") || deliveredKinds.has("swap_high")
          ? planned.nextState.swapHigh
          : prevState.swapHigh,
        freeLow: !plannedKinds.has("free_low") || deliveredKinds.has("free_low")
          ? planned.nextState.freeLow
          : prevState.freeLow,
        probeUnavailable: !plannedKinds.has("probe_unavailable") || deliveredKinds.has("probe_unavailable")
          ? planned.nextState.probeUnavailable
          : prevState.probeUnavailable,
      };
      this.writeAlertStateSafe(nextSavedState);

      const report: HostMemoryWatchReport = {
        ts: nowDate.toISOString(),
        host: this.ports.hostname,
        platform: this.ports.platform,
        trigger,
        durationMs: Math.max(0, nowMs - startMs),
        memory,
        processTable: procRead.ok
          ? { ok: true, totalRows: procRead.rows.length, cwdReadOk, cwdReadReason }
          : { ok: false, totalRows: 0, reason: procRead.reason },
        top5Rss,
        orphans,
        runawayHelpers,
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
    { readonly ok: true; readonly rows: readonly ProcessMemoryRow[] }
    | { readonly ok: false; readonly reason: string }
  > {
    try {
      const raw = await this.processTable.snapshot("memory-watch");
      const parsed = parseMemoryWatchProcessTable(raw);
      if (!parsed.ok) return parsed;
      const adjusted = await withTrueStartTimes(parsed.rows.map((row) => ({ ...row })));
      return { ok: true, rows: adjusted };
    } catch (err) {
      return { ok: false, reason: errorMessage(err) };
    }
  }

  /** Query OS executable witnesses only for top-5 RSS + rule (a)/(b) candidate PIDs. */
  private async enrichTargetedWitnesses(rows: readonly ProcessMemoryRow[]): Promise<readonly ProcessMemoryRow[]> {
    const top5Pids = new Set(
      [...rows]
        .sort((a, b) => (b.rssBytes - a.rssBytes) || (a.pid - b.pid))
        .slice(0, 5)
        .map((r) => r.pid),
    );
    const targetedPids = rows
      .filter((r) => top5Pids.has(r.pid) || isInterestingForTargetedProbes(r))
      .map((r) => r.pid);
    if (targetedPids.length === 0) return rows;
    let paths: Map<number, string>;
    try {
      paths = await this.processTable.executablePathsOf(targetedPids);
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
  const procPart = report.processTable.ok
    ? `procs=${report.processTable.totalRows} orphans=${report.orphans.length} runaway16g=${report.runawayHelpers.length}`
    : `procs=UNAVAILABLE(${report.processTable.reason})`;
  const alertPart = report.alertsSent.length > 0
    ? ` alerts=${report.alertsSent.map((a) => `${a.kind}->${a.recipients.join(",")}`).join(";")}`
    : "";
  return `[host-memory-watch] trigger=${report.trigger} ${memPart} ${procPart}${alertPart}`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
