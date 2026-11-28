import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import type { QueueTransitions } from "./queue-transition-log.js";
import { qitemId as mintQitemId, type QitemId } from "./qitem-id.js";
import { storedInstantMs } from "./time-values.js";

/** `a` is a later moment than `b`, both stored times read through the mint; false when either cannot be read. */
function laterThan(a: string | null | undefined, b: string): boolean {
  const am = storedInstantMs(a), bm = storedInstantMs(b);
  return am !== null && bm !== null && am > bm;
}

/** Common provenance on existing diagnostic queue rows, never a second ledger.
 * Both deadline and delivery detectors consult the same recovery disposition. */
export const recoveryTag = (qitemId: QitemId): string => `recovery-for:${qitemId}`;
function failedAttempt(db: Database.Database, qitemId: QitemId): string | null {
  // A typing-guard refusal (retained:) is newer evidence about the original
  // obligation exactly like a failed nudge: a wake WAS offered after the
  // recovery disposition was written (#344). Without this arm the refusal was
  // invisible here — ladder attempt markers never count as meaningful
  // transitions — so a terminal recovery stayed fresh forever and suppressed
  // the unclaimed baton's retry path.
  return (db.prepare("SELECT last_nudge_attempt AS at FROM queue_items WHERE qitem_id = ? AND (last_nudge_result LIKE 'failed:%' OR last_nudge_result LIKE 'retained:%')").get(qitemId) as { at: string | null } | undefined)?.at ?? null;
}
export function recoveryId(db: Database.Database, transitions: Pick<QueueTransitions, "lastMeaningfulOf">, qitemId: QitemId): QitemId {
  return mintQitemId(`qitem-recovery-${createHash("sha256").update(JSON.stringify([qitemId, transitions.lastMeaningfulOf(qitemId)?.id ?? null, failedAttempt(db, qitemId)])).digest("hex").slice(0, 16)}`);
}
/** Rows whose tag text could hold a recovery tag: valid JSON stores a string verbatim or with
 * backslash escapes, so this superset loses no exact match. It repeats the first group of
 * idx_queue_items_recovery_tags' WHERE clause (migration 099) byte for byte, which is what lets the
 * planner read that small index instead of scanning and parsing every row. */
const RECOVERY_TAG_ROWS = `(tags LIKE '%"recovery-for:%' OR tags LIKE '%\\%')`;

/** A recovery row found by the text of its tags only, because the tags column is not readable JSON (OF-143). It still exists
 * and still holds the link, so it is not "no recovery": every caller reads the row by id next (which names it) and leaves the
 * original alone, instead of retrying, exhausting or re-opening a finding on a guess. A row whose tags were overwritten so
 * that the quoted link text is gone cannot be found here at all (the same residual as OF-147's tags overwrite). */
export interface QueueRecoveryRef { qitemId: QitemId; state: string; unreadable?: true }
const OPEN_STATES = ["pending", "in-progress", "blocked"];
type RecoveryCandidate = { qitem_id: QitemId; state: string; ts_updated: string };
/** Older recovery rows can hold UTC ISO seconds without a fraction. Normalize only that exact spelling through the stored-time mint. */
function recoveryInstantMs(text: string): number | null {
  const normalized = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(text) ? `${text.slice(0, -1)}.000Z` : text;
  return storedInstantMs(normalized);
}
/** Active rows first, then readable instants newest first; unreadable times last, with ID as tie-breaker. */
function bestRecovery(rows: RecoveryCandidate[]): RecoveryCandidate | undefined {
  return rows.sort((a, b) => {
    const active = Number(OPEN_STATES.includes(b.state)) - Number(OPEN_STATES.includes(a.state));
    if (active !== 0) return active;
    const aTime = recoveryInstantMs(a.ts_updated), bTime = recoveryInstantMs(b.ts_updated);
    if (aTime === null && bTime !== null) return 1;
    if (aTime !== null && bTime === null) return -1;
    if (aTime !== null && bTime !== null && aTime !== bTime) return bTime - aTime;
    return a.qitem_id < b.qitem_id ? 1 : a.qitem_id > b.qitem_id ? -1 : 0;
  })[0];
}
export function findQueueRecovery(db: Database.Database, transitions: Pick<QueueTransitions, "lastMeaningfulOf">, qitemId: QitemId): QueueRecoveryRef | null {
  const tag = recoveryTag(qitemId);
  // Both lookups retain migration 099's index; candidate order is decided from stored Instants.
  const row = bestRecovery(db.prepare(`SELECT qitem_id, state, ts_updated FROM queue_items
    WHERE ${RECOVERY_TAG_ROWS} AND json_valid(tags) AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)
    `)
    .all(tag) as RecoveryCandidate[]);
  // A READABLE open recovery owns the continuation whatever else exists. Otherwise a recovery whose tags are damaged is looked
  // for by the quoted link text (instr: exact, no wildcards, so recovery-for:a never matches recovery-for:ab): it must not read
  // as absent. Same index (its WHERE term is repeated), and only rows whose tag text could carry a recovery tag are parsed.
  const damaged = row && OPEN_STATES.includes(row.state) ? undefined : bestRecovery(db.prepare(`SELECT qitem_id, state, ts_updated FROM queue_items
    WHERE ${RECOVERY_TAG_ROWS} AND NOT json_valid(tags) AND instr(tags, '"' || ? || '"') > 0
    `)
    .all(tag) as RecoveryCandidate[]);
  // A closed disposition stops counting once the original changed after it (shared with the readable case).
  const current = (candidate: RecoveryCandidate): boolean => {
    if (OPEN_STATES.includes(candidate.state)) return true;
    const changed = transitions.lastMeaningfulOf(qitemId);
    const disposition = transitions.lastMeaningfulOf(candidate.qitem_id);
    // workspaces-8vpk S16: times compare as Instants read through the mint; a time it cannot read is never "after" (as NaN was).
    return !((changed && disposition && changed.id > disposition.id) || laterThan(changed?.at, candidate.ts_updated) || laterThan(failedAttempt(db, qitemId), candidate.ts_updated));
  };
  if (row && OPEN_STATES.includes(row.state)) return { qitemId: row.qitem_id, state: row.state };
  if (damaged && current(damaged)) return { qitemId: damaged.qitem_id, state: damaged.state, unreadable: true };
  if (row && current(row)) return { qitemId: row.qitem_id, state: row.state };
  return null;
}
