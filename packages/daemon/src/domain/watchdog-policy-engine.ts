import { createHash } from "node:crypto";
import { instantOf, timeTextOf, type Clock } from "./time-values.js";
import { deliveryRetryDelay, isQueueWait } from "./watchdog-due.js";
import { inertStartupText } from "./packet-text.js";
import { parse as parseYaml } from "yaml";
import { type AfterHistoryRecorded, type Policy, type PolicyEvaluation, type PolicyJob, makeArtifactPoolReadyPolicy, makeEdgeArtifactRequiredPolicy, periodicReminderPolicy, makeContextUsageThresholdPolicy, transcriptByteSource, type ArtifactPoolSource, type WatchedFileMeter } from "./policies/ports.js";
import {
  WatchdogJobsError,
  type WatchdogJob,
  type WatchdogJobsRepository,
} from "./watchdog-jobs-repository.js";
import type { WatchdogHistoryEntry, WatchdogHistory } from "./watchdog-history-log.js";
import type { WatchdogEvaluationUnitOfWork } from "./watchdog-evaluation-unit-of-work.js";
import { watchdogDeliveryOutcome, watchdogThrownOutcome, type WatchdogSendResult } from "./watchdog-delivery-status.js";
import { daemonOutboxIdAuthority, type DaemonOutboxIdAuthority } from "./outbox-handler.js";

/** A guard-bound retry reuses its recorded bytes, even when the caller would format new text. */
export function guardReplayBody(previous: { guardBinding?: unknown; body: string } | null | undefined, proposed: () => string): string {
  return previous?.guardBinding ? previous.body : proposed();
}

/** Execute one wake with a stable replay ID, durable baton before send, and honest thrown status. */
export async function deliverWatchdogWake(
  request: DeliveryRequest,
  source: WatchdogDeliverySource,
  ports: {
    createBaton: (action: NonNullable<DeliveryRequest["continuityAction"]>) => Promise<unknown>;
    previous: (deliveryId: string) => { guardBinding?: unknown; body: string } | null | undefined;
    generationOf: (targetSession: string) => string | null;
    send: (targetSession: string, payload: string, options: { deliveryId: string; daemonIdAuthority: DaemonOutboxIdAuthority; actorSession: string; auditPointer: string; freezeBody: true; occupantGeneration: string | null }) => Promise<WatchdogSendResult>;
  },
): Promise<DeliveryOutcome> {
  let continuityActionCompleted = false;
  let stage: "before-send" | "in-send" = "before-send";
  try {
    if (request.continuityAction) {
      await ports.createBaton(request.continuityAction);
      continuityActionCompleted = true;
    }
    const deliveryId = `guard-watchdog-${source.occurrenceId ?? source.jobId}`;
    const previous = ports.previous(deliveryId);
    const payload = guardReplayBody(previous, () => formatWatchdogDeliveryMessage(source, request.message));
    const occupantGeneration = ports.generationOf(request.targetSession);
    stage = "in-send";
    const result = await ports.send(request.targetSession, payload,
      { deliveryId, daemonIdAuthority: daemonOutboxIdAuthority(deliveryId), actorSession: "watchdog@system", auditPointer: source.jobId, freezeBody: true, occupantGeneration });
    return watchdogDeliveryOutcome(result, continuityActionCompleted);
  } catch (error) {
    return watchdogThrownOutcome(stage, error, continuityActionCompleted);
  }
}

/**
 * Watchdog policy engine (PL-004 Phase C R1).
 *
 * Owns the per-evaluation state machine that mirrors POC engine
 * `lib/engine.mjs`:
 *   1. Resolve policy by name from registry. Unknown policy → terminal.
 *   2. Parse spec_yaml into top-level `target:` + top-level `message?:` +
 *      nested `context:` block, then build a PolicyJob with the
 *      resolved target object (falls back to registered targetSession
 *      when spec lacks an explicit `target:`).
 *   3. Dispatch policy.evaluate(policyJob).
 *   4. Action handling:
 *      - skip: clear actionable=false; record history + emit event
 *        ONLY if reason is "loud" (not in QUIET_SKIP_REASONS).
 *      - send: enforce active-wake throttle. If state.actionable was
 *        already true AND active_wake_interval_seconds is set AND not
 *        elapsed since last_fire_at → emit/record `active_wake_not_due`
 *        (quiet skip per POC). Otherwise call delivery, record history
 *        with sent outcome, emit evaluation_fired, set actionable=true.
 *      - terminal: mark job terminal, record history, emit terminal.
 *
 * `not_due` polls are filtered upstream by the scheduler and never
 * reach this engine.
 */

export interface DeliveryRequest {
  targetSession: string;
  message: string;
  continuityAction?: {
    type: "create-cutover-baton";
    jobId: string;
    occupantGeneration: string;
    sourceSession: string;
    destination: string;
    body: string;
  };
}

export interface DeliveryOutcome {
  /** `failed` means no text reached the seat and none can still arrive. */
  /** `unconfirmed`: an hc send the core may still deliver (or whose reply was lost). Not a failure and not a delivery: it is not
   *  sent again, and its condition receipt is banked, because the next scan would otherwise queue the same wake a second time. */
  status: "ok" | "failed" | "retained" | "unconfirmed";
  outboxIds?: string[] | undefined;
  error?: string;
  reason?: string;
  /** Structured continuity custody was durably created or identified. */
  continuityActionCompleted?: boolean;
}

export interface WatchdogDeliverySource {
  occurrenceId?: string;
  jobId: string;
  policy: string;
}

export type DeliveryFn = (
  req: DeliveryRequest,
  source: WatchdogDeliverySource,
) => Promise<DeliveryOutcome>;

export function formatWatchdogDeliveryMessage(
  source: WatchdogDeliverySource,
  message: string,
): string {
  // OF-169: the watchdog is a system sender, so the whole payload (wrapper and the job's operator-set message) loses
  // C0/C1 controls except TAB/LF/CR before SessionTransport.send, which is unchanged. Idempotent: a retained body
  // replayed by startup.ts is already stripped.
  return inertStartupText(`[OpenRig watchdog scheduler · policy: ${source.policy} · job: ${source.jobId}]\n${message}`);
}

/**
   * Parse the operator-supplied spec_yaml into the structured fields the
   * engine needs. Returns the top-level `target` (object), top-level
   * `message` (string), and the `context:` block (Record).
   */
export type PolicyContextParser = (specYaml: string) => {
    target: { session: string } | null;
    message: string | null;
    context: Record<string, unknown>;
  };

/** What the file-reading built-in policies (artifact-pool-ready, edge-artifact-required, context-usage-threshold) read the disk through. */
export interface WatchdogPolicySources {
  artifactPools: ArtifactPoolSource;
  watchedFileMeter: WatchedFileMeter;
}

interface WatchdogPolicyEngineDeps {
  seatTranscripts?: Pick<import("./seat/ports.js").SeatReader, "transcriptOfOccupant">;
  /** Wired by the composition root. Absent, the three file-reading built-ins are registered but fail every evaluation with `policy_source_unwired` (never read a default disk). */
  policySources?: WatchdogPolicySources;
  jobsRepo: WatchdogJobsRepository;
  historyLog: WatchdogHistory;
  evaluationUnitOfWork: WatchdogEvaluationUnitOfWork;
  deliver: DeliveryFn;
  /** The pump serves this seat, so a wake is durable once `deliver` commits its row. Absent: none is. */
  pumpCarries?: (session: string) => boolean;
  parseSpec?: PolicyContextParser;
  clock: Clock;
  /**
   * PL-004 Phase D extension point (orch-ratified per slice IMPL):
   * additional policies to register alongside the Phase C built-in
   * three. Used to register `workflow-keepalive` (which depends on
   * the Phase D workflow_instances DB and so must be constructed at
   * daemon startup with a db handle injected).
   */
  additionalPolicies?: Policy[];
  /**
   * (i-c) FIRE-TIME target-generation gate. Resolve a target session's LIVE occupant-generation (P12
   * `occupant_tenures`) so a GENERATION-bound wake (job.targetGeneration set) can be refused when the
   * target has been handed over to a different generation since the job was armed. Absent → gate off
   * (jobs fire unchanged). A null return = UNKNOWN → fail-open (deliver): the protective act is
   * SKIPPING, so an unknown target-generation must never skip a legitimate wake (note-2 inversion).
   */
  resolveTargetGeneration?: (sessionName: string) => string | null;
  /** Last defense before transport for persisted jobs whose owning domain can
   *  prove they are no longer actionable. A reason terminals the job without
   *  delivering; null preserves the existing send path. */
  resolvePreDeliveryTerminalReason?: (input: { jobId: string }) => string | null;
  /** Queue-side observer for a wake attempt. It appends resume evidence to
   *  every HELD row armed to this job; delivery outcome is preserved. */
  resolveQueueWait?: (input: { jobId: string }) => PolicyEvaluation | null | undefined;
  /** Queue owns the lifecycle and schedule of its generated park timers. */
  isParkGeneratedTimer?: (input: { jobId: string }) => boolean;
  onWakeAttempt?: ((attempt: { jobId: string; deliveryStatus: string }) => void) | undefined;
  /** Where the engine names a failure it survives (default console.warn). Writes no history row, event or receipt. */
  log?: (line: string) => void;
}

const UNWIRED_POLICY_SOURCES: WatchdogPolicySources = {
  artifactPools: {
    listFiles: () => unwiredSource("artifact-pool"),
    isRegularFile: () => unwiredSource("artifact-pool"),
    readText: () => unwiredSource("artifact-pool"),
  },
  watchedFileMeter: { sizeOf: () => unwiredSource("watched-file-meter") },
};

function unwiredSource(source: string): never {
  throw Object.assign(new Error(`watchdog policy source not wired: ${source}`), { code: "policy_source_unwired", source });
}

function phaseCBuiltinPolicies(sources: WatchdogPolicySources): readonly Policy[] {
  return [
    periodicReminderPolicy,
    makeArtifactPoolReadyPolicy(sources.artifactPools),
    makeEdgeArtifactRequiredPolicy(sources.artifactPools),
    makeContextUsageThresholdPolicy(transcriptByteSource(sources.watchedFileMeter)),
  ];
}

/**
 * Quiet skip reasons — POC `shouldAppendHistory` (engine.mjs:99-112)
 * suppresses these from history. Same set must NOT emit watchdog.*
 * events for parity with POC SSE behavior; agents never see scheduler
 * polls just because the pool was empty or the wake throttle was active.
 */
export const QUIET_SKIP_REASONS: Set<string> = new Set<string>([
  "not_due",
  "queue_wait_already_presented",
  "queue_wait_owner_working",
  "workflow_healthy_deadline_gated",
  "workflow_recovery_owns_notice",
  "workflow_deadline_already_presented",
  "no_actionable_artifacts",
  "no_missing_edge_artifacts",
  "active_wake_not_due",
  "context_usage_below_threshold",
  "threshold_receipt_stable",
  // OPR.0.4.3.16 idle-gate-qitem routine no-ops — analogues of
  // no_actionable_artifacts. Suppressed from history/SSE so a per-second
  // scan does not spam when there is simply nothing to wake about. The
  // audited signal is the WAKE (fired) path.
  "no_pending_gate",
  "seat_active",
  // OPR.0.5.8.1 S2 — the gated condition has not materially changed since the
  // wake that was already delivered for it. Quiet for the same reason as its
  // siblings: a 60s scan must not write a history row every minute. The
  // suppression stays derivable without one — the row itself remains visible in
  // the held/escalations views (this suppresses the WAKE, never the record),
  // and the job carries `last_fired_condition`, the exact condition it fired
  // for. Adding this string changes no throttle semantics and no other policy
  // emits it.
  "gate_condition_unchanged",
  // OPR.0.5.6.24 — the parked-owner consumer's clean-scan no-op: nothing
  // parked, nothing closed, nothing deferred. Suppressed so a routine rig
  // scan writes no history (the loud, audited signals are the SENT wake,
  // episode-ended, and all-parked-owners-deferred).
  "no-parked-owner",
  // OPR.0.4.3.16 rev1-r1 fixback (advisor ruling 2026-07-03): seat_needs_input
  // and activity_stale_unknown are the COMMON recurring states for this
  // policy's own target scenario — a gate qitem pending on a seat that has
  // gone stale/needs-input. Such a seat never becomes fresh-idle, so it never
  // hits the send throttle; left LOUD it emitted one history row + one SSE per
  // scan, UNBOUNDED, for as long as the gate stayed pending — contradicting the
  // slice's bounded/no-spam ACs (BR6/AC2). Quiet here suppresses the per-scan
  // history+SSE for these routine unwakeable states while the WAKE (send) path
  // — the signal operators actually need — stays LOUD/audited. Stuck-seat
  // visibility is served on-demand (pending gate qitems mapped to unwakeable
  // seats), NOT via a per-scan log.
  "seat_needs_input",
  "activity_stale_unknown",
]);

export interface EvaluationResult {
  job: WatchdogJob;
  outcome: PolicyEvaluation | { action: "skip"; reason: "active_wake_not_due" };
  history: WatchdogHistoryEntry | null;
  delivery: DeliveryOutcome | null;
  /** True if this evaluation produced a history record + event. */
  meaningful: boolean;
}

export class WatchdogPolicyEngine {
  private readonly jobsRepo: WatchdogJobsRepository;
  private readonly seatTranscripts: WatchdogPolicyEngineDeps["seatTranscripts"];
  private readonly historyLog: WatchdogHistory;
  private readonly evaluationUnitOfWork: WatchdogEvaluationUnitOfWork;
  private readonly deliver: DeliveryFn;
  private readonly pumpCarries: ((session: string) => boolean) | undefined;
  private readonly parseSpec: PolicyContextParser;
  private readonly clock: Clock;
  private readonly policies: Map<string, Policy>;
  private readonly resolveTargetGeneration: ((sessionName: string) => string | null) | undefined;
  private readonly resolvePreDeliveryTerminalReason: ((input: { jobId: string }) => string | null) | undefined;
  private readonly resolveQueueWait?: WatchdogPolicyEngineDeps["resolveQueueWait"];
  private readonly isParkGeneratedTimer?: WatchdogPolicyEngineDeps["isParkGeneratedTimer"];
  private readonly onWakeAttempt: ((attempt: { jobId: string; deliveryStatus: string }) => void) | undefined;
  private readonly log: (line: string) => void;

  constructor(deps: WatchdogPolicyEngineDeps) {
    this.seatTranscripts = deps.seatTranscripts;
    this.jobsRepo = deps.jobsRepo;
    this.historyLog = deps.historyLog;
    this.evaluationUnitOfWork = deps.evaluationUnitOfWork;
    this.deliver = deps.deliver;
    this.pumpCarries = deps.pumpCarries;
    this.resolveTargetGeneration = deps.resolveTargetGeneration;
    this.resolvePreDeliveryTerminalReason = deps.resolvePreDeliveryTerminalReason;
    this.onWakeAttempt = deps.onWakeAttempt;
    this.log = deps.log ?? ((line) => { console.warn(line); });
    this.resolveQueueWait = deps.resolveQueueWait;
    this.isParkGeneratedTimer = deps.isParkGeneratedTimer;
    this.parseSpec = deps.parseSpec ?? parseWatchdogSpec;
    this.clock = deps.clock;
    this.policies = new Map();
    for (const p of phaseCBuiltinPolicies(deps.policySources ?? UNWIRED_POLICY_SOURCES)) this.policies.set(p.name, p);
    if (deps.additionalPolicies) {
      for (const p of deps.additionalPolicies) this.policies.set(p.name, p);
    }
  }

  resolvePolicy(name: string): Policy | undefined {
    return this.policies.get(name);
  }

  async evaluate(job: WatchdogJob, evaluationPassStartedAt?: string): Promise<EvaluationResult> {
    if (job.numericUnavailable || job.intervalSeconds === null) {
      return { job, outcome: { action: "skip", reason: "stored_numeric_unavailable" }, history: null, delivery: null, meaningful: false };
    }
    const policy = this.resolvePolicy(job.policy);
    const evaluatedAt = this.clock.now();
    const receiptCutoffAt = evaluationPassStartedAt ?? evaluatedAt;

    if (!policy) {
      const reason = `unknown_policy:${job.policy}`;
      const { updatedJob, history } = this.evaluationUnitOfWork.runAtomic((recordEvent) => {
        this.jobsRepo.markTerminal(job.jobId, reason);
        const recorded = this.historyLog.record({
          jobId: job.jobId,
          evaluatedAt: timeTextOf(evaluatedAt),
          outcome: "terminal",
          skipReason: reason,
        });
        recordEvent({
          type: "watchdog.evaluation_terminal",
          jobId: job.jobId,
          policy: job.policy,
          terminalReason: reason,
        });
        return { updatedJob: this.jobsRepo.getByIdOrThrow(job.jobId), history: recorded };
      });
      return {
        job: updatedJob,
        outcome: { action: "terminal", reason },
        history,
        delivery: null,
        meaningful: true,
      };
    }

    const parsed = this.parseSpec(job.specYaml);
    const isContextUsageThreshold = job.policy === "context-usage-threshold";
    const target = isContextUsageThreshold
      ? { session: job.targetSession }
      : (parsed.target ?? { session: job.targetSession });
    const occupantGeneration = isContextUsageThreshold
      ? (this.resolveTargetGeneration?.(job.targetSession) ?? null)
      : null;
    let watchedFilePath = job.watchedFilePath;
    let currentGenerationTranscriptPending = false;
    if (
      isContextUsageThreshold &&
      occupantGeneration &&
      job.watchedFileGeneration !== occupantGeneration
    ) {
      if (!this.seatTranscripts) throw new Error("WatchdogPolicyEngine: seat transcript reader is not wired");
      watchedFilePath = this.seatTranscripts.transcriptOfOccupant(job.targetSession, occupantGeneration);
      if (watchedFilePath) {
        const boundFilePath = watchedFilePath;
        this.evaluationUnitOfWork.runAtomic(() => {
          this.jobsRepo.recordWatchedFileBinding(job.jobId, boundFilePath, occupantGeneration);
          this.historyLog.record({
            jobId: job.jobId,
            evaluatedAt: timeTextOf(evaluatedAt),
            outcome: "skipped",
            skipReason: "watched_file_bound",
            evaluationNotes: {
              boundAt: evaluatedAt,
              occupantGeneration,
              watchedFilePath: boundFilePath,
            },
          });
        });
      } else {
        currentGenerationTranscriptPending = true;
      }
    }
    const requiredJob = job.requiresJobId ? this.jobsRepo.getById(job.requiresJobId) : null;
    const requiredReceiptGenerationMatched = occupantGeneration !== null &&
      requiredJob?.lastFiredGeneration === occupantGeneration;
    const requiredFireMs = Date.parse(requiredJob?.lastFireAt ?? "");
    const receiptCutoffMs = Date.parse(receiptCutoffAt);
    const receiptPredatesBoundary = evaluationPassStartedAt === undefined
      ? requiredFireMs <= receiptCutoffMs
      : requiredFireMs < receiptCutoffMs;
    const requiredReceiptSatisfied = !job.requiresJobId || (
      requiredReceiptGenerationMatched &&
      Number.isFinite(requiredFireMs) &&
      Number.isFinite(receiptCutoffMs) &&
      receiptPredatesBoundary
    );
    const requiredReceiptDeferred = Boolean(
      job.requiresJobId &&
      requiredReceiptGenerationMatched &&
      Number.isFinite(requiredFireMs) &&
      Number.isFinite(receiptCutoffMs) &&
      !receiptPredatesBoundary,
    );
    const policyJob: PolicyJob = {
      jobId: job.jobId,
      policy: job.policy,
      target,
      message: parsed.message ?? undefined,
      intervalSeconds: job.intervalSeconds,
      activeWakeIntervalSeconds: job.activeWakeIntervalSeconds,
      scanIntervalSeconds: job.scanIntervalSeconds,
      context: parsed.context,
      lastEvaluationAt: job.lastEvaluationAt,
      lastFireAt: job.lastFireAt,
      lastEvaluationMatchesLastFire: job.lastEvaluationMatchesLastFire,
      registeredBySession: job.registeredBySession,
      registeredAt: job.registeredAt,
      watchedFilePath,
      thresholdBytes: job.thresholdBytes,
      requiresJobId: job.requiresJobId,
      lastFiredGeneration: job.lastFiredGeneration,
      occupantGeneration,
      currentGenerationTranscriptPending,
      requiredReceiptSatisfied,
      requiredReceiptDeferred,
    };

    const outcome = this.resolveQueueWait?.({ jobId: job.jobId }) ?? await policy.evaluate(policyJob);

    // A stop can land while a policy is awaiting its inputs. Do not apply a
    // decision made for the formerly active job or emit a wake for it.
    const currentJob = this.jobsRepo.getByIdOrThrow(job.jobId);
    if (currentJob.state !== "active") {
      return { job: currentJob, outcome: { action: "skip", reason: "job_no_longer_active" }, history: null, delivery: null, meaningful: false };
    }
    if (currentJob.numericUnavailable || currentJob.intervalSeconds === null) {
      return { job: currentJob, outcome: { action: "skip", reason: "stored_numeric_unavailable" }, history: null, delivery: null, meaningful: false };
    }
    const currentIntervalSeconds = currentJob.intervalSeconds;

    if (outcome.action === "skip") {
      const { terminalReason, ...skipOutcome } = outcome;
      // POC parity: skip clears actionable. Loud-vs-quiet decides
      // whether to record + emit.
      const isQuiet = QUIET_SKIP_REASONS.has(outcome.reason);
      if (isQuiet) {
        const updatedJob = this.evaluationUnitOfWork.runAtomic(() => {
          if (terminalReason) this.jobsRepo.markTerminal(currentJob.jobId, terminalReason);
          this.jobsRepo.recordEvaluation(currentJob.jobId, evaluatedAt, false);
          this.jobsRepo.setActionable(currentJob.jobId, false, evaluatedAt);
          return this.jobsRepo.getByIdOrThrow(currentJob.jobId);
        });
        return {
          job: updatedJob,
          outcome: skipOutcome,
          history: null,
          delivery: null,
          meaningful: false,
        };
      }
      const { updatedJob, history } = this.evaluationUnitOfWork.runAtomic((recordEvent) => {
        if (terminalReason) this.jobsRepo.markTerminal(currentJob.jobId, terminalReason);
        this.jobsRepo.recordEvaluation(currentJob.jobId, evaluatedAt, false);
        this.jobsRepo.setActionable(currentJob.jobId, false, evaluatedAt);
        const recorded = this.historyLog.record({
          jobId: currentJob.jobId,
          evaluatedAt: timeTextOf(evaluatedAt),
          outcome: "skipped",
          skipReason: outcome.reason,
          evaluationNotes: outcome.notes ?? null,
        });
        recordEvent({
          type: "watchdog.evaluation_skipped",
          jobId: currentJob.jobId,
          policy: currentJob.policy,
          skipReason: outcome.reason,
        });
        return { updatedJob: this.jobsRepo.getByIdOrThrow(currentJob.jobId), history: recorded };
      });
      runAfterRecorded(outcome.afterRecorded, history, currentJob, this.log);
      return {
        job: updatedJob,
        outcome: skipOutcome,
        history,
        delivery: null,
        meaningful: true,
      };
    }

    if (outcome.action === "terminal") {
      const { updatedJob, history } = this.evaluationUnitOfWork.runAtomic((recordEvent) => {
        this.jobsRepo.markTerminal(currentJob.jobId, outcome.reason);
        const recorded = this.historyLog.record({
          jobId: currentJob.jobId,
          evaluatedAt: timeTextOf(evaluatedAt),
          outcome: "terminal",
          skipReason: outcome.reason,
          evaluationNotes: outcome.notes ?? null,
        });
        recordEvent({
          type: "watchdog.evaluation_terminal",
          jobId: currentJob.jobId,
          policy: currentJob.policy,
          terminalReason: outcome.reason,
        });
        return { updatedJob: this.jobsRepo.getByIdOrThrow(currentJob.jobId), history: recorded };
      });
      return {
        job: updatedJob,
        outcome,
        history,
        delivery: null,
        meaningful: true,
      };
    }

    // outcome.action === "send".
    // POC active-wake throttle (engine.mjs:49-64, :243-263):
    //   - If state.actionable was already true AND active_wake_interval
    //     is set AND wake-window has not elapsed → quiet skip. Preserves
    //     existing last_fire_at and last_actionable_at.
    //   - Otherwise: deliver, set actionable=true, stamp last_fire_at +
    //     last_actionable_at (preserve existing first-actionable timestamp).
    if (
      currentJob.actionable &&
      currentJob.activeWakeIntervalSeconds !== null &&
      currentJob.lastFireAt !== null
    ) {
      const lastFireMs = Date.parse(currentJob.lastFireAt);
      const nowMs = Date.parse(evaluatedAt);
      const intervalMs = currentJob.activeWakeIntervalSeconds * 1000;
      if (Number.isFinite(lastFireMs) && nowMs - lastFireMs < intervalMs) {
        // Quiet skip: scan happened, pool still actionable, but the
        // wake window is closed. Update last_evaluation_at, do NOT
        // touch last_fire_at, keep actionable=true and preserve
        // last_actionable_at.
        const updatedJob = this.evaluationUnitOfWork.runAtomic(() => {
          this.jobsRepo.recordEvaluation(currentJob.jobId, evaluatedAt, false);
          this.jobsRepo.setActionable(currentJob.jobId, true, evaluatedAt, "preserve");
          return this.jobsRepo.getByIdOrThrow(currentJob.jobId);
        });
        return {
          job: updatedJob,
          outcome: { action: "skip", reason: "active_wake_not_due" },
          history: null,
          delivery: null,
          meaningful: false,
        };
      }
    }

    // (i-c) FIRE-TIME target-generation gate. A generation-bound wake (currentJob.targetGeneration set) must
    // not fire at a target handed over to a DIFFERENT live generation since it was armed. Role-bound
    // jobs (null) skip the gate → fire unchanged. UNKNOWN live generation (null) fails OPEN → deliver
    // (the protective act is SKIPPING, so unknown never skips — note-2). Only a resolved MISMATCH
    // skips LOUD (loud reason → recorded + emitted), with a structured audit naming BOTH generations.
    if (currentJob.targetGeneration !== null && this.resolveTargetGeneration) {
      const liveGeneration = this.resolveTargetGeneration(outcome.target.session);
      if (liveGeneration !== null && liveGeneration !== currentJob.targetGeneration) {
        const reason = "target_generation_mismatch";
        const { updatedJob, history } = this.evaluationUnitOfWork.runAtomic((recordEvent) => {
          this.jobsRepo.recordEvaluation(currentJob.jobId, evaluatedAt, false);
          this.jobsRepo.setActionable(currentJob.jobId, false, evaluatedAt);
          const recorded = this.historyLog.record({
            jobId: currentJob.jobId,
            evaluatedAt: timeTextOf(evaluatedAt),
            outcome: "skipped",
            skipReason: reason,
            evaluationNotes: {
              armedForGeneration: currentJob.targetGeneration,
              liveGeneration,
              targetSession: outcome.target.session,
            },
          });
          recordEvent({
            type: "watchdog.evaluation_skipped",
            jobId: currentJob.jobId,
            policy: currentJob.policy,
            skipReason: reason,
          });
          return { updatedJob: this.jobsRepo.getByIdOrThrow(currentJob.jobId), history: recorded };
        });
        return {
          job: updatedJob,
          outcome: { action: "skip", reason },
          history,
          delivery: null,
          meaningful: true,
        };
      }
    }

    // OPR.0.5.8.1 S1c — current queue transitions retire park timers at every
    // exit. This narrow pre-transport guard handles only legacy persisted
    // residue, where the row is already terminal and no transition remains to
    // intercept. It runs after normal policy/throttle/generation decisions but
    // before any custody or message delivery side effect.
    const preDeliveryTerminalReason = this.resolvePreDeliveryTerminalReason?.({ jobId: currentJob.jobId });
    if (preDeliveryTerminalReason) {
      const { updatedJob, history } = this.evaluationUnitOfWork.runAtomic((recordEvent) => {
        this.jobsRepo.markTerminal(currentJob.jobId, preDeliveryTerminalReason);
        const recorded = this.historyLog.record({
          jobId: currentJob.jobId,
          evaluatedAt: timeTextOf(evaluatedAt),
          outcome: "terminal",
          skipReason: preDeliveryTerminalReason,
        });
        recordEvent({
          type: "watchdog.evaluation_terminal",
          jobId: currentJob.jobId,
          policy: currentJob.policy,
          terminalReason: preDeliveryTerminalReason,
        });
        return { updatedJob: this.jobsRepo.getByIdOrThrow(currentJob.jobId), history: recorded };
      });
      return {
        job: updatedJob,
        outcome: { action: "terminal", reason: preDeliveryTerminalReason },
        history,
        delivery: null,
        meaningful: true,
      };
    }

    const continuityAction = parseContinuityAction(
      parsed.context["continuity_action"],
      currentJob,
      occupantGeneration,
    );

    // Plain wakes retain the proven at-most-once ordering. Structured
    // continuity custody is retry-safe by deterministic qitem id, so its
    // receipt waits until the durable action has completed. So does a wake
    // the pump carries: a crash before its row commits must leave the
    // condition open, and a repeat is free.
    const carried = this.pumpCarries?.(outcome.target.session) === true;
    if (isContextUsageThreshold && occupantGeneration && !continuityAction && !carried) {
      this.jobsRepo.recordThresholdFire(currentJob.jobId, occupantGeneration, evaluatedAt);
    }
    const delivery = await this.deliver(
      {
        targetSession: outcome.target.session,
        message: outcome.message,
        ...(continuityAction ? { continuityAction } : {}),
      },
      { jobId: currentJob.jobId, policy: currentJob.policy, occurrenceId: createHash("sha256").update(JSON.stringify([
        currentJob.jobId, occupantGeneration, outcome.conditionReceipt ?? (currentJob.policy === "periodic-reminder" ? currentJob.lastFireAtText : outcome.message),
      ])).digest("hex") },
    );
    const { updatedJob, history } = this.evaluationUnitOfWork.runAtomic((recordEvent) => {
      if (
        isContextUsageThreshold &&
        occupantGeneration &&
        (continuityAction ? delivery.continuityActionCompleted === true : carried && delivery.status === "ok")
      ) {
        this.jobsRepo.recordThresholdFire(currentJob.jobId, occupantGeneration, evaluatedAt);
      }
      const recorded = this.historyLog.record({
        jobId: currentJob.jobId,
        evaluatedAt: timeTextOf(evaluatedAt),
        outcome: delivery.status === "retained" ? "skipped" : "sent",
        skipReason: delivery.status === "retained" ? "typing_guard_retained" : null,
        deliveryTargetSession: outcome.target.session,
        deliveryStatus: delivery.status,
        deliveryMessage: outcome.message,
        // OPR.0.5.6.24 — the delivery error/reason string survives into the
        // durable record so a policy can distinguish an interactive-prompt
        // refusal from a generic failure (status alone discards that identity).
        evaluationNotes: delivery.error !== undefined || delivery.reason !== undefined || delivery.status === "retained"
          ? { ...(outcome.notes ?? {}), ...(delivery.error !== undefined ? { deliveryReason: delivery.error } : {}),
            ...(delivery.reason !== undefined ? { transportReason: delivery.reason } : {}),
            ...(delivery.status === "retained" ? { outboxIds: delivery.outboxIds ?? [], retainedNotDelivered: true } : {}) }
          : outcome.notes ?? null,
      });
      if (!isContextUsageThreshold) {
        const retryEligible = currentJob.policy === "periodic-reminder" && !isQueueWait(currentJob.specYaml) && !this.isParkGeneratedTimer?.({ jobId: currentJob.jobId });
        this.jobsRepo.recordEvaluation(currentJob.jobId, evaluatedAt, delivery.status !== "failed" || !retryEligible);
        if (delivery.status === "failed" && retryEligible) {
          const previous = currentJob.deliveryRetryDueAt && currentJob.deliveryRetryAnchor === currentJob.lastFireAtText ? currentJob.deliveryRetryCount ?? 0 : 0;
          if (previous < 6) {
            const delay = deliveryRetryDelay(previous, currentJob.scanIntervalSeconds ?? currentIntervalSeconds);
            this.jobsRepo.recordDeliveryRetry(currentJob.jobId, currentJob.lastFireAtText, instantOf(new Date(Date.parse(evaluatedAt) + delay * 1000)), previous + 1);
          } else this.jobsRepo.clearDeliveryRetry(currentJob.jobId);
        } else this.jobsRepo.clearDeliveryRetry(currentJob.jobId);
      }
      // OPR.0.5.8.1 S2 — a policy's condition receipt is banked ONLY on positive
      // delivery (a wake the pump took is `ok` at commit). `status` is "ok" | "failed"; anything that is not a definite ok
      // leaves the receipt untouched so the next scan retries. EXCEPT `unconfirmed` (hc): the text may still land, and a retry types
      // it again, so it banks like an ok. A policy that does
      // not propose a receipt is untouched by this, so no other policy's
      // behaviour changes.
      if (outcome.conditionReceipt !== undefined && (delivery.status === "ok" || delivery.status === "unconfirmed")) {
        this.jobsRepo.recordConditionReceipt(currentJob.jobId, outcome.conditionReceipt);
      }
      this.jobsRepo.setActionable(currentJob.jobId, true, evaluatedAt, "preserve");
      recordEvent({
        type: "watchdog.evaluation_fired",
        jobId: currentJob.jobId,
        policy: currentJob.policy,
        targetSession: outcome.target.session,
        deliveryStatus: delivery.status,
      });
      return { updatedJob: this.jobsRepo.getByIdOrThrow(currentJob.jobId), history: recorded };
    });
    runAfterRecorded(outcome.afterRecorded, history, currentJob, this.log);
    this.onWakeAttempt?.({ jobId: currentJob.jobId, deliveryStatus: delivery.status });
    return {
      job: updatedJob,
      outcome,
      history,
      delivery,
      meaningful: true,
    };
  }
}

/** Run a policy's post-insert hook (see AfterHistoryRecorded). A throw must not undo or abort the evaluation: the row is written
 *  and, for a send, the receipt below must still be banked or the next hour would wake the steward again. */
function runAfterRecorded(hook: AfterHistoryRecorded | undefined, row: WatchdogHistoryEntry, job: WatchdogJob, log: (line: string) => void): void {
  if (!hook) return;
  try {
    hook({ evaluatedAt: row.evaluatedAt.text });
  } catch (error) {
    // Best-effort bookkeeping; the policy sees the state it did not write on its next evaluation. Named, so a hook that keeps
    // failing is visible: a log line only, nothing a wake or the budget counts. A throwing logger must not abort the evaluation.
    try {
      log(`[watchdog] afterRecorded hook failed (policy ${job.policy}, job ${job.jobId}): ${error instanceof Error ? error.message : String(error)}`);
    } catch { /* nothing left to report to */ }
  }
}

function parseContinuityAction(
  raw: unknown,
  job: WatchdogJob,
  occupantGeneration: string | null,
): DeliveryRequest["continuityAction"] | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (value["type"] !== "create-cutover-baton") return undefined;
  if (
    !occupantGeneration ||
    typeof value["destination"] !== "string" ||
    typeof value["body"] !== "string"
  ) {
    throw new Error(`continuity_action_invalid: ${job.jobId}`);
  }
  return {
    type: "create-cutover-baton",
    jobId: job.jobId,
    occupantGeneration,
    sourceSession: job.targetSession,
    destination: value["destination"],
    body: value["body"],
  };
}

/** Parse the operator-authored watchdog YAML before it reaches persistence. */
export function parseWatchdogSpec(specYaml: string): {
  target: { session: string } | null;
  message: string | null;
  context: Record<string, unknown>;
} {
  let parsed: unknown;
  try {
    parsed = parseYaml(specYaml);
  } catch (err) {
    throw new WatchdogJobsError(
      "spec_invalid",
      `watchdog spec has invalid YAML: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isRecord(parsed)) {
    throw new WatchdogJobsError("spec_invalid", "watchdog spec must be a YAML mapping");
  }

  const rawMessage = parsed["message"];
  if (rawMessage !== undefined && rawMessage !== null && typeof rawMessage !== "string") {
    throw new WatchdogJobsError("spec_invalid", "watchdog spec field 'message' must be a string");
  }

  const rawContext = parsed["context"];
  if (rawContext !== undefined && rawContext !== null && !isRecord(rawContext)) {
    throw new WatchdogJobsError("spec_invalid", "watchdog spec field 'context' must be a mapping");
  }
  const context = isRecord(rawContext) ? rawContext : {};
  if (
    context["message"] !== undefined &&
    context["message"] !== null &&
    typeof context["message"] !== "string"
  ) {
    throw new WatchdogJobsError("spec_invalid", "watchdog spec field 'context.message' must be a string");
  }

  const rawTarget = parsed["target"];
  let target: { session: string } | null = null;
  if (typeof rawTarget === "string") {
    target = { session: rawTarget };
  } else if (rawTarget !== undefined && rawTarget !== null) {
    if (!isRecord(rawTarget) || typeof rawTarget["session"] !== "string") {
      throw new WatchdogJobsError(
        "spec_invalid",
        "watchdog spec field 'target' must be a session string or mapping with string 'session'",
      );
    }
    target = { session: rawTarget["session"] };
  }

  return {
    target,
    message: typeof rawMessage === "string" ? rawMessage : null,
    context,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
