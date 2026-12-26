import type { QueueItems, QueueRecoveryCandidate } from "../queue-items.js";
import { createHash } from "node:crypto";
import type { QueueTransitions } from "../queue-transition-log.js";
import { qitemId as mintQitemId, type QitemId } from "../qitem-id.js";
import { storedInstantMs } from "../time-values.js";

/** `a` is a later moment than `b`, both stored times read through the mint; false when either cannot be read. */
function laterThan(a: string | null | undefined, b: string): boolean {
  const am = storedInstantMs(a), bm = storedInstantMs(b);
  return am !== null && bm !== null && am > bm;
}

/** Common provenance on existing diagnostic queue rows, never a second ledger.
 * Both deadline and delivery detectors consult the same recovery disposition. */
export const recoveryTag = (qitemId: QitemId): string => `recovery-for:${qitemId}`;
type RecoveryItems = Pick<QueueItems, "recoveryCandidatesOf" | "failedWakeAttemptOf">;
export function recoveryId(items: RecoveryItems, transitions: Pick<QueueTransitions, "lastMeaningfulOf">, qitemId: QitemId): QitemId {
  return mintQitemId(`qitem-recovery-${createHash("sha256").update(JSON.stringify([qitemId, transitions.lastMeaningfulOf(qitemId)?.id ?? null, items.failedWakeAttemptOf(qitemId)?.text ?? null])).digest("hex").slice(0, 16)}`);
}
/** A recovery row found by the text of its tags only, because the tags column is not readable JSON (OF-143). It still exists
 * and still holds the link, so it is not "no recovery": every caller reads the row by id next (which names it) and leaves the
 * original alone, instead of retrying, exhausting or re-opening a finding on a guess. A row whose tags were overwritten so
 * that the quoted link text is gone cannot be found here at all (the same residual as OF-147's tags overwrite). */
export interface QueueRecoveryRef { qitemId: QitemId; state: string; unreadable?: true }
const OPEN_STATES = ["pending", "in-progress", "blocked"];
type RecoveryCandidate = QueueRecoveryCandidate;
/** Active rows first, then readable instants newest first; unreadable times last, with ID as tie-breaker. */
function bestRecovery(rows: RecoveryCandidate[]): RecoveryCandidate | undefined {
  return rows.sort((a, b) => {
    const active = Number(OPEN_STATES.includes(b.state)) - Number(OPEN_STATES.includes(a.state));
    if (active !== 0) return active;
    const aTime = storedInstantMs(a.updatedAt.text), bTime = storedInstantMs(b.updatedAt.text);
    if (aTime === null && bTime !== null) return 1;
    if (aTime !== null && bTime === null) return -1;
    if (aTime !== null && bTime !== null && aTime !== bTime) return bTime - aTime;
    return a.qitemId < b.qitemId ? 1 : a.qitemId > b.qitemId ? -1 : 0;
  })[0];
}
export function findQueueRecovery(items: RecoveryItems, transitions: Pick<QueueTransitions, "lastMeaningfulOf">, qitemId: QitemId): QueueRecoveryRef | null {
  const tag = recoveryTag(qitemId);
  // The store may answer the readable lookup with the preferred row alone (migration 160 keys it in this order); the order is stated here.
  const row = bestRecovery(items.recoveryCandidatesOf(tag, true));
  // Only inspect damaged tags if no readable open recovery owns the continuation.
  const damaged = row && OPEN_STATES.includes(row.state) ? undefined : bestRecovery(items.recoveryCandidatesOf(tag, false));
  // A closed disposition stops counting once the original changed after it (shared with the readable case).
  const current = (candidate: RecoveryCandidate): boolean => {
    if (OPEN_STATES.includes(candidate.state)) return true;
    const changed = transitions.lastMeaningfulOf(qitemId);
    const disposition = transitions.lastMeaningfulOf(candidate.qitemId);
    // workspaces-8vpk S16: times compare as Instants read through the mint; a time it cannot read is never "after" (as NaN was).
    return !(Boolean(changed && disposition && changed.id > disposition.id) || laterThan(changed?.at.text, candidate.updatedAt.text) || laterThan(items.failedWakeAttemptOf(qitemId)?.text, candidate.updatedAt.text));
  };
  if (row && OPEN_STATES.includes(row.state)) return { qitemId: row.qitemId, state: row.state };
  if (damaged && current(damaged)) return { qitemId: damaged.qitemId, state: damaged.state, unreadable: true };
  if (row && current(row)) return { qitemId: row.qitemId, state: row.state };
  return null;
}
