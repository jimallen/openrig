import type { NodeId } from "./node-id.js";
import type { NativeRuntime } from "./runtime.js";
import type { Instant } from "./time-values.js";
import type { OccupantGeneration } from "./occupant-generation.js";
// OPR.0.5.5.19 — THE FORMAL ACTIVITY TAXONOMY: the declared state language every surface
// renders from (TUI, `rig ps`, node-inventory). Three orthogonal axes plus derived
// diagnoses, ratified at product/from-openrig.dev/taxonomy-agent-state-ADDENDUM-2026-08-26.md
// (founder ruling 22:00Z); reconciliation vs herdr/omnigent lives in
// docs/reference/agent-state-taxonomy.md — the doc CITES the addendum, never forks it.
//
// BINDING EXCLUSIONS (SPEC mini-req 1, adversarially held — verdict 1229a4b7):
//  - attention and needs-input are NEVER values of the activity enum. needs-input rides
//    as a count + short reason phrase (the omnigent pending_elicitations_count +
//    blocked_on shape); attention stays in its own machinery (attentionCount).
//  - UNKNOWN is a first-class honest value — the oracle saying "cannot tell", never an
//    error and never a guess. Unknown beats a confident wrong answer.
//  - Derived diagnoses (PARKED, HELD-is-not-parked, DONE-UNSEEN) are computed at read
//    time from the axes + the queue's obligation face; they are never stored as states.
//
// The addendum's human-facing activity list shows four values (working / idle /
// needs-input / unknown). The typed enum carries THREE: needs-input is derived for
// display from the count+reason fields via `deriveDisplayActivity` — the one bridge —
// so no store or transition ever holds "needs-input" as a state. That reconciliation
// is documented in the reference doc's addendum-mapping section.

/** Activity axis — what a present agent is doing. */
export type ActivityValue = "working" | "idle-at-prompt" | "unknown";
export const ACTIVITY_VALUES: ReadonlySet<string> = new Set<ActivityValue>([
  "working",
  "idle-at-prompt",
  "unknown",
]);

/** Session axis — does a process exist. */
export type SessionPresenceValue = "present" | "detached" | "exited" | "absent";
export const SESSION_PRESENCE_VALUES: ReadonlySet<string> = new Set<SessionPresenceValue>([
  "present",
  "detached",
  "exited",
  "absent",
]);

/** Resumability axis — orthogonal to both: revival optimism is never blended into
 *  reachability (the omnigent strict-liveness split). */
export type ResumabilityValue = "live" | "resumable" | "context-walled";
export const RESUMABILITY_VALUES: ReadonlySet<string> = new Set<ResumabilityValue>([
  "live",
  "resumable",
  "context-walled",
]);

/** needs-input as COUNT + short reason phrase — never a status value. count=0 means
 *  none; reason is the short human phrase ("permission prompt", "usage limit",
 *  "classifier hold") naming WHY nothing is moving. */
export interface NeedsInput {
  count: number;
  reason: string | null;
}

/** The addendum's human-facing display value: the four-value list human surfaces show. */
export type DisplayActivityValue = "working" | "idle" | "needs-input" | "unknown";

/** THE one bridge from the typed axes to the addendum's human-facing value. needs-input
 *  renders whenever the count is positive — visible needs-input evidence outranks a
 *  working self-report for THIS signal (herdr's arbitration cut) — without "needs-input"
 *  ever existing as a stored state. A non-taxonomy activity value refuses loudly: the
 *  surface-local vocabularies this slice retires must not leak back in through display. */
export function deriveDisplayActivity(activity: string, needsInput: NeedsInput): DisplayActivityValue {
  if (!ACTIVITY_VALUES.has(activity)) {
    throw new Error(
      `"${activity}" is not a taxonomy activity value (working | idle-at-prompt | unknown) — ` +
      `surface-local vocabulary must be mapped at its adapter, never rendered`,
    );
  }
  if (needsInput.count > 0) return "needs-input";
  if (activity === "idle-at-prompt") return "idle";
  return activity as "working" | "unknown";
}

// ── The evidence ladder + adapter contract (SPEC mini-reqs 2, 5, 7; AM-1/AM-2) ──

/** The named rungs, in ARBITRATION RANK order for the working/idle decision (top first).
 *  needs-input-chrome is special-cased: it outranks self-report for the needs-input
 *  signal ONLY, never for working/idle. window-sampling is the fallback floor. */
export type EvidenceRungId = "self-report" | "lifecycle-hooks" | "needs-input-chrome" | "window-sampling";
export const EVIDENCE_RUNG_RANK: readonly EvidenceRungId[] = [
  "self-report",
  "lifecycle-hooks",
  "window-sampling",
];

/** AM-2 symmetric admission: a rung EARNS authority the way lower rungs retire.
 *  authoritative — consulted for state; trial — admitted by fixture pass, measured for
 *  agreement, NOT consulted; identity-only — usable for identity/resume refs only
 *  (partial-coverage honesty, and the AM-1 degradation target); absent — not staffed. */
export type RungTrust = "authoritative" | "trial" | "identity-only" | "absent";

export interface RungDeclaration {
  rung: EvidenceRungId;
  /** herdr's cut: only full lifecycle coverage can ever be authoritative. */
  lifecycleCoverage: "full" | "partial" | "none";
  /** The trust the rung STARTS with on this adapter (promotion may raise trial). */
  initialTrust: RungTrust;
  /** What bounds the lifecycle-hooks rung's authority. Absent: HOOK_AUTHORITY_WINDOW_MS after each hook.
   *  "runner-liveness" (workspaces-knd): the runner's own alive stamp (RunnerLiveness). The last hook holds while the runner
   *  is alive, and the rung degrades to identity-only, visibly, once it is not. Without a liveness answer the window applies. */
  authorityBound?: "runner-liveness";
}

/** workspaces-knd: what a runner says about its own liveness, self-dated: its last alive stamp (`observedAt`), how long that
 *  stamp may be believed, and whether it recorded its exit. A port answer for runtimes whose hooks are bounded by it. */
export interface RunnerLiveness {
  sourceId: string;
  observedAt: string;
  staleAfterMs: number;
  exited: boolean;
}

/** What an adapter declares about itself — arbitration ranks what each source can
 *  actually observe. Re-declared at every occupant swap (AM-1 corollary): a successor
 *  never inherits its predecessor's rung authority. */
export interface AdapterRungInventory {
  adapterId: string;
  runtime: NativeRuntime | "agy" | "openrig-runner" | "tmux-generic";
  rungs: RungDeclaration[];
}

/** One piece of evidence an adapter reports into the oracle. Every rung's evidence is
 *  SELF-DATED except historically the hook rung — which is exactly why hook authority is
 *  time-bounded (AM-1): observedAt here is the ingest clock for hooks. */
export interface ActivityEvidence {
  seatNodeId: NodeId;
  sessionName: string;
  rung: EvidenceRungId;
  /** Stable source id, e.g. "claude:pid-json", "codex:hooks", "tmux:window-activity". */
  sourceId: string;
  /** Monotonic per source — stale or reordered reports are dropped. */
  seq: number;
  observedAt: string;
  activity?: ActivityValue;
  needsInput?: NeedsInput;
  /** How long after `observedAt` this evidence may still decide working/idle. Absent: until the source replaces it.
   *  A source whose producer can die without a last word sets it (workspaces-adn: the pi runner's sidecar). */
  staleAfterMs?: number;
}

/** A visible rung-health transition (AM-1): arbitration can never make a silently-dead
 *  source authoritative, and the degradation itself must be observable. */
export interface RungHealthEvent {
  seatNodeId: NodeId;
  rung: EvidenceRungId;
  sourceId: string;
  from: RungTrust;
  to: RungTrust;
  reason: string;
  at: string;
}

/** The arbitrated, seat-keyed answer every surface renders from. */
export interface ArbitratedSeatState {
  seatNodeId: NodeId;
  activity: ActivityValue;
  needsInput: NeedsInput;
  /** The authoritative needs-input evidence that supplied `needsInput`: its rung and when it
   *  was observed. Null when no rung answered and `needsInput` is only the default zero — a
   *  declared rung that never reported is not an observation that the seat is clear. */
  needsInputEvidence: { rung: EvidenceRungId; observedAt: string } | null;
  /** Which rung decided `activity` — confidence made visible. */
  decidedBy: EvidenceRungId | null;
  /** Monotonic arbitrated-state sequence (wait-after-seq consumes it). */
  seq: number;
  changedAt: string;
  rungs: { rung: EvidenceRungId; sourceId: string; trust: RungTrust; lastEvidenceAt: string | null }[];
  /** The occupant swap is its OWN visible event, never an activity transition. */
  lastSwap: { generation: OccupantGeneration; at: Instant } | null;
}

// ── Per-runtime rung inventories (SPEC mini-reqs 4, 5, 7) — ONE data source; the
// adapters and the ingest auto-declaration both read these, never redefine them. ──

/** Claude Code: pid.json self-report ABOVE hooks for working/idle (r3 standing), the
 *  Stop/StopFailure hook pair (r2 standing), visible chrome (r4 standing), sampling
 *  floor (r1). All full-lifecycle → authoritative (the named CURRENT rungs). */
export const CLAUDE_ACTIVITY_RUNG_INVENTORY: AdapterRungInventory = {
  adapterId: "claude-code-adapter",
  runtime: "claude-code",
  rungs: [
    { rung: "self-report", lifecycleCoverage: "full", initialTrust: "authoritative" },
    { rung: "lifecycle-hooks", lifecycleCoverage: "full", initialTrust: "authoritative" },
    { rung: "needs-input-chrome", lifecycleCoverage: "full", initialTrust: "authoritative" },
    { rung: "window-sampling", lifecycleCoverage: "full", initialTrust: "authoritative" },
  ],
};

/** Codex 0.147: the four-event hook rung covers the turn lifecycle — a REAL authority
 *  CANDIDATE (AM-2: enters at TRIAL; production agreement promotes). NO pid.json analog
 *  (verified on-box); sampling stays the floor.
 *
 *  workspaces-oqvx: in an hc terminal, Codex's own program status (OSC 7501, kept by herdr-core) is its self-report rung
 *  (adapters/codex-hc-self-report.ts), AUTHORITATIVE: measured on a real Codex 0.166.0 it holds working through a silent tool
 *  call, reads blocked (needs-input) at an approval prompt, done at a turn's end, and a killed Codex leaves the terminal
 *  finished. A seat in an hc terminal has no sampling and its trial hooks have nothing to agree with, so without this rung it
 *  read unknown forever. The inventory says what Codex CAN report: on tmux there is no hc terminal, the reader answers null,
 *  and hooks and sampling decide exactly as before. */
export const CODEX_ACTIVITY_RUNG_INVENTORY: AdapterRungInventory = {
  adapterId: "codex-runtime-adapter",
  runtime: "codex",
  rungs: [
    { rung: "self-report", lifecycleCoverage: "full", initialTrust: "authoritative" },
    { rung: "lifecycle-hooks", lifecycleCoverage: "full", initialTrust: "trial" },
    { rung: "window-sampling", lifecycleCoverage: "full", initialTrust: "authoritative" },
  ],
};

/** workspaces-adn: runtimes hosted by OpenRig's own runner (pi-runner for pi and omp, stub-runner). The
 *  runner translates the runtime's own events into the turn lifecycle it posts as hooks: turn start, each tool call,
 *  turn end (Stop), a needs-input Notification, and a Stop when the runtime exits. Its hook rung is AUTHORITATIVE, not
 *  trial: a trial rung is promoted only by agreeing with another authoritative rung, and a seat in an hc terminal has
 *  none (hc has no activity clock, so sampling never answers), which would leave these seats unknown forever. Hook
 *  authority stays time-bounded (HOOK_AUTHORITY_WINDOW_MS): a runner can die inside a terminal that stays live, and
 *  AM-1's contradiction guard applies wherever sampling answers. Sampling stays the floor.
 *
 *  pi and omp also publish live state in the runner's sidecar (busy, rewritten at every run or turn edge, and an alive
 *  tick): that is their self-report rung (adapters/runner-self-report.ts), which holds working/idle between hooks and reads
 *  unknown once the runner stops answering. The hooks-only
 *  RUNNER_HOOKS_ACTIVITY_RUNG_INVENTORY is the floor for a runner with no sidecar reader, and no runtime maps to it now. The stub has no
 *  live state to report either, but its runner stamps a self-dated alive tick, which bounds its hooks instead of the window
 *  (STUB_RUNNER_ACTIVITY_RUNG_INVENTORY, workspaces-knd). */
export const PI_RUNNER_ACTIVITY_RUNG_INVENTORY: AdapterRungInventory = {
  adapterId: "pi-runner",
  runtime: "openrig-runner",
  rungs: [
    { rung: "self-report", lifecycleCoverage: "full", initialTrust: "authoritative" },
    { rung: "lifecycle-hooks", lifecycleCoverage: "full", initialTrust: "authoritative" },
    { rung: "window-sampling", lifecycleCoverage: "full", initialTrust: "authoritative" },
  ],
};

export const RUNNER_HOOKS_ACTIVITY_RUNG_INVENTORY: AdapterRungInventory = {
  adapterId: "openrig-runner-hooks",
  runtime: "openrig-runner",
  rungs: [
    { rung: "lifecycle-hooks", lifecycleCoverage: "full", initialTrust: "authoritative" },
    { rung: "window-sampling", lifecycleCoverage: "full", initialTrust: "authoritative" },
  ],
};

/** workspaces-knd: the scenario stub. Its hooks are bounded by its runner's alive tick (build-arch's bounded (c) on
 *  workspaces-adn): the last hook state holds until the next event while the runner is alive. */
export const STUB_RUNNER_ACTIVITY_RUNG_INVENTORY: AdapterRungInventory = {
  adapterId: "stub-runner",
  runtime: "openrig-runner",
  rungs: [
    { rung: "lifecycle-hooks", lifecycleCoverage: "full", initialTrust: "authoritative", authorityBound: "runner-liveness" },
    { rung: "window-sampling", lifecycleCoverage: "full", initialTrust: "authoritative" },
  ],
};

/** Antigravity CLI (`agy`): `agy-status-hook.mjs` writes a daemon-bound status.json sidecar (self-report rung)
 *  and posts canonical lifecycle events to `/api/activity/hooks` (lifecycle-hooks rung). Both cover the full
 *  turn lifecycle and enter authoritative; window-sampling remains the floor. */
export const AGY_ACTIVITY_RUNG_INVENTORY: AdapterRungInventory = {
  adapterId: "agy-runtime-adapter",
  runtime: "agy",
  rungs: [
    { rung: "self-report", lifecycleCoverage: "full", initialTrust: "authoritative" },
    { rung: "lifecycle-hooks", lifecycleCoverage: "full", initialTrust: "authoritative" },
    { rung: "window-sampling", lifecycleCoverage: "full", initialTrust: "authoritative" },
  ],
};

/** The generic tmux floor: sampling only — exactly what an undeclared seat gets. */
export const TMUX_GENERIC_RUNG_INVENTORY: AdapterRungInventory = {
  adapterId: "tmux-generic",
  runtime: "tmux-generic",
  rungs: [{ rung: "window-sampling", lifecycleCoverage: "full", initialTrust: "authoritative" }],
};

/** Resolve a runtime string to its rung inventory (the ingest auto-declaration path).
 *  Unknown runtimes get the generic floor — partial-coverage honesty by default. */
export function runtimeRungInventory(runtime: string | null): AdapterRungInventory {
  if (runtime === "claude-code") return CLAUDE_ACTIVITY_RUNG_INVENTORY;
  if (runtime === "codex") return CODEX_ACTIVITY_RUNG_INVENTORY;
  if (runtime === "pi") return PI_RUNNER_ACTIVITY_RUNG_INVENTORY;
  if (runtime === "agy") return AGY_ACTIVITY_RUNG_INVENTORY;
  if (runtime === "stub") return STUB_RUNNER_ACTIVITY_RUNG_INVENTORY;
  return TMUX_GENERIC_RUNG_INVENTORY;
}
