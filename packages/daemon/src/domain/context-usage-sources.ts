import type { SessionName } from "./session-name.js";
import type { TimeText } from "./time-values.js";

/** A status-line observation as supplied by the session's collector. */
export interface SidecarRaw {
  context_window?: {
    context_window_size?: number; used_percentage?: number; remaining_percentage?: number;
    total_input_tokens?: number; total_output_tokens?: number; current_usage?: unknown;
  };
  session_id?: string; session_name?: string; occupant_generation?: string; transcript_path?: string;
  cost?: { total_cost_usd?: number | null } | null; sampled_at?: TimeText;
}

export interface CodexTokenCountEvent {
  timestamp?: TimeText;
  payload?: { type?: string; rate_limits?: unknown; info?: {
    last_token_usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number };
    model_context_window?: number;
  } };
}

/** What a look for the rollout of a Codex thread told. `held`: another process holds a state file, which gave no answer in time. That is no evidence:
 *  the thread may be in it. A state file that cannot be read for another reason names no thread, now or later, and counts as `absent`. */
export type CodexThreadLook = { readonly kind: "found"; readonly rolloutPath: string } | { readonly kind: "absent" } | { readonly kind: "held" };

/** External observations used to derive seat context usage. */
export interface ContextUsageSources {
  getSidecarPath(sessionName: string): string;
  readSidecar(sessionName: string): { ok: true; data: SidecarRaw } | { ok: false; reason: "missing_sidecar" | "parse_error" };
  invalidateOccupantSidecar(sessionName: SessionName): void;
  /** The rollout of a thread, or null when none can be named now. A reader that acts on absence asks `lookForCodexThread`. */
  readCodexThread(threadId: string, codexHome?: string): { rolloutPath: string } | null;
  lookForCodexThread(threadId: string, codexHome?: string): CodexThreadLook;
  readLatestCodexTokenCount(rolloutPath: string): CodexTokenCountEvent | null;
}
