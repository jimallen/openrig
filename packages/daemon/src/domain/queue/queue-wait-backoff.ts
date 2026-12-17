import { isDeepStrictEqual } from "node:util";
import type { WaitingView } from "./queue-waiting.js";
import type { QueueTransitions } from "../queue-transition-log.js";
import type { QueueWakes } from "./queue-wake-repository.js";
import { qitemId as mintQitemId } from "../qitem-id.js";
import type { PolicyEvaluation } from "../policies/types.js";
import { readSliceReadiness, UNAVAILABLE_PROOF_FS, type ProofReadFs } from "../proof/ports.js";
import type { WatchdogJob, WatchdogJobsRepository } from "../watchdog-jobs-repository.js";
import type { QitemId } from "../qitem-id.js";
import { instantOf, type Clock, type Instant } from "../time-values.js";

interface WaitState {
  qitemId: QitemId;
  blocker: string | null;
  blockerTransition: number | null;
  evidence: Record<string, unknown> | null;
  initialSeconds: number;
  maxSeconds: number;
  eventPending: boolean;
  attentionRevision?: string | undefined;
  notice?: { transition: number | null; attentionRevision?: string | undefined; at: string; deliveryStatus: string };
}

/** Opt-in to S01's explicit {scope, revision} input. The canonical reader owns
 * the answer; an event only asks for a fresh read and cannot author acceptance. */
function attentionRevision(evidence: Record<string, unknown> | null, proofFs: ProofReadFs = UNAVAILABLE_PROOF_FS): string | undefined {
  const attention = evidence?.["attention"] as { scope?: unknown; revision?: unknown } | undefined;
  return typeof attention?.scope === "string" && typeof attention.revision === "string"
    ? readSliceReadiness(attention.scope, proofFs).attention.revision : undefined;
}

interface WaitSpec {
  message: string;
  context: { queue_wait: WaitState };
}

function isWaitSpec(value: unknown): value is WaitSpec {
  if (value === null || typeof value !== "object") return false;
  const ctx = (value as Record<string, unknown>)["context"];
  if (ctx === null || typeof ctx !== "object") return false;
  const qw = (ctx as Record<string, unknown>)["queue_wait"];
  return qw !== null && typeof qw === "object" && Boolean((qw as Record<string, unknown>)["qitemId"]);
}

// Owned by the queue's atomic park, persisted on its existing watchdog job.
// Ordinary YAML watchdogs and one-shot park timers have no such metadata.
function readWait(job: WatchdogJob): WaitSpec | null {
  try {
    const spec: unknown = JSON.parse(job.specYaml);
    return isWaitSpec(spec) ? spec : null;
  } catch { return null; }
}

export { isQueueWait } from "../watchdog-due.js";

/** The exact blocker owns progress signals. Ignore delivery receipts; do not
 * interpret its notes. Our own waiting acknowledgments are on a different row. */
function blockerTransition(transitions: Pick<QueueTransitions, "lastMeaningfulOf">, blocker: string | null): number | null {
  if (!blocker?.startsWith("qitem-")) return null;
  return transitions.lastMeaningfulOf(mintQitemId(blocker))?.id ?? null;
}

export function armQueueWait(transitions: Pick<QueueTransitions, "lastMeaningfulOf">, jobs: WatchdogJobsRepository, input: {
  previousJobId?: string | undefined;
  qitemId: QitemId;
  blocker: string | null;
  evidence?: Record<string, unknown> | undefined;
  initialSeconds: number;
  maxSeconds: number;
  message: string;
  owner: string;
  actor: string;
  proofFs?: ProofReadFs | undefined;
  /** The moment this wait is armed or re-armed, read from the repository's clock (workspaces-43k2.76 C4). */
  at: Instant;
}): WatchdogJob {
  const prior = input.previousJobId ? jobs.getById(input.previousJobId) : null;
  const old = prior?.state === "active" ? readWait(prior) : null;
  const state: WaitState = {
    qitemId: input.qitemId, blocker: input.blocker,
    blockerTransition: blockerTransition(transitions, input.blocker),
    evidence: input.evidence ?? old?.context.queue_wait.evidence ?? null,
    initialSeconds: input.initialSeconds, maxSeconds: input.maxSeconds, eventPending: false,
  };
  const revision = attentionRevision(state.evidence, input.proofFs);
  if (revision !== undefined) state.attentionRevision = revision;
  const unchanged = old && isDeepStrictEqual({ ...old.context.queue_wait, eventPending: false, notice: undefined }, { ...state, notice: undefined });
  const specYaml = JSON.stringify({
    policy: "periodic-reminder", target: { session: input.owner }, message: input.message,
    context: { queue_wait: unchanged ? old.context.queue_wait : state },
  });
  if (prior && old && prior.targetSession === input.owner) {
    if (prior.numericUnavailable || prior.intervalSeconds === null) throw new Error("stored_numeric_unavailable: watchdog cadence");
    jobs.updateSchedule(prior.jobId, specYaml, unchanged ? prior.intervalSeconds : input.initialSeconds,
      unchanged ? undefined : input.at);
    return jobs.getByIdOrThrow(prior.jobId);
  }
  const job = jobs.register({ policy: "periodic-reminder", specYaml,
    targetSession: input.owner, intervalSeconds: input.initialSeconds, registeredBySession: input.actor });
  if (!job.registeredAt) throw new Error("new queue-wait watchdog has no readable registration time");
  jobs.recordEvaluation(job.jobId, job.registeredAt, false);
  return job;
}

/** Event-first schedule update; also run once on startup to bridge an interrupted
 * event delivery. Replays compare durable transition identity and write nothing. */
export function refreshQueueWaits(wakes: Pick<QueueWakes, "waitReminderDisposition">, transitions: Pick<QueueTransitions, "lastMeaningfulOf">, jobs: WatchdogJobsRepository, changedQitem: string | undefined, proofChanged: boolean, proofFs: ProofReadFs | undefined, clock: Clock): void {
  // ponytail: one scan of active watchdogs per queue event; index this metadata
  // if measured job volume makes the scan material. No second scheduler/store.
  for (const job of jobs.listActive()) {
    if (job.numericUnavailable || job.intervalSeconds === null) continue;
    const spec = readWait(job);
    if (!spec) continue;
    const state = spec.context.queue_wait;
    if (changedQitem && state.blocker !== changedQitem) continue;
    const disposition = wakes.waitReminderDisposition(state.qitemId, state.blocker, job.jobId);
    if (disposition !== "waiting") {
      if (disposition === "ended") jobs.markTerminal(job.jobId, "park_wait_ended");
      continue;
    }
    const current = blockerTransition(transitions, state.blocker);
    // File reads ride proof events and the authored timer's existing due point,
    // never an unconditional per-second filesystem scan.
    const due = !job.lastEvaluationAt || Date.parse(clock.now()) - Date.parse(job.lastEvaluationAt) >= job.intervalSeconds * 1000;
    const revision = proofChanged || due ? attentionRevision(state.evidence, proofFs) : state.attentionRevision;
    if (current === state.blockerTransition && revision === state.attentionRevision) continue;
    state.blockerTransition = current;
    state.attentionRevision = revision;
    state.eventPending = true;
    // Wake-now: a blocker change must wake the owner even inside the first
    // interval (#801 gives fresh reminders a full first interval, so null no
    // longer means due). Write the epoch, which is always due, instead.
    jobs.updateSchedule(job.jobId, JSON.stringify(spec), state.initialSeconds, instantOf(new Date(0)));
  }
}

/** Called after the existing watchdog delivers. Event wakes restart the initial
 * interval; unchanged timer wakes double it. The queue packet never changes. */
export function backOffQueueWait(jobs: WatchdogJobsRepository, jobId: string, deliveryStatus: string | undefined, clock: Clock): boolean {
  const job = jobs.getById(jobId);
  const spec = job ? readWait(job) : null;
  if (!job || !spec || job.numericUnavailable || job.intervalSeconds === null) return false;
  const state = spec.context.queue_wait;
  const delay = state.eventPending ? state.initialSeconds : Math.min(job.intervalSeconds * 2, state.maxSeconds);
  if (deliveryStatus !== undefined) state.notice = { transition: state.blockerTransition, attentionRevision: state.attentionRevision, at: clock.now(), deliveryStatus };
  state.eventPending = false;
  jobs.updateSchedule(jobId, JSON.stringify(spec), delay, clock.now());
  return true;
}

/** One presentation per actual blocker transition. The existing stuck sweep owns
 * an unconsumed/failed notice after the pickup grace; the timer keeps reconciling
 * without replaying it or resetting that deadline. No receipt is task progress. */
export function evaluateQueueWait(jobs: WatchdogJobsRepository, jobId: string, view: WaitingView | null, clock: Clock): PolicyEvaluation | null {
  const job = jobs.getById(jobId);
  const spec = job ? readWait(job) : null;
  if (!job || !spec) return null;
  if (job.numericUnavailable || job.intervalSeconds === null) return { action: "skip", reason: "stored_numeric_unavailable" };
  const state = spec.context.queue_wait;
  if (view?.state !== "blocked" || (view.blocker?.ref ?? null) !== state.blocker) return { action: "terminal", reason: "park_wait_ended" };
  if (state.notice?.transition === state.blockerTransition && state.notice.attentionRevision === state.attentionRevision) {
    backOffQueueWait(jobs, jobId, undefined, clock);
    return { action: "skip", reason: "queue_wait_already_presented" };
  }
  if (!state.eventPending && view.liveness.activity === "working" && view.liveness.needsInput.count === 0) {
    backOffQueueWait(jobs, jobId, undefined, clock);
    return { action: "skip", reason: "queue_wait_owner_working" };
  }
  const reason = state.eventPending ? "Waiting source changed" : "Waiting backstop";
  return {
    action: "send", target: { session: view.owner },
    message: `${reason}: ${view.obligation}; blocker ${view.blocker?.ref ?? "unknown"} (owner ${view.blocker?.owner ?? "unknown"}).\nActivity: ${view.liveness.activity}; confidence: ${view.liveness.confidence}. Full packet: rig queue show ${view.obligation} --full.`,
    notes: { qitemId: view.obligation, blocker: state.blocker, transition: state.blockerTransition, attentionRevision: state.attentionRevision, cause: state.eventPending ? "waiting-source-change" : "wait-backstop", nextOwner: "queue-stuck-sweep" },
  };
}

export function queueWaitNotice(specYaml: string): WaitState["notice"] | undefined {
  try {
    const spec: unknown = JSON.parse(specYaml);
    if (spec === null || typeof spec !== "object") return undefined;
    const ctx = (spec as Record<string, unknown>)["context"];
    if (ctx === null || typeof ctx !== "object") return undefined;
    const qw = (ctx as Record<string, unknown>)["queue_wait"];
    if (qw === null || typeof qw !== "object") return undefined;
    return (qw as Partial<WaitState>).notice;
  } catch { return undefined; }
}

/** Rebind the existing authored timer when custody moves to another worker.
 * Returning to the waiting owner is handled by auto-unpark instead. */
export function retargetQueueWait(transitions: Pick<QueueTransitions, "lastMeaningfulOf">, jobs: WatchdogJobsRepository, jobId: string, blocker: string): boolean {
  const job = jobs.getById(jobId);
  const spec = job ? readWait(job) : null;
  if (!job || !spec) return false;
  Object.assign(spec.context.queue_wait, { blocker, blockerTransition: blockerTransition(transitions, blocker), eventPending: true, notice: undefined });
  // Wake-now on custody move: epoch is always due, unlike null (#801).
  jobs.updateSchedule(jobId, JSON.stringify(spec), spec.context.queue_wait.initialSeconds, instantOf(new Date(0)));
  return true;
}
