// workspaces-m4z: the operator's words for what the daemon serves as tokens. A screen says "needs you", "terminal session",
// "1 seat"; never attention_required, tmux_session or "1 seats". One module, so one state has one word on every screen.

/** "seat" or "seats" for n; the plural defaults to singular + "s". */
export function noun(n: number, singular: string, plural = `${singular}s`): string {
  return n === 1 ? singular : plural;
}

/** workspaces-egy6.6: the attention phrase of a summary line. The number is the daemon's own (the ps read's attentionCount); a count the daemon
 *  did not serve is said to be unread, never rebuilt from the status words (HEX-003). `n` null = unread. */
export function attentionWords(n: number | null): string {
  return n === null ? "attention unread" : `${String(n)} ${noun(n, "needs", "need")} attention`;
}

/** The daemon's count with its scope named (verify-screen F1): the daemon serves attention per rig, so a view that shows fewer seats than the rig
 *  (a pod drill, a filter) says whose count it is instead of standing it beside a subset. `scope` null = the count is for exactly what is shown;
 *  an unread count carries no scope (there is no number to scope). */
export function scopedAttentionWords(n: number | null, scope: string | null): string {
  return scope === null || n === null ? attentionWords(n) : `${scope}: ${attentionWords(n)}`;
}

/** "1 seat", "2 seats", "0 seats". */
export function count(n: number, singular: string, plural?: string): string {
  return `${String(n)} ${noun(n, singular, plural)}`;
}

/** A daemon token in plain words: underscores become spaces (permission_prompt → permission prompt). A token the daemon
 * adds later reads the same way, so no phrase table can go stale. */
export function plainWords(token: string): string {
  return token.replaceAll("_", " ");
}

const BARE_TOKEN = /^[a-z0-9]+(?:_[a-z0-9]+)+$/;

/** A daemon reason in plain words (workspaces-5n0): a reason served as one bare snake_case code
 * (health_passive_queue_window_truncated) reads with spaces; a prose reason is kept verbatim, so a path or config key
 * inside it (usage.pi_openrouter_charge) stays the one the operator types. */
export function reasonWords(reason: string): string {
  return BARE_TOKEN.test(reason) ? plainWords(reason) : reason;
}

/** Where an operating posture came from (OperatingPosture.source: product-default, binding, unknown), in plain words. */
export function postureSourceWord(source: string): string {
  return source.replaceAll("-", " ");
}

/** A seat's state in the rig table's words (the served AgentRow status: active, idle, needs_input, attention_required,
 * launch_blocked, failed, detached, stopped, ...). The table's marks live with it in render.ts (operationalState); the words live
 * here, so the rig's word below reads the same ones (workspaces-yqr2). */
export function seatStateWord(status: string): string {
  const key = status.toLowerCase().replaceAll("_", "-");
  if (key === "active" || key === "working" || key === "running") return "working";
  if (key === "attention-required" || key === "needs-attention" || key === "needs-input") return "needs you";
  // workspaces-f4v: a launch that did not complete reads blocked, as a blocked seat does (its mark differs: ✕, not ⚑)
  if (key === "blocked" || key === "launch-blocked") return "blocked";
  if (key === "failed" || key === "down") return "failed";
  // workspaces-0xml: a seat the daemon holds (a node.held reason) until a person acts
  if (key === "held") return "held";
  // workspaces-0yz3: a running Pi/OMP seat looping on model errors (the daemon's model_error); the daemon served no status at all (status_unread)
  if (key === "model-error") return "errors";
  if (key === "status-unread") return "unread";
  if (key === "idle" || key === "detached" || key === "stopped") return key;
  return "unknown";
}

/** A rig's lifecycle state (RigLifecycleState: running, recoverable, stopped, degraded, attention_required), in plain words.
 * attention_required (the daemon: any of its nodes is) reads what its seats say (workspaces-yqr2): "needs you" if any seat needs
 * you, else "blocked" if a launch is blocked, else "failed" if a seat failed. With no loaded seat that says so it reads the
 * neutral "attention" (CoS rulings, 2026-11-21; "needs attention" was clipped in the Explorer): hydrate loads a rig's seats only
 * on the host view, that rig's own view or a drill, so the TOPOLOGY home, a sibling rig's view and Connections see no seats, and
 * the word must not claim a person is needed. */
export function rigStateWord(state: string, seats: readonly { status: string }[] = []): string {
  if (state !== "attention_required") return plainWords(state);
  const words = new Set(seats.map((seat) => seatStateWord(seat.status)));
  for (const word of ["needs you", "blocked", "failed", "errors"]) if (words.has(word)) return word;
  return "attention";
}

// workspaces-n3a: the words the fleet-restore counts line uses ("N restored · N partial · N failed · N not attempted").
const RESTORE_OUTCOME_WORDS: Readonly<Record<string, string>> = {
  fully_restored: "restored",
  partially_restored: "partial",
  failed: "failed",
  not_attempted: "not attempted",
};

/** One rig's fleet-restore outcome (the daemon's PerRigOutcome), in the words of the restore view's counts line. */
export function restoreOutcomeWord(outcome: string): string {
  return RESTORE_OUTCOME_WORDS[outcome] ?? plainWords(outcome);
}

const FLEET_VERDICT_WORDS: Readonly<Record<string, string>> = {
  all_fully_restored: "all restored",
  all_failed: "all failed",
  none_attempted: "none attempted",
  mixed: "mixed",
};

/** The fleet-restore verdict (the daemon's FleetVerdict), in the same words as the outcomes. */
export function fleetVerdictWord(verdict: string): string {
  return FLEET_VERDICT_WORDS[verdict] ?? plainWords(verdict);
}

/** A display-only daemon state in plain words: hyphens and underscores become spaces (ready-at-check → ready at check,
 * not-configured → not configured). Display only: a state the operator types back into the CLI keeps its hyphen, as the
 * queue states in-progress and handed-off do (workspaces-0ol), so never route one of those through here. */
export function stateWords(state: string): string {
  return plainWords(state.replaceAll("-", "_"));
}

/** A Feed item's urgency (the daemon's AttentionItem.urgency) in plain words. The seats source serves needs-input and
 * attention-required, and only for a seat the rig table already words "needs you" (operationalState), so both read
 * "needs you": one seat, one word. Queue priority and health severity are words already. */
export function urgencyWord(urgency: string): string {
  if (urgency === "needs-input" || urgency === "attention-required") return "needs you";
  return stateWords(urgency);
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

/** A rig's seats, for rigStateWord (workspaces-yqr2): every agent seat of every pod. */
export function seatsOf(rig: { pods: readonly { agents: readonly { status: string }[] }[] }): { status: string }[] {
  return rig.pods.flatMap((pod) => pod.agents);
}

/** workspaces-ztzw: the daemon provenance stamp for an action or queue transition forwarded by a peer host. */
export const RELAYED_PROVENANCE = "relay:v1";

/** workspaces-ztzw: detail-card explanation when an actor's identity came through a peer relay without local verification. */
export const RELAYED_PROVENANCE_DETAIL = "relayed — asserted one hop away, not verified here";

/** True only when the daemon stamped the row as relayed by a peer host (`relay:v1`). Local rows stay unmarked. */
export function isRelayedProvenance(provenance: string | null | undefined): boolean {
  return provenance === RELAYED_PROVENANCE;
}

/** Format an actor label for TUI cards and lists: mark `relay:v1` as relayed and unverified; leave local actors unchanged. */
export function formatActorWithProvenance(actor: string, provenance: string | null | undefined): string {
  return isRelayedProvenance(provenance) ? `${actor} (relayed, unverified)` : actor;
}
