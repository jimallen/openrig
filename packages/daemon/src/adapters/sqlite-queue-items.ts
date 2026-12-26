import type Database from "better-sqlite3";
import { QueueItemDuplicateIdError, type FullQueueListRecord, type QueueListQuery, type QueueListRecord, type DeliveredHumanUpdateReceipt, type HandoffSuccessorWrite, type QueueItemCreation, type HumanExchangeFeature, type QueueStateWrite } from "../domain/queue-items.js";
import type { HumanAnswers, HumanQuestion } from "../domain/human-questions.js";
import type { NodeId } from "../domain/node-id.js";
import { storedNudgeFailureClass, type NudgeFailureClass } from "../domain/nudge-failure-class.js";
import { qitemId as mintQitemId, type QitemId } from "../domain/qitem-id.js";
import { classifyDestinationNode, isPriorNodeDestination } from "../domain/queue/queue-destination-node.js";
import type { SeatDirectory } from "../domain/seat-messaging/pump-ports.js";
import { targetNode, type TargetNode } from "../domain/seat-messaging/target-node.js";
import type { BlockedWaiterFact, HistoricalStuckException, HistoricalStuckExceptionQuery, IdleGateCandidate, IdleGateItemFacts, FleetRigQueueRow, WorkflowExceptionObligationCandidate, WorkflowStuckExceptionCandidate, ReviewAttentionCandidate, ReviewFrontierPacket, ReviewWorkflowExceptionCandidate, SliceMemberCreatedTime, SliceMembershipShape, SliceTaggedMembershipRow, SliceFallbackMembershipRow, PickupQueueViewItem, PodLoadView, QueueViewOptions, RecentQueueViewItem, FounderQueueViewItem, EscalationQueueViewItem, HeldQueueViewItem, ExecutionMissionRow, LifecyclePacketFacts, LifecycleBlockerFacts, ExecutionWaveMapFact, ExecutionActiveMissionFact, SweepFinding, OpenSweepFinding, CustodySweepCandidate, OverdueSweepCandidate, UndeliveredSweepCandidate, SweepPage, SweepPageRequest, SweepSelection, CurrentQueueItem, DamagedTagQuery, DamagedTaggedItem, OpenObligation, OpenQueueDependent, OpenWakeEscalation, PromptRefusalCandidate, QueueItems, QueueMessage, QueuePostureContext, QueueRecoveryCandidate, QueueRecoveryDisposition, QueueSessionPair, QueueStorySnapshot, WaitingItem, WakeBackstopItem } from "../domain/queue-items.js";
import { instantOf, storedInstantMs, storedTimeOf, timeTextOf, type Instant, type StoredTime } from "../domain/time-values.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";
import { createSqlitePriorNodeFilter, decodeQueueDestinationTarget } from "./sqlite-queue-destination-node.js";

interface QueueItemRow {
  qitem_id: string;
  ts_created: string;
  ts_updated: string;
  source_session: string;
  destination_session: string;
  state: string;
  priority: string;
  tier: string | null;
  tags: string | null;
  blocked_on: string | null;
  handed_off_to: string | null;
  handed_off_from: string | null;
  expires_at: string | null;
  chain_of_record: string | null;
  body: string;
  human_intent?: "decision" | "update" | null;
  human_detail?: string | null;
  reply_to?: string | null;
  human_questions?: string | null;
  human_answers?: string | null;
  summary: string | null;
  evidence_ref: string | null;
  closure_reason: string | null;
  closure_target: string | null;
  closure_required_at: string | null;
  claimed_at: string | null;
  last_nudge_attempt: string | null;
  last_nudge_result: string | null;
  last_nudge_failure_class?: string | null;
  last_heartbeat: string | null;
  resolution: string | null;
  target_repo: string | null;
}

function encodeDestinationTarget(target: TargetNode): { nodeId: string | null; recorded: number } {
  if (target.kind === "node") return { nodeId: target.nodeId, recorded: 1 };
  if (target.kind === "noLocalNode") return { nodeId: null, recorded: 1 };
  return { nodeId: null, recorded: 0 };
}

const ACTIVE_QUEUE_STATE_SET: Set<string> = new Set(["pending", "in-progress", "blocked"]);
const decodeDestinationTarget = decodeQueueDestinationTarget;

const QITEM_ID_UNIQUE_CONFLICT_RE = /\bUNIQUE constraint failed: queue_items\.qitem_id\b/;

/**
 * OPR.0.4.6.MH3 Q-a / workspaces-pocg.9.54 (S11): translate ONLY SQLite PRIMARY KEY / UNIQUE
 * conflicts targeting `queue_items.qitem_id` at the adapter edge so the domain never inspects
 * better-sqlite3 error codes or table/column names, while other constraint failures (UNIQUE on
 * another column, NOT NULL, FOREIGN KEY, CHECK) propagate unchanged.
 */
export function isSqliteQitemPrimaryKeyConflict(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (!QITEM_ID_UNIQUE_CONFLICT_RE.test(err.message)) return false;
  const code = "code" in err && typeof err.code === "string" ? err.code : "";
  return code === "" || code === "SQLITE_CONSTRAINT_PRIMARYKEY" || code === "SQLITE_CONSTRAINT_UNIQUE";
}

interface SweepFindingRow { readonly qitem_id: string; readonly state: string; readonly ts_updated: string; readonly ts_created: string }
/** Whether the sweep takes finding a before finding b: open first, then newest updated, then newest created (a time that cannot be read counts
 *  as the newest), then the last id. The order of migration 159's key. */
function preferredSweepFinding(a: SweepFindingRow, b: SweepFindingRow): boolean {
  const closed = (row: SweepFindingRow): number => (row.state === "pending" || row.state === "in-progress" || row.state === "blocked" ? 0 : 1);
  const at = (time: string): number => storedInstantMs(time) ?? Number.POSITIVE_INFINITY;
  if (closed(a) !== closed(b)) return closed(a) < closed(b);
  if (at(a.ts_updated) !== at(b.ts_updated)) return at(a.ts_updated) > at(b.ts_updated);
  if (at(a.ts_created) !== at(b.ts_created)) return at(a.ts_created) > at(b.ts_created);
  return a.qitem_id > b.qitem_id;
}
/** Connections known to carry a link table whose key goes on in the order of preference (migration 159's, and 160's of the recovery links).
 *  Only a positive answer is kept: a database built from a partial migration list is asked again rather than pinned to the fallback. */
type LinkTable = "queue_recovery_links" | "queue_sweep_finding_links";
const connectionsWithLinks: Record<LinkTable, WeakSet<Database.Database>> = { queue_recovery_links: new WeakSet(), queue_sweep_finding_links: new WeakSet() };
function hasLinks(db: Database.Database, table: LinkTable): boolean {
  if (connectionsWithLinks[table].has(db)) return true;
  const found = db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = 'closed'").get(table) !== undefined;
  if (found) connectionsWithLinks[table].add(db);
  return found;
}

const compactQueueColumns ="qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, tier, tags, blocked_on, handed_off_to, handed_off_from, expires_at, closure_reason, closure_target, closure_required_at, claimed_at, last_nudge_attempt, last_nudge_result, last_heartbeat, resolution";

function queueListRecord(row: QueueItemRow, projection: "full"): FullQueueListRecord;
function queueListRecord(row: QueueItemRow, projection: "compact"): Extract<QueueListRecord, { projection: "compact" }>;
function queueListRecord(row: QueueItemRow, projection: "full" | "compact"): QueueListRecord;
function queueListRecord(row: QueueItemRow, projection: "full" | "compact"): QueueListRecord {
  const time = (text: string | null | undefined) => text == null ? null : storedTimeOf(text);
  const facts = {
    qitemId: mintQitemId(row.qitem_id), createdAt: storedTimeOf(row.ts_created), updatedAt: storedTimeOf(row.ts_updated),
    sourceSession: row.source_session, destinationSession: row.destination_session, state: row.state, priority: row.priority,
    tier: row.tier, tags: row.tags, blockedOn: row.blocked_on, handedOffTo: row.handed_off_to, handedOffFrom: row.handed_off_from,
    expiresAt: time(row.expires_at), summary: row.summary ?? null, humanIntent: row.human_intent ?? null,
    closureReason: row.closure_reason, closureTarget: row.closure_target, closureRequiredAt: time(row.closure_required_at),
    claimedAt: time(row.claimed_at), lastNudgeAttempt: time(row.last_nudge_attempt), lastNudgeResult: row.last_nudge_result,
    lastNudgeFailureClass: storedNudgeFailureClass(row.last_nudge_failure_class),
    lastHeartbeat: time(row.last_heartbeat), resolution: row.resolution, targetRepo: row.target_repo ?? null,
  };
  if (projection === "compact") return { ...facts, projection };
  return { ...facts, projection, body: row.body, evidenceRef: row.evidence_ref ?? null, humanDetail: row.human_detail ?? null,
    chainOfRecord: row.chain_of_record ?? null, replyTo: row.reply_to == null ? null : mintQitemId(row.reply_to),
    humanQuestions: row.human_questions ?? null, humanAnswers: row.human_answers ?? null };
}

/** The queue item reads over queue_items (workspaces-m0u9): the narrow row the waiting view reads, moved here from the domain. */
// Fixed queue columns read as unknown until the domain decodes them.
type LifecyclePacketRow = Record<string, unknown> & Partial<Record<
  "destination_session" | "state" | "blocked_on" | "summary" | "evidence_ref", unknown
>>;

/** The columns the scans of the stuck sweep read, as their conditions leave them; each scan names the ones it needs. */
interface SweepScanRow { qitem_id: string; source_session: string; tags: string; closure_required_at: string; ts_created: string }

// The saved conditions of the scans of the stuck sweep, without their states. A scan asks them of each row it looks at; isSweepCandidate asks them of one row.
const IN_PROGRESS = ["in-progress"] as const;
const PENDING = ["pending"] as const;
const OPEN_SWEEP_STATES = ["pending", "in-progress", "blocked"] as const;
const OVERDUE_CONDITION = "closure_required_at IS NOT NULL";
const CLAIMED_CONDITION = "claimed_at IS NOT NULL";
const UNCLAIMED_CONDITION = "claimed_at IS NULL AND destination_session IS NOT NULL AND destination_session != '' AND (last_nudge_result IS NULL OR last_nudge_result NOT LIKE 'failed:%')";
const CUSTODY_CONDITION = "(state IN ('done', 'canceled') OR (state = 'handed-off' AND (handed_off_to IS NULL OR closure_target IS NOT handed_off_to))) AND (closure_target LIKE 'qitem-%' OR closure_reason = 'handed_off_to')";


export class SqliteQueueItems implements QueueItems {
  private readonly db: Database.Database;
  private readonly hasCreatedIndex: boolean;
  private readonly columns: ReadonlySet<string>;
  private readonly hasDestinationNodeColumns: boolean;
  private readonly ownerNotificationEpisodes: boolean;

  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
    this.hasCreatedIndex = !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get("idx_queue_items_ts_created");
    try { this.columns = new Set((this.db.prepare("PRAGMA table_info(queue_items)").all() as { name: string }[]).map(row => row.name)); }
    catch { this.columns = new Set(); }
    this.hasDestinationNodeColumns = this.columns.has("destination_node_recorded") && this.columns.has("destination_node_id");
    const transitions = new Set((this.db.prepare("PRAGMA table_info(queue_transitions)").all() as { name: string }[]).map(row => row.name));
    this.ownerNotificationEpisodes = transitions.has("owner_notification_kind") && transitions.has("owner_notification_level");
  }


  itemById(id: QitemId): FullQueueListRecord | undefined {
    const row = this.db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(id) as QueueItemRow | undefined;
    return row ? queueListRecord(row, "full") : undefined;
  }

  createdItems(query: QueueListQuery, projection: "full" | "compact"): QueueListRecord[] {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (query.tag) {
      conditions.push("json_valid(queue_items.tags) AND EXISTS (SELECT 1 FROM json_each(queue_items.tags) WHERE value = ?)");
      params.push(query.tag);
    }
    if (query.rig) {
      const escaped = query.rig.replace(/%/g, "\\%").replace(/_/g, "\\_");
      conditions.push("(destination_session LIKE ? ESCAPE '\\' OR source_session LIKE ? ESCAPE '\\')");
      params.push(`%@${escaped}`, `%@${escaped}`);
    }
    if (query.involving) {
      conditions.push("(destination_session = ? OR source_session = ?)"); params.push(query.involving, query.involving);
    }
    if (query.activeOnly && !query.states) conditions.push("state IN ('pending', 'in-progress', 'blocked')");
    if (query.destinationSession) { conditions.push("destination_session = ?"); params.push(query.destinationSession); }
    if (query.sourceSession) { conditions.push("source_session = ?"); params.push(query.sourceSession); }
    if (query.states) { conditions.push(`state IN (${query.states.map(() => "?").join(", ")})`); params.push(...query.states); }
    if (query.attention) {
      // The domain rule itself (isHumanAttention, registered by sqliteQueuePorts); a store without the column has no updates.
      conditions.push(`is_human_attention(destination_session, state, blocked_on, ${this.columns.has("human_intent") ? "human_intent" : "NULL"}) = 1`);
    }
    if (query.targetRepo && this.columns.has("target_repo")) { conditions.push("target_repo = ?"); params.push(query.targetRepo); }
    const columns = this.projectionColumns(projection);
    return this.createdRows(conditions, params, columns, query.limit, query.activeFirst, this.hasCreatedIndex)
      .map(row => queueListRecord(row, projection));
  }

  openObligationsOf(destinationSession: string, limit: number): OpenObligation[] {
    const summary = this.columns.has("summary") ? "summary" : "NULL AS summary";
    const target = this.hasDestinationNodeColumns ? "destination_node_id, destination_node_recorded" : "NULL AS destination_node_id, 0 AS destination_node_recorded";
    // The open rows of one seat are few: its destination and state index finds them, so the read never walks the creation index.
    const rows = this.db.prepare(`SELECT qitem_id, state, ${summary}, ${target} FROM queue_items
      WHERE destination_session = ? AND state IN ('pending', 'in-progress', 'blocked')
      ORDER BY stored_instant_ms(ts_created) DESC NULLS LAST, qitem_id DESC LIMIT ?`)
      .all(destinationSession, limit) as { qitem_id: string; state: OpenObligation["state"]; summary: string | null; destination_node_id: string | null; destination_node_recorded: number }[];
    return rows.map((row) => ({ qitemId: mintQitemId(row.qitem_id), state: row.state, summary: row.summary, destinationTarget: decodeDestinationTarget(row) }));
  }

  private createdRows(conditions: string[], params: unknown[], columns: string, limit: number, activeFirst: boolean, boundedCreatedWindow: boolean): QueueItemRow[] {
    const active = "state IN ('pending', 'in-progress', 'blocked')";
    const order = "stored_instant_ms(ts_created) DESC NULLS LAST, qitem_id DESC";
    const full = (clauses: string[], n: number, first = false): QueueItemRow[] => {
      const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
      const prefix = first ? `CASE WHEN ${active} THEN 0 ELSE 1 END, ` : "";
      return this.db.prepare(`SELECT ${columns} FROM queue_items ${where} ORDER BY ${prefix}${order} LIMIT ?`).all(...params, n) as QueueItemRow[];
    };
    if (!boundedCreatedWindow || !Number.isSafeInteger(limit) || limit <= 0) return full(conditions, limit, activeFirst);
    if (conditions.includes("state IN ()")) return [];
    const bounded = (clauses: string[], n: number): QueueItemRow[] => {
      const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
      const candidateWhere = clauses.length ? `${where} AND` : "WHERE";
      const rows = this.db.prepare(`WITH text_window AS (
          SELECT ts_created FROM queue_items INDEXED BY idx_queue_items_ts_created ${where} ORDER BY ts_created DESC LIMIT ?
        ), floor AS (SELECT substr(min(ts_created), 1, 10) AS day, count(*) AS text_rows FROM text_window),
        candidates AS (
          SELECT ${columns} FROM queue_items INDEXED BY idx_queue_items_ts_created ${candidateWhere} ts_created >= (SELECT day FROM floor)
          UNION ALL
          SELECT ${columns} FROM queue_items INDEXED BY idx_queue_items_ts_created ${candidateWhere} ts_created < '0' AND ts_created < (SELECT day FROM floor)
        )
        SELECT *, (SELECT text_rows FROM floor) AS __created_text_rows FROM candidates
        ORDER BY ${order} LIMIT ?`).all(...params, n, ...params, ...params, n) as (QueueItemRow & { __created_text_rows: number })[];
      const firstRow = rows[0];
      const missable = firstRow?.__created_text_rows === n
        && rows.filter((row) => storedInstantMs(row.ts_created) !== null).length < n;
      return missable ? full(clauses, n) : rows;
    };
    return this.db.transaction(() => {
      if (!activeFirst) return bounded(conditions, limit);
      const first = bounded([...conditions, active], limit);
      const remaining = limit - first.length;
      return remaining > 0 ? [...first, ...bounded([...conditions, `NOT (${active})`], remaining)] : first;
    })();
  }

  deliveredHumanUpdateReceipts(limit: number, includeArchive: boolean): DeliveredHumanUpdateReceipt[] {
    const receipts = `SELECT qitem_id, ts, transition_note FROM queue_transitions` +
      (includeArchive ? ` UNION ALL SELECT qitem_id, ts, transition_note FROM queue_transitions_archive` : "");
    const rows = this.db.prepare(`
      SELECT q.*, r.ts AS delivered_at, r.transition_note AS delivery_receipt
      FROM queue_items q JOIN (${receipts}) r ON r.qitem_id = q.qitem_id
      WHERE q.human_intent = 'update' AND is_human_seat_session(q.destination_session) = 1
        AND r.transition_note LIKE 'slack-owner-notification-posted %'
      ORDER BY stored_instant_ms(r.ts) DESC NULLS LAST, q.qitem_id DESC LIMIT ?
    `).all(limit) as { qitem_id: string; delivered_at: string; delivery_receipt: string }[];
    return rows.map(row => ({ qitemId: mintQitemId(row.qitem_id), deliveredAt: timeTextOf(row.delivered_at), receipt: row.delivery_receipt }));
  }

  offers(feature: HumanExchangeFeature): boolean {
    const column: Record<HumanExchangeFeature, string> = { notification: "human_intent", questions: "human_questions", "reply-threading": "reply_to" };
    return this.columns.has(column[feature]);
  }

  private projectionColumns(projection: "full" | "compact"): string {
    return projection === "full" ? "*" : compactQueueColumns
      + (this.columns.has("target_repo") ? ", target_repo" : "")
      + (this.columns.has("summary") ? ", summary" : "")
      + (this.columns.has("human_intent") ? ", human_intent" : "")
      + (this.columns.has("last_nudge_failure_class") ? ", last_nudge_failure_class" : "");
  }

  overdueCandidates(rig: string | undefined, projection: "full" | "compact"): QueueListRecord[] {
    const conditions = ["state = 'in-progress'", "closure_required_at IS NOT NULL"];
    const params: string[] = [];
    if (rig) {
      const escaped = rig.replace(/%/g, "\\%").replace(/_/g, "\\_");
      conditions.push("(destination_session LIKE ? ESCAPE '\\' OR source_session LIKE ? ESCAPE '\\')");
      params.push(`%@${escaped}`, `%@${escaped}`);
    }
    const rows = this.db.prepare(`SELECT ${this.projectionColumns(projection)} FROM queue_items WHERE ${conditions.join(" AND ")}`).all(...params) as QueueItemRow[];
    return rows.map(row => queueListRecord(row, projection));
  }

  /** An active row that failed its wake, or that has a delivery history. */
  private undeliveredCondition(): string {
    const ownerEpisode = this.ownerNotificationEpisodes
      ? `EXISTS (SELECT 1 FROM queue_transitions owner_episode WHERE owner_episode.qitem_id = queue_items.qitem_id AND owner_episode.owner_notification_level IS NOT NULL)`
      : "0";
    return `((state = 'pending' AND (last_nudge_result LIKE 'failed:%' OR last_nudge_result LIKE 'unroutable:%' OR last_nudge_result LIKE 'gateway-owned%'))
      OR ${ownerEpisode} OR EXISTS (SELECT 1 FROM queue_transitions receipt WHERE receipt.qitem_id = queue_items.qitem_id
        AND (receipt.transition_note LIKE 'slack-owner-notification-posted %' OR receipt.transition_note LIKE 'slack-owner-notification-transport-failed %')))`;
  }


  undeliveredCandidates(rig: string | undefined, projection: "full" | "compact"): QueueListRecord[] {
    const conditions = ["state IN ('pending', 'in-progress', 'blocked')", this.undeliveredCondition()];
    const params: string[] = [];
    if (rig) {
      const escaped = rig.replace(/%/g, "\\%").replace(/_/g, "\\_");
      conditions.push("(destination_session LIKE ? ESCAPE '\\' OR source_session LIKE ? ESCAPE '\\')");
      params.push(`%@${escaped}`, `%@${escaped}`);
    }
    const rows = this.db.prepare(`SELECT ${this.projectionColumns(projection)} FROM queue_items WHERE ${conditions.join(" AND ")} ORDER BY stored_instant_ms(ts_created) ASC NULLS LAST, qitem_id ASC`).all(...params) as QueueItemRow[];
    return rows.map(row => queueListRecord(row, projection));
  }

  insertCreatedItem(item: QueueItemCreation): void {
    try {
      const hasTargetRepo = this.columns.has("target_repo");
      const targetRepoCol = hasTargetRepo ? ", target_repo" : "";
      const targetRepoPlaceholder = hasTargetRepo ? ", ?" : "";
      const destNodeCols = this.hasDestinationNodeColumns ? ", destination_node_id, destination_node_recorded" : "";
      const destNodePlaceholders = this.hasDestinationNodeColumns ? ", ?, ?" : "";
      const encoded = encodeDestinationTarget(item.destinationTarget);
      const params: unknown[] = [
        item.id, item.at, item.at, item.source, item.destination, item.priority, item.tier, item.tags,
        item.expiresAt, item.chain, item.handedOffFrom, item.body,
        ...(hasTargetRepo ? [item.targetRepo] : []),
        ...(this.hasDestinationNodeColumns ? [encoded.nodeId, encoded.recorded] : []),
      ];
      this.db.prepare(`INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session,
        state, priority, tier, tags, expires_at, chain_of_record, handed_off_from, body${targetRepoCol}${destNodeCols})
        VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?${targetRepoPlaceholder}${destNodePlaceholders})`)
        .run(...params);
    } catch (err) {
      if (isSqliteQitemPrimaryKeyConflict(err)) {
        throw new QueueItemDuplicateIdError(item.id, { cause: err });
      }
      throw err;
    }
  }

  insertHandoffSuccessor(s: HandoffSuccessorWrite): void {
    try {
      const hasTargetRepo = this.columns.has("target_repo");
      const targetRepoCol = hasTargetRepo ? ", target_repo" : "";
      const targetRepoPlaceholder = hasTargetRepo ? ", ?" : "";
      const destNodeCols = this.hasDestinationNodeColumns ? ", destination_node_id, destination_node_recorded" : "";
      const destNodePlaceholders = this.hasDestinationNodeColumns ? ", ?, ?" : "";
      const encoded = encodeDestinationTarget(s.destinationTarget);
      const params: unknown[] = [
        s.id, s.at, s.at, s.source, s.destination, s.priority, s.tier, s.tags, s.handedOffFrom, s.chain, s.body,
        ...(hasTargetRepo ? [s.targetRepo] : []),
        ...(this.hasDestinationNodeColumns ? [encoded.nodeId, encoded.recorded] : []),
      ];
      this.db.prepare(`INSERT INTO queue_items (
        qitem_id, ts_created, ts_updated, source_session, destination_session,
        state, priority, tier, tags, handed_off_from, chain_of_record, body${targetRepoCol}${destNodeCols}
      ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?${targetRepoPlaceholder}${destNodePlaceholders})`)
        .run(...params);
    } catch (err) {
      if (isSqliteQitemPrimaryKeyConflict(err)) {
        throw new QueueItemDuplicateIdError(s.id, { cause: err });
      }
      throw err;
    }
  }

  withReadSnapshot<T>(read: () => T): T {
    return this.db.transaction(read)();
  }

  hasHandoffAdvisorySuccessor(source: QitemId, target: string): boolean {
    return this.db.prepare(`SELECT 1 FROM queue_items s
          WHERE (s.qitem_id = ? OR s.destination_session = ?) AND s.qitem_id != ?
            AND (s.handed_off_from = ? OR EXISTS (
              SELECT 1 FROM json_each(s.chain_of_record) WHERE value = ?
            )) LIMIT 1`).get(target, target, source, source, source) !== undefined;
  }

  claimsOfGeneration(generation: string): QitemId[] {
    if (!this.columns.has("claimed_by_generation_uuid")) {
      // A legacy store has the core columns; an absent or malformed store is an error.
      this.db.prepare("SELECT qitem_id, state FROM queue_items LIMIT 0").all();
      return [];
    }
    const rows = this.db.prepare(`SELECT qitem_id FROM queue_items WHERE state = 'in-progress' AND claimed_by_generation_uuid = ?`)
      .all(generation) as { qitem_id: string }[];
    return rows.map(row => mintQitemId(row.qitem_id));
  }

  blockedWaitersOf(id: QitemId): BlockedWaiterFact[] {
    const rows = this.db.prepare("SELECT qitem_id, destination_session FROM queue_items WHERE blocked_on = ? AND state = 'blocked'")
      .all(id) as { qitem_id: string; destination_session: string }[];
    return rows.map(row => ({ qitemId: mintQitemId(row.qitem_id), destinationSession: row.destination_session }));
  }

  handoffSuccessorIdsOf(id: QitemId, destination: string): QitemId[] {
    const rows = this.db.prepare("SELECT qitem_id FROM queue_items WHERE handed_off_from = ? AND destination_session = ?")
      .all(id, destination) as { qitem_id: string }[];
    return rows.map(row => mintQitemId(row.qitem_id));
  }

  retargetBlocker(id: QitemId, successor: QitemId, updatedAt: Instant): void {
    this.db.prepare("UPDATE queue_items SET blocked_on = ?, ts_updated = ? WHERE qitem_id = ?").run(successor, updatedAt, id);
  }

  resumeBlockedItem(id: QitemId, updatedAt: Instant): void {
    this.db.prepare("UPDATE queue_items SET state = 'pending', blocked_on = NULL, ts_updated = ? WHERE qitem_id = ?").run(updatedAt, id);
  }

  recordHandoff(id: QitemId, state: "handed-off" | "done", updatedAt: Instant, destination: string, closureTarget: string): void {
    this.db.prepare(`UPDATE queue_items SET state = ?, ts_updated = ?, handed_off_to = ?, closure_reason = 'handed_off_to', closure_target = ? WHERE qitem_id = ?`)
      .run(state, updatedAt, destination, closureTarget, id);
  }

  recordFallbackRoute(
    id: QitemId,
    destination: string,
    updatedAt: Instant,
    chain: string,
    resolution: string,
    destinationTarget: TargetNode,
    clearClaim = false,
  ): void {
    const encoded = encodeDestinationTarget(destinationTarget);
    const destNodeSet = this.hasDestinationNodeColumns ? ", destination_node_id = ?, destination_node_recorded = ?" : "";
    const destNodeParams: unknown[] = this.hasDestinationNodeColumns ? [encoded.nodeId, encoded.recorded] : [];
    if (clearClaim) {
      const clearGeneration = this.columns.has("claimed_by_generation_uuid") ? ", claimed_by_generation_uuid = NULL" : "";
      this.db.prepare(`UPDATE queue_items SET destination_session = ?, state = 'pending', claimed_at = NULL,
        closure_required_at = NULL${clearGeneration}${destNodeSet}, ts_updated = ?, chain_of_record = ?, resolution = ? WHERE qitem_id = ?`)
        .run(destination, ...destNodeParams, updatedAt, chain, resolution, id);
      return;
    }
    this.db.prepare(`UPDATE queue_items SET destination_session = ?${destNodeSet}, ts_updated = ?, chain_of_record = ?, resolution = ? WHERE qitem_id = ?`)
      .run(destination, ...destNodeParams, updatedAt, chain, resolution, id);
  }

  recordClaim(id: QitemId, at: Instant, closureRequiredAt: Instant | null, claimant: () => string | null): void {
    if (this.columns.has("claimed_by_generation_uuid")) {
      const generation = claimant();
      this.db.prepare(`UPDATE queue_items SET state = 'in-progress', ts_updated = ?, claimed_at = ?, closure_required_at = ?,
        claimed_by_generation_uuid = ?, blocked_on = NULL WHERE qitem_id = ?`).run(at, at, closureRequiredAt, generation, id);
    } else {
      this.db.prepare(`UPDATE queue_items SET state = 'in-progress', ts_updated = ?, claimed_at = ?, closure_required_at = ?,
        blocked_on = NULL WHERE qitem_id = ?`).run(at, at, closureRequiredAt, id);
    }
  }

  recordUnclaim(id: QitemId, at: Instant): void {
    const clearGeneration = this.columns.has("claimed_by_generation_uuid") ? ", claimed_by_generation_uuid = NULL" : "";
    this.db.prepare(`UPDATE queue_items SET state = 'pending', ts_updated = ?, claimed_at = NULL,
      closure_required_at = NULL${clearGeneration} WHERE qitem_id = ?`).run(at, id);
  }

  updateDestinationTarget(id: QitemId, destinationTarget: TargetNode, updatedAt: Instant): void {
    if (!this.hasDestinationNodeColumns) return;
    const encoded = encodeDestinationTarget(destinationTarget);
    this.db.prepare(
      `UPDATE queue_items SET destination_node_id = ?, destination_node_recorded = ?, ts_updated = ? WHERE qitem_id = ?`,
    ).run(encoded.nodeId, encoded.recorded, updatedAt, id);
  }

  releaseGenerationClaim(id: QitemId, at: Instant): void {
    this.db.prepare(`UPDATE queue_items SET state = 'pending', ts_updated = ?, claimed_at = NULL, closure_required_at = NULL,
      claimed_by_generation_uuid = NULL WHERE qitem_id = ?`).run(at, id);
  }

  updateStateAndClosure(id: QitemId, change: QueueStateWrite): void {
    this.db.prepare(`UPDATE queue_items
           SET state = ?, ts_updated = ?,
               closure_reason = CASE WHEN ? THEN ? ELSE COALESCE(?, closure_reason) END,
               closure_target = CASE WHEN ? THEN ? ELSE COALESCE(?, closure_target) END,
               handed_off_to = COALESCE(?, handed_off_to), blocked_on = ?
         WHERE qitem_id = ?`)
      .run(change.state, change.updatedAt, change.reopen ? 1 : 0, change.closureReason, change.closureReason,
        change.reopen ? 1 : 0, change.closureTarget, change.closureTarget, change.handedOffTo, change.blockedOn, id);
  }

  recordNudgeAttempt(id: QitemId, attemptedAt: Instant, result: string, failureClass: NudgeFailureClass | null): void {
    // The class is written with the result it describes, so a later non-failure result clears it (workspaces-tb12y).
    if (this.columns.has("last_nudge_failure_class")) {
      this.db.prepare("UPDATE queue_items SET last_nudge_attempt = ?, last_nudge_result = ?, last_nudge_failure_class = ? WHERE qitem_id = ?").run(attemptedAt, result, failureClass, id);
      return;
    }
    this.db.prepare("UPDATE queue_items SET last_nudge_attempt = ?, last_nudge_result = ? WHERE qitem_id = ?").run(attemptedAt, result, id);
  }

  clearActiveClosure(id: QitemId): void {
    this.db.prepare("UPDATE queue_items SET closure_reason = NULL, closure_target = NULL WHERE qitem_id = ?").run(id);
  }

  wakeItemStateOf(id: QitemId): string | undefined {
    return (this.db.prepare("SELECT state FROM queue_items WHERE qitem_id = ?").get(id) as { state: string } | undefined)?.state;
  }

  pumpedWakeCandidateIds(result: string): QitemId[] {
    const rows = this.db.prepare(`SELECT qitem_id FROM queue_items WHERE last_nudge_result = ? AND state IN ('pending', 'in-progress', 'blocked')`)
      .all(result) as { qitem_id: string }[];
    return rows.map(row => mintQitemId(row.qitem_id));
  }

  keepaliveFrontierOf(ids: readonly QitemId[]): ReviewFrontierPacket[] {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(",");
    const rows = this.db.prepare(`SELECT qitem_id, destination_session, state, ts_created, claimed_at, closure_required_at
      FROM queue_items WHERE qitem_id IN (${placeholders})`).all(...ids) as { qitem_id: string; destination_session: string; state: string; ts_created: string | null; claimed_at: string | null; closure_required_at: string | null }[];
    return rows.map(r => ({ qitemId: mintQitemId(r.qitem_id), destinationSession: r.destination_session, state: r.state,
      createdAt: r.ts_created == null ? null : storedTimeOf(r.ts_created), claimedAt: r.claimed_at == null ? null : storedTimeOf(r.claimed_at),
      closureRequiredAt: r.closure_required_at == null ? null : storedTimeOf(r.closure_required_at) }));
  }

  historicalStuckExceptionOf(query: HistoricalStuckExceptionQuery): HistoricalStuckException | null {
    const row = this.db.prepare(`SELECT qitem_id, destination_session FROM queue_items
         WHERE json_valid(tags)
           AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)
           AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)
           AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)
           AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = 'workflow-exception')
           AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = 'exception:stuck_overdue')
           AND NOT EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)`)
      .get(query.occurrence, query.instance, query.workflow, query.recovery) as { qitem_id: string; destination_session: string } | undefined;
    return row ? { qitemId: mintQitemId(row.qitem_id), destinationSession: row.destination_session } : null;
  }

  setHumanAnswers(qitemId: QitemId, answers: HumanAnswers): void {
    this.db.prepare("UPDATE queue_items SET human_answers = ? WHERE qitem_id = ?").run(JSON.stringify(answers), qitemId);
  }

  setHumanIntent(qitemId: QitemId, intent: "decision" | "update" | null, detail: string | null): void {
    if (!this.columns.has("human_intent")) return;
    this.db.prepare("UPDATE queue_items SET human_intent = ?, human_detail = ? WHERE qitem_id = ?").run(intent, detail, qitemId);
  }

  setReplyTo(qitemId: QitemId, replyTo: QitemId): void {
    if (!this.columns.has("reply_to")) return;
    this.db.prepare("UPDATE queue_items SET reply_to = ? WHERE qitem_id = ?").run(replyTo, qitemId);
  }

  setHumanQuestions(qitemId: QitemId, questions: HumanQuestion[]): void {
    this.db.prepare("UPDATE queue_items SET human_questions = ? WHERE qitem_id = ?").run(JSON.stringify(questions), qitemId);
  }

  setSummary(qitemId: QitemId, summary: string): void {
    if (!this.columns.has("summary")) return;
    this.db.prepare("UPDATE queue_items SET summary = ? WHERE qitem_id = ?").run(summary, qitemId);
  }

  setEvidenceRef(qitemId: QitemId, evidenceRef: string): void {
    if (!this.columns.has("evidence_ref")) return;
    this.db.prepare("UPDATE queue_items SET evidence_ref = ? WHERE qitem_id = ?").run(evidenceRef, qitemId);
  }

  setMintingGeneration(qitemId: QitemId, resolve: () => string | null): void {
    if (!this.columns.has("minting_generation_uuid")) return;
    const generation = resolve();
    if (generation === null) return;
    this.db.prepare("UPDATE queue_items SET minting_generation_uuid = ? WHERE qitem_id = ?").run(generation, qitemId);
  }

  recentActiveIdsForDestination(destination: string, limit: number): QitemId[] {
    const rows = this.db.prepare(`SELECT qitem_id FROM queue_items
      WHERE destination_session = ? AND state IN ('pending','in-progress','blocked')
      ORDER BY stored_instant_ms(ts_updated) DESC NULLS LAST, qitem_id DESC LIMIT ?`)
      .all(destination, limit) as { qitem_id: string }[];
    return rows.map((row) => mintQitemId(row.qitem_id));
  }

  countDestinationState(destination: string, state: string): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM queue_items WHERE destination_session = ? AND state = ?`)
      .get(destination, state) as { n: number };
    return row.n;
  }

  countDestinationStates(
    destination: string,
    states: readonly string[],
    opts?: { readonly liveNodeId?: NodeId; readonly seatDirectory?: SeatDirectory },
  ): number {
    if (states.length === 0) return 0;
    const placeholders = states.map(() => "?").join(", ");
    if (this.hasDestinationNodeColumns && states.some((s) => ACTIVE_QUEUE_STATE_SET.has(s))) {
      const rows = this.db.prepare(
        `SELECT state, destination_node_id, destination_node_recorded FROM queue_items WHERE destination_session = ? AND state IN (${placeholders})`,
      ).all(destination, ...states) as {
        state: string;
        destination_node_id: string | null;
        destination_node_recorded: number;
      }[];
      const isPriorNode = createSqlitePriorNodeFilter(this.db, opts?.seatDirectory ? { seatDirectory: opts.seatDirectory } : undefined);
      let count = 0;
      for (const row of rows) {
        if (ACTIVE_QUEUE_STATE_SET.has(row.state) && isPriorNode(destination, row, opts?.liveNodeId)) continue;
        count += 1;
      }
      return count;
    }
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM queue_items WHERE destination_session = ? AND state IN (${placeholders})`)
      .get(destination, ...states) as { n: number };
    return row.n;
  }

  inProgressForDestination(destination: string): FullQueueListRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM queue_items WHERE destination_session = ? AND state = 'in-progress'`)
      .all(destination) as QueueItemRow[];
    return rows.map((row) => queueListRecord(row, "full"));
  }

  countSource(source: string): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM queue_items WHERE source_session = ?`).get(source) as { n: number };
    return row.n;
  }

  private reviewQueueTableExists(): boolean {
    try { return this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get("queue_items") !== undefined; }
    catch { return false; }
  }

  private reviewQueueColumnExists(column: string): boolean {
    try {
      const columns = this.db.prepare("PRAGMA table_info(queue_items)").all() as { name: string }[];
      return columns.some(c => c.name === column);
    } catch { return false; }
  }

  private reviewAttentionFacts(rows: { qitem_id: string; ts_created: string | null; ts_updated: string | null; destination_session: string;
    state: string; priority: string | null; tier: string | null; tags: string | null; summary: string | null; blocked_on: string | null;
    closure_required_at: string | null; evidence_ref?: string | null }[]): ReviewAttentionCandidate[] {
    return rows.map(r => ({ qitemId: mintQitemId(r.qitem_id), createdAt: r.ts_created == null ? null : storedTimeOf(r.ts_created),
      updatedAt: r.ts_updated == null ? null : storedTimeOf(r.ts_updated), destinationSession: r.destination_session, state: r.state,
      priority: r.priority, tier: r.tier, tags: r.tags, summary: r.summary, blockedOn: r.blocked_on,
      closureRequiredAt: r.closure_required_at == null ? null : storedTimeOf(r.closure_required_at), evidenceRef: r.evidence_ref ?? null }));
  }

  private reviewRosterFacts(rows: Parameters<SqliteQueueItems["reviewAttentionFacts"]>[0]): ReviewAttentionCandidate[] {
    // The roster forwards stored text and reads Instants only when the domain needs them.
    const stored = (text: string | null): StoredTime | null => text == null ? null : ({ text, get at() { return storedTimeOf(text).at; } });
    return rows.map(r => ({ qitemId: mintQitemId(r.qitem_id), createdAt: stored(r.ts_created), updatedAt: stored(r.ts_updated),
      destinationSession: r.destination_session, state: r.state, priority: r.priority, tier: r.tier, tags: r.tags, summary: r.summary,
      blockedOn: r.blocked_on, closureRequiredAt: stored(r.closure_required_at), evidenceRef: r.evidence_ref ?? null }));
  }

  reviewQueuePresent(): boolean {
    return this.reviewQueueTableExists();
  }

  reviewHolderCandidates(states: readonly string[]): ReviewAttentionCandidate[] {
    const summary = this.reviewQueueColumnExists("summary") ? "summary" : "NULL AS summary";
    const rows = this.db.prepare(`SELECT qitem_id, ts_created, ts_updated, destination_session, state, priority, tier, tags, ${summary},
                blocked_on, closure_required_at
         FROM queue_items
         WHERE state IN (${states.map(() => "?").join(",")})`).all(...states) as Parameters<SqliteQueueItems["reviewAttentionFacts"]>[0];
    return this.reviewRosterFacts(rows);
  }

  reviewRecentHolderCandidates(floor: string, states: readonly string[]): ReviewAttentionCandidate[] {
    const summary = this.reviewQueueColumnExists("summary") ? "summary" : "NULL AS summary";
    const rows = this.db.prepare(`SELECT qitem_id, ts_created, ts_updated, destination_session, state, priority, tier, tags, ${summary},
                blocked_on, closure_required_at
         FROM queue_items
         WHERE ts_updated >= ?
           AND state NOT IN (${states.map(() => "?").join(",")})
           AND tags LIKE '%"slice:%'`).all(floor, ...states) as Parameters<SqliteQueueItems["reviewAttentionFacts"]>[0];
    return this.reviewRosterFacts(rows);
  }

  reviewSliceTagCandidates(name: string, states: readonly string[]): Iterable<string | null> {
    const stmt = this.db.prepare(`SELECT tags FROM queue_items WHERE state IN (${states.map(() => "?").join(",")}) AND tags LIKE ?`);
    const rows = stmt.iterate(...states, `%slice:${name}%`) as Iterable<{ tags: string | null }>;
    return (function* () { for (const row of rows) yield row.tags; })();
  }

  reviewAttentionCandidates(tag: string | null): ReviewAttentionCandidate[] {
    if (!this.reviewQueueTableExists()) return [];
    const evidence = this.reviewQueueColumnExists("evidence_ref") ? ", evidence_ref" : "";
    const summary = this.reviewQueueColumnExists("summary") ? "summary" : "NULL AS summary";
    const states = ["pending", "in-progress", "claimed", "blocked", "handed-off"];
    const tagged = tag === null ? "" : "AND tags LIKE ?";
    const stmt = this.db.prepare(`SELECT qitem_id, ts_created, ts_updated, destination_session, state, priority, tier, tags, ${summary},
      blocked_on, closure_required_at${evidence} FROM queue_items
      WHERE state IN (${states.map(() => "?").join(",")}) ${tagged}
        AND (tier = 'human-gate' OR destination_session LIKE 'human%' OR destination_session LIKE '%@external'
          OR (state = 'blocked' AND (blocked_on LIKE 'human%' OR blocked_on LIKE '%@external')))`);
    const args = tag === null ? states : [...states, `%${tag}%`];
    return this.reviewAttentionFacts(stmt.all(...args) as Parameters<SqliteQueueItems["reviewAttentionFacts"]>[0]);
  }

  reviewOverdueCandidates(ceiling: string): ReviewAttentionCandidate[] {
    if (!this.reviewQueueTableExists()) return [];
    const summary = this.reviewQueueColumnExists("summary") ? "summary" : "NULL AS summary";
    const rows = this.db.prepare(`SELECT qitem_id, ts_created, ts_updated, destination_session, state, priority, tier, tags, ${summary},
      blocked_on, closure_required_at FROM queue_items WHERE state = 'in-progress' AND closure_required_at IS NOT NULL
      AND closure_required_at < ? AND tags LIKE '%"slice:%'`).all(ceiling) as Parameters<SqliteQueueItems["reviewAttentionFacts"]>[0];
    return this.reviewAttentionFacts(rows);
  }

  workflowExceptionObligationCandidates(instanceId: string): WorkflowExceptionObligationCandidate[] {
    const rows = this.db.prepare(`SELECT qitem_id, ts_created FROM queue_items WHERE json_valid(tags)
      AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = 'workflow-exception')
      AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)`)
      .all(`instance:${instanceId}`) as { qitem_id: string; ts_created: string | null }[];
    return rows.map(r => ({ qitemId: mintQitemId(r.qitem_id), createdAt: r.ts_created == null ? null : storedTimeOf(r.ts_created) }));
  }

  workflowStuckExceptionCandidates(instanceId?: string): WorkflowStuckExceptionCandidate[] {
    const rows = this.db.prepare(`SELECT qitem_id, tags FROM queue_items
      WHERE state IN ('pending','in-progress','blocked') AND json_valid(tags)
        AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = 'workflow-exception')
        AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = 'exception:stuck_overdue')
        AND (? IS NULL OR EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?))`)
      .all(instanceId ?? null, instanceId === undefined ? null : `instance:${instanceId}`) as { qitem_id: string; tags: string }[];
    return rows.map(r => ({ qitemId: mintQitemId(r.qitem_id), tags: r.tags }));
  }

  workflowFailureExceptionIds(instanceId: string, occurrenceId: QitemId): QitemId[] {
    const rows = this.db.prepare(`SELECT qitem_id FROM queue_items
      WHERE state IN ('pending','in-progress','blocked') AND json_valid(tags)
        AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = 'workflow-exception')
        AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)
        AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)`)
      .all(`instance:${instanceId}`, `occurrence:${occurrenceId}`) as { qitem_id: string }[];
    return rows.map(r => mintQitemId(r.qitem_id));
  }

  fleetRigQueueRows(rigName: string, limit: number): FleetRigQueueRow[] {
    const like = `%@${rigName}`;
    const where = "(destination_session LIKE @like OR source_session LIKE @like)";
    const order = "ORDER BY stored_instant_ms(ts_updated) DESC NULLS LAST, qitem_id DESC LIMIT @limit";
    // The text window narrows the instant ordering to the relevant UTC day. When a full window contains unreadable
    // times, it may hide readable older rows, so retain the original full-order fallback.
    const bounded = this.db.prepare(`WITH text_window AS (
        SELECT ts_updated FROM queue_items WHERE ${where} ORDER BY ts_updated DESC LIMIT @limit),
      floor AS (SELECT substr(min(ts_updated), 1, 10) AS day, count(*) AS text_rows FROM text_window)
      SELECT destination_session, state, ts_updated, blocked_on, (SELECT text_rows FROM floor) AS text_rows FROM queue_items
       WHERE ${where} AND (ts_updated >= (SELECT day FROM floor) OR ts_updated < '0') ${order}`)
      .all({ like, limit }) as { destination_session: string; state: string; ts_updated: string | null; blocked_on: string | null; text_rows: number }[];
    const firstBounded = bounded[0];
    const missable = firstBounded?.text_rows === limit
      && bounded.filter(row => storedInstantMs(row.ts_updated) !== null).length < limit;
    const rows = missable
      ? this.db.prepare(`SELECT destination_session, state, ts_updated, blocked_on FROM queue_items WHERE ${where} ${order}`)
        .all({ like, limit }) as { destination_session: string; state: string; ts_updated: string | null; blocked_on: string | null }[]
      : bounded;
    return rows.map(r => ({ destinationSession: r.destination_session, state: r.state,
      updatedAt: r.ts_updated == null ? null : storedTimeOf(r.ts_updated), blockedOn: r.blocked_on }));
  }

  idleGateCandidates(destination: string): IdleGateCandidate[] {
    if (this.hasDestinationNodeColumns) {
      const rows = this.db.prepare(`SELECT qitem_id, tags, tier, destination_node_id, destination_node_recorded FROM queue_items
        WHERE destination_session = ? AND state IN ('pending','blocked')
        ORDER BY stored_instant_ms(ts_created) ASC NULLS FIRST, qitem_id ASC`).all(destination) as {
        qitem_id: string; tags: string | null; tier: string | null;
        destination_node_id: string | null; destination_node_recorded: number;
      }[];
      return rows.map(r => ({
        qitemId: mintQitemId(r.qitem_id),
        tags: r.tags,
        tier: r.tier,
        destinationTarget: decodeDestinationTarget(r),
      }));
    }
    const rows = this.db.prepare(`SELECT qitem_id, tags, tier FROM queue_items
      WHERE destination_session = ? AND state IN ('pending','blocked')
      ORDER BY stored_instant_ms(ts_created) ASC NULLS FIRST, qitem_id ASC`).all(destination) as { qitem_id: string; tags: string | null; tier: string | null }[];
    return rows.map(r => ({ qitemId: mintQitemId(r.qitem_id), tags: r.tags, tier: r.tier }));
  }

  idleGateItemFacts(id: QitemId): IdleGateItemFacts | null {
    const row = this.db.prepare(`SELECT q.state AS state, COALESCE(q.blocked_on,'') AS blockedOn,
      COALESCE(q.claimed_at,'') AS claimedAt,
      COALESCE((SELECT b.state FROM queue_items b WHERE b.qitem_id = q.blocked_on),'') AS blockerState
      FROM queue_items q WHERE q.qitem_id = ?`).get(id) as { state: string; blockedOn: string; claimedAt: string; blockerState: string } | undefined;
    return row ? { ...row, claimedAt: storedTimeOf(row.claimedAt) } : null;
  }

  reviewFrontierPacketOf(id: QitemId): ReviewFrontierPacket | null {
    const row = this.db.prepare(`SELECT qitem_id, state, destination_session, ts_created, claimed_at, closure_required_at
      FROM queue_items WHERE qitem_id = ?`).get(id) as { qitem_id: string; state: string; destination_session: string; ts_created: string | null; claimed_at: string | null; closure_required_at: string | null } | undefined;
    return row ? { qitemId: mintQitemId(row.qitem_id), state: row.state, destinationSession: row.destination_session,
      createdAt: row.ts_created == null ? null : storedTimeOf(row.ts_created), claimedAt: row.claimed_at == null ? null : storedTimeOf(row.claimed_at),
      closureRequiredAt: row.closure_required_at == null ? null : storedTimeOf(row.closure_required_at) } : null;
  }

  reviewWorkflowExceptionCandidates(instanceId: string): ReviewWorkflowExceptionCandidate[] {
    const rows = this.db.prepare(`SELECT qitem_id, destination_session, tier, ts_created, summary FROM queue_items
      WHERE state IN ('pending','in-progress','blocked') AND tags LIKE ? AND tags LIKE ? ORDER BY rowid`)
      .all(`%"instance:${instanceId}"%`, `%"workflow-exception"%`) as { qitem_id: string; destination_session: string; tier: string | null; ts_created: string | null; summary: string | null }[];
    return rows.map(row => ({ qitemId: mintQitemId(row.qitem_id), destinationSession: row.destination_session,
      tier: row.tier, createdAt: row.ts_created == null ? null : storedTimeOf(row.ts_created), summary: row.summary }));
  }

  activeIdsForDestinations(sessionNames: readonly string[], ownedNodeIds?: readonly NodeId[]): QitemId[] {
    const unique = [...new Set(sessionNames)];
    if (unique.length === 0) return [];
    const placeholders = unique.map(() => "?").join(", ");
    const uniqueNodes = ownedNodeIds ? [...new Set(ownedNodeIds)] : [];
    const nodeFilter = uniqueNodes.length > 0 && this.hasDestinationNodeColumns
      ? ` AND NOT (destination_node_recorded = 1 AND destination_node_id IS NOT NULL AND destination_node_id NOT IN (${uniqueNodes.map(() => "?").join(", ")}))`
      : "";
    const params: unknown[] = uniqueNodes.length > 0 && this.hasDestinationNodeColumns
      ? [...unique, ...uniqueNodes]
      : unique;
    const rows = this.db.prepare(`
      SELECT qitem_id FROM queue_items
      WHERE destination_session IN (${placeholders})
        AND state IN ('pending', 'in-progress', 'blocked')${nodeFilter}
      ORDER BY qitem_id
    `).all(...params) as { qitem_id: string }[];
    return rows.map(row => mintQitemId(row.qitem_id));
  }

  sliceMemberCreatedTimes(qitemIds: readonly QitemId[]): SliceMemberCreatedTime[] {
    if (qitemIds.length === 0) return [];
    const placeholders = qitemIds.map(() => "?").join(",");
    const rows = this.db.prepare(`SELECT qitem_id, ts_created FROM queue_items WHERE qitem_id IN (${placeholders})`)
      .all(...qitemIds) as { qitem_id: string; ts_created: string | null }[];
    return rows.map(row => ({ qitemId: mintQitemId(row.qitem_id), createdAt: row.ts_created == null ? null : storedTimeOf(row.ts_created) }));
  }

  sliceMemberLatestUpdate(qitemIds: readonly QitemId[]): Instant | null {
    if (qitemIds.length === 0) return null;
    const placeholders = qitemIds.map(() => "?").join(",");
    const row = this.db.prepare(`SELECT MAX(stored_instant_ms(ts_updated)) AS mx FROM queue_items WHERE qitem_id IN (${placeholders})`)
      .get(...qitemIds) as { mx: number | null } | undefined;
    return row?.mx == null ? null : instantOf(new Date(row.mx));
  }

  sliceMembershipShape(): SliceMembershipShape {
    const columns = this.db.prepare(`PRAGMA table_info(queue_items)`).all() as { name: string }[];
    return { tablePresent: columns.length > 0, tagsPresent: columns.some(column => column.name === "tags") };
  }

  *sliceTaggedMembership(): Iterable<SliceTaggedMembershipRow> {
    const stmt = this.db.prepare(`SELECT qitem_id, tags FROM queue_items WHERE tags LIKE '%slice:%' ORDER BY stored_instant_ms(ts_created) DESC NULLS LAST, qitem_id DESC`);
    for (const row of stmt.iterate() as Iterable<{ qitem_id: string; tags: string | null }>) {
      yield { qitemId: mintQitemId(row.qitem_id), tags: row.tags };
    }
  }

  *sliceFallbackMembership(tagsPresent: boolean): Iterable<SliceFallbackMembershipRow> {
    const scan = tagsPresent ? this.db.prepare(`SELECT qitem_id, body, tags FROM queue_items`) : this.db.prepare(`SELECT qitem_id, body FROM queue_items`);
    for (const row of scan.iterate() as Iterable<{ qitem_id: string; body: string; tags?: string | null }>) {
      yield { qitemId: mintQitemId(row.qitem_id), body: row.body, tags: row.tags };
    }
  }

  private viewFilter(opts: QueueViewOptions): { clause: string; params: (string | number)[]; filterParams: string[] } {
    const fixtures = opts.includeFixtures ? "1=1" : `(
    destination_session NOT LIKE '%@test-%' AND
    destination_session NOT LIKE '%@fixture-%' AND
    source_session NOT LIKE '%@test-%' AND
    source_session NOT LIKE '%@fixture-%'
  )`;
    const rigClause = opts.rig ? `AND (destination_session LIKE ? ESCAPE '\\' OR source_session LIKE ? ESCAPE '\\')` : "";
    const rigPattern = opts.rig ? `%@${opts.rig.replace(/[\\%_]/g, "\\$&")}` : undefined;
    const filterParams = rigPattern ? [rigPattern, rigPattern] : [];
    return { clause: `${fixtures} ${rigClause}`, params: [...filterParams, opts.limit], filterParams };
  }

  pickupQueueItemsForView(opts: QueueViewOptions): PickupQueueViewItem[] {
    const filter = this.viewFilter(opts);
    if (this.hasDestinationNodeColumns) {
      const rows = this.db.prepare(`SELECT qitem_id, source_session, destination_session, state, claimed_at, last_heartbeat, ts_updated, destination_node_id, destination_node_recorded
               FROM queue_items WHERE claimed_at IS NOT NULL AND state IN ('in-progress', 'blocked') AND ${filter.clause}
               ORDER BY stored_instant_ms(claimed_at) ASC NULLS LAST, qitem_id ASC`).all(...filter.filterParams) as {
          qitem_id: string; source_session: string; destination_session: string; state: string; claimed_at: string; last_heartbeat: string | null; ts_updated: string;
          destination_node_id: string | null; destination_node_recorded: number }[];
      const isPriorNode = createSqlitePriorNodeFilter(this.db);
      const out: PickupQueueViewItem[] = [];
      const limit = Math.max(0, opts.limit);
      for (const row of rows) {
        if (out.length >= limit) break;
        if (isPriorNode(row.destination_session, row)) continue;
        out.push({ qitemId: mintQitemId(row.qitem_id), sourceSession: row.source_session, destinationSession: row.destination_session,
          state: row.state, claimedAt: storedTimeOf(row.claimed_at), lastHeartbeat: row.last_heartbeat == null ? null : storedTimeOf(row.last_heartbeat),
          updatedAt: storedTimeOf(row.ts_updated) });
      }
      return out;
    }
    const rows = this.db.prepare(`SELECT qitem_id, source_session, destination_session, state, claimed_at, last_heartbeat, ts_updated
             FROM queue_items WHERE claimed_at IS NOT NULL AND state IN ('in-progress', 'blocked') AND ${filter.clause}
             ORDER BY stored_instant_ms(claimed_at) ASC NULLS LAST, qitem_id ASC LIMIT ?`).all(...filter.params) as {
        qitem_id: string; source_session: string; destination_session: string; state: string; claimed_at: string; last_heartbeat: string | null; ts_updated: string }[];
    return rows.map(row => ({ qitemId: mintQitemId(row.qitem_id), sourceSession: row.source_session, destinationSession: row.destination_session,
      state: row.state, claimedAt: storedTimeOf(row.claimed_at), lastHeartbeat: row.last_heartbeat == null ? null : storedTimeOf(row.last_heartbeat),
      updatedAt: storedTimeOf(row.ts_updated) }));
  }

  podLoadForView(opts: QueueViewOptions): PodLoadView[] {
    const filter = this.viewFilter(opts);
    if (this.hasDestinationNodeColumns) {
      const rows = this.db.prepare(`SELECT destination_session, destination_node_id, destination_node_recorded FROM queue_items
            WHERE state IN ('pending', 'in-progress', 'blocked') AND ${filter.clause}`).all(...filter.filterParams) as {
          destination_session: string; destination_node_id: string | null; destination_node_recorded: number }[];
      const isPriorNode = createSqlitePriorNodeFilter(this.db);
      const counts: Map<string, number> = new Map();
      for (const row of rows) {
        if (isPriorNode(row.destination_session, row)) continue;
        counts.set(row.destination_session, (counts.get(row.destination_session) ?? 0) + 1);
      }
      return [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, Math.max(0, opts.limit))
        .map(([pod, activeCount]) => ({ pod, activeCount }));
    }
    const rows = this.db.prepare(`SELECT destination_session AS pod, COUNT(*) AS active_count FROM queue_items
          WHERE state IN ('pending', 'in-progress', 'blocked') AND ${filter.clause}
          GROUP BY destination_session ORDER BY active_count DESC LIMIT ?`).all(...filter.params) as { pod: string; active_count: number }[];
    return rows.map(row => ({ pod: row.pod, activeCount: row.active_count }));
  }

  recentQueueItemsForView(opts: QueueViewOptions): RecentQueueViewItem[] {
    const filter = this.viewFilter(opts);
    if (this.hasDestinationNodeColumns) {
      const rows = this.db.prepare(`SELECT qitem_id, source_session, destination_session, state, priority, tier, ts_updated, body, destination_node_id, destination_node_recorded
            FROM queue_items WHERE state IN ('pending', 'in-progress', 'blocked') AND ${filter.clause}
            ORDER BY stored_instant_ms(ts_updated) DESC NULLS LAST, qitem_id DESC`).all(...filter.filterParams) as {
          qitem_id: string; source_session: string; destination_session: string; state: string; priority: string; tier: string | null; ts_updated: string; body: string | null;
          destination_node_id: string | null; destination_node_recorded: number }[];
      const isPriorNode = createSqlitePriorNodeFilter(this.db);
      const out: RecentQueueViewItem[] = [];
      const limit = Math.max(0, opts.limit);
      for (const row of rows) {
        if (out.length >= limit) break;
        if (isPriorNode(row.destination_session, row)) continue;
        out.push({ qitemId: mintQitemId(row.qitem_id), sourceSession: row.source_session, destinationSession: row.destination_session,
          state: row.state, priority: row.priority, tier: row.tier, updatedAt: storedTimeOf(row.ts_updated), body: row.body });
      }
      return out;
    }
    const rows = this.db.prepare(`SELECT qitem_id, source_session, destination_session, state, priority, tier, ts_updated, body
          FROM queue_items WHERE state IN ('pending', 'in-progress', 'blocked') AND ${filter.clause}
          ORDER BY stored_instant_ms(ts_updated) DESC NULLS LAST, qitem_id DESC LIMIT ?`).all(...filter.params) as {
        qitem_id: string; source_session: string; destination_session: string; state: string; priority: string; tier: string | null; ts_updated: string; body: string | null }[];
    return rows.map(row => ({ qitemId: mintQitemId(row.qitem_id), sourceSession: row.source_session, destinationSession: row.destination_session,
      state: row.state, priority: row.priority, tier: row.tier, updatedAt: storedTimeOf(row.ts_updated), body: row.body }));
  }

  founderQueueItemsForView(opts: QueueViewOptions): FounderQueueViewItem[] {
    const filter = this.viewFilter(opts);
    if (this.hasDestinationNodeColumns) {
      const rows = this.db.prepare(`SELECT qitem_id, source_session, destination_session, state, priority, tier, ts_updated, destination_node_id, destination_node_recorded
            FROM queue_items WHERE (priority = 'critical' OR tier IN ('critical', 'fast')) AND state IN ('pending', 'in-progress', 'blocked')
              AND ${filter.clause} ORDER BY stored_instant_ms(ts_updated) DESC NULLS LAST, qitem_id DESC`).all(...filter.filterParams) as {
          qitem_id: string; source_session: string; destination_session: string; state: string; priority: string; tier: string | null; ts_updated: string;
          destination_node_id: string | null; destination_node_recorded: number }[];
      const isPriorNode = createSqlitePriorNodeFilter(this.db);
      const out: FounderQueueViewItem[] = [];
      const limit = Math.max(0, opts.limit);
      for (const row of rows) {
        if (out.length >= limit) break;
        if (isPriorNode(row.destination_session, row)) continue;
        out.push({ qitemId: mintQitemId(row.qitem_id), sourceSession: row.source_session, destinationSession: row.destination_session,
          state: row.state, priority: row.priority, tier: row.tier, updatedAt: storedTimeOf(row.ts_updated) });
      }
      return out;
    }
    const rows = this.db.prepare(`SELECT qitem_id, source_session, destination_session, state, priority, tier, ts_updated
          FROM queue_items WHERE (priority = 'critical' OR tier IN ('critical', 'fast')) AND state IN ('pending', 'in-progress', 'blocked')
            AND ${filter.clause} ORDER BY stored_instant_ms(ts_updated) DESC NULLS LAST, qitem_id DESC LIMIT ?`).all(...filter.params) as {
        qitem_id: string; source_session: string; destination_session: string; state: string; priority: string; tier: string | null; ts_updated: string }[];
    return rows.map(row => ({ qitemId: mintQitemId(row.qitem_id), sourceSession: row.source_session, destinationSession: row.destination_session,
      state: row.state, priority: row.priority, tier: row.tier, updatedAt: storedTimeOf(row.ts_updated) }));
  }

  escalationQueueItemsForView(opts: QueueViewOptions): EscalationQueueViewItem[] {
    const filter = this.viewFilter(opts);
    if (this.hasDestinationNodeColumns) {
      const rows = this.db.prepare(`SELECT qitem_id, source_session, destination_session, state, closure_reason, closure_target, ts_updated, destination_node_id, destination_node_recorded
            FROM queue_items WHERE (closure_reason = 'escalation'
                   OR (state IN ('pending', 'in-progress', 'blocked') AND tags LIKE '%"wake-escalation"%')) AND ${filter.clause}
            ORDER BY stored_instant_ms(ts_updated) DESC NULLS LAST, qitem_id DESC`).all(...filter.filterParams) as {
          qitem_id: string; source_session: string; destination_session: string; state: string; closure_reason: string | null; closure_target: string | null; ts_updated: string;
          destination_node_id: string | null; destination_node_recorded: number }[];
      const isPriorNode = createSqlitePriorNodeFilter(this.db);
      const out: EscalationQueueViewItem[] = [];
      const limit = Math.max(0, opts.limit);
      for (const row of rows) {
        if (out.length >= limit) break;
        if (ACTIVE_QUEUE_STATE_SET.has(row.state) && isPriorNode(row.destination_session, row)) continue;
        out.push({ qitemId: mintQitemId(row.qitem_id), sourceSession: row.source_session, destinationSession: row.destination_session,
          state: row.state, closureReason: row.closure_reason, closureTarget: row.closure_target, updatedAt: storedTimeOf(row.ts_updated) });
      }
      return out;
    }
    const rows = this.db.prepare(`SELECT qitem_id, source_session, destination_session, state, closure_reason, closure_target, ts_updated
          FROM queue_items WHERE (closure_reason = 'escalation'
                 OR (state IN ('pending', 'in-progress', 'blocked') AND tags LIKE '%"wake-escalation"%')) AND ${filter.clause}
          ORDER BY stored_instant_ms(ts_updated) DESC NULLS LAST, qitem_id DESC LIMIT ?`).all(...filter.params) as {
        qitem_id: string; source_session: string; destination_session: string; state: string; closure_reason: string | null; closure_target: string | null; ts_updated: string }[];
    return rows.map(row => ({ qitemId: mintQitemId(row.qitem_id), sourceSession: row.source_session, destinationSession: row.destination_session,
      state: row.state, closureReason: row.closure_reason, closureTarget: row.closure_target, updatedAt: storedTimeOf(row.ts_updated) }));
  }

  heldQueueItemsForView(opts: QueueViewOptions): HeldQueueViewItem[] {
    const filter = this.viewFilter(opts);
    if (this.hasDestinationNodeColumns) {
      const rows = this.db.prepare(`SELECT qitem_id, source_session, destination_session, state, blocked_on, ts_updated, body, destination_node_id, destination_node_recorded
            FROM queue_items WHERE (state = 'blocked' OR blocked_on IS NOT NULL) AND ${filter.clause}
            ORDER BY stored_instant_ms(ts_updated) DESC NULLS LAST, qitem_id DESC`).all(...filter.filterParams) as {
          qitem_id: string; source_session: string; destination_session: string; state: string; blocked_on: string | null; ts_updated: string; body: string | null;
          destination_node_id: string | null; destination_node_recorded: number }[];
      const isPriorNode = createSqlitePriorNodeFilter(this.db);
      const out: HeldQueueViewItem[] = [];
      const limit = Math.max(0, opts.limit);
      for (const row of rows) {
        if (out.length >= limit) break;
        if (ACTIVE_QUEUE_STATE_SET.has(row.state) && isPriorNode(row.destination_session, row)) continue;
        out.push({ qitemId: mintQitemId(row.qitem_id), sourceSession: row.source_session, destinationSession: row.destination_session,
          state: row.state, blockedOn: row.blocked_on, updatedAt: storedTimeOf(row.ts_updated), body: row.body });
      }
      return out;
    }
    const rows = this.db.prepare(`SELECT qitem_id, source_session, destination_session, state, blocked_on, ts_updated, body
          FROM queue_items WHERE (state = 'blocked' OR blocked_on IS NOT NULL) AND ${filter.clause}
          ORDER BY stored_instant_ms(ts_updated) DESC NULLS LAST, qitem_id DESC LIMIT ?`).all(...filter.params) as {
        qitem_id: string; source_session: string; destination_session: string; state: string; blocked_on: string | null; ts_updated: string; body: string | null }[];
    return rows.map(row => ({ qitemId: mintQitemId(row.qitem_id), sourceSession: row.source_session, destinationSession: row.destination_session,
      state: row.state, blockedOn: row.blocked_on, updatedAt: storedTimeOf(row.ts_updated), body: row.body }));
  }

  executionMissionRows(likes: readonly string[]): ExecutionMissionRow[] {
    const where = likes.map(() => "(tags LIKE ? OR body LIKE ?)").join(" OR ");
    const rows = this.db.prepare(`SELECT qitem_id, source_session, destination_session, state, tags, body, summary, claimed_at,
              last_heartbeat, blocked_on, ts_created, ts_updated FROM queue_items WHERE (${where})`)
      .all(...likes.flatMap(like => [like, like])) as { qitem_id: string; source_session: string; destination_session: string;
        state: string; tags: string | null; body: string | null; summary: string | null; claimed_at: string | null;
        last_heartbeat: string | null; blocked_on: string | null; ts_created: string; ts_updated: string }[];
    return rows.map(row => ({ qitemId: mintQitemId(row.qitem_id), sourceSession: row.source_session, destinationSession: row.destination_session,
      state: row.state, tags: row.tags, body: row.body, summary: row.summary, claimedAt: row.claimed_at == null ? null : storedTimeOf(row.claimed_at),
      lastHeartbeat: row.last_heartbeat == null ? null : storedTimeOf(row.last_heartbeat), blockedOn: row.blocked_on,
      tsCreated: storedTimeOf(row.ts_created), tsUpdated: storedTimeOf(row.ts_updated) }));
  }

  executionMissionCandidateIds(likes: readonly string[]): QitemId[] {
    const where = likes.map(() => "(tags LIKE ? OR body LIKE ?)").join(" OR ");
    const rows = this.db.prepare(`SELECT qitem_id FROM queue_items WHERE (${where})
    ORDER BY stored_instant_ms(ts_created) DESC NULLS LAST, qitem_id DESC`)
      .all(...likes.flatMap(like => [like, like])) as { qitem_id: string }[];
    return rows.map(row => mintQitemId(row.qitem_id));
  }

  lifecyclePacketOf(qitemId: QitemId): LifecyclePacketFacts | null {
    const row: LifecyclePacketRow | undefined = this.db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(qitemId) as Record<string, unknown> | undefined;
    return row ? { destinationSession: row.destination_session, state: row.state, blockedOn: row.blocked_on, summary: row.summary, evidenceRef: row.evidence_ref } : null;
  }

  lifecycleBlockerOf(qitemId: QitemId): LifecycleBlockerFacts | null {
    const row = this.db.prepare("SELECT qitem_id, summary, destination_session, state, evidence_ref FROM queue_items WHERE qitem_id = ?")
      .get(qitemId) as { qitem_id: string; summary: unknown; destination_session: unknown; state: unknown; evidence_ref: unknown } | undefined;
    return row ? { qitemId: mintQitemId(row.qitem_id), summary: row.summary, destinationSession: row.destination_session, state: row.state, evidenceRef: row.evidence_ref } : null;
  }

  executionWaveMaps(missions: readonly string[]): ExecutionWaveMapFact[] {
    const missionWhere = missions.map(() => "tags LIKE ?").join(" OR ");
    const rows = this.db.prepare(`SELECT qitem_id, body, tags FROM queue_items
        WHERE tags LIKE '%format:wave-map-v1%' AND (${missionWhere})
        ORDER BY stored_instant_ms(ts_created) DESC NULLS LAST, qitem_id DESC`)
      .all(...missions.map(mission => `%mission:${mission}%`)) as { qitem_id: string; body: string | null; tags: string | null }[];
    return rows.map(row => ({ qitemId: mintQitemId(row.qitem_id), body: row.body, tags: row.tags }));
  }

  executionActiveMissionRows(): ExecutionActiveMissionFact[] {
    return this.db.prepare(`SELECT tags, body FROM queue_items WHERE state = 'in-progress' ORDER BY stored_instant_ms(ts_updated) DESC NULLS LAST, qitem_id DESC`)
      .all() as ExecutionActiveMissionFact[];
  }

  hasSweepSeatSuccessor(sourceQitemId: QitemId, target: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM queue_items s
          WHERE (s.destination_session = ? OR s.qitem_id = ?) AND s.qitem_id != ?
            AND (s.handed_off_from = ? OR (
              s.chain_of_record IS NOT NULL
              AND json_valid(s.chain_of_record)
              AND EXISTS (SELECT 1 FROM json_each(s.chain_of_record) WHERE value = ?)
            )) LIMIT 1`).get(target, target, sourceQitemId, sourceQitemId, sourceQitemId));
  }

  unreadableSweepSeatSuccessors(sourceQitemId: QitemId, target: string): QitemId[] {
    const rows = this.db.prepare(`SELECT s.qitem_id FROM queue_items s
        WHERE (s.destination_session = ? OR s.qitem_id = ?) AND s.qitem_id != ?
          AND s.chain_of_record IS NOT NULL AND NOT json_valid(s.chain_of_record)
          AND instr(s.chain_of_record, '"' || ? || '"') > 0
        ORDER BY s.qitem_id`).all(target, target, sourceQitemId, sourceQitemId) as { qitem_id: string }[];
    return rows.map(row => mintQitemId(row.qitem_id));
  }

  sweepFindingByDedupTag(dedupTag: string): SweepFinding | null {
    const chosen = hasLinks(this.db, "queue_sweep_finding_links") ? this.linkedSweepFinding(dedupTag) : this.unlinkedSweepFinding(dedupTag);
    return chosen ? { qitemId: mintQitemId(chosen.qitem_id), state: chosen.state, updatedAt: storedTimeOf(chosen.ts_updated) } : null;
  }

  /** Migration 159's link table is keyed by tag and then by preference, so the first link of the tag is the finding: one row is read, however
   *  many hold the tag. A row whose tags are not valid JSON has no link: those rows alone are tried one by one, through migration 150's index. */
  private linkedSweepFinding(dedupTag: string): SweepFindingRow | undefined {
    const linked = this.db.prepare(`SELECT q.qitem_id, q.state, q.ts_updated, q.ts_created FROM queue_sweep_finding_links l CROSS JOIN queue_items q ON q.qitem_id = l.holder_qitem_id
            WHERE l.tag = ? ORDER BY l.closed, l.updated DESC, l.created DESC, l.holder_qitem_id DESC LIMIT 1`).get(dedupTag) as SweepFindingRow | undefined;
    const damaged = this.db.prepare(`SELECT qitem_id, state, ts_updated, ts_created FROM queue_items
            WHERE NOT json_valid(tags) AND instr(tags, '"' || ? || '"') > 0`).all(dedupTag) as SweepFindingRow[];
    return damaged.reduce((best, row) => (best === undefined || preferredSweepFinding(row, best) ? row : best), linked);
  }

  /** A database without the link table (one built from a partial migration list): the older read, with migration 099's predicate repeated
   *  exactly so that its index stays eligible. */
  private unlinkedSweepFinding(dedupTag: string): SweepFindingRow | undefined {
    return this.db.prepare(`SELECT qitem_id, state, ts_updated, ts_created FROM queue_items
            WHERE (tags LIKE '%"stuck-sweep:%') AND instr(tags, '"' || ? || '"') > 0
            ORDER BY CASE WHEN state IN ('pending', 'in-progress', 'blocked') THEN 0 ELSE 1 END,
                     stored_instant_ms(ts_updated) DESC NULLS FIRST, stored_instant_ms(ts_created) DESC NULLS FIRST, qitem_id DESC
            LIMIT 1`).get(dedupTag) as SweepFindingRow | undefined;
  }

  /** One page of a sweep scan over rows by state: up to limit rows of one state in store order, each saying whether it meets the condition. */
  private sweepPage<C extends keyof SweepScanRow, T>(states: readonly string[], columns: readonly C[], condition: string, params: readonly string[], page: SweepPageRequest, read: (row: Pick<SweepScanRow, C>) => T): SweepPage<T> {
    const at = page.after ?? { state: 0, position: 0 };
    const rows = this.db.prepare(`SELECT rowid AS position, ${columns.join(", ")}, (${condition}) AS selected FROM queue_items WHERE state = ? AND rowid > ? ORDER BY rowid LIMIT ?`)
      .all(...params, states[at.state], at.position, page.limit) as (Pick<SweepScanRow, C> & { position: number; selected: number | null })[];
    const last = rows.at(-1);
    const next = last !== undefined && rows.length === page.limit ? { state: at.state, position: last.position }
      : at.state + 1 < states.length ? { state: at.state + 1, position: 0 } : null;
    return { rows: rows.filter((row) => row.selected === 1).map(read), next };
  }

  openSweepFindings(findingTag: string, page: SweepPageRequest): SweepPage<OpenSweepFinding> {
    return this.sweepPage(OPEN_SWEEP_STATES, ["qitem_id", "source_session", "tags"], "tags LIKE ?", [`%"${findingTag}"%`], page,
      (row) => ({ qitemId: mintQitemId(row.qitem_id), sourceSession: row.source_session, tags: row.tags }));
  }

  overdueSweepCandidates(page: SweepPageRequest): SweepPage<OverdueSweepCandidate> {
    return this.sweepPage(IN_PROGRESS, ["qitem_id", "closure_required_at"], OVERDUE_CONDITION, [], page,
      (row) => ({ qitemId: mintQitemId(row.qitem_id), closureRequiredAt: storedTimeOf(row.closure_required_at) }));
  }

  claimedSweepCandidates(page: SweepPageRequest): SweepPage<QitemId> {
    return this.sweepPage(IN_PROGRESS, ["qitem_id"], CLAIMED_CONDITION, [], page, (row) => mintQitemId(row.qitem_id));
  }


  undeliveredSweepCandidates(page: SweepPageRequest): SweepPage<UndeliveredSweepCandidate> {
    return this.sweepPage(OPEN_SWEEP_STATES, ["qitem_id", "ts_created"], this.undeliveredCondition(), [], page,
      (row) => ({ qitemId: mintQitemId(row.qitem_id), createdAt: storedTimeOf(row.ts_created) }));
  }

  unclaimedSweepCandidates(page: SweepPageRequest): SweepPage<QitemId> {
    return this.sweepPage(PENDING, ["qitem_id"], UNCLAIMED_CONDITION, [], page, (row) => mintQitemId(row.qitem_id));
  }

  openDanglingSweepTagTexts(prefix: string, page: SweepPageRequest): SweepPage<string> {
    return this.sweepPage(OPEN_SWEEP_STATES, ["tags"], "tags LIKE ?", [`%"${prefix}%`], page, (row) => row.tags);
  }

  custodySweepCandidates(boundDay: string, page: SweepPageRequest): SweepPage<CustodySweepCandidate> {
    // A row changed while the scan runs moves to the end of this order, so it may be seen twice but is not passed over.
    const rows = this.db.prepare(`SELECT rowid AS position, qitem_id, ts_updated, (${CUSTODY_CONDITION}) AS selected FROM queue_items
          WHERE (ts_updated, rowid) > (?, ?) ORDER BY ts_updated, rowid LIMIT ?`)
      .all(page.after?.at?.text ?? boundDay, page.after?.position ?? -1, page.limit) as { position: number; qitem_id: string; ts_updated: string; selected: number | null }[];
    const last = rows.at(-1);
    return {
      rows: rows.filter((row) => row.selected === 1).map((row) => ({ qitemId: mintQitemId(row.qitem_id), updatedAt: storedTimeOf(row.ts_updated) })),
      next: last !== undefined && rows.length === page.limit ? { state: 0, position: last.position, at: storedTimeOf(last.ts_updated) } : null,
    };
  }

  isSweepCandidate(selection: SweepSelection, qitemId: QitemId): boolean {
    const conditions: Record<SweepSelection, readonly [readonly string[] | null, string]> = {
      overdue: [IN_PROGRESS, OVERDUE_CONDITION], claimed: [IN_PROGRESS, CLAIMED_CONDITION],
      undelivered: [OPEN_SWEEP_STATES, this.undeliveredCondition()], unclaimed: [PENDING, UNCLAIMED_CONDITION],
      custody: [null, CUSTODY_CONDITION], open: [OPEN_SWEEP_STATES, "1"],
    };
    const [states, condition] = conditions[selection];
    const row = this.db.prepare(`SELECT state, (${condition}) AS selected FROM queue_items WHERE qitem_id = ?`).get(qitemId) as { state: string; selected: number | null } | undefined;
    return row?.selected === 1 && (states === null || states.includes(row.state));
  }


  recoveryCandidatesOf(tag: string, readable: boolean): QueueRecoveryCandidate[] {
    // Readable tags: migration 160 keys the links of a recovery tag in the order findQueueRecovery prefers their rows, so the
    // first link is the only row read, however many hold the tag. A database without that key (one built from a partial
    // migration list) and any other tag keep the pre-150 read of every holder, which is the reference.
    // Damaged tags: `NOT json_valid(tags)` is migration 150's partial index predicate, so only those rows are read.
    const sql = !readable
      ? `SELECT qitem_id, state, ts_updated FROM queue_items WHERE NOT json_valid(tags) AND instr(tags, '"' || ? || '"') > 0`
      : tag.startsWith("recovery-for:") && hasLinks(this.db, "queue_recovery_links")
        ? "SELECT q.qitem_id, q.state, q.ts_updated FROM queue_recovery_links l CROSS JOIN queue_items q ON q.qitem_id = l.holder_qitem_id WHERE l.tag = ? ORDER BY l.closed, l.updated DESC, l.holder_qitem_id DESC LIMIT 1"
        : "SELECT qitem_id, state, ts_updated FROM queue_items WHERE json_valid(tags) AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)";
    const rows = this.db.prepare(sql).all(tag) as { qitem_id: string; state: string; ts_updated: string }[];
    return rows.map(row => ({ qitemId: mintQitemId(row.qitem_id), state: row.state, updatedAt: storedTimeOf(row.ts_updated) }));
  }

  failedWakeAttemptOf(qitemId: QitemId): StoredTime | null {
    const row = this.db.prepare("SELECT last_nudge_attempt AS at FROM queue_items WHERE qitem_id = ? AND (last_nudge_result LIKE 'failed:%' OR last_nudge_result LIKE 'retained:%')").get(qitemId) as { at: string | null } | undefined;
    return row?.at == null ? null : storedTimeOf(row.at);
  }

  damagedTaggedItems(query: DamagedTagQuery): DamagedTaggedItem[] {
    const where: string[] = [];
    const args: string[] = [];
    for (const tag of query.tags) { where.push(`instr(tags, '"' || ? || '"') > 0`); args.push(tag); }
    if (query.without !== undefined) { where.push(`instr(tags, '"' || ? || '"') = 0`); args.push(query.without); }
    if (query.states?.length) { where.push(`state IN (${query.states.map(() => "?").join(", ")})`); args.push(...query.states); }
    const rows = this.db.prepare(`SELECT qitem_id, state, ts_created FROM queue_items WHERE ${where.join(" AND ")} AND NOT json_valid(tags)
    ORDER BY stored_instant_ms(ts_created) ASC NULLS FIRST, qitem_id`).all(...args) as { qitem_id: string; state: string; ts_created: string }[];
    return rows.map(row => ({ qitemId: mintQitemId(row.qitem_id), state: row.state, tsCreated: storedTimeOf(row.ts_created) }));
  }

  replaceWakeAggregateTags(qitemId: QitemId, tags: readonly string[]): void {
    this.db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(JSON.stringify(tags), qitemId);
  }

  promptRefusalCandidates(refusedPrefix: string, alertTag: string): PromptRefusalCandidate[] {
    const rows = this.db.prepare(`SELECT DISTINCT q.qitem_id, q.destination_session FROM queue_items q
    JOIN queue_transitions t ON t.qitem_id = q.qitem_id
    WHERE t.transition_note LIKE ? AND (q.state IN ('pending','in-progress','blocked') OR EXISTS (
      SELECT 1 FROM queue_items a WHERE a.state IN ('pending','in-progress','blocked')
      AND json_valid(a.tags) AND EXISTS (SELECT 1 FROM json_each(a.tags) WHERE value = ?)
      AND EXISTS (SELECT 1 FROM json_each(a.tags) WHERE value = 'recovery-for:' || q.qitem_id)))`)
      .all(`${refusedPrefix}%`, alertTag) as { qitem_id: string; destination_session: string }[];
    return rows.map(row => ({ qitemId: mintQitemId(row.qitem_id), destinationSession: row.destination_session }));
  }

  hasClosedPromptDisposition(alertTag: string, episodeTag: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM queue_items WHERE state NOT IN ('pending','in-progress','blocked')
        AND json_valid(tags) AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)
        AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?) LIMIT 1`)
      .get(alertTag, episodeTag));
  }

  openPromptAggregateIds(alertTag: string): QitemId[] {
    const rows = this.db.prepare(`SELECT qitem_id FROM queue_items WHERE state IN ('pending','in-progress','blocked')
    AND json_valid(tags) AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)`)
      .all(alertTag) as { qitem_id: string }[];
    return rows.map(row => mintQitemId(row.qitem_id));
  }

  usageLimitBlockerId(blockerTag: string, poolTag: string, producer: string, bodyLead: string): QitemId | null {
    const row = this.db.prepare(
      `SELECT qitem_id FROM queue_items
      WHERE state IN ('pending', 'in-progress', 'blocked')
        AND (CASE WHEN json_valid(queue_items.tags)
              THEN EXISTS (SELECT 1 FROM json_each(queue_items.tags) WHERE value = ?)
               AND EXISTS (SELECT 1 FROM json_each(queue_items.tags) WHERE value = ?)
              ELSE instr(queue_items.tags, '"' || ? || '"') > 0 AND instr(queue_items.tags, '"' || ? || '"') > 0 END
              OR (queue_items.source_session = ? AND substr(queue_items.body, 1, length(?)) = ?))
      LIMIT 1`,
    ).get(blockerTag, poolTag, blockerTag, poolTag, producer, bodyLead, bodyLead) as { qitem_id: string } | undefined;
    return row ? mintQitemId(row.qitem_id) : null;
  }

  openWakeEscalationAggregates(tag: string): OpenWakeEscalation[] {
    const rows = this.db.prepare("SELECT qitem_id, source_session, tags, ts_created FROM queue_items WHERE state IN ('pending','in-progress','blocked') AND tags LIKE ?")
      .all(`%"${tag}"%`) as { qitem_id: string; source_session: string; tags: string | null; ts_created: string }[];
    return rows.map(row => ({ qitemId: mintQitemId(row.qitem_id), sourceSession: row.source_session, tags: row.tags, createdAt: storedTimeOf(row.ts_created) }));
  }

  openWakeEscalationCount(tag: string): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM queue_items
            WHERE state IN ('pending','in-progress','blocked') AND tags LIKE ?`)
      .get(`%"${tag}"%`) as { n: number }).n;
  }

  openWakeEscalationId(dedupTag: string): QitemId | null {
    const row = this.db.prepare(`SELECT qitem_id FROM queue_items
        WHERE state IN ('pending','in-progress','blocked') AND tags LIKE ? LIMIT 1`)
      .get(`%"${dedupTag}"%`) as { qitem_id: string } | undefined;
    return row ? mintQitemId(row.qitem_id) : null;
  }

  isRetiredPromptRecovery(qitemId: QitemId, promptTag: string, retirementNote: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM queue_items q WHERE q.qitem_id = ?
        AND json_valid(q.tags) AND EXISTS (SELECT 1 FROM json_each(q.tags) WHERE value = ?)
        AND EXISTS (SELECT 1 FROM queue_transitions t WHERE t.qitem_id = q.qitem_id
          AND t.actor_session = q.source_session AND t.transition_note = ?)`)
      .get(qitemId, promptTag, retirementNote));
  }

  recoveryDispositionOf(qitemId: QitemId): QueueRecoveryDisposition | null {
    const row = this.db.prepare("SELECT destination_session, tags FROM queue_items WHERE qitem_id = ?")
      .get(qitemId) as { destination_session: string; tags: string | null } | undefined;
    return row ? { destinationSession: row.destination_session, tags: row.tags } : null;
  }

  wakeBackstopItemOf(qitemId: QitemId): WakeBackstopItem | null {
    const row = this.db.prepare(`SELECT qitem_id AS qitemId, state, source_session AS sourceSession,
    destination_session AS destinationSession, claimed_at AS claimedAt, handed_off_from AS handedOffFrom,
    last_heartbeat AS lastHeartbeat, last_nudge_result AS lastNudgeResult,
    last_nudge_attempt AS lastNudgeAttempt, ts_created AS tsCreated FROM queue_items WHERE qitem_id = ?`)
      .get(qitemId) as { qitemId: string; state: WakeBackstopItem["state"]; sourceSession: string; destinationSession: string;
        claimedAt: string | null; handedOffFrom: string | null; lastHeartbeat: string | null; lastNudgeResult: string | null;
        lastNudgeAttempt: string | null; tsCreated: string } | undefined;
    if (!row) return null;
    return { ...row, qitemId: mintQitemId(row.qitemId), claimedAt: row.claimedAt === null ? null : storedTimeOf(row.claimedAt),
      lastHeartbeat: row.lastHeartbeat === null ? null : storedTimeOf(row.lastHeartbeat),
      lastNudgeAttempt: row.lastNudgeAttempt === null ? null : storedTimeOf(row.lastNudgeAttempt), tsCreated: storedTimeOf(row.tsCreated) };
  }

  pendingHandedOffWakeCandidates(): QitemId[] {
    const rows = this.db.prepare(`SELECT qitem_id FROM queue_items
          WHERE state = 'pending' AND claimed_at IS NULL AND handed_off_from IS NOT NULL`).all() as { qitem_id: string }[];
    return rows.map(row => mintQitemId(row.qitem_id));
  }

  parkedOwnerWakeFailureCandidates(): QitemId[] {
    const rows = this.db.prepare(`SELECT q.qitem_id FROM queue_items q
      WHERE q.state = 'in-progress' AND q.claimed_at IS NOT NULL
        AND q.last_nudge_result LIKE 'failed:%'
        AND EXISTS (
          SELECT 1 FROM queue_transitions t
           WHERE t.qitem_id = q.qitem_id
             AND t.transition_note LIKE 'parked-owner wake delivery failed:%'
        )`).all() as { qitem_id: string }[];
    return rows.map(row => mintQitemId(row.qitem_id));
  }

  postureContextOf(qitemId: QitemId): QueuePostureContext | null {
    const row = this.db.prepare("SELECT tags, destination_session FROM queue_items WHERE qitem_id = ?").get(qitemId) as { tags: string | null; destination_session: string } | undefined;
    return row ? { tags: row.tags, destinationSession: row.destination_session } : null;
  }

  storySnapshotsOf(qitemIds: QitemId[]): QueueStorySnapshot[] {
    if (qitemIds.length === 0) return [];
    const placeholders = qitemIds.map(() => "?").join(",");
    // SELECT * preserves the pre-summary-column schema used by older stores.
    const rows = this.db.prepare(`SELECT * FROM queue_items WHERE qitem_id IN (${placeholders})`).all(...qitemIds) as {
      qitem_id: string; ts_created: string; source_session: string; destination_session: string;
      state: string; body: string; tier: string | null; summary?: string | null;
    }[];
    return rows.map((row) => ({ qitemId: mintQitemId(row.qitem_id), createdAt: storedTimeOf(row.ts_created),
      sourceSession: row.source_session, destinationSession: row.destination_session, state: row.state,
      body: row.body, tier: row.tier, summary: row.summary ?? null }));
  }

  sessionPairsOf(qitemIds: QitemId[]): QueueSessionPair[] {
    if (qitemIds.length === 0) return [];
    const placeholders = qitemIds.map(() => "?").join(",");
    const rows = this.db.prepare(
      `SELECT DISTINCT source_session, destination_session FROM queue_items WHERE qitem_id IN (${placeholders})`,
    ).all(...qitemIds) as { source_session: string; destination_session: string }[];
    return rows.map((row) => ({ sourceSession: row.source_session, destinationSession: row.destination_session }));
  }

  messageOf(qitemId: QitemId): QueueMessage | null {
    const row = this.db.prepare(`SELECT qitem_id, source_session, destination_session, tier, body
      FROM queue_items WHERE qitem_id = ? LIMIT 1`).get(qitemId) as {
      qitem_id: string; source_session: string; destination_session: string; tier: string | null; body: string;
    } | undefined;
    return row ? { qitemId: mintQitemId(row.qitem_id), sourceSession: row.source_session, destinationSession: row.destination_session, tier: row.tier, body: row.body } : null;
  }

  activeIdsNewestFirst(limit: number): QitemId[] {
    const rows = this.db.prepare(
      `SELECT qitem_id FROM queue_items
       WHERE state IN ('pending', 'in-progress', 'blocked')
       ORDER BY CASE WHEN state IN ('pending', 'in-progress', 'blocked') THEN 0 ELSE 1 END, stored_instant_ms(ts_created) DESC NULLS LAST, qitem_id DESC
       LIMIT ?`,
    ).all(limit) as { qitem_id: string }[];
    return rows.map((row) => mintQitemId(row.qitem_id));
  }

  currentInProgressForSessions(
    sessionNames: string[],
    limit?: number,
    liveNodeBySession?: ReadonlyMap<string, NodeId>,
  ): CurrentQueueItem[] {
    if (sessionNames.length === 0) return [];
    const placeholders = sessionNames.map(() => "?").join(",");
    const activeNodeBySession = liveNodeBySession && liveNodeBySession.size > 0 && this.hasDestinationNodeColumns
      ? liveNodeBySession
      : undefined;
    const filterByNode = activeNodeBySession !== undefined;
    const destNodeCols = this.hasDestinationNodeColumns ? ", destination_node_id, destination_node_recorded" : "";
    const limitSql = !filterByNode && limit !== undefined ? " LIMIT ?" : "";
    const params: unknown[] = !filterByNode && limit !== undefined ? [...sessionNames, limit] : sessionNames;
    const rows = this.db.prepare(
      `SELECT qitem_id, destination_session, body, tier${destNodeCols}
       FROM queue_items
       WHERE state = 'in-progress' AND destination_session IN (${placeholders})
       ORDER BY stored_instant_ms(ts_updated) DESC NULLS LAST, qitem_id DESC${limitSql}`
    ).all(...params) as {
      qitem_id: string; destination_session: string; body: string; tier: string | null;
      destination_node_id?: string | null; destination_node_recorded?: number;
    }[];
    const filtered = activeNodeBySession
      ? rows.filter((row) => {
          const liveNodeId = activeNodeBySession.get(row.destination_session);
          if (!liveNodeId) return true;
          const target = decodeDestinationTarget(row);
          const status = classifyDestinationNode(target, liveNodeId, target.kind === "node" && target.nodeId === liveNodeId);
          return !isPriorNodeDestination(status);
        })
      : rows;
    const bounded = filterByNode && limit !== undefined ? filtered.slice(0, limit) : filtered;
    return bounded.map((row) => ({ qitemId: mintQitemId(row.qitem_id), destinationSession: row.destination_session, body: row.body, tier: row.tier }));
  }

  assertStoreQueryable(): void {
    this.db.prepare("SELECT qitem_id FROM queue_items LIMIT 0").all();
  }

  openDependentsOf(qitemId: QitemId): OpenQueueDependent[] {
    const rows = this.db.prepare("SELECT summary, qitem_id FROM queue_items WHERE blocked_on = ? AND state IN ('pending','in-progress','blocked') ORDER BY stored_instant_ms(ts_created) DESC NULLS LAST, qitem_id DESC LIMIT 101")
      .all(qitemId) as { summary: string | null; qitem_id: string }[];
    return rows.map(row => ({ qitemId: mintQitemId(row.qitem_id), summary: row.summary }));
  }

  waitingItemOf(qitemId: QitemId): WaitingItem | null {
    const row = this.db.prepare(`SELECT qitem_id, source_session, destination_session, state, blocked_on, closure_required_at, ts_created, claimed_at, last_heartbeat
      FROM queue_items WHERE qitem_id = ?`).get(qitemId) as {
      qitem_id: string; source_session: string; destination_session: string; state: string; blocked_on: string | null; closure_required_at: string | null; ts_created: string; claimed_at: string | null; last_heartbeat: string | null;
    } | undefined;
    if (!row) return null;
    return {
      qitemId: mintQitemId(row.qitem_id), sourceSession: row.source_session, destinationSession: row.destination_session, state: row.state,
      blockedOn: row.blocked_on, closureRequiredAt: row.closure_required_at === null ? null : storedTimeOf(row.closure_required_at),
      tsCreated: storedTimeOf(row.ts_created),
      claimedAt: row.claimed_at === null ? null : storedTimeOf(row.claimed_at),
      lastHeartbeat: row.last_heartbeat === null ? null : storedTimeOf(row.last_heartbeat),
    };
  }

  nodeHandoverAt(nodeId: NodeId): StoredTime | null {
    const row = this.db
      .prepare("SELECT handover_at AS handoverAt FROM nodes WHERE id = ? LIMIT 1")
      .get(nodeId) as { handoverAt: string | null } | undefined;
    return row?.handoverAt == null ? null : storedTimeOf(row.handoverAt);
  }

  destinationTargetsByIds(ids: readonly QitemId[]): ReadonlyMap<QitemId, TargetNode> {
    const out: Map<QitemId, TargetNode> = new Map();
    if (ids.length === 0) return out;
    if (!this.hasDestinationNodeColumns) {
      for (const id of ids) out.set(id, targetNode.unrecorded("legacy row"));
      return out;
    }
    const unique = [...new Set(ids)];
    const CHUNK = 500;
    for (let i = 0; i < unique.length; i += CHUNK) {
      const slice = unique.slice(i, i + CHUNK);
      const placeholders = slice.map(() => "?").join(",");
      const rows = this.db
        .prepare(`SELECT qitem_id, destination_node_id, destination_node_recorded FROM queue_items WHERE qitem_id IN (${placeholders})`)
        .all(...slice) as { qitem_id: string; destination_node_id: string | null; destination_node_recorded: number }[];
      for (const r of rows) {
        out.set(mintQitemId(r.qitem_id), decodeDestinationTarget(r));
      }
    }
    return out;
  }
}
