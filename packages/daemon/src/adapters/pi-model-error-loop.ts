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
// workspaces-43k2.4.8: the state machine that applies the rule is the domain's (domain/model-error-loop-state.ts); this file reads the events.
import { stripVTControlCharacters } from "node:util";
import type { RunnerRuntime, PiModelErrorLoop } from "./pi-runner-protocol.js";
import { classifyPiAssistantMessage } from "../domain/model-error-loop-rule.js";
import { ModelErrorLoopState } from "../domain/model-error-loop-state.js";
import type { Clock } from "../domain/time-values.js";

/** Pi marks a non-final agent_end with willRetry:true (its retry's own agent_start/agent_end follow). */
export function isFinalAgentEnd(event: PiModelEventRecord, runtime: string = "pi"): boolean {
  return runtime === "pi" && event.type === "agent_end" && event.willRetry !== true;
}

const MAX_ERROR_TEXT = 200;

function errorText(candidates: unknown[]): string {
  const text = candidates.map((c) => typeof c === "string"
    ? stripVTControlCharacters(c).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim()
    : "").find(Boolean);
  return (text ?? "unknown error").slice(0, MAX_ERROR_TEXT);
}

/** Reads a Pi or OMP runtime's events and feeds what they observe to the domain's state machine (domain/model-error-loop-state.ts), with the
 *  runner's clock; it decides nothing itself (workspaces-43k2.4.8). */
export class ModelErrorLoopTracker {
  private readonly runtime: RunnerRuntime;
  private readonly state: ModelErrorLoopState;

  constructor(runtime: RunnerRuntime, clock: Clock) {
    this.runtime = runtime;
    this.state = new ModelErrorLoopState(clock);
  }

  get current(): PiModelErrorLoop | null { return this.state.current; }

  /** Feed one runtime event. Returns true when the published flag changed (the runner then rewrites its sidecar). */
  observe(event: PiModelEventRecord): boolean {
    const type = event.type;
    const message = event.message as PiModelEventRecord | undefined;
    if (type === "agent_start" || type === "turn_start") {
      this.state.turnStarted();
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
      return this.state.assistantMessageEnded(outcome, candidateError);
    }
    if (isFinalAgentEnd(event, this.runtime)) return this.state.runEnded();
    if (type === "agent_settled") return this.state.runSettled();
    return false;
  }
}

// Unvalidated wire or storage fields remain unknown until their existing checks.
type PiModelEventRecord = Record<string, unknown> & Partial<Record<"content" | "error" | "errorMessage" | "message" | "role" | "stopReason" | "type" | "willRetry", unknown>>;
