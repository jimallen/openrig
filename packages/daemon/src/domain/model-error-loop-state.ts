// workspaces-43k2.4.8: the model-error-loop state machine of a Pi or OMP seat (OF-286), as a domain object. The adapter
// (adapters/pi-model-error-loop.ts) reads the runtime's events, classifies each assistant message (classifyPiAssistantMessage) and feeds the
// observed facts here with a clock; it acts on the verdict (a changed flag) and decides nothing itself. No I/O here: the clock is a port.
//
// The rule (model-error-loop-rule.ts holds the numbers and their measurement), each transition pinned in test/model-error-loop-state.test.ts and
// test/of286-model-error-loop.test.ts:
//   flag    MODEL_ERROR_LOOP_THRESHOLD failed model requests within MODEL_ERROR_LOOP_WINDOW_MS, whatever succeeded in between; or
//           MODEL_ERROR_FAILED_TURNS_THRESHOLD turns in a row that ended on a model error, however far apart (a turn that ends on an answer
//           breaks the run; a turn with no assistant answer and no failure neither counts nor breaks it); or ONE turn that ended on the provider
//           refusing the request (a non-retryable 4xx), with reason PROVIDER_REJECTED_REASON;
//   keep    when the runtime gives up (a run ends on a model error), the flag stays, with `gaveUpAt`;
//   clear   only when a turn completes with no model error in it and an answer (a retry that got through is not a clean turn).
// Clock readings are taken as they come: a reading earlier than a remembered failure keeps that failure in the window; a reading no parser can
// read empties the window (it is never inside it) and is carried as the flag's time as it was read.
import {
  MODEL_ERROR_FAILED_TURNS_THRESHOLD, MODEL_ERROR_LOOP_THRESHOLD, MODEL_ERROR_LOOP_WINDOW_MS, PROVIDER_REJECTED_REASON, isProviderRejection,
  type PiAssistantTurnOutcome,
} from "./model-error-loop-rule.js";

/** A flagged seat. `count` is the failed requests inside the window at `lastAt`; `total` the failed requests since the flag was raised
 *  (`since` = the first failure of that window, or of the run of failed turns); `lastError` the latest error text; `gaveUpAt` when the runtime
 *  ended a run on a model error after the flag, dropped by the next failure; `reason` set while the latest give-up was a provider refusal. */
export interface ModelErrorLoopFlag {
  count: number; total: number; since: string; lastAt: string; lastError: string; gaveUpAt?: string;
  reason?: typeof PROVIDER_REJECTED_REASON;
}

/** Where the state machine reads the time: an ISO-8601 instant as text. */
export interface ModelErrorLoopClock {
  now(): string;
}

const MAX_REMEMBERED_FAILURES = 64;

export class ModelErrorLoopState {
  private readonly clock: ModelErrorLoopClock;
  private failures: number[] = [];
  private loop: ModelErrorLoopFlag | null = null;
  private turnOpen = false;
  private turnErrors = 0;
  /** Assistant messages of the turn that ended in an answer (not an error, not an abort). */
  private turnAnswers = 0;
  /** The latest assistant message of the run ended in an error (nothing answered since). */
  private lastWasError = false;
  /** Turns in a row that ended on a model error, the failed requests since the first of them, and the latest failure. */
  private failedTurns = 0;
  private runFailures = 0;
  private runSince: string | null = null;
  private lastFailure: { at: string; error: string } | null = null;

  constructor(clock: ModelErrorLoopClock) {
    this.clock = clock;
  }

  /** The flag as it stands, or null when the seat is not flagged. */
  get current(): ModelErrorLoopFlag | null { return this.loop; }

  /** A run or a turn started. A start inside a turn already open changes nothing. */
  turnStarted(): void {
    if (this.turnOpen) return;
    this.turnOpen = true;
    this.turnErrors = 0;
    this.turnAnswers = 0;
  }

  /** An assistant message ended with this outcome; `errorText` is its error (one line, bounded) when it failed. True when the flag changed. */
  assistantMessageEnded(outcome: PiAssistantTurnOutcome, errorText: string): boolean {
    if (outcome !== "error" && outcome !== "refusal") {
      this.lastWasError = false;
      this.turnStarted();
      if (outcome === "answer") this.turnAnswers++;
      return false;
    }
    return this.fail(errorText);
  }

  /** The run is over (the runtime's final agent_end): the turn ends, and a run that ended on a model error has given up. */
  runEnded(): boolean { return this.endTurn(true); }

  /** The runtime settled with no final agent_end (an abort during the retry backoff): an open turn ends without giving up. */
  runSettled(): boolean { return this.turnOpen ? this.endTurn(false) : false; }

  private fail(lastError: string): boolean {
    this.turnStarted();
    this.turnErrors++;
    this.lastWasError = true;
    const nowIso = this.clock.now();
    const nowMs = Date.parse(nowIso);
    this.runFailures++;
    this.runSince ??= nowIso;
    this.lastFailure = { at: nowIso, error: lastError };
    this.failures = [...this.failures.filter((t) => nowMs - t < MODEL_ERROR_LOOP_WINDOW_MS), nowMs].slice(-MAX_REMEMBERED_FAILURES);
    if (this.loop) {
      const rest = { ...this.loop };
      delete rest.gaveUpAt;
      this.loop = { ...rest, count: this.failures.length, total: this.loop.total + 1, lastAt: nowIso, lastError };
      return true;
    }
    if (this.failures.length < MODEL_ERROR_LOOP_THRESHOLD) return false;
    const firstFailureMs = this.failures[0];
    if (firstFailureMs === undefined) throw new Error("ModelErrorLoopState.fail: expected at least one remembered failure");
    this.loop = { count: this.failures.length, total: this.failures.length, since: new Date(firstFailureMs).toISOString(), lastAt: nowIso, lastError };
    return true;
  }

  private endTurn(final: boolean): boolean {
    const clean = this.turnErrors === 0 && this.turnAnswers > 0;
    const gaveUp = final && this.lastWasError;
    const hadErrors = this.turnErrors > 0;
    this.turnOpen = false;
    if (gaveUp && hadErrors) this.failedTurns++;
    else if (!this.lastWasError && this.turnAnswers > 0) this.resetRun(); // the turn ended on an answer
    // The turn ended on the provider refusing the request (a non-retryable 4xx): the next prompt sends the same history and fails the same way.
    const rejected = gaveUp && hadErrors && this.lastFailure !== null && isProviderRejection(this.lastFailure.error);
    if (!this.loop) return this.raiseForFailedTurns(rejected);
    if (clean) {
      this.loop = null;
      this.failures = []; // the run of failed turns was reset above: a clean turn ended on an answer
      return true;
    }
    if (gaveUp) {
      // The reason follows the turn that gave up last: a refusal sets it, a give-up on any other error drops it.
      const rest = { ...this.loop };
      delete rest.reason;
      const next: ModelErrorLoopFlag = { ...rest, gaveUpAt: this.loop.gaveUpAt ?? this.clock.now(), ...(rejected ? { reason: PROVIDER_REJECTED_REASON } : {}) };
      if (next.gaveUpAt === this.loop.gaveUpAt && next.reason === this.loop.reason) return false;
      this.loop = next;
      return true;
    }
    return false;
  }

  private resetRun(): void {
    this.failedTurns = 0;
    this.runFailures = 0;
    this.runSince = null;
  }

  /** T turns in a row ended on a model error, or one ended on a provider refusal (`rejected`): the flag goes up already given up (the seat is
   *  idle with its task undone). */
  private raiseForFailedTurns(rejected: boolean): boolean {
    if ((!rejected && this.failedTurns < MODEL_ERROR_FAILED_TURNS_THRESHOLD) || !this.lastFailure || !this.runSince) return false;
    const nowIso = this.clock.now();
    const nowMs = Date.parse(nowIso);
    this.failures = this.failures.filter((t) => nowMs - t < MODEL_ERROR_LOOP_WINDOW_MS);
    this.loop = { count: Math.max(1, this.failures.length), total: this.runFailures, since: this.runSince, lastAt: this.lastFailure.at,
      lastError: this.lastFailure.error, gaveUpAt: nowIso, ...(rejected ? { reason: PROVIDER_REJECTED_REASON } : {}) };
    return true;
  }
}
