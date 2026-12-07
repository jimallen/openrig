// The seat activity claim: what the daemon says a seat is doing right now, and the evidence it rests on. Pure types, no I/O.
// workspaces-pocg.10 C3: moved out of domain/types.ts to its owner (AgentActivityStore in agent-activity-store.ts records it).

import { InvalidTimeValueError, parseInstant, timeTextOf, type Instant, type TimeText } from "./time-values.js";

/**
 * Brand a stored or observed activity timestamp without mutating or rejecting legacy text:
 * canonical ISO-8601 UTC with milliseconds becomes a validated `Instant`; any other text
 * (non-canonical ISO, SQLite datetime, or damaged legacy text) is preserved verbatim as `TimeText`.
 */
export function activityTimeOf(text: string): Instant | TimeText {
  try {
    return parseInstant(text);
  } catch (e) {
    if (!(e instanceof InvalidTimeValueError)) throw e;
    return timeTextOf(text);
  }
}

export type AgentActivityState = "running" | "needs_input" | "idle" | "unknown";
type AgentActivityEvidenceSource =
  | "runtime_hook"
  | "pane_heuristic"
  /** ACTIVITY D1+D2 — tmux `#{window_activity}` motion (SeatActivityService). A fact about BYTES on
   *  the pane, so it is runtime-AGNOSTIC: it sees a generating Codex seat and a generating Claude
   *  seat identically, where a TUI-string matcher has to be re-taught on every provider reskin. The
   *  UI has called this source `terminal_activity` since slice 15 (activity-visuals.ts); the daemon
   *  reports under the SAME name rather than minting a second word for one signal. */
  | "terminal_activity"
  | "tmux_session"
  | "external_cli"
  | "session_registry"
  /** A pane-hosted runner's own sidecar answered `rig send`'s readiness
   *  question (RuntimeAdapter.sendReadiness), believed only while the pane's foreground is not a shell. Never
   *  pane scraping. A `needs_input` from this source refuses `--dangerously-interact`. */
  | "runner_sidecar";

export interface AgentActivity {
  state: AgentActivityState;
  reason: string;
  evidenceSource: AgentActivityEvidenceSource;
  sampledAt: Instant | TimeText;
  evidence: string | null;
  eventAt?: Instant | TimeText | null;
  rawEvent?: string | null;
  rawSubtype?: string | null;
  /** workspaces-o9o.4: the tool call a PreToolUse/PostToolUse/PostToolUseFailure belongs to (Claude's tool_use_id, a runner's toolCallId), so
   *  the calls still open can be told apart when several run at once. Null when the producer carries none (an older relay or runner). */
  toolCallId?: string | null;
  runtime?: string | null;
  fallback?: boolean;
  stale?: boolean;
  /** W2a-1 — the occupant-tenure generation_uuid in force when this claim was recorded — the per-tenure
   *  occupant identity that CHANGES for a new occupant (a handover/swap to a different occupant mints a
   *  new generation) and persists only WITHIN a single tenure (a same-native-session relaunch is a
   *  continuation, same generation); null = UNKNOWN at record time. node_id, NOT this, is what is stable
   *  across handover — that is exactly why comparing generation detects a dead tenure. */
  generation?: string | null;
  /** W2a-1 — the read-side provenance verdict for the occupant generation (present only when the
   *  read resolved through an injected generation resolver): `resolved` = both the recorded and the
   *  live generation were known (equal here; a KNOWN mismatch returns state:"unknown" instead);
   *  `unresolved` = null on either side, so the claim is DELIVERED carrying this honest label rather
   *  than dropped or bare-attributed (pm ruling 2026-08-08, the P21 claimed-era pattern). Absent when
   *  no resolver is wired (legacy clock-only path). */
  generationProvenance?: "resolved" | "unresolved";
  /** OF-278: this wait is a question put to the human (Claude's AskUserQuestion dialog), whatever the hook that reported it was called. Survives
   *  the stale and generation transforms, which replace `reason`: a question open for hours must still read as one. */
  dialog?: "question";
  /** OF-278 / workspaces-o9o.56: on the end of an AskUserQuestion call, which question it ended (a digest of its questions, never their
   *  text), so the seat's question record settles that question only; workspaces-o9o.59: on its PermissionRequest, which question it asks.
   *  Absent when the producer names none (a relay copy from before). */
  questionKey?: string;
  /** workspaces-o9o.59: "question_hold" when the OF-278 question-wait hold, not the relay, recorded this question's PermissionRequest; it tells the
   *  two records of one question apart when the turn's questions are counted. */
  recordedBy?: "question_hold";
  /** workspaces-o9o.37: on a Notification/permission_prompt, the tool its PermissionRequest named (every tool's PermissionRequest is relayed and
   *  names it; the Notification names none). The prompt is then cleared by that tool's own end, with no time window. Absent on a seat whose
   *  relay predates it (PermissionRequest for AskUserQuestion only): such a prompt keeps the window rule. */
  promptTool?: string;
}
