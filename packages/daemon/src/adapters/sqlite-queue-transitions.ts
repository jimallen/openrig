import type Database from "better-sqlite3";
import { safeSqliteInteger, SqliteNumericUnavailableError } from "./sqlite-safe-integer.js";
import type { ClosureReason } from "../domain/hot-potato-enforcer.js";
import { archiveWhereClause } from "../domain/rig-repository.js";
import { qitemId as mintQitemId, type QitemId } from "../domain/qitem-id.js";
import { BOOKKEEPING_ACTORS, isClaimNote, isClaimStep } from "../domain/queue/queue-waiting.js";
import { instantOf, storedInstantOf, storedTimeOf, type Instant, type StoredTime, type TimeText } from "../domain/time-values.js";
import { storedDayCeiling, storedDayFloor } from "../domain/sqlite-time.js";
import { isLiveWorkflowInstanceStatus } from "../domain/workflow/ports.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";
import {
  CONTINUATION_MARKER,
  inTransitionWindow,
  OWNER_NOTIFICATION_LEVELS,
  projectRecentTransitions,
  storedTransitionInstant,
  type OwnerNotificationLevel,
  type FirstQueueTransition,
  type LastQueueTransition,
  type StoryTransition,
  type QueueActivityRow,
  type QueueLadderMarker,
  type QueueTransition,
  type QueueTransitionInput,
  type ReviewSettledCandidate,
  type QueueTransitions,
  type RetentionTransitionCandidate,
  type RecentQueueTransition,
  type RecentQueueTransitionFact,
  type RecentQueueTransitionScope,
  type TouchedQitem,
} from "../domain/queue-transition-log.js";

interface QueueTransitionRow {
  transition_id: number;
  qitem_id: QitemId;
  ts: string;
  state: string;
  transition_note: string | null;
  actor_session: string;
  closure_reason: string | null;
  closure_target: string | null;
  identity_provenance?: string | null;
  owner_notification_kind?: string | null;
  owner_notification_level?: string | null;
}

interface RecentQueueTransitionRow {
  transition_id: number;
  qitem_id: QitemId;
  ts: string;
  state: string;
  actor_session: string;
  closure_reason: string | null;
  closure_target: string | null;
  tags: string | null;
  summary: string | null;
  previous_state: string | null;
  destination_session: string;
  source_session: string;
  identity_provenance: string | null;
}

/** The stored statuses of the workflow instances holding a qitem (a json_group_array). A status that is not a string (a NULL column) is passed on as
 *  its text, which no liveness rule knows, so the queue keeps what it holds. */
function frontierHolderStatusesOf(holders: string): string[] {
  const parsed: unknown = JSON.parse(holders);
  if (!Array.isArray(parsed)) throw new Error("retention candidate: frontier holders are not a JSON array");
  return parsed.map((status: unknown) => (typeof status === "string" ? status : String(status)));
}

/** SQLite adapter for the queue's append-only transition log (queue_transitions and its archive). SQL moved verbatim from QueueTransitionLog. */
export class SqliteQueueTransitions implements QueueTransitions {
  retentionCandidates(states: readonly string[], dayCeiling: string): Iterable<RetentionTransitionCandidate> {
    const placeholders = Array.from({ length: states.length }, () => "?").join(", ");
    // Reports the status of every workflow instance whose current frontier names the qitem; whether one is live is the domain's decision
    // (archivableQitems, workspaces-pocg.34 F615), not this query's.
    const candidates = this.db.prepare(`SELECT q.qitem_id AS qitemId,
              (SELECT json_group_array(json_array(t.transition_id, t.ts)) FROM queue_transitions t WHERE t.qitem_id = q.qitem_id) AS trail,
              (SELECT json_group_array(wi.status) FROM workflow_instances wi
                WHERE wi.current_frontier_json LIKE '%"' || q.qitem_id || '"%') AS holders
         FROM queue_items q
        WHERE q.state IN (${placeholders})
          AND (SELECT MAX(t.ts) FROM queue_transitions t WHERE t.qitem_id = q.qitem_id) < ?`);
    return (function* (): Iterable<RetentionTransitionCandidate> {
      for (const row of candidates.iterate(...states, dayCeiling) as Iterable<{ qitemId: string; trail: string; holders: string }>) {
        const trail = JSON.parse(row.trail) as [number, string][];
        yield {
          qitemId: mintQitemId(row.qitemId),
          trail: trail.map(([id, ts]) => [safeSqliteInteger(id, "queue_transitions.transition_id"), ts]),
          frontierHolderStatuses: frontierHolderStatusesOf(row.holders),
        };
      }
    })();
  }

  /** The workflow's liveness rule, for the queue's live-frontier exclusion (the queue does not import the workflow domain; this adapter wires it). */
  isLiveWorkflowStatus(status: string): boolean {
    return isLiveWorkflowInstanceStatus(status);
  }

  retentionTransitionCount(): number {
    return (this.db.prepare("SELECT count(*) AS total FROM queue_transitions").get() as { total: number }).total;
  }

  private readonly db: Database.Database;
  /** P21 §4: detected once — a curated-migration test DB (or a pre-067 daemon) may lack the
   *  era-stamp column, so the writer degrades (omits it) instead of throwing. */
  private readonly hasIdentityProvenanceColumn: boolean;
  private readonly hasOwnerNotificationColumns: boolean;
  /** The live log table exists (a curated-migration test DB may lack it, as execution-view's hasTable guard assumed). */
  private readonly hasLiveTable: boolean;
  private readonly historySource: string;

  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
    const columns = new Set(
      (this.db.prepare("PRAGMA table_info(queue_transitions)").all() as { name: string }[]).map((c) => c.name),
    );
    this.hasLiveTable = columns.size > 0;
    this.hasIdentityProvenanceColumn = columns.has("identity_provenance");
    this.hasOwnerNotificationColumns = columns.has("owner_notification_kind") && columns.has("owner_notification_level");
    // One explicit projection for all history readers, including old nullable schemas.
    // SELECT * cannot union the archive's extra archived_at column with the live table.
    const fields = ["transition_id", "qitem_id", "ts", "state", "transition_note", "actor_session",
      "closure_reason", "closure_target", "identity_provenance", "owner_notification_kind", "owner_notification_level"];
    const archiveColumns = new Set(
      (db.prepare("PRAGMA table_info(queue_transitions_archive)").all() as { name: string }[]).map((c) => c.name),
    );
    const sources = ([
      ["queue_transitions", columns],
      ["queue_transitions_archive", archiveColumns],
    ] as const).flatMap(([table, available]) => {
      if (available.size === 0) return [];
      return [`SELECT ${fields.map((field) => available.has(field) ? field : `NULL AS ${field}`).join(", ")} FROM ${table}`];
    });
    this.historySource = `(${sources.join(" UNION ALL ")})`;
  }

  archiveSelected(ids: readonly QitemId[], archivedAt: TimeText): number {
    if (ids.length === 0) return 0;
    const activeColumns = new Set(
      (this.db.prepare("PRAGMA table_info(queue_transitions)").all() as { name: string }[]).map((row) => row.name),
    );
    const archiveColumns = new Set(
      (this.db.prepare("PRAGMA table_info(queue_transitions_archive)").all() as { name: string }[]).map((row) => row.name),
    );
    if (activeColumns.has("identity_provenance") && !archiveColumns.has("identity_provenance")) {
      throw new Error("queue-retention: archive lacks identity_provenance; apply migrations before archiving");
    }
    const identityColumn = activeColumns.has("identity_provenance") ? ", identity_provenance" : "";
    const carriesOwnerNotification = ["owner_notification_kind", "owner_notification_level"]
      .every((column) => activeColumns.has(column) && archiveColumns.has(column));
    const ownerInsert = carriesOwnerNotification ? ", owner_notification_kind, owner_notification_level" : "";
    const ownerSelect = carriesOwnerNotification ? ", owner_notification_kind, owner_notification_level" : "";
    const selectRows = this.db.prepare(
      `INSERT INTO queue_transitions_archive (
         transition_id, qitem_id, ts, state, transition_note,
         actor_session, closure_reason, closure_target${identityColumn}${ownerInsert}, archived_at
       )
       SELECT transition_id, qitem_id, ts, state, transition_note,
              actor_session, closure_reason, closure_target${identityColumn}${ownerSelect}, ?
         FROM queue_transitions
        WHERE qitem_id = ?`,
    );
    const deleteRows = this.db.prepare(`DELETE FROM queue_transitions WHERE qitem_id = ?`);
    const unsafeId = this.db.prepare(`SELECT 1 FROM queue_transitions
      WHERE qitem_id = ? AND (transition_id > ? OR transition_id < ?) LIMIT 1`);

    // One transaction PER qitem: the move for a given qitem is all-or-nothing, and
    // a batch that fails partway leaves already-moved qitems durably archived.
    const moveOne = this.db.transaction((qitemId: QitemId): number => {
      if (unsafeId.get(qitemId, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER) !== undefined) {
        throw new SqliteNumericUnavailableError("queue_transitions.transition_id");
      }
      const inserted = selectRows.run(archivedAt, qitemId).changes;
      deleteRows.run(qitemId);
      return inserted;
    });

    let archivedRows = 0;
    for (const qitemId of ids) {
      archivedRows += moveOne(qitemId);
    }
    return archivedRows;
  }

  archivePresent(): boolean {
    try {
      return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get("queue_transitions_archive");
    } catch { return false; }
  }

  offers(feature: string): boolean {
    return feature === "transition-history" ? this.hasLiveTable : false;
  }

  closureOverdueTimesOf(id: QitemId, source: "live" | "archive"): Iterable<StoredTime | null> {
    const table = source === "live" ? "queue_transitions" : "queue_transitions_archive";
    const rows = this.db.prepare(`SELECT ts FROM ${table} WHERE qitem_id = ? AND transition_note = 'closure-overdue'`)
      .all(id) as { ts: string | null }[];
    return (function* () { for (const { ts } of rows) yield ts == null ? null : storedTimeOf(ts); })();
  }

  latestPendingEntryOf(id: QitemId): number | undefined {
    const row = this.db.prepare(`SELECT transition_id FROM (
      SELECT transition_id, state, LAG(state) OVER (ORDER BY transition_id) AS previous_state
      FROM queue_transitions WHERE qitem_id = ?)
      WHERE state = 'pending' AND previous_state IS NOT 'pending' ORDER BY transition_id DESC LIMIT 1`)
      .get(id) as { transition_id: number } | undefined;
    return row === undefined ? undefined : safeSqliteInteger(row.transition_id, "queue_transitions.transition_id");
  }

  hasReplyThreadChoice(note: string, actor: string): boolean {
    if (!this.hasLiveTable) return false;
    const provenance = this.hasIdentityProvenanceColumn ? " AND identity_provenance IS NULL" : "";
    const withChannel = `${note} channel=`;
    return this.db.prepare(`SELECT 1 FROM queue_transitions
        WHERE (transition_note = ? OR substr(transition_note, 1, ?) = ?) AND actor_session = ?${provenance} LIMIT 1`)
      .get(note, withChannel.length, withChannel, actor) !== undefined;
  }

  hasFallbackRoutedAfter(id: QitemId, transitionId: number): boolean {
    return this.db.prepare("SELECT 1 FROM queue_transitions WHERE qitem_id = ? AND transition_id > ? AND transition_note LIKE 'fallback-routed:%' LIMIT 1")
      .get(id, transitionId) !== undefined;
  }

  ownerNotificationNotesOf(id: QitemId): string[] {
    const rows = this.db.prepare(`SELECT transition_note FROM queue_transitions
        WHERE qitem_id = ? AND (transition_note LIKE 'slack-owner-notification-posted %'
                             OR transition_note LIKE 'slack-owner-notification-transport-failed %')
        ORDER BY transition_id DESC`).all(id) as { transition_note: string }[];
    return rows.map(row => row.transition_note);
  }

  idleGateSubstantiveMarker(id: QitemId, excludedPrefixes: readonly string[]): number {
    const exclusions = excludedPrefixes.map(() => "COALESCE(t.transition_note,'') NOT LIKE ?").join(" AND ");
    const where = exclusions ? ` AND ${exclusions}` : "";
    const row = this.db.prepare(`SELECT MAX(t.transition_id) AS marker FROM queue_transitions t WHERE t.qitem_id = ?${where}`)
      .get(id, ...excludedPrefixes.map(prefix => `${prefix}%`)) as { marker: number | null } | undefined;
    return row?.marker == null ? 0 : safeSqliteInteger(row.marker, "queue_transitions.transition_id");
  }

  reviewSettledCandidates(floor: string): ReviewSettledCandidate[] {
    const tableExists = (name: string): boolean => {
      try { return this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined; }
      catch { return false; }
    };
    if (!tableExists("queue_transitions")) return [];
    let hasSummary = false;
    if (tableExists("queue_items")) {
      try { hasSummary = (this.db.prepare("PRAGMA table_info(queue_items)").all() as { name: string }[]).some(c => c.name === "summary"); }
      catch { hasSummary = false; }
    }
    const summaryJoin = hasSummary ? "LEFT JOIN queue_items q ON q.qitem_id = t.qitem_id" : "";
    const summary = hasSummary ? "q.summary AS summary" : "NULL AS summary";
    const rows = this.db.prepare(`SELECT t.qitem_id AS qitem_id, t.ts AS ts, t.actor_session AS actor_session,
      t.closure_target AS closure_target, ${summary} FROM queue_transitions t ${summaryJoin}
      WHERE t.closure_reason = 'handed_off_to' AND t.ts >= ? ORDER BY t.ts DESC`)
      .all(floor) as { qitem_id: string; ts: string; actor_session: string; closure_target: string | null; summary: string | null }[];
    return rows.map(r => ({ qitemId: mintQitemId(r.qitem_id), at: storedTimeOf(r.ts), actorSession: r.actor_session,
      closureTarget: r.closure_target, summary: r.summary }));
  }

  custodyVerificationNotesOf(qitemId: QitemId, prefix: string): (string | null)[] {
    const rows = this.db.prepare(`SELECT transition_note FROM queue_transitions WHERE qitem_id = ? AND transition_note LIKE ?
       UNION ALL
       SELECT transition_note FROM queue_transitions_archive WHERE qitem_id = ? AND transition_note LIKE ?`)
      .all(qitemId, `${prefix}%`, qitemId, `${prefix}%`) as { transition_note: string | null }[];
    return rows.map(row => row.transition_note);
  }

  sweepLadderNotesOf(qitemId: QitemId): (string | null)[] {
    const rows = this.db.prepare("SELECT transition_note FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id DESC")
      .all(qitemId) as { transition_note: string | null }[];
    return rows.map(row => row.transition_note);
  }

  sweepLastTransitionOf(qitemId: QitemId, bookkeepingActors: readonly string[]): { note: string | null; at: StoredTime } | null {
    const row = this.db.prepare(`SELECT ts, transition_note FROM queue_transitions
        WHERE qitem_id = ? AND actor_session NOT IN (${bookkeepingActors.map(() => "?").join(", ")})
        ORDER BY transition_id DESC LIMIT 1`).get(qitemId, ...bookkeepingActors) as { ts: string; transition_note: string | null } | undefined;
    const found = row ?? this.db.prepare("SELECT ts, transition_note FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id DESC LIMIT 1")
      .get(qitemId) as { ts: string; transition_note: string | null } | undefined;
    return found ? { note: found.transition_note, at: storedTimeOf(found.ts) } : null;
  }

  transitionTimesForDestination(destination: string, notePrefix: string, sinceMs: number): Instant[] {
    // Every readable stored time is UTC text that starts with its day, so the day of `sinceMs` bounds the seek in (qitem_id, ts) and
    // the Instant decides at the boundary. A year of more than four digits is written with a sign, which sorts before the digits, so the
    // second seek takes all of those; when the day itself has a sign, the two seeks together take every row.
    const since = new Date(sinceMs);
    const day = Number.isNaN(since.getTime()) ? "" : since.toISOString().slice(0, 10);
    const attempts = (window: string): string => `SELECT t.ts FROM queue_items q JOIN queue_transitions t ON t.qitem_id = q.qitem_id AND ${window}
      WHERE q.destination_session = ? AND t.transition_note LIKE ?`;
    const note = `${notePrefix}%`;
    const rows = this.db.prepare(`${attempts("t.ts >= ?")} UNION ALL ${attempts("t.ts < min(?, '0')")}`)
      .all(day, destination, note, day, destination, note) as { ts: string }[];
    return rows.map((row) => storedInstantOf(row.ts)).filter((at): at is Instant => at !== null && Date.parse(at) >= sinceMs);
  }

  hasParkedOwnerWakeFailure(qitemId: QitemId): boolean {
    return this.db.prepare("SELECT 1 FROM queue_transitions WHERE qitem_id = ? AND transition_note LIKE 'parked-owner wake delivery failed:%' LIMIT 1").get(qitemId) !== undefined;
  }

  pickupNotesOf(qitemId: QitemId): (string | null)[] {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'queue_transitions'").get()) return [];
    const rows = this.db.prepare("SELECT transition_note FROM queue_transitions WHERE qitem_id = ?").all(qitemId) as { transition_note: string | null }[];
    return rows.map(r => r.transition_note);
  }

  ladderHistoryAfter(qitemId: QitemId, after: number): QueueLadderMarker[] {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'queue_transitions'").get()) return [];
    const rows = this.db.prepare("SELECT ts, transition_note FROM queue_transitions WHERE qitem_id = ? AND transition_id > ? ORDER BY transition_id")
      .all(qitemId, after) as { ts: string; transition_note: string | null }[];
    return rows.map(r => ({ ts: storedTimeOf(r.ts), note: r.transition_note }));
  }

  activityForView(opts: { rig?: string; includeFixtures: boolean; limit: number }): QueueActivityRow[] {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'queue_transitions'").get()) return [];
    const fixtureClause = opts.includeFixtures ? "1=1" : `(
      q.destination_session NOT LIKE '%@test-%' AND q.destination_session NOT LIKE '%@fixture-%' AND
      q.source_session NOT LIKE '%@test-%' AND q.source_session NOT LIKE '%@fixture-%')`;
    const rigClause = opts.rig ? `AND (q.destination_session LIKE ? ESCAPE '\\' OR q.source_session LIKE ? ESCAPE '\\')` : "";
    const rigPattern = opts.rig ? `%@${opts.rig.replace(/[\\%_]/g, "\\$&")}` : undefined;
    const rows = this.db.prepare(`SELECT t.transition_id, t.qitem_id, t.ts, t.state, t.actor_session, t.transition_note,
      q.destination_session, q.source_session FROM queue_transitions t JOIN queue_items q ON t.qitem_id = q.qitem_id
      WHERE ${fixtureClause} ${rigClause} ORDER BY stored_instant_ms(t.ts) DESC NULLS LAST, t.transition_id DESC LIMIT ?`)
      .all(...(rigPattern ? [rigPattern, rigPattern] : []), opts.limit) as {
        transition_id: number; qitem_id: QitemId; ts: string; state: string; actor_session: string;
        transition_note: string | null; destination_session: string; source_session: string;
      }[];
    return rows.map(r => ({ transitionId: safeSqliteInteger(r.transition_id, "queue_transitions.transition_id"), qitemId: r.qitem_id, ts: storedTimeOf(r.ts), state: r.state,
      actorSession: r.actor_session, transitionNote: r.transition_note, destinationSession: r.destination_session, sourceSession: r.source_session }));
  }

  hasLegacyClosureOverdue(qitemId: QitemId, since: Instant): boolean {
    return this.db.prepare(`SELECT 1 FROM events WHERE type = 'qitem.closure_overdue'
      AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.qitemId') = ? ELSE instr(payload, ?) > 0 END
      AND julianday(created_at) >= julianday(?) LIMIT 1`).get(qitemId, qitemId, since) !== undefined;
  }

  append(input: QueueTransitionInput): QueueTransition {
    return this.db.transaction(() => {
      const ts = instantOf(new Date());
      const columns = ["qitem_id", "ts", "state", "transition_note", "actor_session", "closure_reason", "closure_target"];
      const values: unknown[] = [
        input.qitemId,
        ts,
        input.state,
        input.transitionNote ?? null,
        input.actorSession,
        input.closureReason ?? null,
        input.closureTarget ?? null,
      ];
      if (this.hasIdentityProvenanceColumn) {
        columns.push("identity_provenance");
        values.push(input.identityProvenance ?? null);
      }
      if (this.hasOwnerNotificationColumns) {
        columns.push("owner_notification_kind", "owner_notification_level");
        values.push(input.ownerNotificationKind ?? null, input.ownerNotificationLevel ?? null);
      }
      const result = this.db
        .prepare(`INSERT INTO queue_transitions (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
        .run(...values);

      const row = this.db
        .prepare("SELECT * FROM queue_transitions WHERE transition_id = ?")
        .get(safeSqliteInteger(result.lastInsertRowid, "queue_transitions.transition_id")) as QueueTransitionRow;

      return this.rowToTransition(row);
    })();
  }

  listForQitem(qitemId: QitemId): QueueTransition[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM ${this.historySource} WHERE qitem_id = ? ORDER BY transition_id ASC`
      )
      .all(qitemId) as QueueTransitionRow[];
    return rows.map((r) => this.rowToTransition(r));
  }

  currentParkContinuation(qitemId: QitemId): string | null {
    const newestFirst = this.db.prepare(
      "SELECT state, transition_note FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id DESC",
    );
    // Leaving the loop early releases the statement (better-sqlite3 closes the iterator).
    for (const row of newestFirst.iterate(qitemId) as Iterable<{ state: string; transition_note: string | null }>) {
      if (row.state !== "blocked") return null;
      if (row.transition_note?.startsWith(CONTINUATION_MARKER)) return row.transition_note.slice(CONTINUATION_MARKER.length);
    }
    return null;
  }

  listForQitemWindow(qitemId: QitemId, startedAt: Instant, endedAt: Instant, limit: number): QueueTransition[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 10001) throw new Error("Invalid transition window limit");
    // workspaces-hxz2 S19: SQL narrows to the window's days (a superset that keeps the index seek); inTransitionWindow decides on the
    // Instant, and the limit counts only what it admits.
    const statement = this.db.prepare(`SELECT * FROM ${this.historySource} WHERE qitem_id = ? AND ts >= ? AND ts < ? ORDER BY transition_id ASC`);
    return this.takeInWindow(statement.iterate(qitemId, storedDayFloor(startedAt), storedDayCeiling(endedAt)) as Iterable<QueueTransitionRow>, startedAt, endedAt, limit);
  }

  /** The first `limit` rows, in the statement's order, whose Instant falls in the window. */
  private takeInWindow(rows: Iterable<QueueTransitionRow>, startedAt: Instant, endedAt: Instant, limit: number): QueueTransition[] {
    const taken: QueueTransition[] = [];
    // Leaving the loop early releases the statement (better-sqlite3 closes the iterator).
    for (const row of rows) {
      const transition = this.rowToTransition(row);
      if (!inTransitionWindow(transition.ts, transition.tsText, startedAt, endedAt)) continue;
      taken.push(transition);
      if (taken.length >= limit) break;
    }
    return taken;
  }

  listForHandoffWindow(qitemId: QitemId, startedAt: Instant, endedAt: Instant, limit: number): QueueTransition[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 10001) throw new Error("Invalid transition window limit");
    const end = endedAt;
    // Cycles converge through UNION, and overflow refuses explicitly.
    const family = this.db.prepare(`WITH RECURSIVE lineage(id) AS (
      SELECT ? UNION SELECT q.qitem_id FROM queue_items q JOIN lineage l ON q.handed_off_from = l.id
      WHERE stored_instant_ms(q.ts_created) IS NULL OR stored_instant_ms(q.ts_created) <= stored_instant_ms(?) LIMIT 1001
    ) SELECT id FROM lineage`).all(qitemId, end) as { id: string }[];
    if (family.length > 1000) throw new Error("health_checkpoint_lineage_limit");
    // workspaces-hxz2 S19: as listForQitemWindow, the days in SQL and the window on the Instant.
    const statement = this.db.prepare(`SELECT * FROM ${this.historySource}
      WHERE qitem_id IN (${family.map(() => "?").join(",")}) AND ts >= ? AND ts < ?
      ORDER BY transition_id ASC`);
    return this.takeInWindow(statement.iterate(...family.map((r) => r.id), storedDayFloor(startedAt), storedDayCeiling(endedAt)) as Iterable<QueueTransitionRow>, startedAt, endedAt, limit);
  }

  listForActor(actorSession: string, limit = 100): QueueTransition[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM ${this.historySource} WHERE actor_session = ? ORDER BY transition_id DESC LIMIT ?`
      )
      .all(actorSession, limit) as QueueTransitionRow[];
    return rows.map((r) => this.rowToTransition(r));
  }

  /** The window function observes the complete per-qitem state sequence before the allowlist is applied, so
   * note-only same-state writes cannot masquerade as claims, resumes, or blocks. */
  listRecent(scope: RecentQueueTransitionScope, requestedLimit = 20): RecentQueueTransition[] {
    const limit = Number.isFinite(requestedLimit)
      ? Math.min(20, Math.max(1, Math.floor(requestedLimit)))
      : 20;
    const activeRigWhere = archiveWhereClause("archived_at");
    const rigNames = scope.kind === "rig"
      ? [scope.rig]
      : (this.db.prepare(`SELECT name FROM rigs${activeRigWhere ? ` WHERE ${activeRigWhere}` : ""} ORDER BY name`).all() as { name: string }[]).map((row) => row.name);
    if (rigNames.length === 0) return [];
    const knownRigs = new Set(rigNames);
    const sessionPatterns = rigNames.map((rig) => `%@${rig.replace(/%/g, "\\%").replace(/_/g, "\\_")}`);
    const scopeSql = sessionPatterns.map(() => "(q.destination_session LIKE ? ESCAPE '\\' OR q.source_session LIKE ? ESCAPE '\\')").join(" OR ");
    const scopeParams = sessionPatterns.flatMap((pattern) => [pattern, pattern]);
    // Keep display metadata out of the full-history window/sort. Fetch it only
    // for the qualified window; limiting raw history would change predecessors.
    const rows = this.db.prepare(`
      WITH rig_history AS (
        SELECT
          t.transition_id,
          t.qitem_id,
          t.ts,
          t.state,
          t.actor_session,
          t.closure_reason,
          t.closure_target,
          t.identity_provenance,
          LAG(t.state) OVER (
            PARTITION BY t.qitem_id
            ORDER BY t.transition_id
          ) AS previous_state
        FROM ${this.historySource} t
        JOIN queue_items q ON q.qitem_id = t.qitem_id
        WHERE ${scopeSql}
      ), qualifying AS (
        SELECT * FROM rig_history
        WHERE (state = 'in-progress' AND previous_state IN ('pending', 'blocked'))
           OR (state = 'blocked' AND previous_state IS NOT NULL AND previous_state <> 'blocked')
           OR closure_reason = 'handed_off_to'
           OR (state = 'done' AND closure_reason = 'no-follow-on')
           OR state IN ('failed', 'denied', 'canceled')
           OR closure_reason IN ('denied', 'canceled', 'escalation')
      ), latest AS (
        SELECT * FROM qualifying
        ORDER BY stored_instant_ms(ts) DESC NULLS LAST, transition_id DESC
        LIMIT ?
      )
      SELECT t.transition_id, t.qitem_id, t.ts, t.state, t.actor_session,
             t.closure_reason, t.closure_target, q.tags, q.summary, t.previous_state,
             q.destination_session, q.source_session, t.identity_provenance
      FROM latest t
      JOIN queue_items q ON q.qitem_id = t.qitem_id
      ORDER BY stored_instant_ms(t.ts) DESC NULLS LAST, t.transition_id DESC
    `).all(...scopeParams, limit) as RecentQueueTransitionRow[];

    return projectRecentTransitions(rows.map((row) => this.recentFact(row)), knownRigs);
  }

  lastTransitionOf(qitemId: QitemId): LastQueueTransition | null {
    if (!this.hasLiveTable) return null;
    const cols = this.hasIdentityProvenanceColumn
      ? "ts, state, transition_note, actor_session, identity_provenance"
      : "ts, state, transition_note, actor_session, NULL AS identity_provenance";
    const row = this.db.prepare(
      `SELECT ${cols} FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id DESC LIMIT 1`,
    ).get(qitemId) as { ts: string; state: string; transition_note: string | null; actor_session: string; identity_provenance: string | null } | undefined;
    if (!row) return null;
    return {
      ts: storedTransitionInstant(row.ts),
      tsText: row.ts,
      state: row.state,
      transitionNote: row.transition_note,
      actorSession: row.actor_session,
      ...(row.identity_provenance !== null ? { identityProvenance: row.identity_provenance } : {}),
    };
  }

  /** Asked at every read, not once at construction: a store whose log is dropped later reads as having none (workspaces-b5qy). */
  private logStored(): boolean {
    return this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'queue_transitions'").get() !== undefined;
  }

  // workspaces-m0u9: the two transition-history reads the waiting view and the queue's sweeps ask, moved here from the domain
  // (queue-waiting.ts) unchanged, each with the log check it had there. Each WHERE is the SQL form of a domain rule: lastMeaningfulOf
  // is the newest isMeaningfulStep, lastReturnToPendingOf the newest isReturnToPending (the creation row, whose previous_state is
  // NULL, is matched and then refused). queue-transition-rules-parity.test.ts binds each query to its rule. The bookkeeping actors
  // stay the domain's one list, bound as parameters (workspaces-yill).
  lastMeaningfulOf(qitemId: QitemId): { id: number; at: StoredTime } | null {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'queue_transitions'").get()) return null;
    const row = this.db.prepare(`SELECT t.transition_id, t.ts FROM (
        SELECT *, LAG(state) OVER (ORDER BY transition_id) AS previous_state FROM queue_transitions WHERE qitem_id = ?
      ) t WHERE (t.actor_session NOT IN (${BOOKKEEPING_ACTORS.map(() => "?").join(", ")}) OR t.state IS NOT t.previous_state)
      ORDER BY t.transition_id DESC LIMIT 1`).get(qitemId, ...BOOKKEEPING_ACTORS) as { transition_id: number; ts: string } | undefined;
    return row ? { id: safeSqliteInteger(row.transition_id, "queue_transitions.transition_id"), at: storedTimeOf(row.ts) } : null;
  }

  isClaimTransition(qitemId: QitemId, transitionId: number): boolean {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'queue_transitions'").get()) return false;
    const row = this.db.prepare(`SELECT t.actor_session, t.state, t.previous_state, t.transition_note FROM (
        SELECT transition_id, actor_session, state, transition_note, LAG(state) OVER (ORDER BY transition_id) AS previous_state
        FROM queue_transitions WHERE qitem_id = ?
      ) t WHERE t.transition_id = ?`).get(qitemId, transitionId) as {
      actor_session: string;
      state: string;
      previous_state: string | null;
      transition_note: string | null;
    } | undefined;
    if (!row) return false;
    return isClaimStep({
      actorSession: row.actor_session,
      state: row.state,
      previousState: row.previous_state,
      transitionNote: row.transition_note,
    });
  }

  lastReturnToPendingOf(qitemId: QitemId): StoredTime | null {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'queue_transitions'").get()) return null;
    const row = this.db.prepare(`SELECT ts, previous_state FROM (SELECT ts, state, transition_id,
      LAG(state) OVER (ORDER BY transition_id) AS previous_state FROM queue_transitions WHERE qitem_id = ?)
      WHERE state = 'pending' AND previous_state IS NOT 'pending' ORDER BY transition_id DESC LIMIT 1`)
      .get(qitemId) as { ts: string; previous_state: string | null } | undefined;
    if (row?.previous_state == null) return null;
    return storedTimeOf(row.ts);
  }

  // workspaces-8vpk S6: "after the claim" compares the Instants of the stored times, read through the one mint, never their text (a
  // SQLite-text time sorts before every ISO time on its day). A time the mint cannot read cannot prove motion after the claim: it is not
  // counted, and a claim it cannot read has no motion after it.
  motionAfterClaim(qitemId: QitemId, claimedAt: Instant): number {
    if (!this.logStored()) return 0;
    const claimMs = Date.parse(claimedAt);
    const rows = this.db.prepare(
      "SELECT ts, transition_note FROM queue_transitions WHERE qitem_id = ?",
    ).all(qitemId) as { ts: string; transition_note: string | null }[];
    return rows.filter(({ ts, transition_note }) => {
      if (isClaimNote(transition_note)) return false;
      const at = storedTimeOf(ts).at;
      return at !== null && Date.parse(at) > claimMs;
    }).length;
  }

  listForStory(qitemIds: readonly QitemId[]): StoryTransition[] {
    if (qitemIds.length === 0 || !this.logStored()) return [];
    const hasProvenance = (
      this.db.prepare("PRAGMA table_info(queue_transitions)").all() as { name: string }[]
    ).some((c) => c.name === "identity_provenance");
    const provenanceColumn = hasProvenance ? "identity_provenance" : "NULL AS identity_provenance";
    const rows = this.db.prepare(
      `SELECT qitem_id, ts, state, transition_note, actor_session, closure_reason, ${provenanceColumn}
         FROM queue_transitions WHERE qitem_id IN (${qitemIds.map(() => "?").join(",")})
         ORDER BY stored_instant_ms(ts) ASC NULLS LAST, transition_id`,
    ).all(...qitemIds) as { qitem_id: QitemId; ts: string; state: string; transition_note: string | null; actor_session: string; closure_reason: string | null; identity_provenance: string | null }[];
    return rows.map((r) => ({
      qitemId: r.qitem_id,
      ts: r.ts,
      state: r.state,
      transitionNote: r.transition_note,
      actorSession: r.actor_session,
      closureReason: r.closure_reason,
      ...(r.identity_provenance != null ? { identityProvenance: r.identity_provenance } : {}),
    }));
  }

  touchedQitemsInWindow(startedAt: Instant, endedAt: Instant, limit: number): TouchedQitem[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 10001) throw new Error("Invalid transition window limit");
    // workspaces-hxz2 S19: SQL narrows to the window's days; a transition counts only when inTransitionWindow admits its Instant, and the
    // limit counts rows touched, in qitem order, as the grouped query did.
    const statement = this.db.prepare("SELECT qitem_id AS id, ts FROM queue_transitions WHERE ts >= ? AND ts < ? ORDER BY qitem_id");
    const touched: TouchedQitem[] = [];
    // Leaving the loop early releases the statement (better-sqlite3 closes the iterator).
    for (const row of statement.iterate(storedDayFloor(startedAt), storedDayCeiling(endedAt)) as Iterable<{ id: QitemId; ts: string }>) {
      if (!inTransitionWindow(storedTransitionInstant(row.ts), row.ts, startedAt, endedAt)) continue;
      const last = touched.at(-1);
      if (last?.qitemId === row.id) { last.count += 1; continue; }
      if (touched.length >= limit) break;
      touched.push({ qitemId: row.id, count: 1 });
    }
    return touched;
  }

  firstTransitionOf(qitemId: QitemId): FirstQueueTransition | null {
    const row = this.db.prepare("SELECT ts FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id LIMIT 1").get(qitemId) as { ts: string } | undefined;
    return row ? { ts: storedTransitionInstant(row.ts), tsText: row.ts } : null;
  }

  latestOwnerNotificationForQitem(qitemId: QitemId): QueueTransition | null {
    if (!this.hasOwnerNotificationColumns) return null;
    const row = this.db
      .prepare(
        `SELECT * FROM ${this.historySource}
          WHERE qitem_id = ? AND owner_notification_level IS NOT NULL
          ORDER BY transition_id DESC LIMIT 1`,
      )
      .get(qitemId) as QueueTransitionRow | undefined;
    return row ? this.rowToTransition(row) : null;
  }

  hasOwnerNotificationReceipt(qitemId: QitemId, notificationKey: string): boolean {
    const rows = this.db
      .prepare(
        `SELECT transition_note FROM ${this.historySource}
          WHERE qitem_id = ? AND transition_note LIKE 'slack-owner-notification-posted %'`,
      )
      .all(qitemId) as { transition_note: string }[];
    return rows.some((row) => row.transition_note.split(/\s+/).includes(`notification_key=${notificationKey}`));
  }

  private recentFact(row: RecentQueueTransitionRow): RecentQueueTransitionFact {
    return {
      transitionId: safeSqliteInteger(row.transition_id, "queue_transitions.transition_id"),
      qitemId: row.qitem_id,
      ts: storedTransitionInstant(row.ts),
      tsText: row.ts,
      state: row.state,
      actorSession: row.actor_session,
      closureReason: row.closure_reason,
      closureTarget: row.closure_target,
      tags: row.tags,
      summary: row.summary,
      previousState: row.previous_state,
      destinationSession: row.destination_session,
      sourceSession: row.source_session,
      ...(row.identity_provenance != null ? { identityProvenance: row.identity_provenance } : {}),
    };
  }

  private rowToTransition(row: QueueTransitionRow): QueueTransition {
    return {
      transitionId: safeSqliteInteger(row.transition_id, "queue_transitions.transition_id"),
      qitemId: row.qitem_id,
      ts: storedTransitionInstant(row.ts),
      tsText: row.ts,
      state: row.state,
      transitionNote: row.transition_note,
      actorSession: row.actor_session,
      closureReason: row.closure_reason as ClosureReason | null,
      closureTarget: row.closure_target,
      identityProvenance: row.identity_provenance ?? null,
      ownerNotificationKind: row.owner_notification_kind ?? null,
      ownerNotificationLevel: OWNER_NOTIFICATION_LEVELS.includes(row.owner_notification_level as OwnerNotificationLevel)
        ? row.owner_notification_level as OwnerNotificationLevel
        : "RECORD",
    };
  }
}
