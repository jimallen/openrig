// OF-286: the numbers of the rule, in a file with no imports so the pane-hosted runner, the daemon's health text and the notice can all read them.
// N failed model requests within W flag a Pi or OMP seat. Measured on every recorded Pi session of this machine (11-10): the 10 bad turns crossed
// 0-4.2 min after their first failure; 2 would flag a pair of transient errors, 4 crossed up to 21 min in, 5 never crossed in 2 of the 10.
export const MODEL_ERROR_LOOP_THRESHOLD = 3;
export const MODEL_ERROR_LOOP_WINDOW_MS: number = 15 * 60_000;
// T turns in a row that END on a model error (the runtime gave up, nothing answered in between) also flag the seat, however far apart they are.
// verify-sec@cel-identity, 11-13/14: after a WebSocket failure Pi's Codex provider stayed on HTTP and every turn ended on one 400, 14-15 min or
// hours apart, so the window rule never saw 3 in 15 min and the seat sat stuck for 19 hours. One such turn can be a one-off (a request the
// provider refused once); a second in a row, with no answered turn between, means each prompt the seat is given fails. 3 would wait one more
// prompt, which on that seat was up to hours.
export const MODEL_ERROR_FAILED_TURNS_THRESHOLD = 2;
// One turn that ENDS on the provider refusing the request itself (a non-retryable 4xx: 400 Bad Request, 413, 422, an invalid_request_error) also
// flags the seat, at once. verify-sec@eztrack, 2026-11-16: after pi-ai switched to its HTTP fallback every turn ended on `{"detail":"Bad Request"}`
// until a relaunch; Pi does not retry a 400, and the next prompt sends the same history again, so waiting for a second turn only loses a prompt.
// A status code matches only as a whole number (not inside a request id, a byte count or "400ms"). 401/403/404 (credentials, access, a missing
// model) are not a refusal of the history and do not match; 408 and 429 are retried by the runtime.
const PROVIDER_REJECTION_PATTERN = /(?<![a-z0-9.])(?:400|413|422)(?![a-z0-9])|bad.?request|unprocessable.?entity|invalid_request_error/i;
/** True when a model error's text is the provider refusing the request (a non-retryable 4xx), not a cut, a timeout or an overload. */
export function isProviderRejection(errorText: string): boolean {
  return PROVIDER_REJECTION_PATTERN.test(errorText);
}
/** The published flag's `reason` when the turn that raised or last kept it ended on such a refusal. */
export const PROVIDER_REJECTED_REASON = "provider-rejected";
/** That reason in words, with the command that clears it, for `rig ps`, `rig health` and the notice. `seat` is the seat's session (shell-quoted
 *  by the caller) or a placeholder such as `<seat>`. */
export function providerRejectedText(seat: string): string {
  return "the provider is rejecting this conversation's history (a non-retryable 4xx such as 400 Bad Request), so every turn fails the same way; "
    + `a fresh relaunch clears it: rig seat launch ${seat} --fresh --stop --reason "provider rejects the conversation history"`;
}
/** The rules in words, for the notice to the Chief of Staff. */
export const MODEL_ERROR_LOOP_RULE_TEXT: string = `flagged at ${String(MODEL_ERROR_LOOP_THRESHOLD)} within ${String(MODEL_ERROR_LOOP_WINDOW_MS / 60_000)} minutes, at ${String(MODEL_ERROR_FAILED_TURNS_THRESHOLD)} turns in a row that end on a model error, or at one turn that ends on the provider rejecting the request (a 4xx)`;

// ── Normalized Pi-ai assistant stopReason classification (domain decider) ────
// Pi-ai (1.4.0 / 1.5.0 types.d.ts) normalizes provider stop reasons to:
//   "pending" | "stop" | "length" | "toolUse" | "error" | "aborted" | "deferred"
// Provider policy refusals (Anthropic refusal/sensitive, OpenAI content_filter)
// arrive as stopReason "error" with descriptive errorMessage text. Max-token
// truncations arrive as stopReason "length".
export type PiAssistantTurnOutcome =
  | "answer"
  | "incomplete"
  | "refusal"
  | "error"
  | "aborted"
  | "non_terminal";

const PROVIDER_POLICY_REFUSAL_PATTERN = /\b(?:content_filter|content filter|refusal|refused by (?:safety|policy)|safety filter|sensitive content)\b/i;

/** True when a provider error message indicates a policy/safety refusal (distinct from a 4xx history corruption or transient cut). */
export function isProviderPolicyRefusal(errorText: string): boolean {
  return PROVIDER_POLICY_REFUSAL_PATTERN.test(errorText);
}

function hasExplicitEmptyContent(content: unknown): boolean {
  if (content === undefined) return false;
  if (typeof content === "string") return content.trim().length === 0;
  if (!Array.isArray(content)) return false;
  if (content.length === 0) return true;
  for (const part of content) {
    if (typeof part === "string" && part.trim().length > 0) return false;
    if (part === null || typeof part !== "object") continue;
    const rec = part as Record<string, unknown>;
    if (rec["type"] === "text" || rec["type"] === "thinking") {
      if (typeof rec["text"] === "string" && rec["text"].trim().length > 0) return false;
      if (typeof rec["thinking"] === "string" && rec["thinking"].trim().length > 0) return false;
      continue;
    }
    // Any toolCall / tool_use / image / structured content block counts as non-empty answer content.
    return false;
  }
  return true;
}

/**
 * Authoritative domain classification of a Pi/OMP assistant message outcome.
 * Both ModelErrorLoopTracker and RunnerCore delegate here so neither adapter
 * drifts on which stopReasons count as a clean answer vs incomplete vs refusal.
 */
export function classifyPiAssistantMessage(input: {
  stopReason: unknown;
  content?: unknown;
  errorText?: string;
}): PiAssistantTurnOutcome {
  const { stopReason, content, errorText = "" } = input;
  if (stopReason === "error") {
    return isProviderPolicyRefusal(errorText) ? "refusal" : "error";
  }
  if (stopReason === "aborted") return "aborted";
  if (stopReason === "length") return "incomplete";
  if (stopReason === "pending" || stopReason === "deferred") return "non_terminal";
  if (stopReason === "toolUse") return "answer";
  if (stopReason === "stop") {
    return hasExplicitEmptyContent(content) ? "incomplete" : "answer";
  }
  // Unrecognized or missing stopReason never clears an error loop or arms recovery.
  return "non_terminal";
}
