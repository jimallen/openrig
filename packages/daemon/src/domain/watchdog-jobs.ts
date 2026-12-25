import type { Instant, StoredTime } from "./time-values.js";
import type { PersistedEvent } from "./rig-event-types.js";
import type { EnsureAutoRegistrationInput, RegisterWatchdogJobInput, WatchdogJob } from "./watchdog-jobs-repository.js";

export interface StopWatchdogJobResult {
  readonly job: WatchdogJob;
  readonly changed: boolean;
  readonly event?: PersistedEvent | undefined;
}

/** Questions and transitions owned by the watchdog job aggregate. */
export interface WatchdogJobs {
  register(input: RegisterWatchdogJobInput): WatchdogJob;
  ensureAutoRegistration(input: EnsureAutoRegistrationInput, historicalTargetSessions?: string[]): WatchdogJob;
  findAutoRegistration(policy: string, targetSession: string, targetGenerationUuid: string | null, historicalTargetSessions?: string[]): WatchdogJob | null;
  listExactTuple(policy: string, targetSession: string, targetGenerationUuid: string | null): WatchdogJob[];
  getById(jobId: string): WatchdogJob | null;
  getByIdOrThrow(jobId: string): WatchdogJob;
  listAll(): WatchdogJob[];
  listActive(): WatchdogJob[];
  recordEvaluation(jobId: string, evaluatedAt: Instant, fired: boolean): void;
  recordDeliveryRetry(jobId: string, anchor: string | null, dueAt: Instant, count: number): void;
  clearDeliveryRetry(jobId: string): void;
  /** An undefined evaluation time retains the stored value, including unreadable text. */
  updateSchedule(jobId: string, specYaml: string, intervalSeconds: number, lastEvaluationAt: Instant | null | undefined): void;
  /** "preserve" retains an existing first-actionable time or stamps a new one when absent. */
  setActionable(jobId: string, newActionable: boolean, evaluatedAt: Instant, preserveLastActionableAt?: Instant | null | "preserve"): void;
  recordWatchedFileBinding(jobId: string, watchedFilePath: string, occupantGeneration: string): void;
  recordThresholdFire(jobId: string, occupantGeneration: string, firedAt: Instant): void;
  recordConditionReceipt(jobId: string, receipt: string): void;
  clearConditionReceipt(jobId: string): void;
  markTerminal(jobId: string, reason: string): void;
  stop(jobId: string, reason?: string): StopWatchdogJobResult;
  dropArmedByRegisteringGeneration(generationUuid: string, keepJobIds?: readonly string[]): number;
  scheduleOf(jobId: string): { policy: string; intervalSeconds: number | null; lastEvaluationAt: StoredTime | null; numericUnavailable?: "stored_numeric_unavailable" } | null;
  registeredAtOf(jobId: string): StoredTime | null;
  conditionReceiptOf(jobId: string): string | null;
  hasConditionReceipts(): boolean;
  /** Active periodic reminders among the next `limit` jobs after a place in store order; `next` is null when there are no more jobs. */
  activePeriodicReminders(page: { readonly after: number | null; readonly limit: number }): { readonly rows: readonly { jobId: string; specYaml: string }[]; readonly next: number | null };
}
