import { PHASE_D_POLICIES, WatchdogJobsError, type RegisterWatchdogJobInput, type WatchdogPolicyName, type WatchdogJob } from "./watchdog-jobs-repository.js";

/** Domain registration rules; persistence capabilities are supplied as facts. */
export function assertKnownWatchdogPolicy(input: RegisterWatchdogJobInput): void {
  if (!PHASE_D_POLICIES.includes(input.policy as WatchdogPolicyName)) {
    throw new WatchdogJobsError("policy_unknown", `unknown watchdog policy '${input.policy}'; Phase D v1 supports: ${PHASE_D_POLICIES.join(", ")}`,
      { policy: input.policy, supported: [...PHASE_D_POLICIES] });
  }
}

export function assertWatchdogInterval(intervalSeconds: number): void {
  if (!Number.isInteger(intervalSeconds) || intervalSeconds <= 0) {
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
  const contextUsage = input.policy === "context-usage-threshold";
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
    const invalid = rows.filter((row) =>
      row.state !== "active" && row.state !== "stopped" && row.state !== "terminal"
    );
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
        `auto-registration is ambiguous for ${policy}/${targetSession}: ${nonterminal.length} nonterminal rows`,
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

/** A stale terminal decision cannot override an operator's stop or a completed job. */
export function watchdogTerminalDecision(job: WatchdogJob): "terminalize" | "unchanged" {
  return job.state === "active" ? "terminalize" : "unchanged";
}

export function watchdogBindingState(policy: string, path: string | null | undefined, generation: string | null | undefined): "bound" | "pending-binding" | null {
  return policy === "context-usage-threshold" ? (path && generation ? "bound" : "pending-binding") : null;
}
