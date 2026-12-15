// pocg.9.10 Q1: the queue's park-wake records are a port. This file holds the Queue aggregate's wake vocabulary, the
// QueueWakes port and the pure projection of a wake's live state; the SQL lives in adapters/sqlite-queue-wakes.ts.
import type { QitemId } from "../qitem-id.js";
import { instantOf, type Instant } from "../time-values.js";

export type ParkWakeKind = "watchdog" | "timer" | "blocker";
export type ParkWakePhase = "armed" | "fired";

/** S16: identifies the one shared provider/account blocker whose own timer expiry
 *  is inherited by its dependent HELD rows. Ordinary blockers remain expiry-less. */
export const USAGE_LIMIT_BLOCKER_TAG = "usage-limit-blocker";

/** One arithmetic for the S16 timer's projected due boundary. The scheduler
 *  enforces the same boundary after the attach leg seeds lastEvaluationAt to
 *  registeredAt. */
export function timerExpiresAt(registeredAt: Instant, intervalSeconds: number): Instant | undefined {
  if (!Number.isFinite(intervalSeconds)) return undefined;
  return instantOf(new Date(Date.parse(registeredAt) + intervalSeconds * 1000));
}

export interface QueueWakeRecord {
  transitionId: number;
  qitemId: QitemId;
  phase: ParkWakePhase;
  kind: ParkWakeKind;
  ref: string;
  deliveryStatus: string | null;
  expiresAt?: Instant;
  expiryUnavailableReason?: "stored_numeric_unavailable";
}

export interface ParkWakeStatus {
  kind: ParkWakeKind;
  ref: string;
  phase: ParkWakePhase;
  live: boolean;
  deliveryStatus: string | null;
  /** A wake fired, but the row is still HELD. The resume attempt is visible
   *  and cannot be mistaken for a healthy armed continuation. */
  unconsumed: boolean;
  /** Repeating wait notices have a separate bounded recovery owner. */
  recoveryOwner?: "queue-stuck-sweep";
  /** Absolute due time derived from canonical watchdog metadata. Present only
   *  for a timer or a dependent of the sanctioned usage-limit timer blocker. */
  expiresAt?: Instant;
  expiryUnavailableReason?: "stored_numeric_unavailable";
}

/** A queue row bound to a wake by a watchdog or a park-generated timer. */
export interface WakeBoundQitem {
  qitemId: QitemId;
  kind: "watchdog" | "timer";
}

/** A queue row bound to a wake, with its current state. */
export interface WakeBoundQitemState {
  qitemId: QitemId;
  state: string;
}

/**
 * Persistence and live-state reads for transition-bound park wakes (the Queue aggregate's wake records).
 *
 * An adapter implements it over the queue's own tables. Reads that cross to the watchdog job table (a wake's liveness,
 * its repeating-timer flag, its timer expiry) stay inside the adapter until the Watchdog port (pocg.9.10 watchdog part) exists.
 */
export interface QueueWakes {
  /** The newest armed binding for a wake reference, or null when none or the wake table is absent. */
  newestArmedQitemForRef(ref: string): QitemId | null;
  record(input: QueueWakeRecord): void;
  getForTransition(transitionId: number): QueueWakeRecord | null;
  getStatus(qitemId: QitemId): ParkWakeStatus | null;
  /** Whether a repeating wait still matches its park, has any historical watchdog attachment, or has ended. */
  waitReminderDisposition(qitemId: QitemId, blocker: string | null, jobId: string): "waiting" | "attached" | "ended";
  /** The ref of a qitem's armed wake (the park's watchdog job, timer or blocker), or null when none is armed or the wake table does not exist. */
  armedWakeOf(qitemId: QitemId): { ref: string } | null;
  /** workspaces-m0u9: every armed wake ref of a qitem, newest first (by transition), each once per armed row; empty when it has none or
   *  the wake table does not exist. A table that exists but cannot be read throws. The waiting view takes the first whose job is active. */
  armedWakeRefsOf(qitemId: QitemId): string[];
  findBlockedQitemsByWatchdog(jobId: string, latestArmedOnly?: boolean): WakeBoundQitem[];
  /** Queue rows bound to a park-generated timer, regardless of whether that timer has fired before. */
  findQitemsByGeneratedTimer(jobId: string): WakeBoundQitemState[];
  /** A current attachment keeps a shared generated job alive until consumed. */
  findLiveQitemsByAttachedWatchdog(jobId: string): WakeBoundQitemState[];
  /** The generating row retains timer lifecycle only while its current park uses this job. */
  findCurrentQitemsByGeneratedTimer(jobId: string): WakeBoundQitemState[];
  /** Active park-generated timers that are still their blocked row's current wake and still target the row's owner. */
  currentParkTimerIds(): string[];
}

/** The facts a wake's projected status is decided from, all read in one coherent snapshot by the adapter. */
export interface ParkWakeFacts {
  kind: ParkWakeKind;
  ref: string;
  armedTransitionId: number;
  /** The newest fired record for the same ref after the armed transition, if any. */
  fired: { deliveryStatus: string | null } | undefined;
  /** The row's current state, if the row exists. */
  rowState: string | undefined;
  /** The wake ref's repeating-timer flag (a queue-wait watchdog job that is active). */
  repeating: boolean;
  /** Whether the wake's binding is still live (its watchdog job active, or its blocker row still open). */
  bindingLive: boolean;
  expiresAt: Instant | undefined;
  expiryUnavailableReason?: "stored_numeric_unavailable";
}

/** The status a wake projects. Pure: values in, status out. */
export function projectParkWakeStatus(facts: ParkWakeFacts): ParkWakeStatus {
  const { fired, repeating } = facts;
  // A retained attempt (held back by the typing guard) was not delivered, so it doesn't consume a one-shot wake:
  // the backstop is still live and nothing awaits the owner. The attempt stays in the history.
  const heldBack = fired !== undefined && !repeating && !wakeAttemptConsumesOneShot(fired.deliveryStatus);
  return {
    kind: facts.kind,
    ref: facts.ref,
    phase: fired ? "fired" : "armed",
    live: fired && !repeating && !heldBack ? false : facts.bindingLive,
    deliveryStatus: fired?.deliveryStatus ?? null,
    unconsumed: fired !== undefined && !heldBack && facts.rowState === "blocked",
    ...(repeating ? { recoveryOwner: "queue-stuck-sweep" as const } : {}),
    ...(facts.expiresAt ? { expiresAt: facts.expiresAt } : {}),
    ...(facts.expiryUnavailableReason ? { expiryUnavailableReason: facts.expiryUnavailableReason } : {}),
  };
}

/** workspaces-6oe5x (F517): domain-owned wake consumption and wait-reminder disposition rules. */
export type WaitReminderDisposition = "waiting" | "attached" | "ended";

export interface WaitReminderParkRow {
  readonly state: string;
  readonly blockedOn: string | null;
}

export interface ArmedWakeBindingFacts {
  readonly qitemId: QitemId;
  readonly kind: "watchdog" | "timer";
  readonly armedTransitionId: number;
  readonly firedDeliveryStatuses: readonly (string | null)[];
}

export interface AttachedWatchdogBindingFacts {
  readonly qitemId: QitemId;
  readonly state: string;
  readonly armedTransitionId: number;
  readonly firedDeliveryStatuses: readonly (string | null)[];
}

export function matchesWaitReminderPark(row: WaitReminderParkRow | undefined, expectedBlocker: string | null): boolean {
  return row !== undefined && row.state === "blocked" && row.blockedOn === expectedBlocker;
}

export function classifyWaitReminderDisposition(facts: {
  readonly row: WaitReminderParkRow | undefined;
  readonly expectedBlocker: string | null;
  readonly hasWatchdogAttachment: boolean;
}): WaitReminderDisposition {
  if (matchesWaitReminderPark(facts.row, facts.expectedBlocker)) return "waiting";
  return facts.hasWatchdogAttachment ? "attached" : "ended";
}

export function isFailedWakeDelivery(deliveryStatus: string | null): boolean {
  return deliveryStatus === "failed" || (deliveryStatus !== null && deliveryStatus.startsWith("failed:"));
}

/** A retained attempt (held by the typing guard) was not delivered and does not consume a one-shot binding. */
export function wakeAttemptConsumesOneShot(deliveryStatus: string | null): boolean {
  return deliveryStatus !== "retained";
}

/**
 * Whether a fired wake attempt consumes an attached `--wake-watchdog` binding:
 * - `"retained"` never consumes an attachment (one-shot or repeating);
 * - `"failed"` / `"failed:*"` consumes only on one-shot timers (repeating timers stay live to retry);
 * - any other status (`"ok"`, `"delivered"`, `null`, etc.) consumes the attachment even on repeating timers.
 */
export function wakeAttemptConsumesAttachedWatchdog(deliveryStatus: string | null, repeating: boolean): boolean {
  if (!wakeAttemptConsumesOneShot(deliveryStatus)) return false;
  if (repeating && isFailedWakeDelivery(deliveryStatus)) return false;
  return true;
}

/** Whether a blocked row's armed wake binding can still receive/record a fired attempt. */
export function isWakeBindingActiveForAttempt(
  binding: Pick<ArmedWakeBindingFacts, "firedDeliveryStatuses">,
  repeating: boolean,
): boolean {
  if (repeating) return true;
  return !binding.firedDeliveryStatuses.some((status) => wakeAttemptConsumesOneShot(status));
}

/** Whether a blocked row's latest attached watchdog still keeps a shared generated job alive. */
export function isAttachedWatchdogLive(
  binding: Pick<AttachedWatchdogBindingFacts, "firedDeliveryStatuses">,
  repeating: boolean,
): boolean {
  return !binding.firedDeliveryStatuses.some((status) => wakeAttemptConsumesAttachedWatchdog(status, repeating));
}

export function selectBlockedQitemsForWatchdog(
  bindings: readonly ArmedWakeBindingFacts[],
  repeating: boolean,
): WakeBoundQitem[] {
  const seen: Set<string> = new Set();
  const out: WakeBoundQitem[] = [];
  for (const binding of bindings) {
    if (!isWakeBindingActiveForAttempt(binding, repeating)) continue;
    const key = `${binding.qitemId}\0${binding.kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ qitemId: binding.qitemId, kind: binding.kind });
  }
  return out;
}

export function selectLiveAttachedWatchdogs(
  bindings: readonly AttachedWatchdogBindingFacts[],
  repeating: boolean,
): WakeBoundQitemState[] {
  const seen: Set<string> = new Set();
  const out: WakeBoundQitemState[] = [];
  for (const binding of bindings) {
    if (!isAttachedWatchdogLive(binding, repeating)) continue;
    if (seen.has(binding.qitemId)) continue;
    seen.add(binding.qitemId);
    out.push({ qitemId: binding.qitemId, state: binding.state });
  }
  return out;
}
