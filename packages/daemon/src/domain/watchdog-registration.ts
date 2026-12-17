import { PHASE_D_POLICIES, WatchdogJobsError, type RegisterWatchdogJobInput, type WatchdogPolicyName, type WatchdogJob } from "./watchdog-jobs-repository.js";

/** The context-usage policy requires a persisted byte threshold. */
export function watchdogRequiresThreshold(policy: string): boolean {
  return policy === "context-usage-threshold";
}

/** Resolve registration defaults using the caller's transcript and file capabilities. */
export function prepareWatchdogRegistration(input: {
  policy: string;
  targetSession: string;
  watchedFilePath?: string | undefined;
  thresholdBytes?: number | undefined;
  requiresJobId?: string | undefined;
  context: Record<string, unknown>;
}, sources: {
  transcriptOfCurrent: (session: string) => string | null;
  isRegularFile: (path: string) => boolean;
}): { watchedFilePath: string | null; thresholdBytes: number | null; requiresJobId: string | null } {
  if (!watchdogRequiresThreshold(input.policy)) {
    return { watchedFilePath: null, thresholdBytes: null, requiresJobId: null };
  }
  const specWatchedFile = typeof input.context["watched_file"] === "string" ? input.context["watched_file"] : null;
  const specThresholdBytes = typeof input.context["threshold_bytes"] === "number" ? input.context["threshold_bytes"] : null;
  const specRequiresJobId = typeof input.context["requires"] === "string" ? input.context["requires"] : null;
  let watchedFilePath = input.watchedFilePath ?? specWatchedFile;
  if (watchedFilePath === null || watchedFilePath.length === 0) watchedFilePath = sources.transcriptOfCurrent(input.targetSession);
  try {
    if (!watchedFilePath || !sources.isRegularFile(watchedFilePath)) throw new Error("not a file");
  } catch {
    throw new WatchdogJobsError("watched_file_unresolved",
      `no readable transcript file could be resolved for ${input.targetSession}`,
      { targetSession: input.targetSession, watchedFilePath });
  }
  return {
    watchedFilePath,
    thresholdBytes: input.thresholdBytes ?? specThresholdBytes,
    requiresJobId: input.requiresJobId ?? specRequiresJobId,
  };
}

/** Domain registration rules; persistence capabilities are supplied as facts. */
export function assertKnownWatchdogPolicy(input: RegisterWatchdogJobInput): void {
  if (!PHASE_D_POLICIES.includes(input.policy as WatchdogPolicyName)) {
    throw new WatchdogJobsError("policy_unknown", `unknown watchdog policy '${input.policy}'; Phase D v1 supports: ${PHASE_D_POLICIES.join(", ")}`,
      { policy: input.policy, supported: [...PHASE_D_POLICIES] });
  }
}

export function assertWatchdogInterval(intervalSeconds: number): void {
  if (!Number.isSafeInteger(intervalSeconds) || intervalSeconds <= 0) {
    throw new WatchdogJobsError("interval_invalid", `interval_seconds must be a positive integer (got ${String(intervalSeconds)})`,
      { field: "interval_seconds", intervalSeconds });
  }
}

export function assertWatchdogTarget(input: RegisterWatchdogJobInput): void {
  if (!input.targetSession || !input.targetSession.includes("@")) {
    throw new WatchdogJobsError("target_session_invalid", `target_session must be canonical '<member>@<rig>' (got '${input.targetSession}')`,
      { targetSession: input.targetSession });
  }
}

export function assertWatchdogContextRegistration(input: RegisterWatchdogJobInput): void {
  const contextUsage = watchdogRequiresThreshold(input.policy);
  if (contextUsage && (!Number.isInteger(input.thresholdBytes) || (input.thresholdBytes ?? 0) <= 0)) {
    throw new WatchdogJobsError("threshold_invalid", `threshold_bytes must be a positive integer (got ${String(input.thresholdBytes)})`);
  }
  const generatedContinuityJob = input.registeredBySession === "daemon@kernel"
    && input.specYaml.includes("generated_by: continuity-policy-materializer")
    && /continuity_mode: (managed-compaction|apprentice-handover)/.test(input.specYaml);
  if (contextUsage && !input.watchedFilePath && !generatedContinuityJob) {
    throw new WatchdogJobsError("watched_file_unresolved", `no transcript file could be resolved for ${input.targetSession}`,
      { targetSession: input.targetSession });
  }
}

export function assertWatchdogRequirement(jobId: string, exists: boolean): void {
  if (!exists) throw new WatchdogJobsError("requires_job_not_found", `required watchdog job ${jobId} does not exist`, { requiresJobId: jobId });
}

/** Choose the one active or operator-stopped registration; refuse ambiguity or damaged state. */
export function selectAutoRegistration(rows: WatchdogJob[], policy: string, targetSession: string, targetGenerationUuid: string | null): WatchdogJob | null {
    const invalid = rows.filter((row) => {
      const state: string = row.state;
      return state !== "active" && state !== "stopped" && state !== "terminal";
    });
    if (invalid.length > 0) {
      throw new WatchdogJobsError(
        "auto_registration_state_invalid",
        `auto_registration_state_invalid: auto-registration has invalid persisted state for ${policy}/${targetSession}`,
        {
          policy,
          targetSession,
          targetGenerationUuid,
          rows: invalid.map((row) => ({ jobId: row.jobId, state: row.state })),
        },
      );
    }
    const nonterminal = rows.filter((row) => row.state === "active" || row.state === "stopped");
    if (nonterminal.length > 1) {
      throw new WatchdogJobsError(
        "auto_registration_ambiguous",
        `auto-registration is ambiguous for ${policy}/${targetSession}: ${String(nonterminal.length)} nonterminal rows`,
        {
          policy,
          targetSession,
          targetGenerationUuid,
          rows: nonterminal.map((row) => ({ jobId: row.jobId, state: row.state })),
        },
      );
    }
    return nonterminal[0] ?? null;
}

/** Preserve the stopped opt-out and reject stopping a terminal job. */
export function watchdogStopDecision(job: WatchdogJob): "already-stopped" | "stop" {
  if (job.state === "terminal") {
    throw new WatchdogJobsError("job_terminal", `cannot stop watchdog job ${job.jobId}: state is terminal`,
      { jobId: job.jobId, state: job.state });
  }
  return job.state === "stopped" ? "already-stopped" : "stop";
}

export interface WatchdogStopEvent {
  readonly type: "watchdog.job_stopped";
  readonly jobId: string;
  readonly reason: string;
}

export interface WatchdogStopTransition {
  readonly decision: "already-stopped" | "stop";
  readonly event: WatchdogStopEvent | null;
}

/** Decide whether a stop changes state and, only when it does, the domain event to commit with the write. */
export function planWatchdogStop(job: WatchdogJob, reason: string): WatchdogStopTransition {
  const decision = watchdogStopDecision(job);
  if (decision === "already-stopped") return { decision, event: null };
  return { decision, event: { type: "watchdog.job_stopped", jobId: job.jobId, reason } };
}

/** A stale terminal decision cannot override an operator's stop or a completed job. */
export function watchdogTerminalDecision(job: WatchdogJob): "terminalize" | "unchanged" {
  return job.state === "active" ? "terminalize" : "unchanged";
}

export function watchdogBindingState(policy: string, path: string | null | undefined, generation: string | null | undefined): "bound" | "pending-binding" | null {
  return policy === "context-usage-threshold" ? (path && generation ? "bound" : "pending-binding") : null;
}
