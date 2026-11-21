// workspaces-m4z: the operator's words for what the daemon serves as tokens. A screen says "needs you", "terminal session",
// "1 seat"; never attention_required, tmux_session or "1 seats". One module, so one state has one word on every screen.

/** "seat" or "seats" for n; the plural defaults to singular + "s". */
export function noun(n: number, singular: string, plural = `${singular}s`): string {
  return n === 1 ? singular : plural;
}

/** "1 seat", "2 seats", "0 seats". */
export function count(n: number, singular: string, plural?: string): string {
  return `${n} ${noun(n, singular, plural)}`;
}

/** A daemon token in plain words: underscores become spaces (permission_prompt → permission prompt). A token the daemon
 * adds later reads the same way, so no phrase table can go stale. */
export function plainWords(token: string): string {
  return token.replaceAll("_", " ");
}

/** A rig's lifecycle state (RigLifecycleState: running, recoverable, stopped, degraded, attention_required). A rig that
 * needs a person reads "needs you", the word the rig table uses for a seat in the same state. */
export function rigStateWord(state: string): string {
  return state === "attention_required" ? "needs you" : plainWords(state);
}

const EVIDENCE_SOURCE_WORDS: Readonly<Record<string, string>> = {
  runtime_hook: "runtime hook",
  pane_heuristic: "pane text",
  terminal_activity: "terminal activity",
  // The word is "terminal session" (truer for an hc-hosted seat), and the daemon's tmux-exec census
  // (census-tmux-exec-guard.test.ts) reads any source string that begins with the program's name as a command.
  tmux_session: "terminal session",
  external_cli: "external CLI",
  session_registry: "session registry",
  runner_sidecar: "runner sidecar",
};

/** Where an activity reading came from (AgentActivityEvidenceSource), in plain words. */
export function evidenceSourceWord(source: string): string {
  return EVIDENCE_SOURCE_WORDS[source] ?? plainWords(source);
}

const DECIDED_BY_WORDS: Readonly<Record<string, string>> = {
  "self-report": "the runtime's self-report",
  "lifecycle-hooks": "runtime hooks",
  "window-sampling": "terminal activity",
  "needs-input-chrome": "an input prompt on screen",
  "background-job": "a background job",
};

/** Which evidence decided a seat's activity (the daemon's EvidenceRungId, or background-job), in plain words; the same words as
 * the evidence sources where they name the same signal (lifecycle hooks are the runtime's hooks; window sampling is terminal
 * activity). An id the daemon adds later reads with spaces. */
export function decidedByWord(rung: string): string {
  return DECIDED_BY_WORDS[rung] ?? plainWords(rung.replaceAll("-", "_"));
}
