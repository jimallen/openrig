// S04 (OPR.0.5.5.4) — PICKUP RECEIPTS: derivation only. "A durable row nobody woke is
// indistinguishable from work in progress" — this module derives the distinction from facts
// the system already records (claimed_at, the transition log, last_heartbeat) against a
// config-keyed threshold. NO claimant-written receipt exists anywhere (a receipt a seat must
// remember to send would recreate the attention gap this kills), and NO sweep loop lives here
// (S02 owns the standing sweep; this module exports the INPUT contract it consumes).
//
// Working activity is positive liveness evidence, not proof of task progress.
// Otherwise the grace follows the latest meaningful queue change; an old note
// cannot keep the row working forever. Stalled-after-claim names this evidence
// without inferring idle/dead from age. Blocked remains parked; wake health is
// derived separately. A CLOSED row is terminal: the stall timer answers "is a
// claimant holding this obligation", and no obligation survives closure — a
// done item must never contradict its own waiting.state with stalled-after-claim.
// Legacy callers without timestamps retain count semantics.
// Queue-row last_heartbeat is formally superseded (2026-08-30, S24 F-14); readers remain
// null-tolerant. Wiring reopens only for the 0.5.7 mechanized-pull turn-end hook that knows the in-flight row,
// the first honest row-scoped writer. SqliteDaemonLifecycle.recordHeartbeat (adapters/sqlite-daemon-lifecycle.ts) remains live and distinct.

import { DEFAULT_SETTINGS, type SettingsReader } from "../user-settings/ports.js";
import type { QitemId } from "../qitem-id.js";
import { storedInstantMs, storedInstantOf, type Instant } from "../time-values.js";

export const PICKUP_STALL_THRESHOLD_KEY = "queue.pickup_stall_threshold_minutes";
export const DEFAULT_PICKUP_STALL_THRESHOLD_MINUTES = 3;
/** Once a claimed row has post-claim progress (a substantive transition or heartbeat after claim),
 *  short quiet stretches while the owner runs background work or waits between turns are normal;
 *  the post-progress stall grace gives review-length room while still catching abandoned rows. */
export const DEFAULT_POST_PROGRESS_STALL_THRESHOLD_MINUTES = 30;

export interface PickupReceipt {
  state: "unclaimed" | "working" | "stalled-after-claim" | "parked" | "terminal";
  /** Present iff stalled or terminal: the named evidence replacing the manual cross-surface join. */
  evidence?: string;
  /** Present iff stalled with a readable anchor: epoch ms of the anchor `derivePickup` measured from. */
  anchorMs?: number;
  /** Present iff stalled with a readable anchor: whole minutes elapsed since `anchorMs` at derivation time. */
  ageMinutes?: number;
}

/** The closed states. The waiting view already reports every state outside
 *  pending/in-progress/blocked as "none (terminal obligation)"; the pickup
 *  receipt must not contradict it with a stall timer. `blocked` is NOT closed
 *  (it reads parked, and its wake health is derived separately). */
const CLOSED_PICKUP_STATES = ["done", "failed", "denied", "canceled", "handed-off"] as const;

/** Threshold, FRESH-READ per call (the terminal.status_bar precedent: a config flip applies
 *  to the next read, no restart). Fail-open to the default on any resolution error. */
export function resolvePickupThresholdMinutes(settings: SettingsReader): number {
  try {
    const v = settings.resolveOne(PICKUP_STALL_THRESHOLD_KEY).value;
    const n = typeof v === "number" ? v : Number(v);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_PICKUP_STALL_THRESHOLD_MINUTES;
  } catch {
    return DEFAULT_PICKUP_STALL_THRESHOLD_MINUTES;
  }
}

export interface PickupFacts {
  state: string;
  claimedAt: string | null | undefined;
  lastHeartbeat: string | null | undefined;
  /** Count of transitions strictly after the claim, excluding the claim's own transition. */
  postClaimMotionCount: number;
  lastMeaningfulAt?: string | undefined;
  /** True when `lastMeaningfulAt` comes from the claim transition itself (not post-claim progress). */
  lastMeaningfulIsClaim?: boolean | undefined;
  activity?: string | undefined;
  needsInput?: number | undefined;
  now?: Date;
  thresholdMinutes?: number;
}

/** The effective stall threshold in minutes: initial pickup uses `queue.pickup_stall_threshold_minutes`
 *  (default 3 min), while rows with substantive post-claim progress get at least the post-progress grace. */
export function resolveEffectivePickupThresholdMinutes(
  hasPostClaimProgress: boolean,
  settings: SettingsReader = DEFAULT_SETTINGS,
  overrideMinutes?: number,
): number {
  const pickupThresholdMinutes = overrideMinutes ?? resolvePickupThresholdMinutes(settings);
  return hasPostClaimProgress
    ? Math.max(pickupThresholdMinutes, DEFAULT_POST_PROGRESS_STALL_THRESHOLD_MINUTES)
    : pickupThresholdMinutes;
}

export interface PickupWindow {
  anchorMs: number;
  anchorAt: Instant | null;
  anchorKind: "claim" | "last meaningful transition" | "last heartbeat";
  anchorText: string;
  hasPostClaimProgress: boolean;
  effectiveThresholdMinutes: number;
}

/** Shared pure anchor + threshold resolution consumed by both `derivePickup` and `readWaitingView`,
 *  so `pickup` state and `waiting.nextBackstop.dueAt` can never contradict each other. */
export function resolvePickupWindow(
  input: {
    claimedAt: string;
    lastHeartbeat: string | null | undefined;
    lastMeaningfulAt?: string | undefined;
    lastMeaningfulIsClaim?: boolean | undefined;
    thresholdMinutes?: number;
  },
  settings: SettingsReader = DEFAULT_SETTINGS,
): PickupWindow | null {
  const claimedMs = storedInstantMs(input.claimedAt);
  if (claimedMs === null) return null;
  const heartbeatMs = storedInstantMs(input.lastHeartbeat);
  // Keep this null arm for the 0.5.7 mechanized-pull turn-end hook that knows the in-flight row;
  // it is the first honest row-scoped writer, and wiring reopens only in that slice.
  const heartbeatAfterClaim = heartbeatMs !== null && heartbeatMs > claimedMs;
  const meaningfulMs = storedInstantMs(input.lastMeaningfulAt);
  const meaningfulAfterClaim =
    meaningfulMs !== null
    && input.lastMeaningfulIsClaim !== true
    && meaningfulMs > claimedMs;
  const hasPostClaimProgress = meaningfulAfterClaim || heartbeatAfterClaim;

  let anchorMs = claimedMs;
  let anchorKind: PickupWindow["anchorKind"] = "claim";
  let anchorText = input.claimedAt;
  if (meaningfulAfterClaim && meaningfulMs >= anchorMs) {
    if (input.lastMeaningfulAt === undefined) {
      throw new Error("resolvePickupWindow: meaningfulMs was parsed without lastMeaningfulAt");
    }
    anchorMs = meaningfulMs;
    anchorKind = "last meaningful transition";
    anchorText = input.lastMeaningfulAt;
  }
  if (heartbeatAfterClaim && heartbeatMs >= anchorMs) {
    if (input.lastHeartbeat == null) {
      throw new Error("resolvePickupWindow: heartbeatMs was parsed without lastHeartbeat");
    }
    anchorMs = heartbeatMs;
    anchorKind = "last heartbeat";
    anchorText = input.lastHeartbeat;
  }

  return {
    anchorMs,
    anchorAt: storedInstantOf(anchorText),
    anchorKind,
    anchorText,
    hasPostClaimProgress,
    effectiveThresholdMinutes: resolveEffectivePickupThresholdMinutes(hasPostClaimProgress, settings, input.thresholdMinutes),
  };
}

/** The ONE derivation rule — every projection surface (rowToItem, the pickup view lens, the
 *  S02 finding input) calls this same function, so the rule cannot drift between surfaces. */
export function derivePickup(facts: PickupFacts, settings: SettingsReader = DEFAULT_SETTINGS): PickupReceipt {
  if (facts.state === "blocked") return { state: "parked" };
  if ((CLOSED_PICKUP_STATES as readonly string[]).includes(facts.state)) {
    return { state: "terminal", evidence: `closed (${facts.state})` };
  }
  if (!facts.claimedAt) return { state: "unclaimed" };
  const now = facts.now ?? new Date();
  // workspaces-8vpk S5: every time here is a stored queue time, read through the one mint (storedTimeOf), never Date.parse of its text
  // (SQLite's UTC text parses as LOCAL time). A claim the mint cannot read cannot prove the row is working: it is stalled, naming the text.
  const window = resolvePickupWindow({
    claimedAt: facts.claimedAt,
    lastHeartbeat: facts.lastHeartbeat,
    lastMeaningfulAt: facts.lastMeaningfulAt,
    lastMeaningfulIsClaim: facts.lastMeaningfulIsClaim,
    ...(facts.thresholdMinutes !== undefined ? { thresholdMinutes: facts.thresholdMinutes } : {}),
  }, settings);
  if (window === null) {
    return { state: "stalled-after-claim", evidence: `claimed at ${JSON.stringify(facts.claimedAt)}, a stored time that cannot be read; repair the stored time` };
  }
  if (facts.activity === "working" && !facts.needsInput) return { state: "working" };
  // Legacy callers without a timestamp retain their historical count contract.
  if (facts.lastMeaningfulAt === undefined && (facts.postClaimMotionCount > 0 || window.hasPostClaimProgress)) return { state: "working" };

  const thresholdMs = window.effectiveThresholdMinutes * 60_000;
  const ageMs = now.getTime() - window.anchorMs;
  if (ageMs <= thresholdMs) return { state: "working" };
  const minutes = Math.floor(ageMs / 60_000);
  return {
    state: "stalled-after-claim",
    anchorMs: window.anchorMs,
    ageMinutes: minutes,
    evidence: facts.lastMeaningfulAt === undefined
      ? `claimed ${String(minutes)} min ago (since claim at ${facts.claimedAt}; threshold ${String(window.effectiveThresholdMinutes)} min), zero substantive transitions since`
      : `no meaningful queue change for ${String(minutes)} min (since ${window.anchorKind} at ${window.anchorText}; threshold ${String(window.effectiveThresholdMinutes)} min); owner activity ${facts.activity ?? "unknown"} (queue age does not prove idle)`,
  };
}

/** S02 INPUT CONTRACT — the finding shape the standing sweep consumes (routed to the claimant
 *  first, then its orchestrator — the ROUTING is S02's; this is a pure library shape, no loop,
 *  no scheduler). Returns null for anything not stalled. */
export interface StalledPickupFinding {
  kind: "stalled-after-claim";
  /** The claimant (the row's destination — the seat that claimed and went quiet). */
  target: string;
  qitemId: QitemId;
  evidence: string;
  /** Epoch ms of the anchor `derivePickup` measured from; null when `claimedAt` was unreadable. */
  anchorMs: number | null;
  /** Whole minutes elapsed since `anchorMs` at derivation time; null when `claimedAt` was unreadable. */
  ageMinutes: number | null;
}

export function stalledPickupFinding(item: {
  qitemId: QitemId;
  destinationSession?: string | null;
  pickup?: PickupReceipt;
}): StalledPickupFinding | null {
  if (item.pickup?.state !== "stalled-after-claim") return null;
  return {
    kind: "stalled-after-claim",
    target: item.destinationSession ?? "",
    qitemId: item.qitemId,
    evidence: item.pickup.evidence ?? "",
    anchorMs: item.pickup.anchorMs ?? null,
    ageMinutes: item.pickup.ageMinutes ?? null,
  };
}
