import type { Policy, PolicyEvaluation, PolicyJob } from "./types.js";
import type { WatchedFileMeter } from "./policy-ports.js";

export interface ContextUsageConditionSource {
  measure(job: PolicyJob): number;
}

/** The condition source that measures the watched file's bytes through the context's meter port. */
export function transcriptByteSource(meter: WatchedFileMeter): ContextUsageConditionSource {
  return { measure: (job) => meter.sizeOf(job.watchedFilePath ?? "") };
}

export function makeContextUsageThresholdPolicy(source: ContextUsageConditionSource): Policy {
  const evaluateSync = (job: PolicyJob): PolicyEvaluation => {
      if (typeof job.thresholdBytes === "object" && job.thresholdBytes !== null) {
        return { action: "terminal", reason: "stored_threshold_unavailable" };
      }
      if (!job.thresholdBytes) {
        return { action: "terminal", reason: "threshold_invalid" };
      }
      if (!job.occupantGeneration) {
        return {
          action: "terminal",
          reason: "occupant_generation_unresolved",
          notes: { targetSession: job.target.session },
        };
      }
      if (job.lastFiredGeneration === job.occupantGeneration) {
        // Keep one post-fire receipt observation in history, then make the
        // stable once-per-generation no-op quiet so a long-lived job does not
        // append a row on every scheduler interval.
        return {
          action: "skip",
          reason: job.lastEvaluationMatchesLastFire
            ? "threshold_already_fired"
            : "threshold_receipt_stable",
          notes: {
            occupantGeneration: job.occupantGeneration,
            watchedFilePath: job.watchedFilePath,
          },
        };
      }
      if (job.currentGenerationTranscriptPending) {
        return {
          action: "skip",
          reason: "current_generation_transcript_pending",
          notes: {
            targetSession: job.target.session,
            occupantGeneration: job.occupantGeneration,
          },
        };
      }

      let observedBytes: number;
      try {
        observedBytes = source.measure(job);
      } catch (error) {
        return {
          action: "terminal",
          reason: "watched_file_unresolved",
          notes: {
            watchedFilePath: job.watchedFilePath,
            error: error instanceof Error ? error.message : String(error),
          },
        };
      }
      if (observedBytes < job.thresholdBytes) {
        return {
          action: "skip",
          reason: "context_usage_below_threshold",
          notes: {
            observedBytes,
            thresholdBytes: job.thresholdBytes,
            watchedFilePath: job.watchedFilePath,
          },
        };
      }
      if (job.requiresJobId && !job.requiredReceiptSatisfied) {
        return {
          action: "skip",
          reason: job.requiredReceiptDeferred
            ? "required_watchdog_receipt_not_yet_eligible"
            : "required_watchdog_receipt_missing",
          notes: {
            requiresJobId: job.requiresJobId,
            occupantGeneration: job.occupantGeneration,
          },
        };
      }

      const reason =
        `${String(observedBytes)} transcript bytes crossed the ${String(job.thresholdBytes)}-byte threshold ` +
        `for occupant ${job.occupantGeneration}.`;
      return {
        action: "send",
        target: job.target,
        message: job.message ?? `Context usage threshold crossed for ${job.target.session}. ${reason}`,
        notes: {
          reason,
          observedBytes,
          thresholdBytes: job.thresholdBytes,
          watchedFilePath: job.watchedFilePath,
          occupantGeneration: job.occupantGeneration,
        },
      };
  };

  return {
    name: "context-usage-threshold",
    evaluate(job: PolicyJob): Promise<PolicyEvaluation> {
      try {
        return Promise.resolve(evaluateSync(job));
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error(String(err)));
      }
    },
  };
}
