import { resolvePickupThresholdMinutes } from "./queue-pickup.js";
import { DEFAULT_SETTINGS, type SettingsReader } from "./user-settings/settings-store.js";
import type { ArbitratedSeatState } from "./activity-taxonomy.js";
import { nextDueAt } from "./watchdog-due.js";
import type { WatchdogJob } from "./watchdog-jobs-repository.js";
import { qitemId as mintQitemId, type QitemId } from "./qitem-id.js";
import type { QueueTransitions } from "./queue-transition-log.js";
import type { QueueWakes } from "./queue-wake-repository.js";

export type WaitingActivityReader = (session: string) => Pick<ArbitratedSeatState, "activity" | "needsInput" | "decidedBy"> | null;

/** The reserved daemon actors whose transitions are bookkeeping, never task progress: the one list (workspaces-yill).
 * queue@system is the blocker wake attempt's actor, watchdog@system the watchdog wake attempt's. Every read that skips
 * bookkeeping reads this list; none keeps its own copy. A query binds them as parameters. */
export const BOOKKEEPING_ACTORS: readonly string[] = ["watchdog@system", "wake-ladder@system", "queue@system", "daemon@kernel", "daemon@system"];

/** A queue item as the waiting view reads it: its own facts, from the Queue aggregate (QueueRepository.waitingItemOf). */
export interface WaitingItem {
  qitemId: QitemId;
  sourceSession: string;
  destinationSession: string;
  state: string;
  blockedOn: string | null;
  closureRequiredAt: string | null;
  tsCreated: string;
}

/** A wait timer's job, as far as the waiting view reads it: whether it is active, and the scheduler's own due time (nextDueAt). */
export type WaitTimerJob = Pick<WatchdogJob, "jobId" | "state" | "policy" | "specYaml" | "registeredAt" | "intervalSeconds" | "scanIntervalSeconds" | "lastEvaluationAt">;

/**
 * workspaces-m0u9: what the waiting view reads, each from the port of the aggregate it belongs to, none through a database handle:
 * the queue item and its blocker (the Queue aggregate), the transition history (QueueTransitions: what counts as progress is the
 * reserved-actor rule above, and the grace window starts at the last return to pending), the armed wakes (QueueWakes), the timer's job
 * (the watchdog jobs) and the recovery owner (the routing). The composition is the caller's: QueueRepository.waitingView.
 */
export interface WaitingSources {
  item(qitemId: QitemId): WaitingItem | null;
  transitions: Pick<QueueTransitions, "lastMeaningfulOf" | "lastReturnToPendingOf">;
  wakes: Pick<QueueWakes, "armedWakeRefsOf">;
  jobs: { getById(jobId: string): WaitTimerJob | null };
  /** The orchestrator that recovers the destination's obligations; it may throw where the schema has no routing evidence. */
  recoveryOwner(destinationSession: string): string | null;
}

/** Grace starts when a row becomes actionable again, not at its birth before a long healthy park. Same-state notes and deliveries
 *  cannot move this boundary. The stored text is kept as the store holds it (the view and the sweep compare and show that text). */
export function actionableSince(transitions: Pick<QueueTransitions, "lastReturnToPendingOf">, item: Pick<WaitingItem, "qitemId" | "tsCreated">): string {
  return transitions.lastReturnToPendingOf(item.qitemId)?.text ?? item.tsCreated;
}

/** The timer that backs a parked item: its newest armed wake whose job is active (a stopped or missing job is passed over). */
function activeWaitTimer(sources: Pick<WaitingSources, "wakes" | "jobs">, qitemId: QitemId): WaitTimerJob | null {
  for (const ref of sources.wakes.armedWakeRefsOf(qitemId)) {
    const job = sources.jobs.getById(ref);
    if (job?.state === "active") return job;
  }
  return null;
}

function unclaimedSeconds(settings: SettingsReader): number {
  const value = Number(settings.resolveOne("queue.stuck_sweep_unclaimed_age_minutes").value);
  return (Number.isFinite(value) && value > 0 ? value : 60) * 60;
}

function sweepSeconds(settings: SettingsReader): number {
  try {
    const value = Number(settings.resolveOne("queue.stuck_sweep_interval_seconds").value);
    return Number.isFinite(value) && value > 0 ? value : 300;
  } catch { return 300; }
}

export interface WaitingView {
  obligation: string;
  owner: string;
  state: string;
  actionableSince: string | null;
  blocker: { ref: string; owner: string | null; state: string | null } | null;
  lastMeaningfulChange: { id: number; at: string } | null;
  liveness: { subject: string; activity: string; needsInput: { count: number; reason: string | null }; confidence: "oracle" | "unknown" };
  nextBackstop: { owner: string; mechanism: string; dueAt: string | null; intervalSeconds: number | null; suspendedUntil?: string; recovery?: { qitemId: QitemId; state: string; unreadable?: true }; note?: string };
  /** Conditional later safety net, retained when delivery/recovery owns the next action. */
  laterBackstop?: WaitingView["nextBackstop"];
  deadlineAt: string | null;
  attention?: { scope: string; revision: string; source: "last observed by wait timer" };
}

export function readWaitingView(sources: WaitingSources, id: QitemId, readActivity?: WaitingActivityReader, settings: SettingsReader = DEFAULT_SETTINGS): WaitingView | null {
  const row = sources.item(id);
  if (!row) return null;
  const blockerId = row.blockedOn?.startsWith("qitem-") ? mintQitemId(row.blockedOn) : null;
  const blocker = blockerId ? sources.item(blockerId) : null;
  let recoveryOwner: string | null = null;
  try { recoveryOwner = sources.recoveryOwner(row.destinationSession); } catch { /* bootstrap schema has no routing evidence */ }
  const subject = row.blockedOn ? blocker?.destinationSession ?? row.blockedOn : row.destinationSession;
  let observed: ReturnType<WaitingActivityReader> = null;
  try { observed = readActivity?.(subject) ?? null; } catch { /* unavailable remains unknown */ }
  const meaningful = sources.transitions.lastMeaningfulOf(blockerId ?? id);
  const sweepInterval = sweepSeconds(settings);
  const view: WaitingView = {
    obligation: id, owner: row.destinationSession, state: row.state, actionableSince: row.state === "pending" ? actionableSince(sources.transitions, row) : null,
    blocker: row.blockedOn ? { ref: row.blockedOn, owner: blocker?.destinationSession ?? null, state: blocker?.state ?? null } : null,
    lastMeaningfulChange: meaningful,
    liveness: { subject, activity: observed?.activity ?? "unknown", needsInput: observed?.needsInput ?? { count: 0, reason: null }, confidence: observed && observed.activity !== "unknown" ? "oracle" : "unknown" },
    nextBackstop: { owner: row.destinationSession, mechanism: "queue-stuck-sweep", dueAt: row.closureRequiredAt, intervalSeconds: sweepInterval },
    deadlineAt: row.closureRequiredAt,
  };
  if (row.state === "pending" || row.state === "in-progress") {
    const base = row.state === "pending" ? view.actionableSince : meaningful?.at;
    const delay = row.state === "pending" ? unclaimedSeconds(settings) : resolvePickupThresholdMinutes(settings) * 60;
    view.nextBackstop.owner = recoveryOwner ?? row.destinationSession;
    view.nextBackstop.dueAt = base ? new Date(Date.parse(base) + delay * 1000).toISOString() : null;
    view.nextBackstop.mechanism = row.state === "pending" ? "queue-stuck-sweep:unclaimed" : "queue-stuck-sweep:pickup (activity checked at detection)";
  }
  if (row.state === "blocked") {
    const timer = activeWaitTimer(sources, id);
    // The scheduler's own due time: a never-evaluated reminder fires one interval after registration (#801),
    // and the wake-now marker is due now (#860).
    const timerDue = timer ? nextDueAt(timer) : null;
    view.nextBackstop = timer ? {
      owner: row.destinationSession, mechanism: `watchdog:${timer.jobId}`, intervalSeconds: timer.intervalSeconds,
      dueAt: new Date(timerDue ?? Date.now()).toISOString(),
    } :{ owner: blocker?.destinationSession ?? row.destinationSession, mechanism: blocker ? "blocker-transition / queue-stuck-sweep" : "UNVERIFIED: no timed backstop", dueAt: null, intervalSeconds: blocker ? sweepInterval : null };
    if (timer) {
      let notice: { at: string; deliveryStatus: string } | undefined;
      try {
        const state = JSON.parse(timer.specYaml).context?.queue_wait;
        notice = state?.notice;
        if (state?.evidence?.attention?.scope && state.attentionRevision) view.attention = { scope: state.evidence.attention.scope, revision: state.attentionRevision, source: "last observed by wait timer" };
      } catch { /* operator YAML has no queue notice */ }
      if (notice) view.nextBackstop = { owner: recoveryOwner ?? row.sourceSession, mechanism: `unconsumed wait notice; delivery=${notice.deliveryStatus}`, intervalSeconds: sweepInterval,
        dueAt: new Date(Date.parse(notice.at) + resolvePickupThresholdMinutes(settings) * 60_000).toISOString() };
    }
  }
  if (!["pending", "in-progress", "blocked"].includes(row.state)) view.nextBackstop = { owner: row.destinationSession, mechanism: "none (terminal obligation)", dueAt: null, intervalSeconds: null };
  return view;
}
