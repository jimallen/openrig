import type { Migration } from "../migrate.js";

/** workspaces-tb12y (43k2 F507): the class of a failed wake, stored when the failure is written
 *  (domain/nudge-failure-class.ts) instead of being read out of the result text on every listing.
 *
 * Backfill (exec-cos ruling, option A): a row that already holds a recorded failure (`failed:` prefix) and no class gets one,
 * once, from the words the old classifier looked for, so its listing does not change. Two rules:
 * - text containing 'not found' -> permanent-topology;
 * - text containing 'interactive prompt', 'timeout' or 'timed out' -> transient;
 * - anything else -> unknown.
 * The prefix is compared exactly (`substr(...) = 'failed:'`), because LIKE is case-insensitive and the old classifier's
 * `startsWith("failed:")` was not. The word tests use LIKE, which is ASCII-case-insensitive as the old regex's /i flag was; it
 * differs from the old regex only at word boundaries and spacing (`timeouts`, `time out`, `timedout`, `cannot found`);
 * test/queue-nudge-failure-class-migration.test.ts lists each difference with a fixture.
 *
 * Idempotent: only rows whose class is NULL are written, so a second run changes nothing. A class written by the daemon after
 * this migration is never overwritten. Rows without a recorded failure keep NULL, as the old classifier returned null for them.
 */
export const queueNudgeFailureClassSchema: Migration = {
  name: "155_queue_nudge_failure_class.sql",
  sql: `
    ALTER TABLE queue_items ADD COLUMN last_nudge_failure_class TEXT;
    UPDATE queue_items SET last_nudge_failure_class = CASE
        WHEN last_nudge_result LIKE '%not found%' THEN 'permanent-topology'
        WHEN last_nudge_result LIKE '%interactive prompt%' OR last_nudge_result LIKE '%timeout%' OR last_nudge_result LIKE '%timed out%' THEN 'transient'
        ELSE 'unknown'
      END
      WHERE substr(last_nudge_result, 1, 7) = 'failed:' AND last_nudge_failure_class IS NULL;
  `,
};
