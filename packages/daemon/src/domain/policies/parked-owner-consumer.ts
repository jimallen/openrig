// OPR.0.5.6.24 F-14 — the parked-owner consumer.
//
// A diagnosis with zero consumers is a gate beside an open door. This policy is
// the ONE bounded consumer of the shipped parked derivation: ONE rig-level
// supervisor job per rig (anchor `parked-owner-consumer@<rigName>`), diagnosing
// the WHOLE rig through the same derivation `rig parked` serves and sending ONE
// wake to the first eligible parked owner per evaluation. The S01 ladder owns
// retries/escalation; the watchdog engine owns scheduling.
//
// RECEIPTS ARE ROW-SIDE (R2 repair, advisor-approved): the episode receipt is a
// queue TRANSITION on the episode's primary obligation row, written BEFORE the
// engine delivers (reserve-before-deliver — the at-most-once contract: a crash
// between reserve and delivery loses that wake recoverably, never duplicates;
// exactly-once is not claimed without an idempotent transport). Durability comes
// from queue-retention's binding active-frontier invariant — transitions of any
// non-terminal qitem are never touched, at any age — so an open park's receipt
// outlives watchdog telemetry pruning by construction, and once the row is
// terminal the obligation is gone and the episode is moot.
//
// One-oracle law (mini-req 2): the parked verdict, held-health classification,
// indeterminate arm, and obligation join all come from diagnoseRigParked — this
// module re-derives nothing and never reads raw per-runtime evidence.

import { createHash } from "node:crypto";
import type { Policy, PolicyJob, PolicyEvaluation } from "./types.js";
import type { WatchdogHistoryEntry } from "../watchdog-history-log.js";
import { qitemId as mintQitemId, type QitemId } from "../qitem-id.js";
import type { SessionName } from "../session-name.js";
import { storedInstantMs } from "../time-values.js";
import { isHeldInputRefusal, legacyIsInteractivePromptRefusalText, type NudgeFailureEvidence } from "../nudge-failure-class.js";
import { isBlockerLive, type QueueRepository } from "../queue-repository.js";
import { isPriorNodeDestination } from "../queue/queue-destination-node.js";

/** Reserve the row-side note only while its obligation is still live. */
export function appendParkedOwnerNote(rows: Pick<QueueRepository, "getById" | "update">, qitemId: QitemId, note: string): { ok: boolean } {
  const row = rows.getById(qitemId);
  if (!row || !isBlockerLive(row.state)) return { ok: false };
  rows.update({ qitemId, actorSession: "watchdog@system", viaDaemonInternal: true, transitionNote: note });
  return { ok: true };
}

/** Recheck current-node open obligations at the send boundary, using the bounded queue listing. */
export function openParkedOwnerIds(rows: Pick<QueueRepository, "list" | "destinationTargetsByIds" | "destinationTargetOf" | "classifyDestinationTarget">, destinationSession: string): QitemId[] {
  const listed = rows.list({ destinationSession, state: ["pending", "in-progress", "blocked"], limit: 500 });
  const targets = rows.destinationTargetsByIds(listed.map((row) => row.qitemId));
  return listed.filter((row) => {
    const target = targets.get(row.qitemId) ?? rows.destinationTargetOf(row.qitemId);
    return !isPriorNodeDestination(rows.classifyDestinationTarget(row.destinationSession, target));
  }).map((row) => row.qitemId);
}

/** Structural view of the shipped SeatParkedDiagnosis (parked-query.ts). */
export interface ParkedSeatDiagnosisView {
  sessionName: SessionName;
  parked: boolean | "indeterminate";
  activity: { value: string; needsInput: { count: number; reason: string | null } };
  obligations: {
    items: { qitemId: QitemId; state: string; summary: string | null }[];
    held: { qitemId: QitemId; healthy: boolean }[];
  };
}

export interface RowTransitionView {
  ts: string;
  transitionNote: string | null;
  /** Who wrote the transition and the row state it records. A view without them can't show that a
   *  row is unchanged, so a repeat wake is never withheld on its account. */
  actorSession?: string;
  state?: string;
  /** The persisted transition order (global across rows); orders changes that share a millisecond. */
  transitionId?: number;
}

export interface ParkedOwnerConsumerDeps {
  /** The shipped rig-scoped diagnosis (diagnoseRigParked), adapter-constructed. */
  diagnoseRig: (rigName: string) => { seats: ParkedSeatDiagnosisView[] } | null;
  /** Telemetry — used ONLY to reconcile recent delivery outcomes onto rows
   *  (immediate horizon); NEVER as episode state. */
  history: {
    listForJob: (jobId: string, limit: number) => WatchdogHistoryEntry[];
    countForJob: (jobId: string) => number;
  };
  /** The durable row-side surfaces (queue repository, adapter-wired). */
  rows: {
    listTransitions: (qitemId: QitemId) => RowTransitionView[];
    /** State-preserving note append; ok:false when the row is terminal or missing
     *  (the last guard of the delivery boundary). */
    appendNote: (qitemId: QitemId, note: string) => { ok: boolean };
    /** Lands a failed wake in the ladder's native vocabulary (last_nudge_result), with the typed evidence its class is decided by. */
    recordNudgeResult: (qitemId: QitemId, result: string, failure: NudgeFailureEvidence) => void;
    /** FRESH open-obligation ids for a seat at the send boundary (B1 recheck). */
    listOpenIds: (destinationSession: string) => string[];
    /** Existing delivery/recovery ownership; does not change the parked diagnosis. */
    recoveryOwnsWake?: (qitemId: QitemId) => boolean;
  };
  /** The seat's live occupant generation, null when unknown. A delivered wake makes a repeat wait only
   *  for the occupant it reached, so without this reader every repeat is sent as on main. */
  occupantGeneration?: (sessionName: SessionName) => string | null;
}

export const PARKED_OWNER_POLICY_NAME = "parked-owner-consumer";

/** Stable per-rig registration anchor: member@rig shape, policy name as slug. */
export function makeRigAnchor(rigName: string): string {
  return `${PARKED_OWNER_POLICY_NAME}@${rigName}`;
}

export function rigFromAnchor(targetSession: string): string {
  return targetSession.startsWith(`${PARKED_OWNER_POLICY_NAME}@`)
    ? targetSession.slice(PARKED_OWNER_POLICY_NAME.length + 1)
    : targetSession;
}

// ── The row-note contract (stable prefixes; parsed here and queried by the S01
//    ladder arm via the NUDGE_FAIL prefix on last_nudge_result) ──
export const RESERVE_PREFIX = "parked-owner wake reserved:";
export const CLOSE_PREFIX = "parked-owner episode closed:";
export const REFUSED_PREFIX = "parked-owner wake delivery refused:";
export const FAILED_PREFIX = "parked-owner wake delivery failed:";
/** The engine reported the wake delivered. Only a delivered wake can make a later repeat wait. */
export const DELIVERED_PREFIX = "parked-owner wake delivered:";
export const NUDGE_FAIL_PREFIX = "failed: parked-owner wake delivery";

/** A wake the seat refused because it was holding input: the transport's typed reason, `target_needs_input`, for every variant
 *  (an interactive prompt, a runner holding a paste, a staged text it could not confirm), never a word in the error text
 *  (workspaces-tb12y, exec-cos ruling Q1). A history row recorded before the typed reason was kept has only the text, and keeps
 *  the rule it had: the interactive-prompt refusal text (ruling condition 3). A generic failed delivery is never refused. */
function isRefusedWake(transportReason: unknown, deliveryReason: string): boolean {
  if (typeof transportReason === "string") return isHeldInputRefusal(transportReason);
  return legacyIsInteractivePromptRefusalText(deliveryReason);
}

/** The typed evidence a failed wake is classed by; a legacy history row (no typed reason) carries its text instead. */
function failureEvidenceOf(transportReason: unknown, deliveryReason: string): NudgeFailureEvidence {
  return typeof transportReason === "string" ? { transportReason } : { legacyText: deliveryReason };
}

function idsHashOf(sortedIds: string[]): string {
  return createHash("sha256").update(sortedIds.join(",")).digest("hex").slice(0, 16);
}

/** The occupant generation a reserve note recorded, or null when it recorded none. */
function generationOfNote(note: string): string | null {
  return (/; generation ([^;\s]+);/.exec(note))?.[1] ?? null;
}

/** The key sits immediately after the prefix, delimited by ';', ' (' or EOL —
 *  anchored on the prefix so body words can never masquerade as the key. */
function keyOfNote(note: string): string | null {
  for (const prefix of [RESERVE_PREFIX, CLOSE_PREFIX, REFUSED_PREFIX, FAILED_PREFIX, DELIVERED_PREFIX]) {
    if (!note.startsWith(prefix)) continue;
    const rest = note.slice(prefix.length).trim();
    const m = /^([^;()]+?)(?:;|\s*\(|$)/.exec(rest);
    return m?.[1]?.trim() ?? null;
  }
  return null;
}

interface RowEpisodeState {
  openKey: string | null;
  refused: boolean;
  nextOrdinal: number;
  /** This seat's last reserve for the set, open or closed, when that wake is recorded as delivered (a
   *  reserve alone isn't proof of delivery) to the seat's current occupant. Null otherwise, or before
   *  its first wake. */
  lastDelivered: { ts: string; transitionId?: number | undefined } | null;
}

/** Derive the episode state for one idsHash from the primary row's transitions.
 *  Open = a reserve note whose key has no later close note. FAILED annotates but
 *  does not close (the ladder owns the failure; the consumer never re-attempts).
 *  REFUSED marks the refusal cell for as long as the episode stays open. */
function rowEpisode(transitions: RowTransitionView[], idsHash: string, seat: string, generation: string | null): RowEpisodeState {
  const closed: Set<string> = new Set();
  const refusedKeys: Set<string> = new Set();
  const failedKeys: Set<string> = new Set();
  const deliveredKeys: Set<string> = new Set();
  let openKey: string | null = null;
  let lastKey: string | null = null;
  let lastGeneration: string | null = null;
  let lastReserve: { ts: string; transitionId?: number | undefined } | null = null;
  let reserves = 0;
  // listTransitions returns oldest-first; walk newest-first.
  for (let i = transitions.length - 1; i >= 0; i--) {
    const t = transitions[i];
    if (!t) continue;
    const note = t.transitionNote ?? "";
    const key = keyOfNote(note);
    if (!key) continue;
    if (note.startsWith(CLOSE_PREFIX)) closed.add(key);
    else if (note.startsWith(REFUSED_PREFIX)) refusedKeys.add(key);
    else if (note.startsWith(FAILED_PREFIX)) failedKeys.add(key);
    else if (note.startsWith(DELIVERED_PREFIX)) deliveredKeys.add(key);
    else if (note.startsWith(RESERVE_PREFIX) && key.includes(`|${idsHash}#`)) {
      reserves += 1;
      // A wake belongs to the seat and the occupant it reached: a row handed to another seat keeps its
      // set hash, and a new occupant keeps the seat's session name.
      if (!key.startsWith(`${seat}|`)) continue;
      const reserveGeneration = generationOfNote(note);
      if (lastKey === null) { lastKey = key; lastGeneration = reserveGeneration; lastReserve = { ts: t.ts, transitionId: t.transitionId }; }
      // Another known occupant's open episode isn't this one's. An unknown generation still dedupes.
      const otherOccupant = generation !== null && reserveGeneration !== null && reserveGeneration !== generation;
      if (openKey === null && !closed.has(key) && !otherOccupant) openKey = key;
    }
  }
  // Only a delivery to this same known occupant can make a repeat wait.
  const delivered = lastKey !== null && deliveredKeys.has(lastKey) && !refusedKeys.has(lastKey) && !failedKeys.has(lastKey)
    && generation !== null && lastGeneration === generation;
  return { openKey, refused: openKey !== null && refusedKeys.has(openKey), nextOrdinal: reserves + 1, lastDelivered: delivered ? lastReserve : null };
}

/** Whether a transition's stored time is at or before the reserve's, both read through the mint; false when either is unreadable. */
function atOrBeforeReserve(ts: string, reserveTs: string): boolean {
  const at = storedInstantMs(ts);
  const reserve = storedInstantMs(reserveTs);
  return at !== null && reserve !== null && at <= reserve;
}

/** Whether what the seat holds changed after `since`: on any of the rows, a transition by the seat
 *  itself or a state change. Notes by other seats and system bookkeeping (this consumer's own
 *  reserve and close notes) aren't changes. A transition the view can't attribute counts as one, and
 *  so does a state with no baseline state to compare it with. */
function changedSince(listTransitions: (qitemId: QitemId) => RowTransitionView[], ids: QitemId[], seat: string, since: { ts: string; transitionId?: number | undefined }): boolean {
  for (const id of ids) {
    let prior: string | undefined;
    for (const t of listTransitions(id)) {
      // The reserve and everything before it set the baseline state. Transition order decides when the
      // view carries it, since two transitions can share a millisecond.
      // Without transition ids the times decide, on their Instants (workspaces-hxz2 S21): SQLite's UTC text sorts before any ISO time on
      // its day. A time the mint cannot read is not at or before the reserve, so the transition counts as a change.
      const atOrBefore = since.transitionId !== undefined && t.transitionId !== undefined ? t.transitionId <= since.transitionId : atOrBeforeReserve(t.ts, since.ts);
      if (atOrBefore) { prior = t.state; continue; }
      if (t.actorSession === undefined || t.state === undefined || t.actorSession === seat) return true;
      if (prior !== t.state) return true;
    }
  }
  return false;
}

/** Every open reserve key on a row, across all obligation-set hashes — the set a
 *  not-parked observation must close. */
function openKeysOnRow(transitions: RowTransitionView[]): string[] {
  const closed: Set<string> = new Set();
  const open: string[] = [];
  for (let i = transitions.length - 1; i >= 0; i--) {
    const t = transitions[i];
    if (!t) continue;
    const note = t.transitionNote ?? "";
    const key = keyOfNote(note);
    if (!key) continue;
    if (note.startsWith(CLOSE_PREFIX)) closed.add(key);
    else if (note.startsWith(RESERVE_PREFIX) && !closed.has(key) && !open.includes(key)) open.push(key);
  }
  return open;
}

/** Open positive refusals and the exact obligation set reserved before delivery. */
export function openPromptRefusals(transitions: RowTransitionView[]): { key: string; ids: string[]; refusedAt: string }[] {
  return openKeysOnRow(transitions).flatMap(key => {
    const refusal = transitions.find(t => t.transitionNote?.startsWith(REFUSED_PREFIX) && keyOfNote(t.transitionNote) === key);
    if (!refusal) return [];
    const reserve = transitions.find(t => t.transitionNote?.startsWith(RESERVE_PREFIX) && keyOfNote(t.transitionNote) === key);
    const ids = reserve?.transitionNote?.split("; obligations ")[1]?.split(",") ?? [];
    return [{ key, ids, refusedAt: refusal.ts }];
  });
}

export function makeParkedOwnerConsumerPolicy(deps: ParkedOwnerConsumerDeps): Policy {
  const evaluateSync = (job: PolicyJob): PolicyEvaluation => {
      const rigName = rigFromAnchor(job.target.session);
      const d = deps.diagnoseRig(rigName);
      if (!d) {
        return { action: "skip", reason: "indeterminate-not-parked", notes: { rig: rigName } };
      }

      // B2 reconciliation (bounded, immediate horizon): land recent delivery
      // outcomes onto the reserved rows. Refusals mark the refusal cell; generic
      // failures enter the ladder's native vocabulary via last_nudge_result.
      // The episode stays OPEN either way — the consumer never re-attempts.
      // A delivered wake is recorded too: only that lets a later repeat for the same set wait.
      const recent = deps.history.listForJob(job.jobId, Math.min(deps.history.countForJob(job.jobId), 25));
      const rowTransitions: Map<string, RowTransitionView[]> = new Map();
      for (const e of recent) {
        if (e.outcome !== "sent" || !e.deliveryStatus) continue;
        const n = e.evaluationNotes ?? {};
        const key = typeof n["episodeKey"] === "string" ? (n["episodeKey"]) : null;
        const primary = typeof n["primaryRow"] === "string" ? mintQitemId(n["primaryRow"]) : null;
        if (!key || !primary) continue;
        let transitions = rowTransitions.get(primary);
        if (!transitions) {
          transitions = deps.rows.listTransitions(primary);
          rowTransitions.set(primary, transitions);
        }
        const alreadyRecorded = transitions.some((t) => {
          const note = t.transitionNote ?? "";
          return (note.startsWith(REFUSED_PREFIX) || note.startsWith(FAILED_PREFIX) || note.startsWith(DELIVERED_PREFIX)) && keyOfNote(note) === key;
        });
        if (alreadyRecorded) continue;
        rowTransitions.delete(primary);
        if (e.deliveryStatus === "ok") {
          deps.rows.appendNote(primary, `${DELIVERED_PREFIX} ${key}`);
          continue;
        }
        const rawReason = n["deliveryReason"] ?? e.deliveryStatus;
        const reason = typeof rawReason === "string"
          ? rawReason
          : typeof rawReason === "number" || typeof rawReason === "boolean" || typeof rawReason === "bigint"
            ? String(rawReason)
            : JSON.stringify(rawReason);
        const transportReason = n["transportReason"];
        if (isRefusedWake(transportReason, reason)) {
          deps.rows.appendNote(primary, `${REFUSED_PREFIX} ${key}; ${reason}`);
        } else {
          deps.rows.appendNote(primary, `${FAILED_PREFIX} ${key}; ${reason}`);
          deps.rows.recordNudgeResult(primary, `${NUDGE_FAIL_PREFIX} — ${reason}`, failureEvidenceOf(transportReason, reason));
        }
      }

      const closures: string[] = [];
      const skipped: { seat: string; why: string }[] = [];
      const seats = [...d.seats].sort((a, b) => a.sessionName.localeCompare(b.sessionName));

      for (const seat of seats) {
        if (seat.parked === "indeterminate") {
          skipped.push({ seat: seat.sessionName, why: "indeterminate-not-parked" });
          continue;
        }
        const knownRows = [
          ...seat.obligations.items.map((r) => r.qitemId),
          ...seat.obligations.held.map((h) => h.qitemId),
        ].filter((v, i, a) => a.indexOf(v) === i);

        if (!seat.parked) {
          // The episode ends when the seat reads not-parked: close every open
          // reserve key on the seat's rows, durably, on this pass (bounded —
          // one close note per open key, never a write per clean scan).
          for (const qitemId of knownRows) {
            for (const key of openKeysOnRow(deps.rows.listTransitions(qitemId))) {
              deps.rows.appendNote(qitemId, `${CLOSE_PREFIX} ${key} (seat resumed)`);
              if (!closures.includes(key)) closures.push(key);
            }
          }
          continue;
        }

        // Whole diagnosis inherited: open items PLUS unhealthy HELD rows.
        const ids = [
          ...seat.obligations.items.map((r) => r.qitemId),
          ...seat.obligations.held.filter((h) => !h.healthy).map((h) => h.qitemId),
        ]
          .filter((v, i, a) => a.indexOf(v) === i)
          .sort();
        if (ids.length === 0) {
          skipped.push({ seat: seat.sessionName, why: "no-park-driving-obligation" });
          continue;
        }

        // S16 composition: usage-limit parks belong to S16's timed wake.
        const niReason = seat.activity.needsInput.reason ?? "";
        if (/usage.?limit/i.test(niReason)) {
          skipped.push({ seat: seat.sessionName, why: "usage-limit-defer-s16" });
          continue;
        }

        // B1 — the delivery-boundary recheck: re-read the seat's open rows NOW;
        // an obligation closed after diagnosis must not be named or woken.
        const fresh = new Set(deps.rows.listOpenIds(seat.sessionName));
        const namedIds = ids.filter((id) => fresh.has(id) && !deps.rows.recoveryOwnsWake?.(id));
        const primaryRow = namedIds[0];
        if (primaryRow === undefined) {
          skipped.push({ seat: seat.sessionName, why: ids.some(id => fresh.has(id)) ? "recovery-already-owns-wake" : "obligation-closed-between-derive-and-wake" });
          continue;
        }

        const idsHash = idsHashOf(namedIds);
        const generation = deps.occupantGeneration?.(seat.sessionName) ?? null;
        const ep = rowEpisode(deps.rows.listTransitions(primaryRow), idsHash, seat.sessionName, generation);
        if (ep.openKey !== null) {
          skipped.push({
            seat: seat.sessionName,
            why: ep.refused ? "destination-refused-interactive-prompt" : "already-woken-this-episode",
          });
          continue;
        }
        // After a wake for the same set, no repeat until the seat writes to one of its rows or one
        // changes state. A "(seat resumed)" close alone isn't that: any turn the seat takes writes it.
        if (ep.lastDelivered !== null && !changedSince(deps.rows.listTransitions, namedIds, seat.sessionName, ep.lastDelivered)) {
          skipped.push({ seat: seat.sessionName, why: "unchanged-since-last-wake" });
          continue;
        }

        // B4 — reserve BEFORE the engine delivers: the durable receipt is this
        // transition; a terminal race at the row is the final honest guard.
        const episodeKey = `${seat.sessionName}|${idsHash}#${String(ep.nextOrdinal)}`;
        const reserved = deps.rows.appendNote(
          primaryRow,
          `${RESERVE_PREFIX} ${episodeKey}; ${generation === null ? "" : `generation ${generation}; `}obligations ${namedIds.join(",")}`,
        );
        if (!reserved.ok) {
          skipped.push({ seat: seat.sessionName, why: "obligation-closed-between-derive-and-wake" });
          continue;
        }

        const message =
          `You are parked (arbitrated: idle at prompt) while holding ${String(namedIds.length)} open ` +
          `obligation${namedIds.length === 1 ? "" : "s"}: ${namedIds.join(", ")}. ` +
          `Resume the work or update each row honestly (close, park-with-wake, or hand off). ` +
          `Once this wake is delivered, this check won't wake you again for these same rows until you update one of them or one changes state. ` +
          `After a wake that failed, was refused or has no recorded outcome, it wakes you again the next time you park. ` +
          `Held rows stay listed in rig view show held; for a claimed in-progress row, the wake-or-escalate ladder also retries a failed wake.`;
        return {
          action: "send",
          target: { session: seat.sessionName },
          message,
          notes: {
            episodeKey,
            episodeSeat: seat.sessionName,
            idsHash,
            primaryRow,
            obligations: namedIds,
            evidence: "arbitrated-idle-at-prompt",
            episodeClosures: closures,
            skippedSeats: skipped,
          },
        };
      }

      if (closures.length > 0) {
        return { action: "skip", reason: "episode-ended", notes: { episodeClosures: closures, skippedSeats: skipped } };
      }
      if (skipped.length > 0) {
        return { action: "skip", reason: "all-parked-owners-deferred", notes: { skippedSeats: skipped } };
      }
      return { action: "skip", reason: "no-parked-owner", notes: { rig: rigName } };
  };

  return {
    name: PARKED_OWNER_POLICY_NAME,
    evaluate(job: PolicyJob): Promise<PolicyEvaluation> {
      try {
        return Promise.resolve(evaluateSync(job));
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error(String(err)));
      }
    },
  };
}
