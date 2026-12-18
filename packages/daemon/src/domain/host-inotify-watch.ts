// workspaces-rpg53: host inotify WATCH headroom. Gate G93 failed because one user held 506,991 of
// fs.inotify.max_user_watches 524,288, mostly long-lived TypeScript language servers (each worktree a server opens adds
// ~6-8k watches it never releases). Every watcher of that user then fails: the daemon's proof-source watcher went
// "unavailable" (correctly, fail closed) and nothing said why. This check warns the owners before the limit is reached.
// Pure domain core: zero OS, filesystem, child_process or database imports; every fact arrives through a port.
// Attribution reuses the host memory watch's (pane lineage, seat cwd, worktree owner, rig repo).

import {
  HOST_MEMORY_WATCH_HUMAN,
  attributeProcessOwner,
  executableBasename,
  type AttributionContext,
  type HostMemoryNotice,
  type ProcessOwnerAttribution,
  type RigChiefOfStaffResult,
} from "./host-memory-watch.js";
import type { RigId } from "./rig-id.js";

export const HOST_INOTIFY_WATCH_TAG = "host-inotify-watch";
/** Measured growth reaches the limit from 70% in about an hour at one seat's active rate, so the hourly memory sweep is too
 *  coarse; one scan of /proc measured ~205 ms. */
export const HOST_INOTIFY_WATCH_INTERVAL_MS: number = 5 * 60_000;
export const INOTIFY_WARN_PCT = 70;
export const INOTIFY_CRITICAL_PCT = 85;
/** Hysteresis (workspaces-rpg53 review F1): a level is left only below a lower mark, so a count hovering at a line does
 *  not alert on every other sweep. Warn clears below 65%; critical falls back to warn below 80%. */
export const INOTIFY_WARN_CLEAR_PCT = 65;
export const INOTIFY_CRITICAL_CLEAR_PCT = 80;
export const INOTIFY_REMINDER_INTERVAL_MS: number = 6 * 60 * 60_000;
export const INOTIFY_TOP_HOLDERS = 5;

export type InotifyWatchLevel = "ok" | "warn" | "critical";

/** One process of the watching user and the inotify watches it holds (summed over its inotify descriptors). */
export interface InotifyWatchHolder {
  readonly pid: number;
  readonly watches: number;
}

export type InotifyWatchObservation =
  | {
      readonly kind: "ok";
      readonly maxUserWatches: number;
      readonly holders: readonly InotifyWatchHolder[];
      /** Processes of the user whose descriptors could not be read (gone mid-read or refused): their watches are not counted. */
      readonly unreadableProcesses: number;
    }
  | { readonly kind: "unsupported"; readonly platform: string }
  | { readonly kind: "error"; readonly reason: string };

export interface AttributedInotifyHolder {
  readonly pid: number;
  readonly watches: number;
  readonly executable: string | null;
  readonly owner: ProcessOwnerAttribution;
}

export interface InotifyWatchReport {
  readonly used: number;
  readonly max: number;
  readonly pct: number;
  readonly level: InotifyWatchLevel;
  readonly topHolders: readonly AttributedInotifyHolder[];
  readonly unreadableProcesses: number;
}

export interface InotifyAlertState {
  readonly level: InotifyWatchLevel;
  readonly lastAlertAtMs: number | null;
}

export const EMPTY_INOTIFY_ALERT_STATE: InotifyAlertState = { level: "ok", lastAlertAtMs: null };

export interface PlannedInotifyAlert {
  readonly kind: "inotify_watches_warn" | "inotify_watches_critical";
  readonly recipients: readonly string[];
  readonly routingNote: string;
  readonly summary: string;
  readonly body: string;
}

/** Outbound port: the watching user's inotify watches per process and the host limit. */
export interface InotifyWatchReader {
  read(): Promise<InotifyWatchObservation>;
}

/** Outbound port: persist the alert level and its last delivery atomically. */
export interface InotifyAlertLedger {
  read(): InotifyAlertState;
  write(state: InotifyAlertState): void;
}

/** Outbound port: deliver durable queue notices (the host memory watch's sink). */
export interface InotifyAlertSink {
  file(notice: HostMemoryNotice): Promise<void>;
}

const LEVEL_RANK: Readonly<Record<InotifyWatchLevel, number>> = { ok: 0, warn: 1, critical: 2 };

/** The level for `used` of `max` watches. A limit that is not a positive number is fail-closed to critical. */
export function inotifyWatchLevel(used: number, max: number): InotifyWatchLevel {
  if (!(max > 0)) return "critical";
  const pct = (used / max) * 100;
  if (pct >= INOTIFY_CRITICAL_PCT) return "critical";
  if (pct >= INOTIFY_WARN_PCT) return "warn";
  return "ok";
}

const UNOWNED: ProcessOwnerAttribution = { rigId: null, rigName: null, seat: null, basis: "unowned" };

/** The report for an observation: total, level, and the top holders, each attributed to its owning seat when it can be. */
export function evaluateInotifyWatch(
  observation: Extract<InotifyWatchObservation, { kind: "ok" }>,
  attribution: AttributionContext,
): InotifyWatchReport {
  const used = observation.holders.reduce((sum, holder) => sum + holder.watches, 0);
  const max = observation.maxUserWatches;
  const ranked = [...observation.holders]
    .filter((holder) => holder.watches > 0)
    .sort((a, b) => b.watches - a.watches || a.pid - b.pid)
    .slice(0, INOTIFY_TOP_HOLDERS);
  const topHolders = ranked.map((holder): AttributedInotifyHolder => {
    const row = attribution.rowsByPid.get(holder.pid);
    return {
      pid: holder.pid,
      watches: holder.watches,
      executable: row ? executableBasename(row.executablePath ?? row.ucomm) : null,
      owner: row ? attributeProcessOwner(row, attribution) : UNOWNED,
    };
  });
  return {
    used,
    max,
    pct: max > 0 ? Math.round((used / max) * 1000) / 10 : 100,
    level: inotifyWatchLevel(used, max),
    topHolders,
    unreadableProcesses: observation.unreadableProcesses,
  };
}

/** The level the alert ledger holds after this reading, given the level it held: entering uses the alert marks (70%, 85%),
 *  leaving uses the lower clear marks (65%, 80%). A limit that is not positive is critical. */
export function heldInotifyLevel(used: number, max: number, previous: InotifyWatchLevel): InotifyWatchLevel {
  const entered = inotifyWatchLevel(used, max);
  if (!(max > 0)) return entered;
  if (LEVEL_RANK[entered] >= LEVEL_RANK[previous]) return entered;
  const pct = (used / max) * 100;
  if (previous === "critical") return pct >= INOTIFY_CRITICAL_CLEAR_PCT ? "critical" : pct >= INOTIFY_WARN_CLEAR_PCT ? "warn" : "ok";
  return pct >= INOTIFY_WARN_CLEAR_PCT ? "warn" : "ok";
}

export interface PlanInotifyAlertInput {
  readonly report: InotifyWatchReport;
  readonly previous: InotifyAlertState;
  readonly nowMs: number;
  readonly host: string;
  readonly chiefOfStaff: (rigId: RigId) => RigChiefOfStaffResult;
}

/**
 * Whether to alert, and the ledger state to keep once the alert is delivered. The level is held with hysteresis
 * (heldInotifyLevel): a rise past an alert mark alerts at once; a standing level reminds every INOTIFY_REMINDER_INTERVAL_MS;
 * a fall past a clear mark follows the ledger down silently; below 65% the ledger resets without a notice.
 * `next` is what the service writes after a delivery (or when no alert is planned); a failed delivery keeps `previous`.
 */
export function planInotifyAlert(input: PlanInotifyAlertInput): { readonly alert: PlannedInotifyAlert | null; readonly next: InotifyAlertState } {
  const { report, previous, nowMs } = input;
  const level = heldInotifyLevel(report.used, report.max, previous.level);
  if (level === "ok") return { alert: null, next: EMPTY_INOTIFY_ALERT_STATE };
  const rose = LEVEL_RANK[level] > LEVEL_RANK[previous.level];
  // A fall past a clear mark that stays above ok (critical -> warn) is not news; the ledger follows it down so that level's
  // reminder runs from the last alert.
  if (LEVEL_RANK[level] < LEVEL_RANK[previous.level]) return { alert: null, next: { level, lastAlertAtMs: previous.lastAlertAtMs } };
  const reminderDue = level === previous.level
    && (previous.lastAlertAtMs === null || nowMs - previous.lastAlertAtMs >= INOTIFY_REMINDER_INTERVAL_MS);
  if (!rose && !reminderDue) return { alert: null, next: previous };
  const { recipients, routingNote } = resolveInotifyAlertRecipients(report.topHolders, input.chiefOfStaff);
  const threshold = level === "critical" ? INOTIFY_CRITICAL_PCT : INOTIFY_WARN_PCT;
  const summary = `${input.host}: inotify watches at ${String(report.pct)}% of the user limit (${String(report.used)} of ${String(report.max)}; ${level} at ${String(threshold)}%)`;
  return {
    alert: {
      kind: level === "critical" ? "inotify_watches_critical" : "inotify_watches_warn",
      recipients,
      routingNote,
      summary,
      body: renderInotifyAlertBody(input, routingNote),
    },
    next: { level, lastAlertAtMs: nowMs },
  };
}

/** ONE recipient per inotify condition (workspaces-g7bo1, as workspaces-alskr for memory pressure): the coordinator of the
 *  rig owning the largest attributed holder (holders are sorted by watches), or human@kernel when that rig has no coordinator
 *  or no holder is attributed. Holding seats are named in the body with the restart remedy, never sent a copy. */
export function resolveInotifyAlertRecipients(
  holders: readonly AttributedInotifyHolder[],
  chiefOfStaff: (rigId: RigId) => RigChiefOfStaffResult,
): { readonly recipients: readonly string[]; readonly routingNote: string } {
  const largest = holders.find((holder) => holder.owner.rigId !== null);
  if (!largest?.owner.rigId) {
    return { recipients: [HOST_MEMORY_WATCH_HUMAN], routingNote: `Sent to ${HOST_MEMORY_WATCH_HUMAN}: no top holder is attributed to an OpenRig rig` };
  }
  const name = largest.owner.rigName ?? String(largest.owner.rigId);
  const holderNote = `largest attributed holder pid=${String(largest.pid)} (${largest.owner.seat ?? `rig:${name}`}, ${largest.owner.basis})`;
  const coordinator = chiefOfStaff(largest.owner.rigId);
  if (coordinator.ok) {
    return { recipients: [coordinator.session], routingNote: `${name} -> ${coordinator.session} (${coordinator.basis}); ${holderNote}` };
  }
  return { recipients: [HOST_MEMORY_WATCH_HUMAN], routingNote: `${name} -> ${HOST_MEMORY_WATCH_HUMAN} (${coordinator.reason}); ${holderNote}` };
}

function renderInotifyAlertBody(input: PlanInotifyAlertInput, routingNote: string): string {
  const { report } = input;
  const lines = [
    `Host ${input.host}: this user holds ${String(report.used)} of ${String(report.max)} inotify watches (${String(report.pct)}%; warn at ${String(INOTIFY_WARN_PCT)}%, critical at ${String(INOTIFY_CRITICAL_PCT)}%).`,
    "At the limit every watcher of this user fails: OpenRig's proof-source watcher reports \"unavailable\", and editors and test runners stop seeing changes.",
    "",
    "Top holders:",
    ...report.topHolders.map((holder) => {
      const seat = holder.owner.seat ? `seat ${holder.owner.seat}` : holder.owner.rigName ? `rig ${holder.owner.rigName}` : "no seat attributed";
      return `- pid ${String(holder.pid)} ${holder.executable ?? "(executable unknown)"}: ${String(holder.watches)} watches; ${seat} (${holder.owner.basis})`;
    }),
  ];
  if (report.unreadableProcesses > 0) lines.push(`(${String(report.unreadableProcesses)} process(es) could not be read; their watches are not counted.)`);
  lines.push(
    "",
    "A TypeScript language server keeps every watch until it restarts (workspaces-rpg53): restarting the holding seat's session frees them.",
    `Routing: ${routingNote}`,
  );
  return lines.join("\n");
}
