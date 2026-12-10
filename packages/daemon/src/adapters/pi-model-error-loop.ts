// OF-286: when is a Pi or OMP seat looping on model errors? The rule, in the words of the incident (verify-qa/verify-sec@eztrack, 2026-11-10):
// the provider cut a request about every 2 minutes for up to an hour, Pi retried each time, and in between some steps succeeded, so the seat read
// busy and no run of "failures in a row" was ever long (Pi's retry budget is 3 and its counter resets on any answer, a tool call included).
//
//   flag    N failed model requests within the window (a failure is an assistant message that ended with stopReason "error"),
//           whether or not something succeeded in between; or T turns in a row that ended on a model error, however far apart
//           (the run is broken by a turn that ends on an answer; a turn with no assistant message neither counts nor breaks it); or ONE turn
//           that ended on the provider refusing the request (a non-retryable 4xx such as 400 Bad Request), with reason "provider-rejected";
//   keep    when the runtime gives up (a turn ends on a model error), the flag stays, with `gaveUpAt`;
//   clear   only when a turn completes with no model error in it (a retry that got through is not a clean turn).
//
// Event order differs by runtime and the rule does not depend on it. Pi: message_end(error) -> agent_end{willRetry:true} -> auto_retry_start ->
// agent_start; the last agent_end has no willRetry and is followed by agent_settled. OMP 18.18.6: message_end(error) (sometimes only turn_end) ->
// auto_retry_start -> agent_end{isTerminal:false} -> continuation; its last agent_end is isTerminal:true. Counting the failed message makes the
// rule independent of auto_retry_start, and `isFinalAgentEnd` is the one definition of "the run is over" for both runtimes.
import { stripVTControlCharacters } from "node:util";
import type { RunnerRuntime, PiModelErrorLoop } from "./pi-runner-protocol.js";
import { PI_MODEL_ERROR_LOOP_THRESHOLD, PI_MODEL_ERROR_LOOP_WINDOW_MS } from "./pi-runner-protocol.js";
import { MODEL_ERROR_FAILED_TURNS_THRESHOLD, PROVIDER_REJECTED_REASON, classifyPiAssistantMessage, isProviderRejection } from "../domain/model-error-loop-rule.js";

/** Pi marks a non-final agent_end with willRetry:true (its retry's own agent_start/agent_end follow). */
export function isFinalAgentEnd(event: PiModelEventRecord, runtime: RunnerRuntime = "pi"): boolean {
  return runtime === "pi" && event.type === "agent_end" && event.willRetry !== true;
}

const MAX_ERROR_TEXT = 200;
const MAX_REMEMBERED_FAILURES = 64;

function errorText(candidates: unknown[]): string {
  const text = candidates.map((c) => typeof c === "string"
    ? stripVTControlCharacters(c).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim()
    : "").find(Boolean);
  return (text ?? "unknown error").slice(0, MAX_ERROR_TEXT);
}

export class ModelErrorLoopTracker {
  private readonly runtime: RunnerRuntime;
  private readonly now: () => string;
  private failures: number[] = [];
  private loop: PiModelErrorLoop | null = null;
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

  constructor(runtime: RunnerRuntime, now: () => string) {
    this.runtime = runtime;
    this.now = now;
  }

  get current(): PiModelErrorLoop | null { return this.loop; }

  /** Feed one runtime event. Returns true when the published flag changed (the runner then rewrites its sidecar). */
  observe(event: PiModelEventRecord): boolean {
    const type = event.type;
    const message = event.message as PiModelEventRecord | undefined;
    if (type === "agent_start" || type === "turn_start") {
      this.openTurn();
      return false;
    }
    if (type === "message_start" && message?.role === "assistant") { return false; }
    if (message?.role === "assistant" && type === "message_end") {
      const candidateError = message.stopReason === "error" ? errorText([message.errorMessage, message.error, event.error]) : "";
      const outcome = classifyPiAssistantMessage({
        stopReason: message.stopReason,
        content: message.content,
        errorText: candidateError,
      });
      if (outcome !== "error" && outcome !== "refusal") {
        this.lastWasError = false;
        this.openTurn();
        if (outcome === "answer") this.turnAnswers++;
        return false;
      }
      return this.fail(candidateError);
    }
    if (isFinalAgentEnd(event, this.runtime)) return this.endTurn(true);
    if (type === "agent_settled" && this.turnOpen) return this.endTurn(false);
    return false;
  }

  private openTurn(): void {
    if (this.turnOpen) return;
    this.turnOpen = true;
    this.turnErrors = 0;
    this.turnAnswers = 0;
  }

  private fail(lastError: string): boolean {
    this.openTurn();
    this.turnErrors++;
    this.lastWasError = true;
    const nowIso = this.now();
    const nowMs = Date.parse(nowIso);
    this.runFailures++;
    this.runSince ??= nowIso;
    this.lastFailure = { at: nowIso, error: lastError };
    this.failures =[...this.failures.filter((t) => nowMs - t < PI_MODEL_ERROR_LOOP_WINDOW_MS), nowMs].slice(-MAX_REMEMBERED_FAILURES);
    if (this.loop) {
      const rest = { ...this.loop };
      delete rest.gaveUpAt;
      this.loop = { ...rest, count: this.failures.length, total: this.loop.total + 1, lastAt: nowIso, lastError };
      return true;
    }
    if (this.failures.length < PI_MODEL_ERROR_LOOP_THRESHOLD) return false;
    this.loop = { count: this.failures.length, total: this.failures.length, since: new Date(this.failures[0]!).toISOString(), lastAt: nowIso, lastError };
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
      const next: PiModelErrorLoop = { ...rest, gaveUpAt: this.loop.gaveUpAt ?? this.now(), ...(rejected ? { reason: PROVIDER_REJECTED_REASON } : {}) };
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
    const nowIso = this.now();
    const nowMs = Date.parse(nowIso);
    this.failures = this.failures.filter((t) => nowMs - t < PI_MODEL_ERROR_LOOP_WINDOW_MS);
    this.loop = { count: Math.max(1, this.failures.length), total: this.runFailures, since: this.runSince, lastAt: this.lastFailure.at,
      lastError: this.lastFailure.error, gaveUpAt: nowIso, ...(rejected ? { reason: PROVIDER_REJECTED_REASON } : {}) };
    return true;
  }
}

// Unvalidated wire or storage fields remain unknown until their existing checks.
type PiModelEventRecord = Record<string, unknown> & Partial<Record<"content" | "error" | "errorMessage" | "message" | "role" | "stopReason" | "type" | "willRetry", unknown>>;
