// workspaces-rpg53: application service for the host inotify watch check (domain/host-inotify-watch.ts).
// Runs at daemon load (deferred post-bind) and every HOST_INOTIFY_WATCH_INTERVAL_MS. Each sweep reads the user's watches,
// attributes the top holders to seats the way the host memory watch does, and files a queue notice when the level rises
// to warn (70%) or critical (85%), or stands there past the reminder interval. Report-only: it never signals a process.
// Pure orchestration: every OS, process-table and queue access arrives through an outbound port.

import {
  HOST_MEMORY_WATCH_SOURCE,
  parseMemoryWatchProcessTable,
  type AttributionContext,
  type HostMemoryOwnerLookup,
  type HostProcessCwdsReader,
  type ProcessMemoryRow,
} from "./host-memory-watch.js";
import type { TimerHandle } from "./host-memory-watch-service.js";
import {
  EMPTY_INOTIFY_ALERT_STATE,
  HOST_INOTIFY_WATCH_INTERVAL_MS,
  HOST_INOTIFY_WATCH_TAG,
  evaluateInotifyWatch,
  inotifyWatchLevel,
  planInotifyAlert,
  type InotifyAlertLedger,
  type InotifyAlertSink,
  type InotifyAlertState,
  type InotifyWatchReader,
  type InotifyWatchReport,
} from "./host-inotify-watch.js";
import { UNAVAILABLE_PROCESS_TABLE, type ProcessTable } from "./process-table.js";
import type { Clock } from "./time-values.js";

export interface HostInotifyWatchPorts {
  readonly hostname: string;
  readonly reader: InotifyWatchReader;
  readonly processTable?: ProcessTable;
  readonly processCwds: HostProcessCwdsReader;
  readonly ownerLookup: HostMemoryOwnerLookup;
  readonly alertLedger: InotifyAlertLedger;
  readonly alertSink: InotifyAlertSink;
  readonly defer: (run: () => void, ms: number) => TimerHandle;
  readonly scheduleInterval: (run: () => void, ms: number) => TimerHandle;
  readonly intervalMs?: number;
  readonly loadDelayMs?: number;
  readonly clock: Clock;
  readonly log: (line: string) => void;
}

export type HostInotifySweepOutcome =
  | { readonly ran: true; readonly report: InotifyWatchReport | null; readonly delivered: readonly string[] }
  | { readonly ran: false; readonly reason: "already_running" | "stopped" };

const EMPTY_ATTRIBUTION: AttributionContext = { seats: [], worktrees: [], repoRoots: [], cwdsByPid: new Map(), rowsByPid: new Map() };

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class HostInotifyWatchService {
  private readonly ports: HostInotifyWatchPorts;
  private readonly processTable: ProcessTable;
  private started = false;
  private stopped = false;
  private running = false;
  private lastProbeError: string | null = null;
  private loadTimer: TimerHandle | null = null;
  private intervalTimer: TimerHandle | null = null;

  constructor(ports: HostInotifyWatchPorts) {
    this.ports = ports;
    this.processTable = ports.processTable ?? UNAVAILABLE_PROCESS_TABLE;
  }

  /** Start the deferred load sweep and the repeating sweep. Non-blocking and idempotent. */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.loadTimer = this.ports.defer(() => {
      this.loadTimer = null;
      void this.runOnce();
    }, this.ports.loadDelayMs ?? 0);
    this.intervalTimer = this.ports.scheduleInterval(() => {
      void this.runOnce();
    }, this.ports.intervalMs ?? HOST_INOTIFY_WATCH_INTERVAL_MS);
  }

  /** Cancel scheduled sweeps on daemon shutdown. */
  stop(): void {
    this.stopped = true;
    this.loadTimer?.cancel();
    this.loadTimer = null;
    this.intervalTimer?.cancel();
    this.intervalTimer = null;
  }

  /** One sweep. Single-flight; never throws. */
  async runOnce(): Promise<HostInotifySweepOutcome> {
    if (this.stopped) return { ran: false, reason: "stopped" };
    if (this.running) return { ran: false, reason: "already_running" };
    this.running = true;
    try {
      let observation;
      try {
        observation = await this.ports.reader.read();
      } catch (err) {
        observation = { kind: "error" as const, reason: errorMessage(err) };
      }
      if (observation.kind === "unsupported") return { ran: true, report: null, delivered: [] };
      if (observation.kind === "error") {
        // Fail closed and loud once per distinct reason: an unreadable count is never reported as headroom.
        if (observation.reason !== this.lastProbeError) this.ports.log(`[host-inotify-watch] cannot read inotify watches: ${observation.reason}`);
        this.lastProbeError = observation.reason;
        return { ran: true, report: null, delivered: [] };
      }
      this.lastProbeError = null;
      const previous = this.readLedgerSafe();
      // workspaces-rpg53 review N1: below the warn mark with nothing standing, no notice can follow, so the attribution reads
      // (process table, cwds, the owner snapshot's tmux and git calls) are skipped; holders stay unattributed in that report.
      const used = observation.holders.reduce((sum, holder) => sum + holder.watches, 0);
      const quiet = previous.level === "ok" && inotifyWatchLevel(used, observation.maxUserWatches) === "ok";
      const report = evaluateInotifyWatch(observation, quiet ? EMPTY_ATTRIBUTION : await this.attributionContext());
      const nowIso = this.ports.clock.now();
      const nowMs = Date.parse(nowIso);
      const planned = planInotifyAlert({
        report,
        previous,
        nowMs,
        host: this.ports.hostname,
        chiefOfStaff: (rigId) => this.ports.ownerLookup.chiefOfStaff(rigId),
      });
      const delivered: string[] = [];
      if (planned.alert) {
        if (planned.next.level !== previous.level) this.ports.log(`[host-inotify-watch] ${planned.alert.summary}`);
        for (const recipient of planned.alert.recipients) {
          try {
            await this.ports.alertSink.file({
              sourceSession: HOST_MEMORY_WATCH_SOURCE,
              destinationSession: recipient,
              summary: planned.alert.summary,
              body: planned.alert.body,
              evidenceRef: `${HOST_INOTIFY_WATCH_TAG}:${this.ports.hostname}:${planned.alert.kind}:${nowIso}`,
              tags: [HOST_INOTIFY_WATCH_TAG, planned.alert.kind],
              nudge: false,
            });
            delivered.push(recipient);
          } catch (err) {
            this.ports.log(`[host-inotify-watch] alert delivery failed (${planned.alert.kind} -> ${recipient}): ${errorMessage(err)}`);
          }
        }
      }
      // The ledger advances only when nothing was due or at least one recipient got the notice, so a failed delivery is retried.
      if (!planned.alert || delivered.length > 0) this.writeLedgerSafe(planned.next);
      return { ran: true, report, delivered };
    } catch (err) {
      this.ports.log(`[host-inotify-watch] sweep failed: ${errorMessage(err)}`);
      return { ran: true, report: null, delivered: [] };
    } finally {
      this.running = false;
    }
  }

  private async attributionContext() {
    let rows: readonly ProcessMemoryRow[] = [];
    try {
      const parsed = parseMemoryWatchProcessTable(await this.processTable.snapshot("memory-watch"));
      if (parsed.ok) rows = parsed.rows;
    } catch (err) {
      this.ports.log(`[host-inotify-watch] process table unreadable (holders stay unattributed): ${errorMessage(err)}`);
    }
    const cwdsByPid: Map<number, string> = new Map();
    try {
      const cwds = await this.ports.processCwds();
      if (cwds.ok && cwds.processes) for (const proc of cwds.processes) cwdsByPid.set(proc.pid, proc.cwd);
    } catch { /* attribution degrades to the remaining bases */ }
    let owners: Awaited<ReturnType<HostMemoryOwnerLookup["snapshot"]>> = { seats: [], worktrees: [], repoRoots: [] };
    try {
      owners = await this.ports.ownerLookup.snapshot();
    } catch (err) {
      this.ports.log(`[host-inotify-watch] owner lookup failed (degrading attribution): ${errorMessage(err)}`);
    }
    const rowsByPid: Map<number, ProcessMemoryRow> = new Map();
    for (const row of rows) rowsByPid.set(row.pid, row);
    return { seats: owners.seats, worktrees: owners.worktrees, repoRoots: owners.repoRoots, cwdsByPid, rowsByPid };
  }

  private readLedgerSafe(): InotifyAlertState {
    try {
      return this.ports.alertLedger.read();
    } catch {
      return EMPTY_INOTIFY_ALERT_STATE;
    }
  }

  private writeLedgerSafe(state: InotifyAlertState): void {
    try {
      this.ports.alertLedger.write(state);
    } catch (err) {
      this.ports.log(`[host-inotify-watch] alert ledger write failed: ${errorMessage(err)}`);
    }
  }
}
