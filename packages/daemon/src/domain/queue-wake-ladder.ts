import type { SessionNameLookup } from "./session-name-lookup.js";
import type { QueueItems } from "./queue-items.js";
import type { ArbitratedSeatState } from "./activity-taxonomy.js";
import { latestHookMovedOn, latestHookWaitsOnPerson } from "./agent-activity-store.js";
import type { AgentActivity } from "./agent-activity.js";
import { type OperatorDeliveryEngine, noHumanRegistry, resolveRegisteredHumanAddress, type LoadResult } from "./gateway/ports.js";
import { openPromptRefusals, CLOSE_PREFIX, REFUSED_PREFIX } from "./policies/ports.js";
import { findQueueRecovery, recoveryTag, classifyDestinationNodeViaDirectory, isPriorNodeDestination, type WaitingView, USAGE_LIMIT_BLOCKER_TAG, LADDER_ATTEMPT_PREFIX, LADDER_RUNG_PREFIX, LADDER_EXHAUSTED_PREFIX, type WaitingRecoveryOwner } from "./queue/ports.js";
import { resolveSessionNodeId } from "./queue-owner.js";
import type { QueueTransitions } from "./queue-transition-log.js";
import type { SeatDirectory } from "./seat-messaging/ports.js";
import type { TimerHandle } from "./timer-edge.js";
// S01 (OPR.0.5.5.1) — WAKE OR ESCALATE ON BATONS. A handoff whose wake fails must never
// silently park: today one failed nudge is recorded and nothing follows (the measured
// dominant 0.5.3 failure class — a perfect surviving packet, a recipient never woken).
// This module gives every baton (handed-off row) whose wake FAILED a bounded retry ladder,
// then named escalation rungs — the destination's orchestrator (aggregated per destination,
// never a duplicate row per baton), then the operator surface — each step a recorded
// transition, none silent.
//
// NAMED INVARIANT (mini-req 7): THE ROW CARRIES THE OBLIGATION EXACTLY-ONCE; THE WAKE IS
// AT-LEAST-ONCE. The ladder retries the NUDGE — an envelope pointer at the row — never the
// content, so a re-attempt can never double-deliver the obligation.
//
// AM-P3-F6: the transitions ARE the ladder state. Attempts, rungs, suspension and
// exhaustion are all markers on the row's transition log, and every tick DERIVES its
// position from them — a daemon restart can neither forget a ladder (silent park returns)
// nor restart its counts (cap violated by repetition). Marker vocabulary is imported from
// queue-stuck-sweep (AM-P3-F5): S02's undelivered half skips rows whose ladder is live and
// remains the net for the exhausted handback; created-with-destination obligations stay
// S02 territory (the baton filter here is handed_off_from — the named hole is explicit).
//
// AM-P3-F1: `rendered-unconfirmed`-class outcomes (queue grammar: delivered-ack-pending,
// indeterminate:*, gateway-owned:*) NEVER retry — the measured false-negative class — but
// they enter the ladder on a confirmation path: unconfirmed + zero pickup evidence within
// the config-keyed window escalates directly, skipping the retry rung entirely (escalation
// is not a re-send; it cannot double-deliver).
//
// AM-P3-F2: suspension is DERIVED, never declared — the destination's post-swap state
// (nodes.handover_at within a bounded grace; the handover txn itself is atomic and
// unobservable) suspends wake attempts, with suspend/resume recorded. The manually
// declared window survives ONLY as an operator override (OPENRIG_WAKE_SUSPEND, fresh-read).
//
// AM-P3-F4 + AM-R25: rungs DELIVER, not just record. The orchestrator rung attempts a real
// wake on the aggregate escalation row; a rung whose own wake fails advances after one
// bounded cycle. OPR.0.5.6.1 (A1.2/AM-F3): the operator rung's delivery leg IS the
// delivery rules engine — the rung dispatches through the injected engine port, records
// dispatched-to-engine with the decision, and the ladder does NOT advance past the rung
// until the engine's outcome resolves (a posted receipt or a delivery-termination record);
// exactly one delivery per episode, never immediate-plus-deferred. When no engine port is
// wired (fixtures, pre-wire boot), the rung keeps the pre-engine floor honestly
// (escalation view + daemon-health) and exhausts as before.

import type { QueueItem, QueueRepository } from "./queue-repository.js";
import { deriveUsageLimitPools, type UsageLimitPool } from "./provider/ports.js";
import type { ProviderUsageRead } from "./provider/ports.js";
import { configuredOperatorSeat, DEFAULT_SETTINGS, type SettingsReader } from "./user-settings/ports.js";
import { isHumanSeatSessionRef, parseSessionName } from "./session-name.js";
import { readStoredJsonStrings } from "./stored-json.js";
import { isUnreadableRowError } from "./unreadable-row.js";
import { qitemId as mintQitemId, type QitemId } from "./qitem-id.js";
import { storedInstantMs, type Clock } from "./time-values.js";
import type { NodeId } from "./node-id.js";

export const WAKE_RETRY_INTERVAL_KEY = "queue.wake_retry_interval_seconds";
export const DEFAULT_WAKE_RETRY_INTERVAL_SECONDS = 300;
export const WAKE_RETRY_CAP_KEY = "queue.wake_retry_cap";
export const DEFAULT_WAKE_RETRY_CAP = 3;
export const WAKE_UNCONFIRMED_WINDOW_KEY = "queue.wake_unconfirmed_window_minutes";
export const DEFAULT_WAKE_UNCONFIRMED_WINDOW_MINUTES = 30;
export const WAKE_SWAP_GRACE_KEY = "queue.wake_swap_grace_seconds";
export const DEFAULT_WAKE_SWAP_GRACE_SECONDS = 180;
/** Whether the operator rung posts agent-to-agent escalations to a person.
 *  "always" (default) keeps today's behavior; "explicit-only" ends the ladder at
 *  the escalation row (operator seat or rig lead) unless the row's destination is
 *  a person: any `@external` address, or one the human registry resolves to a
 *  person. An ask that needs a person must be addressed to the person. An instance
 *  that has never set up the human registry can't read it, so there explicit-only
 *  posts everything, as "always" does. */
export const WAKE_HUMAN_RUNG_KEY = "queue.wake_human_rung";
export type WakeHumanRung = "always" | "explicit-only";
export const DEFAULT_WAKE_HUMAN_RUNG: WakeHumanRung = "always";

// S16: this margin absorbs provider reset granularity and host/provider clock
// skew. Fleet dedup already prevents a thundering herd; narrowing it toward zero
// would recreate a wake delivered while the seat is still usage-limited.
export const USAGE_LIMIT_JITTER_FLOOR_SECONDS = 30;
export const USAGE_LIMIT_JITTER_CEILING_SECONDS = 90;
export function drawUsageLimitJitterSeconds(random: () => number = Math.random): number {
  return USAGE_LIMIT_JITTER_FLOOR_SECONDS + Math.floor(
    random() * (USAGE_LIMIT_JITTER_CEILING_SECONDS - USAGE_LIMIT_JITTER_FLOOR_SECONDS + 1),
  );
}

/** The operator-declared suspension override (F2: override, never the mechanism).
 *  Format: comma-separated `<session>:<untilIso>` pairs; fresh-read every tick. */
export const WAKE_SUSPEND_OVERRIDE_ENV = "OPENRIG_WAKE_SUSPEND";

/** Stamp tag on the per-destination aggregate escalation row. */
export const WAKE_ESCALATION_TAG = "wake-escalation";
export function escalationDedupTag(destination: string): string {
  return `wake-escalation:${destination}`;
}

// Suspension markers (attempt/rung/exhausted come from the S02 seam vocabulary).
export const LADDER_SUSPEND_PREFIX = "ladder-suspend:";
export const LADDER_RESUME_PREFIX = "ladder-resume:";

const LADDER_ACTOR = "wake-ladder@system";

export interface WakeLadderStatusSnapshot {
  lastTickAt: string | null;
  lastOutcome: "clean" | "actions" | "failed" | null;
  lastError: string | null;
  consecutiveFailures: number;
  activeLadders: number;
  escalationsOpen: number;
  exhaustedTotal: number;
}

export interface WakeLadderStatus {
  record(outcome: "clean" | "actions" | "failed", detail?: { error?: string; active?: number; escalations?: number; exhausted?: number }): void;
  snapshot(): WakeLadderStatusSnapshot;
}

/** The loop's observable heartbeat — rides /healthz beside the S02 sweep's. */
export function createWakeLadderStatus(clock: Clock): WakeLadderStatus {
  const state: WakeLadderStatusSnapshot = {
    lastTickAt: null,
    lastOutcome: null,
    lastError: null,
    consecutiveFailures: 0,
    activeLadders: 0,
    escalationsOpen: 0,
    exhaustedTotal: 0,
  };
  return {
    record(outcome, detail) {
      state.lastTickAt = clock.now();
      state.lastOutcome = outcome;
      state.lastError = outcome === "failed" ? (detail?.error ?? "unknown error") : null;
      state.consecutiveFailures = outcome === "failed" ? state.consecutiveFailures + 1 : 0;
      if (detail?.active !== undefined) state.activeLadders = detail.active;
      if (detail?.escalations !== undefined) state.escalationsOpen = detail.escalations;
      if (detail?.exhausted) state.exhaustedTotal += detail.exhausted;
    },
    snapshot() {
      return { ...state };
    },
  };
}

/** The operator seat for the self-skip floor (workspace.operator_seat_name — the
 *  conventional `operator-${USER}@kernel`, under configuredOperatorSeat's rule); null when settings resolution fails. */
function resolveOperatorSeat(settings: SettingsReader): string | null {
  try {
    return configuredOperatorSeat(settings);
  } catch {
    return null;
  }
}

function resolveNumber(settings: SettingsReader, key: Parameters<SettingsReader["resolveOne"]>[0], fallback: number): number {
  try {
    const v = settings.resolveOne(key).value;
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  } catch {
    return fallback;
  }
}

export const resolveWakeRetryIntervalSeconds = (settings: SettingsReader): number =>
  resolveNumber(settings, WAKE_RETRY_INTERVAL_KEY, DEFAULT_WAKE_RETRY_INTERVAL_SECONDS);
export const resolveWakeRetryCap = (settings: SettingsReader): number => resolveNumber(settings, WAKE_RETRY_CAP_KEY, DEFAULT_WAKE_RETRY_CAP);
export const resolveWakeUnconfirmedWindowMinutes = (settings: SettingsReader): number =>
  resolveNumber(settings, WAKE_UNCONFIRMED_WINDOW_KEY, DEFAULT_WAKE_UNCONFIRMED_WINDOW_MINUTES);
export const resolveWakeSwapGraceSeconds = (settings: SettingsReader): number =>
  resolveNumber(settings, WAKE_SWAP_GRACE_KEY, DEFAULT_WAKE_SWAP_GRACE_SECONDS);
export function resolveWakeHumanRung(settings: SettingsReader): WakeHumanRung {
  try {
    const v = settings.resolveOne(WAKE_HUMAN_RUNG_KEY).value;
    return v === "explicit-only" ? "explicit-only" : DEFAULT_WAKE_HUMAN_RUNG;
  } catch {
    return DEFAULT_WAKE_HUMAN_RUNG;
  }
}

export interface EscalationMembershipUpdate {
  readonly qitemId: QitemId;
  readonly nextTags: readonly string[];
  readonly state: QueueItem["state"];
  readonly actorSession: string;
  readonly transitionNote: string;
  readonly includeRetainedClaimBlocker: boolean;
}

export interface EscalationMembershipCollaborators {
  readonly itemWrites: Pick<QueueRepository["itemWrites"], "replaceWakeAggregateTags">;
  readonly recordMarker: (update: EscalationMembershipUpdate) => void;
}

export interface WakeLadderStorage {
  handoverAt(nodeId: NodeId): string | null;
  appendEscalationMembers(
    update: EscalationMembershipUpdate,
    collaborators: EscalationMembershipCollaborators,
  ): void;
}

export interface WakeLadderDeps {
  storage: WakeLadderStorage;
  /** The operator's wake-suspend override (the OPENRIG_WAKE_SUSPEND value, `session:untilIso,...`), read once where the daemon is composed. Absent: none. */
  wakeSuspendOverride?: string | undefined;
  queueRepo: QueueRepository;
  status?: WakeLadderStatus;
  /** Attempt a wake to `target` for `qitemId`; returns the outcome in the queue nudge
   *  grammar (verified | delivered-ack-pending | indeterminate:* | failed:*). Default
   *  rides maybeNudge — the wake is the envelope pointer, never the content. */
  attemptWake?: (qitemId: QitemId, target: string, expectedNodeId?: NodeId) => Promise<string>;
  /** Optional SeatDirectory override for prior-node checks (defaults to queueRepo.classifyDestinationTarget). */
  seatDirectory?: SeatDirectory;
  resolveOrchestrator?: (session: string) => string | null;
  retryIntervalSeconds?: number;
  retryCap?: number;
  unconfirmedWindowMinutes?: number;
  swapGraceSeconds?: number;
  /** Shipped provider telemetry, injected by the daemon. Absent/read failure keeps
   *  every pre-S16 ladder path byte-identical. */
  getProviderReadModel?: ProviderUsageRead;
  usageLimitJitterSeconds?: number;
  /** Cached arbitrated activity only: no new probe or native input. */
  readPromptState?: (destination: string, refusedAt: string) => "blocked" | "clear" | "unknown";
  clock: Clock;
  log?: (line: string) => void;
  /** OPR.0.5.6.1 — the operator rung's delivery leg. dispatchEscalation delivers
   *  (or defers) through the rules engine and reports whether the outcome
   *  resolved synchronously; absent = pre-engine floor behavior. */
  deliveryEngine?: OperatorDeliveryEngine;
  /** Defaults to the queue.wake_human_rung setting. */
  humanRung?: WakeHumanRung;
  /** The human registry the explicit-only rung uses to tell a handoff addressed to a
   *  person from agent-to-agent work. Defaults to the daemon's registry. */
  loadHumanRegistry?: () => LoadResult;
  /** The daemon's settings (the ladder's cadence, cap, windows, operator seat and human rung); DEFAULT_SETTINGS when absent
   *  (workspaces-6ul). */
  settings?: SettingsReader | undefined;
}

export interface WakeLadderAction {
  qitemId: QitemId;
  action: "retry" | "escalate-orchestrator" | "escalate-operator" | "suspend" | "resume" | "exhaust" | "park-usage-limit";
  target?: string;
}

export interface WakeLadderTickResult {
  outcome: "clean" | "actions" | "failed";
  actions: WakeLadderAction[];
  error?: string;
}

interface LadderView {
  attempts: number;
  lastMarkerTs: number | null;
  orchRung: boolean;
  orchRungFailed: boolean;
  opRung: boolean;
  opEngineDispatched: boolean;
  opEngineKey: string | null;
  opOutcomeResolved: boolean;
  opUnresolved: string | null;
  exhausted: boolean;
  suspendEpisodeOpen: boolean;
  firstMarkerTs: number | null;
}

export type WakeLadderTransitionHistory = Pick<QueueTransitions, "lastMeaningfulOf" | "pickupNotesOf" | "hasParkedOwnerWakeFailure">;
export type WakeLadderHistory = WakeLadderTransitionHistory & Pick<QueueTransitions, "ladderHistoryAfter" | "transitionTimesForDestination">;
export type WakeLadderRecoveryItems = Pick<QueueItems, "recoveryCandidatesOf" | "failedWakeAttemptOf" | "isRetiredPromptRecovery">;
export type WakeLadderBackstopItems = WakeLadderRecoveryItems & Pick<QueueItems, "wakeBackstopItemOf" | "recoveryDispositionOf">;

type TransitionHistory = WakeLadderTransitionHistory;
type LadderHistory = WakeLadderHistory;

function readLadder(transitions: LadderHistory, qitemId: QitemId, after = transitions.lastMeaningfulOf(qitemId)?.id ?? 0): LadderView {
  const rows = transitions.ladderHistoryAfter(qitemId, after);
  const view: LadderView = {
    attempts: 0,
    lastMarkerTs: null,
    orchRung: false,
    orchRungFailed: false,
    opRung: false,
    opEngineDispatched: false,
    opEngineKey: null,
    opOutcomeResolved: false,
    opUnresolved: null,
    exhausted: false,
    suspendEpisodeOpen: false,
    firstMarkerTs: null,
  };
  let suspends = 0;
  let resumes = 0;
  for (const r of rows) {
    const note = r.note ?? "";
    const isAttempt = note.startsWith(LADDER_ATTEMPT_PREFIX);
    const isRung = note.startsWith(LADDER_RUNG_PREFIX);
    if (isAttempt) view.attempts += 1;
    if (isRung && /^escalation-rung:\s*orchestrator/.test(note)) {
      view.orchRung = true;
      view.orchRungFailed = note.includes('outcome=failed:');
    }
    if (isRung && /^escalation-rung:\s*operator/.test(note)) view.opRung = true;
    if (isRung && note.startsWith(`${LADDER_RUNG_PREFIX} operator unresolved-route decision=`)) {
      view.opUnresolved = note.slice(`${LADDER_RUNG_PREFIX} operator unresolved-route decision=`.length);
    }
    if (isRung && /^escalation-rung:\s*operator dispatched-to-engine/.test(note)) {
      view.opEngineDispatched = true;
      const keyMatch = /notification_key=(\S+)/.exec(note);
      if (keyMatch?.[1] !== undefined) view.opEngineKey = keyMatch[1];
      // R2 003f4786: the key derives BEFORE any resolution note counts — a
      // receipt that PRECEDES this dispatch belongs to an older episode, so
      // any provisional resolution seen so far is discarded here.
      view.opOutcomeResolved = false;
    }
    // Outcome resolution (AM-F3, R1 B-3, R2 pre-marker discriminator): the S14
    // posted receipt or the termination record closes the episode ONLY when it
    // (a) follows the dispatch marker chronologically (this loop resets the
    // flag at each dispatch, so pre-marker notes never survive) and (b) carries
    // the dispatched key when the marker is keyed. An unkeyed dispatch
    // (injected legacy ports) keeps the any-following-note shape.
    if (note.startsWith("slack-owner-notification-posted ") || note.startsWith("delivery-termination:")) {
      if (view.opEngineKey === null || note.split(/\s+/).includes(`notification_key=${view.opEngineKey}`)) {
        view.opOutcomeResolved = true;
      }
    }
    if (note.startsWith(LADDER_EXHAUSTED_PREFIX)) view.exhausted = true;
    if (note.startsWith(LADDER_SUSPEND_PREFIX)) suspends += 1;
    if (note.startsWith(LADDER_RESUME_PREFIX)) resumes += 1;
    if (isAttempt || isRung) {
      const t = storedInstantMs(r.ts.text); // workspaces-8vpk S7: the marker's Instant; one the mint cannot read is not a marker time
      if (t !== null) {
        view.lastMarkerTs = Math.max(view.lastMarkerTs ?? t, t);
        view.firstMarkerTs = view.firstMarkerTs === null ? t : Math.min(view.firstMarkerTs, t);
      }
    }
  }
  view.suspendEpisodeOpen = suspends > resumes;
  return view;
}

/** Pickup evidence (the S04 receipt join, F1): a claim, a heartbeat, or any transition
 *  that is neither a founding record nor ladder machinery — someone real moved. */
function hasPickupEvidence(transitions: TransitionHistory, row: Pick<QueueItem, "qitemId" | "claimedAt" | "lastHeartbeat">): boolean {
  if (row.claimedAt) return true;
  // Keep this null arm for the 0.5.7 mechanized-pull turn-end hook that knows the in-flight row;
  // it is the first honest row-scoped writer, and wiring reopens only in that slice.
  if (row.lastHeartbeat) return true;
  const notes = transitions.pickupNotesOf(row.qitemId);
  for (const rawNote of notes) {
    const note = rawNote ?? "";
    if (note === "created") continue;
    if (note.startsWith("handoff")) continue;
    if (
      note.startsWith(LADDER_ATTEMPT_PREFIX) ||
      note.startsWith(LADDER_RUNG_PREFIX) ||
      note.startsWith(LADDER_EXHAUSTED_PREFIX) ||
      note.startsWith(LADDER_SUSPEND_PREFIX) ||
      note.startsWith(LADDER_RESUME_PREFIX) ||
      // OPR.0.5.6.1: delivery-leg records are ladder machinery, not pickup —
      // a receipt/termination/deferral stamp must not pull the row out of the
      // ladder before the resolution pass reads it.
      note.startsWith("slack-owner-notification-") ||
      note.startsWith("delivery-termination:") ||
      note.startsWith("delivery-deferral-")
    )
      continue;
    return true;
  }
  return false;
}

/** `pumped`: the pump has the wake, so the ladder's only act is its notice. */
type WakeMode = "failed" | "unconfirmed" | "pumped";

export function classifyWakeResult(lastNudgeResult: string | null): WakeMode | null {
  if (!lastNudgeResult) return null;
  if (lastNudgeResult.startsWith("failed:")) return "failed";
  // #344 follow-up — a typing-guard refusal (retained:) wrote NO pane input, so an
  // unclaimed baton keeps a retry path instead of stranding behind a terminal
  // recovery. Admission is scoped to unclaimed batons by unclaimedWakeMode(): the
  // claimed parked-owner arm's retry readback still selects `failed:%` only, so
  // admitting retained there would make recovery OWN a row that nothing retries.
  // Retry behaviour, as it actually runs: the first retry re-probes the guard and
  // records a fresh attempt; later retries reuse the same delivery id, whose
  // retained readback returns `retained` again even after the guard has cleared —
  // so the row re-probes once and then escalates rather than looping probes.
  // The pump owns a wake it was handed, and its row retries itself: the ladder has nothing to do but its notice.
  if (lastNudgeResult === "retained:pump") return null;
  if (lastNudgeResult.startsWith("retained:")) return "failed";
  if (
    lastNudgeResult === "delivered-ack-pending" ||
    // Native comms step 3 (review F3): a native wake awaiting its ack is unconfirmed, like a tmux one.
    lastNudgeResult === "native-ack-pending" ||
    lastNudgeResult.startsWith("indeterminate:") ||
    lastNudgeResult.startsWith("gateway-owned:")
  )
    return "unconfirmed";
  return null; // verified (or unknown vocabulary) — never enters the ladder
}

/** A retained (typing-guard) result is retryable ONLY for an unclaimed baton. The
 * ladder's claimed-row retry query selects `failed:%` only, so a claimed row whose
 * last result is `retained:` would be owned without ever being retried — the
 * parked-owner watchdog would then skip it. Keep the retained class scoped to the
 * unclaimed baton path the PR is about; every other state keeps the pre-change
 * `null` classification. */
function unclaimedWakeMode(row: Pick<QueueItem, "state" | "claimedAt" | "handedOffFrom" | "lastNudgeResult">): WakeMode | null {
  const mode = classifyWakeResult(row.lastNudgeResult);
  if (mode === null) return null;
  const retained = row.lastNudgeResult?.startsWith("retained:") ?? false;
  if (retained && !(row.state === "pending" && !row.claimedAt && row.handedOffFrom)) return null;
  return mode;
}

/** A producer-retired prompt alert no longer owns wake continuation. Keep this
 * exception identical for the consumer, executing ladder and waiting readback;
 * other terminal dispositions (including manual closure) retain ownership. */
function findWakeRecovery(transitions: TransitionHistory, items: WakeLadderRecoveryItems, qitemId: QitemId) {
  const recovery = findQueueRecovery(items, transitions, qitemId);
  if (!recovery || ["pending", "in-progress", "blocked"].includes(recovery.state)) return recovery;
  const endedPrompt = items.isRetiredPromptRecovery(recovery.qitemId, PROMPT_ALERT_TAG, PROMPT_RETIRED_NOTE);
  return endedPrompt ? null : recovery;
}

/** Another consumer may diagnose the same parked seat, but the existing
 * delivery ladder/disposition already owns these obligations' next wake.
 * Diagnosis remains visible; only duplicate delivery is suppressed. */
export function queueRecoveryOwnsWake(transitions: TransitionHistory, items: WakeLadderRecoveryItems, row: QueueItem | null): boolean {
  if (!row || !["pending", "in-progress", "blocked"].includes(row.state)) return false;
  if (findWakeRecovery(transitions, items, row.qitemId)) return true;
  const mode = unclaimedWakeMode(row);
  if (!mode) return false;
  if (row.state === "pending" && !row.claimedAt && row.handedOffFrom) {
    return mode === "failed" || !hasPickupEvidence(transitions, row);
  }
  return row.state === "in-progress" && mode === "failed" && transitions.hasParkedOwnerWakeFailure(row.qitemId);
}

/** F2 — derived suspension: the destination's post-swap grace (nodes.handover_at within
 *  the bound), or the operator-declared override. Returns the reason, or null. */
function readSuspension(
  handoverAt: (nodeId: NodeId) => string | null,
  sessionNames: Pick<SessionNameLookup, "latest">,
  destination: string,
  graceSeconds: number,
  now: Date,
  override: string | undefined,
): { reason: string; until: string } | null {
  if (override) {
    for (const entry of override.split(",")) {
      const session = entry.slice(0, entry.indexOf(":"));
      const untilIso = entry.slice(entry.indexOf(":") + 1);
      if (session === destination) {
        const until = Date.parse(untilIso);
        if (!Number.isNaN(until) && now.getTime() < until) {
          return { reason: `operator override (${WAKE_SUSPEND_OVERRIDE_ENV}) until ${untilIso}`, until: untilIso };
        }
      }
    }
  }
  // The durable session→node binding — never a string transform of the session name
  // (canonical dash-form sessions and dotted logical ids are independent identities).
  const nodeId = resolveSessionNodeId(sessionNames, destination);
  if (!nodeId) return null;
  const handover = handoverAt(nodeId);
  if (!handover) return null;
  const swapAt = Date.parse(handover);
  if (Number.isNaN(swapAt)) return null;
  const ageS = (now.getTime() - swapAt) / 1000;
  if (ageS >= 0 && ageS < graceSeconds) {
    return { reason: `destination in post-swap grace (handover ${String(Math.round(ageS))}s ago, grace ${String(graceSeconds)}s)`, until: new Date(swapAt + graceSeconds * 1000).toISOString() };
  }
  return null;
}

function suspensionReason(handoverAt: (nodeId: NodeId) => string | null, sessionNames: Pick<SessionNameLookup, "latest">, destination: string, graceSeconds: number, now: Date, override: string | undefined): string | null {
  return readSuspension(handoverAt, sessionNames, destination, graceSeconds, now, override)?.reason ?? null;
}

/** Read the existing ladder's next eligible action; never create an intent,
 * reserve a retry, consume provider state or change its policy. The scheduler
 * still makes the final live-state decision at delivery time. */
export function readWakeLadderBackstop(now: Date, handoverAt: (nodeId: NodeId) => string | null, transitions: LadderHistory, items: WakeLadderBackstopItems, recoveryOwner: WaitingRecoveryOwner, sessionNames: SessionNameLookup, qitemId: QitemId, settings: SettingsReader = DEFAULT_SETTINGS, wakeSuspendOverride?: string, isPriorNode?: (qitemId: QitemId, destinationSession: string) => boolean, attemptsSince: WakeAttemptReader = wakeAttemptReader(transitions)): WaitingView["nextBackstop"] | null {
  const facts = items.wakeBackstopItemOf(qitemId);
  if (!facts || !["pending", "in-progress"].includes(facts.state)) return null;
  const row = { ...facts, claimedAt: facts.claimedAt?.text ?? null, lastHeartbeat: facts.lastHeartbeat?.text ?? null,
    lastNudgeAttempt: facts.lastNudgeAttempt?.text ?? null, tsCreated: facts.tsCreated.text };
  const recovery = findWakeRecovery(transitions, items, qitemId);
  const disposition = recovery ? items.recoveryDispositionOf(recovery.qitemId) ?? undefined : null;
  const recoveryBackstop = (
    activeRecovery: NonNullable<typeof recovery>,
    activeDisposition: typeof disposition,
  ): WaitingView["nextBackstop"] => {
    // Preserve the previous missing-row error when a recovery vanishes between reads.
    if (!activeDisposition) throw new TypeError("Cannot read properties of undefined (reading 'destination_session')");
    return {
      owner: activeDisposition.destinationSession, mechanism: `queue-recovery:${["pending", "in-progress", "blocked"].includes(activeRecovery.state) ? "delegated" : "resolved"}`,
      dueAt: null, intervalSeconds: null, recovery: { qitemId: activeRecovery.qitemId, state: activeRecovery.state, ...(activeRecovery.unreadable ? { unreadable: true as const } : {}) },
      note: "Current recovery disposition owns the continuation; inspect that row. New source evidence is evaluated afresh.",
    };
  };
  if (isPriorNode?.(qitemId, facts.destinationSession)) return recovery ? recoveryBackstop(recovery, disposition) : null;
  if (recovery && !["pending", "in-progress", "blocked"].includes(recovery.state)) return recoveryBackstop(recovery, disposition);
  if (recovery && disposition && (readStoredJsonStrings(disposition.tags) ?? []).includes(PROMPT_ALERT_TAG)) return recoveryBackstop(recovery, disposition);
  const mode = unclaimedWakeMode(row);
  const eligible = Boolean(row.state === "pending" && !row.claimedAt && row.handedOffFrom)
    || Boolean(row.state === "in-progress" && row.claimedAt && mode === "failed" && transitions.hasParkedOwnerWakeFailure(qitemId));
  if (!eligible || !mode || (mode === "unconfirmed" && hasPickupEvidence(transitions, row))) return recovery ? recoveryBackstop(recovery, disposition) : null;
  const ladder = readLadder(transitions, qitemId);
  if (ladder.exhausted) return recovery ? recoveryBackstop(recovery, disposition) : {
    owner: recoveryOwner.resolve(row.destinationSession) ?? row.destinationSession,
    mechanism: "queue-wake-ladder:exhausted; queue-stuck-sweep:undelivered", dueAt: null, intervalSeconds: null,
    note: "No further ladder retry. Inspect the retained exhaustion and delivery evidence; the stuck sweep is the safety net.",
  };
  const interval = resolveWakeRetryIntervalSeconds(settings), cap = resolveWakeRetryCap(settings);
  const retry = mode === "failed" && ladder.attempts < cap;
  if (!retry && recovery && !(readStoredJsonStrings(disposition?.tags ?? null) ?? []).includes(WAKE_ESCALATION_TAG)) return recoveryBackstop(recovery, disposition);
  // workspaces-8vpk S12: the face reads the same Instants the ladder decides on (S7, S8, S9, S10).
  const last = ladder.lastMarkerTs ?? storedInstantMs(row.lastNudgeAttempt);
  let due = last === null ? now.getTime() : last + interval * 1000;
  if (mode === "unconfirmed") {
    // The existing gate compares rounded age-minutes; display its actual
    // earliest eligibility, without changing that policy to fit the face.
    const created = storedInstantMs(row.tsCreated);
    if (created !== null) due = Math.max(due, created + Math.max(0, resolveWakeUnconfirmedWindowMinutes(settings) - 0.5) * 60_000);
  }
  if (retry) {
    // Same per-destination attempt budget as the executing ladder. An attempt
    // exactly on the lower bound still counts, hence the one millisecond edge.
    const attempts = [...attemptsSince(row.destinationSession, now.getTime() - interval * 1000)].sort((a, b) => b - a);
    const capBoundary = attempts[cap - 1];
    if (attempts.length >= cap && capBoundary !== undefined) due = Math.max(due, capBoundary + interval * 1000 + 1);
  }
  const suspension = readSuspension(handoverAt, sessionNames, row.destinationSession, resolveWakeSwapGraceSeconds(settings), now, wakeSuspendOverride);
  if (suspension) due = Math.max(due, Date.parse(suspension.until));
  const orch = recoveryOwner.resolve(row.destinationSession);
  const operator = ladder.orchRung || orch === null || orch === row.destinationSession;
  return {
    owner: retry ? row.destinationSession : operator ? resolveOperatorSeat(settings) ?? row.sourceSession : orch,
    mechanism: retry ? "queue-wake-ladder:retry" : ladder.opEngineDispatched ? "queue-wake-ladder:operator-outcome" : operator ? "queue-wake-ladder:operator" : "queue-wake-ladder:orchestrator",
    dueAt: ladder.opEngineDispatched ? null : new Date(due).toISOString(), intervalSeconds: interval,
    ...(suspension ? { suspendedUntil: suspension.until, note: suspension.reason } : { note: "Earliest eligibility; the next scheduler pass rechecks provider state, custody and the shared destination budget." }),
  };
}

function appendMarker(repo: QueueRepository, row: QueueItem, note: string): void {
  repo.recordWakeLadderMarker(row, LADDER_ACTOR, note);
}

/** Whole minutes from a moment (ms) or a stored time to `now`; 0 when absent or unreadable (workspaces-8vpk S9: a stored time is read
 *  through the mint, never Date.parse of its text). */
function minutesSince(ts: number | string | null | undefined, now: Date): number {
  const t = typeof ts === "number" ? ts : storedInstantMs(ts);
  if (t === null || Number.isNaN(t)) return 0;
  return Math.max(0, Math.round((now.getTime() - t) / 60_000));
}

/** The moments (ms) of every ladder attempt at `destination` at or after `sinceMs`; an attempt whose stored time cannot be read is
 *  not counted (workspaces-8vpk S10, S12: the budget compares Instants, never SQL text). */
export type WakeAttemptReader = (destination: string, sinceMs: number) => readonly number[];

export function wakeAttemptReader(transitions: Pick<QueueTransitions, "transitionTimesForDestination">): WakeAttemptReader {
  return (destination, sinceMs) => transitions.transitionTimesForDestination(destination, LADDER_ATTEMPT_PREFIX, sinceMs).map((at) => Date.parse(at));
}

/**
 * The attempt reader of one listing (workspaces-ay9ya): the rows of one seat share one read. Each row asks from its own `now`, so a later
 * moment is answered from what was read, and an earlier one is read again. Attempts can be added after the listing: build one per
 * synchronous listing and never keep it.
 */
export function listingWakeAttempts(read: WakeAttemptReader): WakeAttemptReader {
  const known: Map<string, { sinceMs: number; attempts: readonly number[] }> = new Map();
  return (destination, sinceMs) => {
    const held = known.get(destination);
    if (held && sinceMs >= held.sinceMs) return held.attempts.filter((at) => at >= sinceMs);
    const attempts = read(destination, sinceMs);
    known.set(destination, { sinceMs, attempts });
    return attempts;
  };
}

/** A claim after the aggregate's creation, comparing Instants (workspaces-8vpk S11); unreadable either side is no evidence. */
function claimedAfter(claimedAt: string | null | undefined, createdAt: string): boolean {
  const claim = storedInstantMs(claimedAt), created = storedInstantMs(createdAt);
  return claim !== null && created !== null && claim > created;
}

/** The tag naming the provider/account pool a usage-limit blocker stands for (moved here from queue-wake-repository, its only reader; 43k2.38). */
const USAGE_LIMIT_POOL_TAG_PREFIX = "usage-limit-pool:";

function usageLimitPoolTag(poolKey: string): string {
  return `${USAGE_LIMIT_POOL_TAG_PREFIX}${poolKey}`;
}

/** The words the ladder always begins a usage-limit blocker's body with; OF-147 finds a blocker with damaged tags by them. */
function usageLimitBlockerBodyLead(poolKey: string): string {
  return `Provider usage limit for ${poolKey}; `;
}

function rigOf(session: string): string {
  return session.slice(session.lastIndexOf("@") + 1);
}

async function ensureUsageLimitBlocker(
  deps: Pick<WakeLadderDeps, "queueRepo">,
  pool: UsageLimitPool,
  now: Date,
  jitterSeconds: number,
): Promise<QueueItem> {
  const poolTag = usageLimitPoolTag(pool.poolKey);
  const bodyLead = usageLimitBlockerBodyLead(pool.poolKey);
  const existing = deps.queueRepo.itemReads.usageLimitBlockerId(USAGE_LIMIT_BLOCKER_TAG, poolTag, LADDER_ACTOR, bodyLead);
  let blocker = existing !== null ? deps.queueRepo.getById(existing) : null;
  if (blocker) {
    const wake = deps.queueRepo.getParkWakeStatus(blocker.qitemId);
    if (wake?.kind === "timer" && wake.live) return blocker;
    if (wake) throw new Error(`usage-limit blocker ${blocker.qitemId} has a non-live timer`);
  } else {
    const firstSeatSession = pool.seatSessions[0];
    if (firstSeatSession === undefined) throw new Error(`usage-limit pool ${pool.poolKey} has no seat sessions`);
    const rig = rigOf(firstSeatSession);
    blocker = await deps.queueRepo.create({
      sourceSession: LADDER_ACTOR,
      destinationSession: `wake-ladder@${rig}`,
      body: `${bodyLead}release every dependent once at ${pool.expiresAt}.`,
      tags: [USAGE_LIMIT_BLOCKER_TAG, poolTag],
      expiresAt: new Date(Date.parse(pool.expiresAt) + jitterSeconds * 1000).toISOString(),
      nudge: false,
    });
  }

  const wakeAtMs = Date.parse(pool.expiresAt) + jitterSeconds * 1000;
  const wakeAfterSeconds = Math.max(1, Math.ceil((wakeAtMs - now.getTime()) / 1000));
  deps.queueRepo.update({
    qitemId: blocker.qitemId,
    actorSession: LADDER_ACTOR,
    viaDaemonInternal: true,
    state: "blocked",
    blockedOn: `external:provider-limit:${pool.poolKey}`,
    transitionNote: `usage-limit cause=${pool.source} pool=${pool.poolKey} reset=${pool.expiresAt} wake=${new Date(wakeAtMs).toISOString()}`,
    wakeAfterSeconds,
  });
  const updated = deps.queueRepo.getById(blocker.qitemId);
  if (!updated) throw new Error(`usage-limit blocker ${blocker.qitemId} disappeared after update`);
  return updated;
}

/**
 * One ladder tick. Everything is derived from the row + transition log — the tick holds
 * no memory (F6). Never throws: a tick that cannot run is loud on the status surface
 * and the log, because a silent skip is the exact class this slice kills.
 */
export async function runWakeLadderTick(deps: WakeLadderDeps): Promise<WakeLadderTickResult> {
  const log = deps.log ?? ((line: string) => { console.error(line); });
  const status = deps.status;
  try {
    const now = new Date(deps.clock.now());
    // First: an escalation whose wake has since arrived retires below, on the item's own result.
    deps.queueRepo.settlePumpedWakes();
    // Retire only aggregates whose explicitly tagged underlying members all
    // resolved. Legacy untagged history is not interpreted from its body.
    const aggregates = deps.queueRepo.itemReads.openWakeEscalationAggregates(WAKE_ESCALATION_TAG);
    // OF-117: a row the tick cannot read is named and skipped, so one damaged row never stops wake delivery for every seat.
    const readRow = (qitemId: QitemId): QueueItem | null => {
      try {
        return deps.queueRepo.getById(qitemId);
      } catch (err) {
        if (!isUnreadableRowError(err)) throw err;
        log(`[wake-ladder] ${qitemId} skipped: its saved ${err.columns.join(", ")} is not readable JSON (repair or remove the row)`);
        return null;
      }
    };
    const resolutionErrors: string[] = [];
    for (const aggregate of aggregates) {
      const aggregateTags = readStoredJsonStrings(aggregate.tags);
      if (aggregateTags === null) {
        log(`[wake-ladder] ${aggregate.qitemId} skipped: its saved tags is not a readable list (repair or remove the row)`);
        continue;
      }
      if (aggregateTags.includes(PROMPT_ALERT_TAG)) continue;
      const ids = aggregateTags.filter(t => t.startsWith("recovery-for:")).map(t => mintQitemId(t.slice("recovery-for:".length)));
      if (ids.length && ids.every(id => {
        const row = readRow(id);
        return row && (!["pending", "in-progress", "blocked"].includes(row.state) || row.lastNudgeResult === "verified" || claimedAfter(row.claimedAt, aggregate.createdAt.text));
      })) {
        try {
          deps.queueRepo.update({ qitemId: aggregate.qitemId, actorSession: aggregate.sourceSession, viaDaemonInternal: true, state: "done", closureReason: "no-follow-on", transitionNote: "wake recovery resolved: tagged obligations no longer require delivery recovery" });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          log(`[wake-ladder] ${aggregate.qitemId} retirement failed (continuing tick): ${message}`);
          resolutionErrors.push(`${aggregate.qitemId}: ${message}`);
        }
      }
    }
    const intervalS = deps.retryIntervalSeconds ?? resolveWakeRetryIntervalSeconds(deps.settings ?? DEFAULT_SETTINGS);
    const cap = deps.retryCap ?? resolveWakeRetryCap(deps.settings ?? DEFAULT_SETTINGS);
    const windowMin = deps.unconfirmedWindowMinutes ?? resolveWakeUnconfirmedWindowMinutes(deps.settings ?? DEFAULT_SETTINGS);
    const graceS = deps.swapGraceSeconds ?? resolveWakeSwapGraceSeconds(deps.settings ?? DEFAULT_SETTINGS);
    const resolveOrch =
      deps.resolveOrchestrator ?? ((session: string) => deps.queueRepo.waitingRecoveryOwner.resolve(session));
    const attemptWake =
      deps.attemptWake ??
      (async (qitemId: QitemId, target: string, expectedNodeId?: NodeId): Promise<string> => {
        // The row is the record: a wake the pump has is reported, never sent again.
        const pumped = deps.queueRepo.pumpedWake(qitemId);
        if (pumped) {
          deps.queueRepo.recordNudgeAttempt(qitemId, pumped.nudgeResult, pumped.kind === "ended" ? pumped.failure : undefined);
          return pumped.nudgeResult;
        }
        await deps.queueRepo.maybeNudge(qitemId, target, true, undefined, undefined, expectedNodeId);
        return deps.queueRepo.getById(qitemId)?.lastNudgeWireResult ?? "indeterminate:no transport available";
      });

    const actions: WakeLadderAction[] = [];
    try {
      await advancePromptRefusals(deps, now, intervalS, graceS, resolveOrch, attemptWake, actions, resolutionErrors);
    } catch (err) {
      log(`[wake-ladder] prompt refusal pass failed; continuing existing ladder: ${err instanceof Error ? err.message : String(err)}`);
    }
    let exhaustedThisTick = 0;
    const usagePoolBySeat: Map<string, UsageLimitPool> = new Map();
    if (deps.getProviderReadModel) {
      try {
        const model = await deps.getProviderReadModel();
        const pools = deriveUsageLimitPools({
          ...model,
          now,
          fallbackSeconds: intervalS,
        });
        for (const pool of pools) {
          for (const seat of pool.seatSessions) usagePoolBySeat.set(seat, pool);
        }
      } catch (err) {
        log(`[wake-ladder] provider signal read unavailable; preserving shipped ladder: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const blockerByPool: Map<string, QueueItem> = new Map();

    // Batons: handed-off rows still pending and unclaimed. Created-with-destination rows
    // are explicitly NOT here — that hole is S02's net (F5).
    const batonRows = deps.queueRepo.itemReads.pendingHandedOffWakeCandidates().map(qitem_id => ({ qitem_id }));

    // OPR.0.5.6.24 B2 (advisor-ruled one-engine arm): claimed in-progress rows
    // that a parked-owner consumer wake FAILED into join the SAME ladder flow.
    // Consumer ORIGIN is the row's durable FAILED transition note (the ladder's
    // own retries overwrite last_nudge_result with generic transport detail, so
    // the column carries only failed-CLASS eligibility, never origin — R2's
    // one-shot-entry finding). Retry cap and exhaustion stay bounded by the
    // ladder's own derived markers; the consumer never retries.
    const parkedOwnerFailureRows = deps.queueRepo.itemReads.parkedOwnerWakeFailureCandidates().map(qitem_id => ({ qitem_id }));
    const destTargets = deps.queueRepo.destinationTargetsByIds([
      ...batonRows.map((r) => r.qitem_id),
      ...parkedOwnerFailureRows.map((r) => r.qitem_id),
    ]);
    const targetOf = (qitemId: QitemId) => destTargets.get(qitemId) ?? deps.queueRepo.destinationTargetOf(qitemId);
    const isPriorNodeRow = (row: QueueItem): boolean => {
      const target = targetOf(row.qitemId);
      const status = deps.seatDirectory
        ? classifyDestinationNodeViaDirectory(deps.seatDirectory, row.destinationSession, target)
        : deps.queueRepo.classifyDestinationTarget(row.destinationSession, target);
      return isPriorNodeDestination(status);
    };

    interface Member {
      row: QueueItem;
      view: LadderView;
      mode: WakeMode;
      reason: string;
      /** Actions (wakes, rung advances) are due-gated and suspension-gated; the
       *  aggregate REFRESH is detection-gated only (the S02 shape — F3). */
      due: boolean;
      suspended: string | null;
    }
    /** Escalation-phase members grouped per destination (F3 aggregation). */
    const escalating: Map<string, Member[]> = new Map();
    /** Per-destination wake attempts inside the current window, across ALL ladders (F3
     *  rate bound). Seeded from recorded markers so restarts keep the bound too. */
    const windowBudget: Map<string, number> = new Map();
    let activeLadders = 0;

    const attemptsSince = wakeAttemptReader(deps.queueRepo.transitionLog);
    const budgetFor = (dest: string): number => {
      const existing = windowBudget.get(dest);
      if (existing !== undefined) return existing;
      const computed = attemptsSince(dest, now.getTime() - intervalS * 1000).length;
      windowBudget.set(dest, computed);
      return computed;
    };

    for (const { qitem_id } of [...batonRows, ...parkedOwnerFailureRows]) {
      const row = readRow(qitem_id);
      if (!row) continue;
      // workspaces-ldf4.3: never silently retry/wake a replacement seat for a removed/replaced node's qitem.
      if (isPriorNodeRow(row)) continue;
      const usagePool = usagePoolBySeat.get(row.destinationSession);
      // OPR.0.5.6.24: the usage-limit PARK mutation applies only to pending
      // batons — a claimed in-progress row is someone's live work and is never
      // state-mutated here; it falls through to ordinary mode classification.
      if (usagePool && row.state === "pending") {
        let blocker = blockerByPool.get(usagePool.poolKey);
        if (!blocker) {
          try {
            blocker = await ensureUsageLimitBlocker(
              deps,
              usagePool,
              now,
              deps.usageLimitJitterSeconds ?? drawUsageLimitJitterSeconds(),
            );
          } catch (err) {
            // OF-140: the pool's existing blocker row is damaged. It is neither read as absent (that would open a second
            // blocker for the pool) nor allowed to fail the tick for every other baton: this baton waits for the repair.
            if (!isUnreadableRowError(err)) throw err;
            log(`[wake-ladder] ${row.qitemId} skipped: the usage-limit blocker ${err.rowId} for pool ${usagePool.poolKey} has a saved ${err.columns.join(", ")} that is not readable JSON (repair or remove the row)`);
            continue;
          }
          blockerByPool.set(usagePool.poolKey, blocker);
        }
        deps.queueRepo.update({
          qitemId: row.qitemId,
          actorSession: LADDER_ACTOR,
          viaDaemonInternal: true,
          state: "blocked",
          blockedOn: blocker.qitemId,
          transitionNote: `usage-limit suppressed: pool=${usagePool.poolKey} reset=${usagePool.expiresAt}; waiting on shared blocker ${blocker.qitemId}`,
        });
        actions.push({ qitemId: row.qitemId, action: "park-usage-limit" });
        continue;
      }
      // On a seat the pump serves the row decides. Its cap is a time: what the ladder's own retries would have taken. Past it the ladder gives
      // its one notice and the pump goes on, since no state needs a person (invariant 4).
      const pumped = deps.queueRepo.pumpedWake(row.qitemId);
      const noticeDue = pumped?.kind === "ended" || (pumped?.kind === "open" && now.getTime() - pumped.sinceMs >= cap * intervalS * 1000);
      if (pumped?.kind === "open" && !noticeDue) continue;
      const mode = noticeDue ? "pumped" : unclaimedWakeMode(row);
      if (!mode) continue;
      const disposition = findWakeRecovery(deps.queueRepo.transitionLog, deps.queueRepo.itemReads, row.qitemId);
      if (disposition && !["pending", "in-progress", "blocked"].includes(disposition.state)) {
        // OF-143: a closed recovery whose tags are damaged still holds the disposition; name it, and leave the original alone.
        if (disposition.unreadable) readRow(disposition.qitemId);
        continue;
      }
      const view = readLadder(deps.queueRepo.transitionLog, row.qitemId);
      if (view.exhausted) continue; // finite: an exhausted ladder never re-fires

      // F1 gates for the unconfirmed class: never re-nudge; enter only past the window
      // with zero pickup evidence.
      if (mode === "unconfirmed") {
        if (minutesSince(row.tsCreated, now) < windowMin) continue;
        if (hasPickupEvidence(deps.queueRepo.transitionLog, row)) continue;
      }
      activeLadders += 1;

      // Due-ness: the latest ladder marker (or the original nudge attempt) is older than
      // the retry interval. No markers + no recorded attempt = due now. Gates ACTIONS
      // only — detection (and the aggregate refresh) is not throttled by it.
      const lastActivity =
        view.lastMarkerTs ?? storedInstantMs(row.lastNudgeAttempt); // workspaces-8vpk S8
      const due = lastActivity === null || now.getTime() - lastActivity >= intervalS * 1000;
      const suspended = due ? suspensionReason((nodeId) => deps.storage.handoverAt(nodeId), deps.queueRepo.sessionNames, row.destinationSession, graceS, now, deps.wakeSuspendOverride) : null;

      const recovery = disposition;
      const recoveryRow = recovery ? readRow(recovery.qitemId) : null;
      // OF-117 (review F2b): a recovery that exists but cannot be read is NOT an absent recovery. Its tags (the prompt-alert
      // tag, the escalation tag) decide whether the original may be retried or exhausted, so the ladder acts on neither: the
      // row is named (readRow logged it) and this baton waits for the row to be repaired.
      if (recovery && !recoveryRow) continue;
      // The open prompt recovery owns continuation before the retry cap too.
      // Do not retry the blocked original, duplicate its aggregate, or exhaust
      // the original (which would retire that aggregate).
      if (recoveryRow?.tags?.includes(PROMPT_ALERT_TAG)
        && ["pending", "in-progress", "blocked"].includes(recoveryRow.state)) continue;

      // Retry rung — failed outcomes only, under the cap, inside the destination budget.
      if (mode === "failed" && view.attempts < cap) {
        if (!due) continue;
        // F2 — derived suspension, checked only when the ladder would otherwise act.
        if (suspended) {
          if (!view.suspendEpisodeOpen) {
            appendMarker(deps.queueRepo, row, `${LADDER_SUSPEND_PREFIX} ${suspended}`);
            actions.push({ qitemId: row.qitemId, action: "suspend" });
          }
          continue;
        }
        if (view.suspendEpisodeOpen) {
          appendMarker(deps.queueRepo, row, `${LADDER_RESUME_PREFIX} suspension over; ladder resumes`);
          actions.push({ qitemId: row.qitemId, action: "resume" });
        }
        if (budgetFor(row.destinationSession) >= cap) continue; // destination-bounded (F3)
        windowBudget.set(row.destinationSession, budgetFor(row.destinationSession) + 1);
        const rowTarget = targetOf(row.qitemId);
        const expectedNodeId = rowTarget.kind === "node" ? rowTarget.nodeId : undefined;
        const outcome = expectedNodeId !== undefined
          ? await attemptWake(row.qitemId, row.destinationSession, expectedNodeId)
          : await attemptWake(row.qitemId, row.destinationSession);
        appendMarker(
          deps.queueRepo,
          row,
          `${LADDER_ATTEMPT_PREFIX} ${String(view.attempts + 1)}/${String(cap)} outcome=${outcome}`,
        );
        actions.push({ qitemId: row.qitemId, action: "retry", target: row.destinationSession });
        continue;
      }

      if (recovery && !recoveryRow?.tags?.includes(WAKE_ESCALATION_TAG)) {
        appendExhausted(deps.queueRepo, row, `recovery disposition already held by ${recovery.qitemId} (${recovery.state})`);
        continue;
      }

      // Escalation phase (past the cap, or the F1 direct path). Grouped per destination
      // regardless of due-ness so the aggregate refresh rides every detection pass.
      const reason =
        mode === "pumped" && pumped !== null
          ? pumped.kind === "open"
            ? `wake not received after ${String(minutesSince(pumped.sinceMs, now))} min; OpenRig keeps trying`
            : `wake ended undelivered: ${pumped.nudgeResult.slice("failed:".length)}`
          : mode === "failed"
          ? `wake failed ${String(view.attempts)} times over ${String(minutesSince(view.firstMarkerTs ?? row.tsCreated, now))} min`
          : `unconfirmed delivery with no pickup evidence over ${String(minutesSince(row.tsCreated, now))} min`;
      const dest = row.destinationSession;
      let destMembers = escalating.get(dest);
      if (!destMembers) {
        destMembers = [];
        escalating.set(dest, destMembers);
      }
      destMembers.push({ row, view, mode, reason, due, suspended });
    }

    // F3 — per-destination aggregation: ONE escalation carrying the row list, refreshed
    // not duplicated (the S02 idempotency shape), and rung markers on every member baton.
    for (const [dest, members] of escalating) {
      const firstMember = members[0];
      if (!firstMember) continue;
      const orch = resolveOrch(dest);

      // F3 — the aggregate refresh is detection-gated (the S02 idempotency shape): a
      // live escalation group refreshes its one open row every pass, no wake attached.
      // OF-140: a damaged existing aggregate is named and this destination waits for its repair; it neither fails the tick
      // nor reads as absent (which would open a second aggregate beside it).
      if (!refreshEscalationRowIfExists(deps, dest, members)) continue;

      const actionable = members.filter((m) => m.due && !m.suspended);
      const needsOrchRung = actionable.filter((m) => !m.view.orchRung);
      const firstOrchMember = needsOrchRung[0];
      const reason = firstOrchMember?.reason ?? firstMember.reason;

      if (firstOrchMember) {
        if (orch === null || orch === dest) {
          // F4: rung 1 self-skips when it resolves to the destination itself (or nowhere)
          // — never escalate INTO the dead seat; fall through to the operator rung now.
          // The operator floor must be a VISIBLE OBJECT, not markers alone: ensure the
          // per-destination escalation row exists (addressed to the operator seat, else
          // the obligation's own creator) so the escalations view and the health count
          // expose it — it stays open past the batons' exhaustion.
          const floorDest = resolveOperatorSeat(deps.settings ?? DEFAULT_SETTINGS) ?? firstOrchMember.row.sourceSession;
          if (!(await ensureEscalationRow(deps, dest, floorDest, needsOrchRung, reason))) continue;
          for (const m of needsOrchRung) {
            appendMarker(
              deps.queueRepo,
              m.row,
              `${LADDER_RUNG_PREFIX} orchestrator self-skip (resolves to ${orch === null ? "no orchestrator" : "destination"}) reason=${m.reason}`,
            );
            if (await operatorRung(deps, m.row, m.reason, actions, m.view)) {
              appendExhausted(deps.queueRepo, m.row, "operator rung resolved");
              exhaustedThisTick += 1;
            }
          }
        } else {
          const escRow = await ensureEscalationRow(deps, dest, orch, members, reason);
          if (!escRow) continue;
          const outcome = await attemptWake(escRow.qitemId, orch);
          for (const m of needsOrchRung) {
            appendMarker(
              deps.queueRepo,
              m.row,
              `${LADDER_RUNG_PREFIX} orchestrator -> ${orch} outcome=${outcome} reason=${m.reason}`,
            );
            actions.push({ qitemId: m.row.qitemId, action: "escalate-orchestrator", target: orch });
            if (!outcome.startsWith("failed:")) {
              // Delivered (or durable-unconfirmed — the aggregate row itself is now the
              // orchestrator's durable obligation; S02 nets it if it sits unclaimed).
              appendExhausted(
                deps.queueRepo,
                m.row,
                `escalated to orchestrator (${outcome === "verified" ? "delivered" : outcome})`,
              );
              exhaustedThisTick += 1;
            }
          }
        }
        continue; // one rung per destination per tick — bounded advance (F4)
      }

      // Orchestrator rung recorded and failed → advance to the operator rung.
      for (const m of actionable) {
        if (m.view.orchRung && (m.view.orchRungFailed || m.view.opUnresolved !== null) && !m.view.opEngineDispatched) {
          if (await operatorRung(deps, m.row, m.reason, actions, m.view)) {
            appendExhausted(deps.queueRepo, m.row, "operator rung resolved");
            exhaustedThisTick += 1;
          }
        }
      }

      // AM-F3 resolution pass: a rung whose engine outcome was pending exhausts
      // once the row carries its resolution (posted receipt or termination) —
      // never before, never silently.
      for (const m of members) {
        if (m.view.opEngineDispatched && !m.view.exhausted && m.view.opOutcomeResolved) {
          appendExhausted(deps.queueRepo, m.row, "engine outcome resolved");
          exhaustedThisTick += 1;
        }
      }
    }

    const escalationsOpen = deps.queueRepo.itemReads.openWakeEscalationCount(WAKE_ESCALATION_TAG);
    if (resolutionErrors.length > 0) {
      const error = `failed to retire ${String(resolutionErrors.length)} resolved aggregate(s): ${resolutionErrors.join("; ")}`;
      status?.record("failed", { error, active: activeLadders, escalations: escalationsOpen, exhausted: exhaustedThisTick });
      return { outcome: "failed", actions, error };
    }
    const outcome = actions.length > 0 ? "actions" : "clean";
    status?.record(outcome, { active: activeLadders, escalations: escalationsOpen, exhausted: exhaustedThisTick });
    return { outcome, actions };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log(`[wake-ladder] TICK FAILED (skipping loudly): ${message}`);
    status?.record("failed", { error: message });
    return { outcome: "failed", actions: [], error: message };
  }
}

/** An old idle observation cannot clear a newly observed transport refusal.
 * Keep uncertainty until the existing oracle supplies a newer clear state: needs-input
 * evidence observed after the refusal. A declared rung that never reported, or a newer
 * working/idle update on top of an older clear, is not that evidence. */
export function classifyPromptAfterRefusal(
  state: Pick<ArbitratedSeatState, "activity" | "needsInput" | "needsInputEvidence"> | null | undefined,
  refusedAt: string,
): "blocked" | "clear" | "unknown" {
  if (!state || state.activity === "unknown") return "unknown";
  if (state.needsInput.count > 0) return "blocked";
  const evidence = state.needsInputEvidence;
  if (!evidence) return "unknown";
  // hxz2 S24: the refusal's time is its stored transition text, SQLite UTC text or ISO; Date.parse reads the former as local time.
  // Both are read through the mint, and an unreadable one is never a clear.
  const observedMs = storedInstantMs(evidence.observedAt), refusedMs = storedInstantMs(refusedAt);
  return observedMs !== null && refusedMs !== null && observedMs > refusedMs ? "clear" : "unknown";
}

/** The production prompt read for a refused destination. The activity oracle answers first; when it has no
 *  evidence, the ladder reads the same retained runtime hook the send gate refused on, so a held wake still
 *  escalates after the activity service is rebuilt, or when the oracle does not yet trust the hook source
 *  (Codex's). A generation-valid hook observed after the refusal that means work started or the turn ended
 *  answers "clear" from the same evidence, as does the oracle's clear; anything else stays "unknown". */
export function makePromptStateReader(deps: {
  nodeRuntime: (nodeId: NodeId) => string | null;
  sessionNames: SessionNameLookup;
  getSeatState?: ((nodeId: NodeId) => Pick<ArbitratedSeatState, "activity" | "needsInput" | "needsInputEvidence"> | null | undefined) | undefined;
  getLatestHook?: ((sessionName: string) => AgentActivity | null | undefined) | undefined;
}): (destination: string, refusedAt: string) => "blocked" | "clear" | "unknown" {
  return (destination, refusedAt) => {
    const nodeId = resolveSessionNodeId(deps.sessionNames, destination);
    const verdict = classifyPromptAfterRefusal(nodeId ? deps.getSeatState?.(nodeId) : null, refusedAt);
    if (verdict !== "unknown" || !nodeId) return verdict;
    const hook = deps.getLatestHook?.(destination), runtime = deps.nodeRuntime(nodeId);
    if (latestHookWaitsOnPerson(hook, runtime)) return "blocked";
    return latestHookMovedOn(hook, refusedAt, runtime) ? "clear" : "unknown";
  };
}

const PROMPT_ALERT_TAG = "wake-prompt-refusal";
const PROMPT_EPISODE_TAG = "prompt-episode:";
const PROMPT_RETIRED_NOTE = "prompt escalation retired: prompt cleared or original episode ended; not a delivery receipt";

/** Positive refusals enter the existing rungs without ever retrying the blocked
 * seat. One aggregate carries the episode's obligations and notification key;
 * original work remains owned by its current recipient. */
async function advancePromptRefusals(
  deps: WakeLadderDeps,
  now: Date,
  intervalS: number,
  graceS: number,
  resolveOrch: (destination: string) => string | null,
  attemptWake: (qitemId: QitemId, target: string) => Promise<string>,
  actions: WakeLadderAction[],
  resolutionErrors: string[],
): Promise<void> {
  const groups: Map<string, { keys: string[]; rows: Map<string, QueueItem>; refusedAt: string }> = new Map();
  const unreadableDestinations: Set<string> = new Set();
  const loggedRows: Set<string> = new Set();
  const readCandidate = (id: QitemId, destination: string): QueueItem | null => {
    try { return deps.queueRepo.getById(id); } catch {
      unreadableDestinations.add(destination);
      if (!loggedRows.has(id)) {
        loggedRows.add(id);
        (deps.log ?? console.error)(`[wake-ladder] unreadable prompt row ${JSON.stringify(id)}; retaining its destination for this tick`);
      }
      return null;
    }
  };
  const candidates = deps.queueRepo.itemReads.promptRefusalCandidates(REFUSED_PREFIX, PROMPT_ALERT_TAG);
  for (const { qitemId, destinationSession } of candidates) {
    const primary = readCandidate(qitemId, destinationSession);
    if (!primary) continue;
    const primaryTarget = deps.queueRepo.destinationTargetOf(primary.qitemId);
    const primaryStatus = deps.seatDirectory
      ? classifyDestinationNodeViaDirectory(deps.seatDirectory, primary.destinationSession, primaryTarget)
      : deps.queueRepo.classifyDestinationTarget(primary.destinationSession, primaryTarget);
    if (isPriorNodeDestination(primaryStatus)) continue;
    // The shared no-route change is prospective, never a revival of old ladders.
    if (readLadder(deps.queueRepo.transitionLog, qitemId).exhausted) continue;
    for (const episode of openPromptRefusals(deps.queueRepo.listTransitions(qitemId).map((t) => ({ ...t, ts: t.tsText })))) {
      if (!episode.key.startsWith(`${primary.destinationSession}|`)) continue;
      // A closed disposition for this exact episode is final, even while the
      // original work remains open. Only a new refusal key can start again.
      if (deps.queueRepo.itemReads.hasClosedPromptDisposition(PROMPT_ALERT_TAG, `${PROMPT_EPISODE_TAG}${episode.key}`)) continue;
      // OF-159: the same, for a closed disposition whose saved tags are damaged (the lookup above parses tags, so it cannot see
      // it). It is not "no disposition": reading it as absent would open the alert again for an episode already closed. Named, final.
      const damagedClosed = deps.queueRepo.itemReads.damagedTaggedItems({ tags: [PROMPT_ALERT_TAG, `${PROMPT_EPISODE_TAG}${episode.key}`] })
        .find(row => !["pending", "in-progress", "blocked"].includes(row.state));
      if (damagedClosed) {
        (deps.log ?? console.error)(`[wake-ladder] ${damagedClosed.qitemId} skipped: its saved tags are not readable JSON, so its closed prompt disposition is treated as final for this episode (repair or remove the row)`);
        continue;
      }
      const rows = episode.ids.map(id => readCandidate(mintQitemId(id), primary.destinationSession)).filter((row): row is QueueItem =>
        row?.destinationSession === primary.destinationSession && ["pending", "in-progress", "blocked"].includes(row.state));
      if (!rows.length) continue;
      let group = groups.get(primary.destinationSession);
      if (!group) { group = { keys: [], rows: new Map(), refusedAt: episode.refusedAt }; groups.set(primary.destinationSession, group); }
      // hxz2 S24: the newest refusal by Instant; an unreadable one never displaces a readable one.
      const episodeMs = storedInstantMs(episode.refusedAt), groupMs = storedInstantMs(group.refusedAt);
      if (episodeMs !== null && (groupMs === null || episodeMs > groupMs)) group.refusedAt = episode.refusedAt;
      group.keys.push(`${PROMPT_EPISODE_TAG}${episode.key}`);
      for (const row of rows) group.rows.set(row.qitemId, row);
    }
  }

  const promptState = (dest: string) => {
    try { return deps.readPromptState?.(dest, groups.get(dest)?.refusedAt ?? now.toISOString()) ?? "unknown"; } catch { return "unknown"; }
  };
  const aggregates = deps.queueRepo.itemReads.openPromptAggregateIds(PROMPT_ALERT_TAG);
  // OF-159: an open prompt aggregate whose saved tags are damaged is not in the list above (it parses tags). It is named every
  // tick, not silently skipped; a destination's ladder leaves it alone through ensureEscalationRow, which finds it by tag text.
  for (const damaged of deps.queueRepo.itemReads.damagedTaggedItems({ tags: [PROMPT_ALERT_TAG], states: ["pending", "in-progress", "blocked"] })) {
    (deps.log ?? console.error)(`[wake-ladder] ${damaged.qitemId} skipped: its saved tags are not readable JSON (repair or remove the row)`);
  }
  for (const qitemId of aggregates) {
    // OF-140: a damaged prompt aggregate is named and skipped; it neither ends the whole prompt pass nor reads as retired.
    const aggregate = readOrName(deps, qitemId);
    if (!aggregate || aggregate === UNREADABLE || !Array.isArray(aggregate.tags)) continue;
    const destinationTag = aggregate.tags.find(t => typeof t === "string" && t.startsWith("prompt-destination:"));
    const dest = destinationTag?.slice("prompt-destination:".length);
    if (!dest) continue;
    // Incomplete membership is not evidence that an episode ended.
    if (unreadableDestinations.has(dest)) continue;
    const group = groups.get(dest);
    const tags = aggregate.tags;
    const sameEpisode = group?.keys.some(key => tags.includes(key));
    if (!sameEpisode || promptState(dest) === "clear") {
      try {
        deps.queueRepo.update({ qitemId, actorSession: aggregate.sourceSession, viaDaemonInternal: true, state: "done",
          closureReason: "no-follow-on", transitionNote: PROMPT_RETIRED_NOTE });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        (deps.log ?? console.error)(`[wake-ladder] ${qitemId} prompt retirement failed (continuing tick): ${message}`);
        resolutionErrors.push(`${qitemId}: ${message}`);
      }
    }
  }

  for (const [dest, group] of groups) {
    if (unreadableDestinations.has(dest)) continue;
    const state = promptState(dest);
    if (state === "clear") {
      for (const row of group.rows.values()) {
        for (const { key } of openPromptRefusals(deps.queueRepo.listTransitions(row.qitemId).map((t) => ({ ...t, ts: t.tsText })))) {
          appendMarker(deps.queueRepo, row, `${CLOSE_PREFIX} ${key} (interactive prompt cleared)`);
        }
      }
      continue;
    }
    if (state !== "blocked" || suspensionReason((nodeId) => deps.storage.handoverAt(nodeId), deps.queueRepo.sessionNames, dest, graceS, now, deps.wakeSuspendOverride)) continue;
    const members = [...group.rows.values()].map(row => ({ row, reason: "interactive prompt refuses the parked-owner wake" }));
    // Recovery owned elsewhere already has a route. A fallback finding sent
    // into this same blocked seat does not: include it in the aggregate while
    // retaining its original body/custody, rather than treating it as delivery.
    const selfRecoveries: Map<string, QueueItem> = new Map();
    const ownedElsewhere = members.some(({ row }) => {
      const recovery = findQueueRecovery(deps.queueRepo.itemReads, deps.queueRepo.transitionLog, row.qitemId);
      if (!recovery || !["pending", "in-progress", "blocked"].includes(recovery.state)) return false;
      const held = readOrName(deps, recovery.qitemId);
      // OF-140: a recovery that exists but cannot be read is not an absent recovery; its tags decide who owns the
      // continuation, so the group is left alone until the row is repaired.
      if (held === UNREADABLE) return true;
      if (!held) return false;
      if (held.tags?.includes(PROMPT_ALERT_TAG)) return false;
      if (held.destinationSession !== dest) return true;
      selfRecoveries.set(held.qitemId, held);
      return false;
    });
    if (ownedElsewhere) continue;
    for (const row of selfRecoveries.values()) {
      if (!group.rows.has(row.qitemId)) members.push({ row, reason: "recovery fallback also targets the prompt-blocked seat" });
    }
    const firstPromptMember = members[0];
    if (!firstPromptMember) continue;
    const orch = resolveOrch(dest);
    const toOperator = orch === null || orch === dest;
    const reason = "interactive prompt blocks outstanding work; no input was sent";
    const aggregate = await ensureEscalationRow(deps, dest,
      toOperator ? resolveOperatorSeat(deps.settings ?? DEFAULT_SETTINGS) ?? firstPromptMember.row.sourceSession : orch, members, reason,
      `prompt-destination:${dest}`, [PROMPT_ALERT_TAG, ...group.keys]);
    if (!aggregate) continue;
    const row = readOrName(deps, aggregate.qitemId);
    if (!row || row === UNREADABLE) continue;
    const addedKeys = group.keys.filter(key => !row.tags?.includes(key));
    if (addedKeys.length) {
      deps.queueRepo.itemWrites.replaceWakeAggregateTags(row.qitemId, [...(row.tags ?? []), ...addedKeys]);
    }
    // The aggregate ID is the episode. Claiming it does not start a second
    // delivery episode or erase its accepted dispatch/receipt history.
    const view = readLadder(deps.queueRepo.transitionLog, row.qitemId, 0);
    if (view.exhausted) continue;
    if (view.opEngineDispatched) {
      if (view.opOutcomeResolved) appendExhausted(deps.queueRepo, row, "engine outcome resolved");
      continue; // accepted/deferred delivery retains gateway custody
    }
    if (view.lastMarkerTs !== null && now.getTime() - view.lastMarkerTs < intervalS * 1000) continue;
    // Re-read at the send boundary after aggregate persistence.
    if (promptState(dest) !== "blocked") continue;
    const freshMembers = members.map(m => readCandidate(m.row.qitemId, dest));
    if (unreadableDestinations.has(dest) || !freshMembers.some(fresh =>
      fresh?.destinationSession === dest && ["pending", "in-progress", "blocked"].includes(fresh.state))) continue;
    if (!view.orchRung) {
      if (!toOperator) {
        const outcome = await attemptWake(row.qitemId, orch);
        appendMarker(deps.queueRepo, row, `${LADDER_RUNG_PREFIX} orchestrator -> ${orch} outcome=${outcome} reason=${reason}`);
        actions.push({ qitemId: row.qitemId, action: "escalate-orchestrator", target: orch });
        if (!outcome.startsWith("failed:")) appendExhausted(deps.queueRepo, row, `escalated to orchestrator (${outcome})`);
        continue;
      }
      appendMarker(deps.queueRepo, row, `${LADDER_RUNG_PREFIX} orchestrator self-skip reason=${reason}`);
    }
    if (await operatorRung(deps, row, reason, actions, view, false)) appendExhausted(deps.queueRepo, row, "operator rung resolved");
  }
}

/** Whether a destination is a person, decided as the gateway destination resolver
 *  decides it: every `@external` address is person-facing, registered or not (a one-off
 *  such as slack:U012AB3CD@external is never in the registry), and any other address is
 *  a person only when the human registry resolves it (a canonical alias such as
 *  human-founder@kernel), never by its shape. An unreadable registry is not evidence
 *  that no person was addressed, so the rung posts as it would by default. */
function addressedToPerson(deps: WakeLadderDeps, destination: string): boolean {
  if (parseSessionName(destination).kind === "external") return true;
  const registry = (deps.loadHumanRegistry ?? noHumanRegistry)();
  if (!registry.ok) return true;
  return resolveRegisteredHumanAddress(destination, registry.entities) !== null;
}

/** The operator rung (OPR.0.5.6.1 A1.2/AM-F3): the delivery rules engine IS the rung's
 *  delivery leg. With an engine port wired, the rung dispatches exactly once per episode,
 *  records the decision, and exhausts ONLY when the outcome resolves (synchronously, or
 *  later via the posted receipt / termination record the resolution pass reads). Without
 *  a port the pre-engine floor stands honestly and exhausts as before.
 *  Returns true when the ladder may append its exhausted marker now. */
async function operatorRung(
  deps: WakeLadderDeps,
  row: QueueItem,
  reason: string,
  actions: WakeLadderAction[],
  view: LadderView,
  /** False for a prompt-blocked seat, which only a person can clear. */
  humanRungSettingApplies = true,
): Promise<boolean> {
  const repo = deps.queueRepo;
  if (!deps.deliveryEngine) {
    appendMarker(
      repo,
      row,
      `${LADDER_RUNG_PREFIX} operator floor=escalation view + daemon-health (delivery engine not wired) reason=${reason}`,
    );
    actions.push({ qitemId: row.qitemId, action: "escalate-operator" });
    return true;
  }
  if (
    humanRungSettingApplies &&
    !view.opEngineDispatched &&
    (deps.humanRung ?? resolveWakeHumanRung(deps.settings ?? DEFAULT_SETTINGS)) === "explicit-only" &&
    !addressedToPerson(deps, row.destinationSession)
  ) {
    // Agent-to-agent work: the escalation row stays the visible object for the
    // operator seat or rig lead, and nothing is posted to a person.
    appendMarker(
      repo,
      row,
      `${LADDER_RUNG_PREFIX} operator floor=escalation view (human rung explicit-only; not posted to a person) reason=${reason}`,
    );
    actions.push({ qitemId: row.qitemId, action: "escalate-operator" });
    return true;
  }
  if (view.opEngineDispatched) {
    // Exactly-once per episode: never re-dispatch; the resolution pass decides advance.
    return view.opOutcomeResolved;
  }
  const outcome = await deps.deliveryEngine.dispatchEscalation(row, reason);
  if (outcome.dispatched === false) {
    // A real policy change: no route used to exhaust. Re-resolution is silent
    // while the reason is unchanged; the scheduler supplies the retry cadence.
    if (view.opUnresolved !== outcome.decision) {
      appendMarker(repo, row, `${LADDER_RUNG_PREFIX} operator unresolved-route decision=${outcome.decision}`);
      actions.push({ qitemId: row.qitemId, action: "escalate-operator" });
    }
    return false;
  }
  appendMarker(
    repo,
    row,
    `${LADDER_RUNG_PREFIX} operator dispatched-to-engine decision=${outcome.decision} resolved=${String(outcome.resolved)}${outcome.notificationKey ? ` notification_key=${outcome.notificationKey}` : ""}${outcome.decisionId ? ` decision_id=${outcome.decisionId}` : ""} reason=${reason}`,
  );
  actions.push({ qitemId: row.qitemId, action: "escalate-operator" });
  return outcome.resolved;
}

function appendExhausted(repo: QueueRepository, row: QueueItem, why: string): void {
  appendMarker(repo, row, `${LADDER_EXHAUSTED_PREFIX} ${why}`);
}

const UNREADABLE = Symbol("unreadable-row");

/** OF-140: read a row the ladder found by id. A damaged row is named in the log and answered `UNREADABLE` (distinct from
 *  `null`, an absent row), so each caller chooses the safe side: never "absent, then act". */
function readOrName(deps: Pick<WakeLadderDeps, "queueRepo" | "log">, qitemId: QitemId): QueueItem | null | typeof UNREADABLE {
  try {
    return deps.queueRepo.getById(qitemId);
  } catch (err) {
    if (!isUnreadableRowError(err)) throw err;
    (deps.log ?? ((line: string) => { console.error(line); }))(`[wake-ladder] ${qitemId} skipped: its saved ${err.columns.join(", ")} is not readable JSON (repair or remove the row)`);
    return UNREADABLE;
  }
}

/** Ensure the per-destination aggregate escalation row (F3): one open row, deduped by
 *  tag, refreshed on re-detection — never one row per baton. The row is a NEW durable
 *  obligation addressed to the orchestrator; the baton itself is never duplicated. */
/** Refresh-only leg of the F3 aggregate: an already-open escalation row gains a
 *  detection-pass note naming the current member list; creation stays with the rung
 *  action so a row never exists before its first delivery attempt. */
function refreshEscalationRowIfExists(
  deps: WakeLadderDeps,
  dest: string,
  members: { row: QueueItem }[],
  dedupTag = escalationDedupTag(dest),
): boolean {
  const existing = deps.queueRepo.itemReads.openWakeEscalationId(dedupTag);
  if (existing === null) return true;
  // OF-140: the aggregate was found by its tag text, so it exists. If its saved columns are damaged it cannot take new
  // members: false tells the caller to leave this destination alone (named in the log) instead of failing the tick.
  const row = readOrName(deps, existing);
  if (row === UNREADABLE) return false;
  if (!row) return true;
  const tags = row.tags ?? [];
  const added = members.map(m => recoveryTag(m.row.qitemId)).filter(tag => !tags.includes(tag));
  if (!added.length) return true;
  deps.storage.appendEscalationMembers(
    {
      qitemId: existing,
      nextTags: [...tags, ...added],
      state: row.state,
      actorSession: LADDER_ACTOR,
      transitionNote: `wake-escalation members added: ${added.join(", ")}`,
      includeRetainedClaimBlocker: row.state === "in-progress",
    },
    {
      itemWrites: deps.queueRepo.itemWrites,
      recordMarker: (entry) => { deps.queueRepo.recordWakeLadderMarker(
          { qitemId: entry.qitemId, state: entry.state },
          entry.actorSession,
          entry.transitionNote,
          { includeRetainedClaimBlocker: entry.includeRetainedClaimBlocker },
        ); },
    },
  );
  return true;
}

async function ensureEscalationRow(
  deps: WakeLadderDeps,
  dest: string,
  orch: string,
  members: { row: QueueItem; reason: string }[],
  reason: string,
  dedupTag = escalationDedupTag(dest),
  extraTags: string[] = [],
): Promise<{ qitemId: QitemId } | null> {
  const existing = deps.queueRepo.itemReads.openWakeEscalationId(dedupTag);
  if (existing !== null) {
    // OF-140: null = the existing aggregate is damaged. It is not "absent" (no second aggregate is created beside it) and
    // it is not woken or marked on a guess; the caller skips this destination until the row is repaired.
    if (!refreshEscalationRowIfExists(deps, dest, members, dedupTag)) return null;
    return { qitemId: existing };
  }
  const body =
    `WAKE ESCALATION (aggregated per destination)\n` +
    `destination: ${dest}\n` +
    `reason: ${reason}\n` +
    `stuck batons (${String(members.length)}):\n` +
    members.map((m) => `- ${m.row.qitemId}: ${m.row.summary ?? "outstanding work"} (${m.reason})`).join("\n") +
    `\nThe rows above still carry their obligations exactly-once; this escalation is the wake, not the content.`;
  const leadMember = members[0];
  if (!leadMember) return null;
  const created = await deps.queueRepo.create({
    sourceSession: leadMember.row.sourceSession,
    destinationSession: orch,
    body,
    summary: `Wake escalation: ${String(members.length)} baton(s) stuck at ${dest} — ${reason}`,
    ...(isHumanSeatSessionRef(orch) ? { evidenceRef: `rig queue show ${leadMember.row.qitemId}${members.length > 1 ? `; ${String(members.length - 1)} more member item(s) listed in the body` : ""}` } : {}),
    tags: [WAKE_ESCALATION_TAG, dedupTag, ...extraTags, ...members.map(m => recoveryTag(m.row.qitemId))],
    nudge: false, // delivery is the ladder's own rung attempt, recorded with its outcome
  });
  return { qitemId: created.qitemId };
}

function defaultSetWakeTimer(cb: () => void, ms: number): TimerHandle {
  const handle = setTimeout(cb, ms);
  return { cancel: () => { clearTimeout(handle); } };
}

function defaultClearWakeTimer(handle: TimerHandle): void {
  handle.cancel();
}

export interface WakeLadderSchedulerDeps {
  runTick: () => Promise<WakeLadderTickResult>;
  tickIntervalMs?: number;
  setTimer?: (cb: () => void, ms: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
  onTickError?: (err: unknown) => void;
}

/** The standing loop — the watchdog-scheduler pattern (injected seams, runTickNow, no
 *  overlapping ticks), so the ladder is unit-drivable without timers. */
export class WakeLadderScheduler {
  private readonly deps: Required<Pick<WakeLadderSchedulerDeps, "runTick">> & WakeLadderSchedulerDeps;
  private timer: TimerHandle | null = null;
  private inflight: Promise<unknown> | null = null;
  private shuttingDown = false;
  private started = false;

  constructor(deps: WakeLadderSchedulerDeps) {
    this.deps = deps;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.shuttingDown = false;
    this.scheduleNext();
  }

  async stop(): Promise<void> {
    this.shuttingDown = true;
    if (this.timer) {
      (this.deps.clearTimer ?? defaultClearWakeTimer)(this.timer);
      this.timer = null;
    }
    const ignoreInflightRejection = (): void => undefined;
    if (this.inflight) await this.inflight.catch(ignoreInflightRejection);
    this.started = false;
  }

  async runTickNow(): Promise<void> {
    if (this.inflight) {
      await this.inflight;
      return;
    }
    this.inflight = this.deps.runTick().finally(() => {
      this.inflight = null;
    });
    await this.inflight;
  }

  private scheduleNext(): void {
    if (this.shuttingDown) return;
    const ms = this.deps.tickIntervalMs ?? DEFAULT_WAKE_RETRY_INTERVAL_SECONDS * 1000;
    this.timer = (this.deps.setTimer ?? defaultSetWakeTimer)(() => {
      void this.runTickNow()
        .catch((err: unknown) => { (this.deps.onTickError ?? console.error)(err); })
        .finally(() => { this.scheduleNext(); });
    }, ms);
  }
}
