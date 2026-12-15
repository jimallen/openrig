// -- Context usage types --

type ContextAvailability = "known" | "unknown";

export type ContextUnknownReason =
  | "unsupported_runtime"
  | "not_managed"
  | "missing_sidecar"
  | "parse_error"
  | "stale"
  | "session_mismatch"
  | "stale_generation"
  | "no_data"
  | "stored_numeric_unavailable";

export interface ContextUsage {
  availability: ContextAvailability;
  reason: ContextUnknownReason | null;
  source: "claude_statusline_json" | "codex_token_count_jsonl" | null;
  usedPercentage: number | null;
  remainingPercentage: number | null;
  contextWindowSize: number | null;
  totalInputTokens: number | null;
  totalOutputTokens: number | null;
  currentUsage: string | null;
  transcriptPath: string | null;
  sessionId: string | null;
  sessionName: string | null;
  sampledAt: string | null;
  fresh: boolean;
  /** Claude only: the statusline's cumulative client-side cost estimate for `sessionId` (USD); null when not reported. */
  clientCostEstimateUsd?: number | null;
}
