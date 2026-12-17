import { resolvePickupThresholdMinutes, resolvePickupWindow } from "./queue-pickup.js";
import { DEFAULT_SETTINGS, type SettingsReader } from "../user-settings/ports.js";
import type { ArbitratedSeatState } from "../activity-taxonomy.js";
import { nextDueAt } from "../watchdog-due.js";
import type { WatchdogJob } from "../watchdog-jobs-repository.js";
import { qitemId as mintQitemId, type QitemId } from "../qitem-id.js";
import type { QueueTransitions } from "../queue-transition-log.js";
import type { QueueWakes } from "./queue-wake-repository.js";
import type { QueueItems } from "../queue-items.js";
import type { Instant, StoredTime, Clock } from "../time-values.js";

export type WaitingActivityReader = (session: string) => Pick<ArbitratedSeatState, "activity" | "needsInput" | "decidedBy"> | null;

/** The reserved daemon actors whose transitions are bookkeeping, never task progress: the one list (workspaces-yill).
 * queue@system is the blocker wake attempt's actor, watchdog@system the watchdog wake attempt's. Every read that skips
 * bookkeeping reads this list; none keeps its own copy. A query binds them as parameters. */
export const BOOKKEEPING_ACTORS: readonly string[] = ["watchdog@system", "wake-ladder@system", "queue@system", "daemon@kernel", "daemon@system"];

/** One step of an item's transition history as the queue's rules read it: who wrote it, the state it records, and the state of the
 *  step before it (null for the item's first transition). */
export interface TransitionStep {
  actorSession: string;
  state: string;
  previousState: string | null;
}

/** Progress (workspaces-m0u9, the rule QueueTransitions.lastMeaningfulOf answers): every step counts except a bookkeeping actor's
 *  step that leaves the state as it was. */
export function isMeaningfulStep(step: TransitionStep): boolean {
  return !BOOKKEEPING_ACTORS.includes(step.actorSession) || step.state !== step.previousState;
}

/** Where the grace window starts (the rule QueueTransitions.lastReturnToPendingOf answers): a move into pending from another state.
 *  The item's first transition is not one, and neither is a same-state note. */
export function isReturnToPending(step: TransitionStep): boolean {
  return step.state === "pending" && step.previousState !== null && step.previousState !== "pending";
}

/** Canonical transition notes written by `QueueRepository.claim`. Shared across the claim writer,
 *  `isClaimStep`, and `motionAfterClaim` so claim-note spelling never drifts across layers. */
export const CLAIM_TRANSITION_NOTE = "claimed";
export const CLAIM_ADOPTED_NOTE_PREFIX = "claimed; adopted-from-node:";

export function isClaimNote(note: string | null | undefined): boolean {
  return note === CLAIM_TRANSITION_NOTE || (typeof note === "string" && note.startsWith(CLAIM_ADOPTED_NOTE_PREFIX));
}

/** Whether a transition step is the claim itself (not post-claim progress), evaluated by
 *  `QueueTransitions.isClaimTransition`. */
export function isClaimStep(step: TransitionStep & { transitionNote: string | null }): boolean {
  return step.state === "in-progress" && step.previousState !== "in-progress" && isClaimNote(step.transitionNote);
}

/** A wait timer's job, as far as the waiting view reads it: whether it is active, and the scheduler's own due time (nextDueAt). */
export type WaitTimerJob = Pick<WatchdogJob, "jobId" | "state" | "policy" | "specYaml" | "registeredAt" | "intervalSeconds" | "scanIntervalSeconds" | "lastEvaluationAt" | "lastEvaluationUnreadable"> & Partial<Pick<WatchdogJob, "lastFireAtText" | "deliveryRetryDueAt" | "deliveryRetryCount" | "deliveryRetryAnchor" | "numericUnavailable">>;

/** Routing's answer to who recovers a destination's obligation, on the Queue transaction's connection. */
export interface WaitingRecoveryOwner {
  resolve(destinationSession: string): string | null;
}

/**
 * workspaces-m0u9: what the waiting view reads, each from the port of the aggregate it belongs to, none through a database handle:
 * the queue item and its blocker (QueueItems), the transition history (QueueTransitions: progress is isMeaningfulStep, and
 * the grace window starts at the newest isReturnToPending step), the armed wakes (QueueWakes), the timer's job
 * (the watchdog jobs) and the recovery owner (the routing). The composition is the caller's: QueueRepository.waitingView, from its QueuePorts.
 */
export interface WaitingSources {
  items: Pick<QueueItems, "waitingItemOf">;
  transitions: Pick<QueueTransitions, "lastMeaningfulOf" | "lastReturnToPendingOf"> & Partial<Pick<QueueTransitions, "isClaimTransition">>;
  wakes: Pick<QueueWakes, "armedWakeRefsOf">;
  jobs: { getById(jobId: string): WaitTimerJob | null };
  /** The orchestrator that recovers the destination's obligations; it may throw where the schema has no routing evidence. */
  recoveryOwner(destinationSession: string): string | null;
  /** The wall clock a wake-now marker is due at (workspaces-43k2.76 C4). */
  clock: Clock;
}

/** Grace starts when a row becomes actionable again, not at its birth before a long healthy park. Same-state notes and deliveries
 *  cannot move this boundary. The answer is a StoredTime (workspaces-j4r2): a grace or due decision reads its `at`, the Instant, and
 *  only a display reads its `text`. A null `at` is a stored time no reading can parse, and no decision is made from it. */
export function actionableSince(transitions: Pick<QueueTransitions, "lastReturnToPendingOf">, qitemId: QitemId, created: StoredTime): StoredTime {
  return transitions.lastReturnToPendingOf(qitemId) ?? created;
}

/** The moment `seconds` after `from`, or null when there is no readable moment to start from (workspaces-j4r2). */
function dueAfter(from: Instant | null, seconds: number): string | null {
  return from === null ? null : new Date(Date.parse(from) + seconds * 1000).toISOString();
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
  const row = sources.items.waitingItemOf(id);
  if (!row) return null;
  const blockerId = row.blockedOn?.startsWith("qitem-") ? mintQitemId(row.blockedOn) : null;
  const blocker = blockerId ? sources.items.waitingItemOf(blockerId) : null;
  let recoveryOwner: string | null = null;
  try { recoveryOwner = sources.recoveryOwner(row.destinationSession); } catch { /* bootstrap schema has no routing evidence */ }
  const subject = row.blockedOn ? blocker?.destinationSession ?? row.blockedOn : row.destinationSession;
  let observed: ReturnType<WaitingActivityReader> = null;
  try { observed = readActivity?.(subject) ?? null; } catch { /* unavailable remains unknown */ }
  const meaningful = sources.transitions.lastMeaningfulOf(blockerId ?? id);
  const sweepInterval = sweepSeconds(settings);
  const actionable = row.state === "pending" ? actionableSince(sources.transitions, id, row.tsCreated) : null;
  const view: WaitingView = {
    obligation: id, owner: row.destinationSession, state: row.state, actionableSince: actionable?.text ?? null,
    blocker: row.blockedOn ? { ref: row.blockedOn, owner: blocker?.destinationSession ?? null, state: blocker?.state ?? null } : null,
    lastMeaningfulChange: meaningful ? { id: meaningful.id, at: meaningful.at.text } : null,
    liveness: { subject, activity: observed?.activity ?? "unknown", needsInput: observed?.needsInput ?? { count: 0, reason: null }, confidence: observed && observed.activity !== "unknown" ? "oracle" : "unknown" },
    nextBackstop: { owner: row.destinationSession, mechanism: "queue-stuck-sweep", dueAt: row.closureRequiredAt?.text ?? null, intervalSeconds: sweepInterval },
    deadlineAt: row.closureRequiredAt?.text ?? null,
  };
  if (row.state === "pending" || row.state === "in-progress") {
    // The grace starts at the Instant of the stored time (workspaces-j4r2): SQLite's UTC text is read as UTC, never as local time.
    let base: Instant | null;
    let delay: number;
    if (row.state === "pending") {
      base = actionable?.at ?? null;
      delay = unclaimedSeconds(settings);
    } else if (row.claimedAt) {
      const meaningfulIsClaim = meaningful !== null && (sources.transitions.isClaimTransition?.(id, meaningful.id) ?? false);
      const window = resolvePickupWindow({
        claimedAt: row.claimedAt.text,
        lastHeartbeat: row.lastHeartbeat?.text ?? null,
        lastMeaningfulAt: meaningful?.at.text,
        lastMeaningfulIsClaim: meaningfulIsClaim,
      }, settings);
      base = window?.anchorAt ?? null;
      delay = (window?.effectiveThresholdMinutes ?? resolvePickupThresholdMinutes(settings)) * 60;
    } else {
      base = meaningful?.at.at ?? null;
      delay = resolvePickupThresholdMinutes(settings) * 60;
    }
    view.nextBackstop.owner = recoveryOwner ?? row.destinationSession;
    view.nextBackstop.dueAt = dueAfter(base, delay);
    view.nextBackstop.mechanism = row.state === "pending" ? "queue-stuck-sweep:unclaimed" : "queue-stuck-sweep:pickup (activity checked at detection)";
  }
  if (row.state === "blocked") {
    const timer = activeWaitTimer(sources, id);
    // The scheduler's own due time: a never-evaluated reminder fires one interval after registration (#801),
    // and the wake-now marker is due now (#860).
    const timerDue = timer ? nextDueAt(timer) : null;
    view.nextBackstop = timer ? {
      owner: row.destinationSession, mechanism: timer.numericUnavailable || timer.intervalSeconds === null ? `watchdog:${timer.jobId} stored_numeric_unavailable` : `watchdog:${timer.jobId}`, intervalSeconds: timer.intervalSeconds,
      dueAt: timer.numericUnavailable || timer.intervalSeconds === null ? null : (timerDue === null ? sources.clock.now() : new Date(timerDue).toISOString()),
    } :{ owner: blocker?.destinationSession ?? row.destinationSession, mechanism: blocker ? "blocker-transition / queue-stuck-sweep" : "UNVERIFIED: no timed backstop", dueAt: null, intervalSeconds: blocker ? sweepInterval : null };
    if (timer) {
      let notice: { at: string; deliveryStatus: string } | undefined;
      try {
        const parsed: unknown = JSON.parse(timer.specYaml);
        const ctx = parsed !== null && typeof parsed === "object"
          ? (parsed as Record<string, unknown>)["context"]
          : undefined;
        const rawState = ctx !== null && typeof ctx === "object"
          ? (ctx as Record<string, unknown>)["queue_wait"]
          : undefined;
        const state = rawState !== null && typeof rawState === "object"
          ? rawState as {
            notice?: { at: string; deliveryStatus: string };
            evidence?: { attention?: { scope?: string } };
            attentionRevision?: string;
          }
          : undefined;
        notice = state?.notice;
        const scope = state?.evidence?.attention?.scope;
        if (scope && state.attentionRevision) {
          view.attention = { scope, revision: state.attentionRevision, source: "last observed by wait timer" };
        }
      } catch { /* operator YAML has no queue notice */ }
      if (notice) view.nextBackstop = { owner: recoveryOwner ?? row.sourceSession, mechanism: `unconsumed wait notice; delivery=${notice.deliveryStatus}`, intervalSeconds: sweepInterval,
        dueAt: new Date(Date.parse(notice.at) + resolvePickupThresholdMinutes(settings) * 60_000).toISOString() };
    }
  }
  if (!["pending", "in-progress", "blocked"].includes(row.state)) view.nextBackstop = { owner: row.destinationSession, mechanism: "none (terminal obligation)", dueAt: null, intervalSeconds: null };
  return view;
}
