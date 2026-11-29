import type { Instant } from "./time-values.js";

export type WatchdogJobsRepository = import("./watchdog-jobs.js").WatchdogJobs;

/**
 * Watchdog jobs repository (PL-004 Phase C; extended in Phase D).
 *
 * Owns all reads/writes against watchdog jobs. Pure persistence; no
 * event-bus, no scheduler, no policy dispatch. Composed by the
 * scheduler and policy engine.
 *
 * Accepted policy values include the orch-ratified Phase C set plus
 * daemon-native workflow, idle-gate, and context-usage conditions:
 *   - periodic-reminder (Phase C)
 *   - artifact-pool-ready (Phase C)
 *   - edge-artifact-required (Phase C)
 *   - workflow-keepalive (Phase D)
 *   - idle-gate-qitem
 *   - context-usage-threshold
 *
 * PHASE_C_POLICIES retained as a deprecated alias for callers that
 * still reference it; new code uses PHASE_D_POLICIES.
 */

export const PHASE_D_POLICIES = [
  "periodic-reminder",
  "artifact-pool-ready",
  "edge-artifact-required",
  "workflow-keepalive",
  // OPR.0.4.3.16 — idle-seat gate watchdog. DB-backed (queue_items) + the
  // shared arbitrated SeatActivityService oracle, injected at startup
  // via WatchdogPolicyEngine additionalPolicies (like workflow-keepalive).
  "idle-gate-qitem",
  "context-usage-threshold",
  // OPR.0.5.6.24 F-14 — one rig-level parked-owner consumer: joins claimed
  // open obligations with the ARBITRATED idle verdict into one wake per park
  // episode. Injected via additionalPolicies like idle-gate-qitem.
  "parked-owner-consumer",
  // OPR.0.5.6.1 AM-F1 — the delivery rules engine's two timing legs, on THIS
  // substrate by ruling (no third timer engine): the one-shot away-escalation
  // deferral and the repeating C/D digest window flush. Injected via
  // additionalPolicies like parked-owner-consumer.
  "delivery-deferral",
  "delivery-digest-flush",
  // RSI B1 (rev2 §3.4) — the hourly health-finding wake of the improvement steward. Wakes only
  // when a telemetry-finding fingerprint (re)activated since the last delivered wake. Injected
  // via additionalPolicies like delivery-digest-flush; boot-registered only when
  // rsi.steward_session is set.
  "health-finding-wake",
] as const;

/** @deprecated since Phase D — use PHASE_D_POLICIES. */
export const PHASE_C_POLICIES = PHASE_D_POLICIES;

export type WatchdogPolicyName = (typeof PHASE_D_POLICIES)[number];

export type WatchdogJobState = "active" | "stopped" | "terminal";

export interface WatchdogJob {
  jobId: string;
  policy: WatchdogPolicyName;
  specYaml: string;
  targetSession: string;
  intervalSeconds: number;
  activeWakeIntervalSeconds: number | null;
  scanIntervalSeconds: number | null;
  lastEvaluationAt: Instant | null;
  lastEvaluationAtText: string | null;
  lastEvaluationUnreadable: boolean;
  lastEvaluationMatchesLastFire: boolean;
  lastFireAt: Instant | null;
  lastFireAtText: string | null;
  actionable: boolean;
  lastActionableAt: Instant | null;
  lastActionableAtText: string | null;
  state: WatchdogJobState;
  registeredBySession: string;
  registeredAt: Instant | null;
  registeredAtText: string;
  terminalReason: string | null;
  /** (e/Class-B) atom-B generation of the occupant that armed this job; null = UNKNOWN/pre-063. */
  registeredByGeneration: string | null;
  /** (i-c) opt-in target occupant-generation this wake is bound to; null = ROLE-bound (fire at whoever
   *  occupies the seat name). Only a non-null value opts the job into the fire-time gen-gate. */
  targetGeneration: string | null;
  /** Transcript-byte condition state. Null on every other policy. */
  watchedFilePath: string | null;
  /** Occupant generation that qualified watchedFilePath. */
  watchedFileGeneration: string | null;
  /** Visible lifecycle of the generated transcript binding. */
  bindingState: "pending-binding" | "bound" | null;
  thresholdBytes: number | null;
  requiresJobId: string | null;
  /** The latest occupant generation for which this threshold fired. */
  lastFiredGeneration: string | null;
}

export interface RegisterWatchdogJobInput {
  policy: string;
  specYaml: string;
  targetSession: string;
  intervalSeconds: number;
  activeWakeIntervalSeconds?: number | null;
  scanIntervalSeconds?: number | null;
  registeredBySession: string;
  /** (i-c) opt-in: the occupant-generation this wake is bound to. Omit/null = ROLE-bound (the common
   *  case — fires at whoever occupies the seat, unchanged). Non-null opts into the fire-time gen-gate. */
  targetGenerationUuid?: string | null;
  watchedFilePath?: string | null;
  thresholdBytes?: number | null;
  requiresJobId?: string | null;
}

export type EnsureAutoRegistrationInput = RegisterWatchdogJobInput;

export class WatchdogJobsError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "WatchdogJobsError";
  }
}
