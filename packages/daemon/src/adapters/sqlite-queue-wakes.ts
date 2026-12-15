import type Database from "better-sqlite3";
import { isQueueWait } from "../domain/queue/queue-wait-backoff.js";
import { isOpenState } from "../domain/queue/queue-states.js";
import { qitemId as mintQitemId, type QitemId } from "../domain/qitem-id.js";
import {
  USAGE_LIMIT_BLOCKER_TAG,
  classifyWaitReminderDisposition,
  matchesWaitReminderPark,
  projectParkWakeStatus,
  selectBlockedQitemsForWatchdog,
  selectLiveAttachedWatchdogs,
  timerExpiresAt,
  type ArmedWakeBindingFacts,
  type AttachedWatchdogBindingFacts,
  type ParkWakeKind,
  type ParkWakePhase,
  type ParkWakeStatus,
  type QueueWakeRecord,
  type QueueWakes,
  type WakeBoundQitem,
  type WakeBoundQitemState,
} from "../domain/queue/queue-wake-repository.js";
import { storedTransitionInstant } from "../domain/queue-transition-log.js";
import type { Instant } from "../domain/time-values.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";
import { safeSqliteInteger } from "./sqlite-safe-integer.js";

interface WakeRow {
  transition_id: number;
  qitem_id: QitemId;
  phase: string;
  wake_kind: string;
  wake_ref: string;
  delivery_status: string | null;
}

/** SQLite adapter for the queue's transition-bound park wakes (queue_transition_wakes). SQL moved verbatim from QueueWakeRepository. */
export class SqliteQueueWakes implements QueueWakes {
  private readonly db: Database.Database;
  private readonly available: boolean;

  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
    this.available = this.db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'queue_transition_wakes'",
    ).get() !== undefined;
  }

  newestArmedQitemForRef(ref: string): QitemId | null {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'queue_transition_wakes'").get()) return null;
    const row = this.db.prepare("SELECT qitem_id FROM queue_transition_wakes WHERE wake_ref = ? AND phase = 'armed' ORDER BY transition_id DESC LIMIT 1").get(ref) as { qitem_id: string } | undefined;
    return row ? mintQitemId(row.qitem_id) : null;
  }

  waitReminderDisposition(qitemId: QitemId, blocker: string | null, jobId: string): "waiting" | "attached" | "ended" {
    return this.db.transaction(() => {
      const row = this.db.prepare("SELECT state, blocked_on AS blockedOn FROM queue_items WHERE qitem_id = ?").get(qitemId) as
        | { state: string; blockedOn: string | null }
        | undefined;
      if (matchesWaitReminderPark(row, blocker)) {
        return classifyWaitReminderDisposition({ row, expectedBlocker: blocker, hasWatchdogAttachment: false });
      }
      const attached = this.db.prepare("SELECT 1 FROM queue_transition_wakes WHERE wake_ref = ? AND wake_kind = 'watchdog' LIMIT 1").get(jobId) !== undefined;
      return classifyWaitReminderDisposition({ row, expectedBlocker: blocker, hasWatchdogAttachment: attached });
    })();
  }

  record(input: QueueWakeRecord): void {
    if (!this.available) return;
    this.db.prepare(
      `INSERT INTO queue_transition_wakes
        (transition_id, qitem_id, phase, wake_kind, wake_ref, delivery_status)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      safeSqliteInteger(input.transitionId, "queue_transition_wakes.transition_id"),
      input.qitemId,
      input.phase,
      input.kind,
      input.ref,
      input.deliveryStatus,
    );
  }

  getForTransition(transitionId: number): QueueWakeRecord | null {
    if (!this.available) return null;
    const row = this.db.prepare(
      "SELECT * FROM queue_transition_wakes WHERE transition_id = ?",
    ).get(safeSqliteInteger(transitionId, "queue_transition_wakes.transition_id")) as WakeRow | undefined;
    return row ? this.row(row) : null;
  }

  armedWakeOf(qitemId: QitemId): { ref: string } | null {
    if (!this.available) return null;
    const row = this.db.prepare(
      "SELECT wake_ref, phase FROM queue_transition_wakes WHERE qitem_id = ? AND phase = 'armed' LIMIT 1",
    ).get(qitemId) as { wake_ref: string; phase: string } | undefined;
    return row ? { ref: row.wake_ref } : null;
  }

  armedWakeRefsOf(qitemId: QitemId): string[] {
    // Asked at every read, as the waiting view's own check was before it moved here (workspaces-m0u9), not the constructor's `available`.
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'queue_transition_wakes'").get()) return [];
    const rows = this.db.prepare(
      "SELECT wake_ref FROM queue_transition_wakes WHERE qitem_id = ? AND phase = 'armed' ORDER BY transition_id DESC",
    ).all(qitemId) as { wake_ref: string }[];
    return rows.map((row) => row.wake_ref);
  }

  getStatus(qitemId: QitemId): ParkWakeStatus | null {
    if (!this.available) return null;
    const armed = this.db.prepare(
      `SELECT * FROM queue_transition_wakes
        WHERE qitem_id = ? AND phase = 'armed'
        ORDER BY transition_id DESC LIMIT 1`,
    ).get(qitemId) as WakeRow | undefined;
    if (!armed) return null;
    const armedTransitionId = safeSqliteInteger(armed.transition_id, "queue_transition_wakes.transition_id");
    const fired = this.db.prepare(
      `SELECT * FROM queue_transition_wakes
        WHERE qitem_id = ? AND phase = 'fired' AND wake_ref = ?
          AND transition_id > ?
        ORDER BY transition_id DESC LIMIT 1`,
    ).get(qitemId, armed.wake_ref, armedTransitionId) as WakeRow | undefined;
    const rowState = (this.db.prepare(
      "SELECT state FROM queue_items WHERE qitem_id = ?",
    ).get(qitemId) as { state: string } | undefined)?.state;
    const kind = armed.wake_kind as ParkWakeKind;
    const expiry = this.wakeExpiry(qitemId, kind, armed.wake_ref);
    const repeating = this.isRepeatingTimer(armed.wake_ref);
    return projectParkWakeStatus({
      kind,
      ref: armed.wake_ref,
      armedTransitionId,
      fired: fired ? { deliveryStatus: fired.delivery_status } : undefined,
      rowState,
      repeating,
      bindingLive: this.isLive(kind, armed.wake_ref),
      expiresAt: typeof expiry === "string" ? expiry : undefined,
      ...(expiry && typeof expiry !== "string" ? { expiryUnavailableReason: expiry.reason } : {}),
    });
  }

  findBlockedQitemsByWatchdog(jobId: string, latestArmedOnly = false): WakeBoundQitem[] {
    if (!this.available) return [];
    const rows = this.db.prepare(
      `SELECT w.qitem_id, w.wake_kind, w.transition_id AS armed_transition_id,
              f.transition_id AS fired_transition_id, f.delivery_status AS fired_delivery_status
         FROM queue_transition_wakes w
         JOIN queue_items q ON q.qitem_id = w.qitem_id
         LEFT JOIN queue_transition_wakes f
           ON f.qitem_id = w.qitem_id AND f.phase = 'fired'
          AND f.wake_ref = w.wake_ref AND f.transition_id > w.transition_id
        WHERE w.phase = 'armed' AND w.wake_ref = ?
          AND w.wake_kind IN ('watchdog', 'timer') AND q.state = 'blocked'
          AND (? = 0 OR w.transition_id = (
            SELECT MAX(a.transition_id) FROM queue_transition_wakes a
             WHERE a.qitem_id = w.qitem_id AND a.phase = 'armed'
          ))`,
    ).all(jobId, latestArmedOnly ? 1 : 0) as {
      qitem_id: QitemId;
      wake_kind: "watchdog" | "timer";
      armed_transition_id: number;
      fired_transition_id: number | null;
      fired_delivery_status: string | null;
    }[];
    const grouped: Map<string, { qitemId: QitemId; kind: "watchdog" | "timer"; armedTransitionId: number; firedDeliveryStatuses: (string | null)[] }> = new Map();
    for (const r of rows) {
      const armedTransitionId = safeSqliteInteger(r.armed_transition_id, "queue_transition_wakes.transition_id");
      const key = `${r.qitem_id}\0${r.wake_kind}\0${String(armedTransitionId)}`;
      let entry = grouped.get(key);
      if (!entry) {
        entry = { qitemId: r.qitem_id, kind: r.wake_kind, armedTransitionId, firedDeliveryStatuses: [] };
        grouped.set(key, entry);
      }
      if (r.fired_transition_id !== null) {
        safeSqliteInteger(r.fired_transition_id, "queue_transition_wakes.transition_id");
        entry.firedDeliveryStatuses.push(r.fired_delivery_status);
      }
    }
    const bindings: ArmedWakeBindingFacts[] = [...grouped.values()];
    return selectBlockedQitemsForWatchdog(bindings, this.isRepeatingTimer(jobId));
  }

  findQitemsByGeneratedTimer(jobId: string): WakeBoundQitemState[] {
    if (!this.available) return [];
    return this.db.prepare(
      `SELECT DISTINCT w.qitem_id, q.state
         FROM queue_transition_wakes w
         JOIN queue_items q ON q.qitem_id = w.qitem_id
        WHERE w.phase = 'armed' AND w.wake_ref = ? AND w.wake_kind = 'timer'`,
    ).all(jobId).map((row) => {
      const r = row as { qitem_id: QitemId; state: string };
      return { qitemId: r.qitem_id, state: r.state };
    });
  }

  findLiveQitemsByAttachedWatchdog(jobId: string): WakeBoundQitemState[] {
    if (!this.available) return [];
    const rows = this.db.prepare(
      `SELECT w.qitem_id, q.state, w.transition_id AS armed_transition_id,
              f.transition_id AS fired_transition_id, f.delivery_status AS fired_delivery_status
         FROM queue_transition_wakes w
         JOIN queue_items q ON q.qitem_id = w.qitem_id
         LEFT JOIN queue_transition_wakes f
           ON f.qitem_id = w.qitem_id AND f.phase = 'fired'
          AND f.wake_ref = w.wake_ref AND f.transition_id > w.transition_id
        WHERE w.phase = 'armed' AND w.wake_ref = ? AND w.wake_kind = 'watchdog'
          AND q.state = 'blocked'
          AND w.transition_id = (
            SELECT MAX(a.transition_id) FROM queue_transition_wakes a
             WHERE a.qitem_id = w.qitem_id AND a.phase = 'armed'
          )`,
    ).all(jobId) as {
      qitem_id: QitemId;
      state: string;
      armed_transition_id: number;
      fired_transition_id: number | null;
      fired_delivery_status: string | null;
    }[];
    const grouped: Map<string, { qitemId: QitemId; state: string; armedTransitionId: number; firedDeliveryStatuses: (string | null)[] }> = new Map();
    for (const r of rows) {
      const armedTransitionId = safeSqliteInteger(r.armed_transition_id, "queue_transition_wakes.transition_id");
      const key = `${r.qitem_id}\0${String(armedTransitionId)}`;
      let entry = grouped.get(key);
      if (!entry) {
        entry = { qitemId: r.qitem_id, state: r.state, armedTransitionId, firedDeliveryStatuses: [] };
        grouped.set(key, entry);
      }
      if (r.fired_transition_id !== null) {
        safeSqliteInteger(r.fired_transition_id, "queue_transition_wakes.transition_id");
        entry.firedDeliveryStatuses.push(r.fired_delivery_status);
      }
    }
    const bindings: AttachedWatchdogBindingFacts[] = [...grouped.values()];
    return selectLiveAttachedWatchdogs(bindings, this.isRepeatingTimer(jobId));
  }

  findCurrentQitemsByGeneratedTimer(jobId: string): WakeBoundQitemState[] {
    return this.findQitemsByGeneratedTimer(jobId).filter(row =>
      row.state === "blocked" && this.getStatus(row.qitemId)?.ref === jobId);
  }

  currentParkTimerIds(): string[] {
    if (!this.available) return [];
    return this.db.prepare(
      `SELECT w.wake_ref
         FROM queue_transition_wakes w
         JOIN queue_items q ON q.qitem_id = w.qitem_id
         JOIN watchdog_jobs j ON j.job_id = w.wake_ref
        WHERE w.phase = 'armed' AND w.wake_kind = 'timer'
          AND q.state = 'blocked' AND j.state = 'active' AND j.target_session = q.destination_session
          AND w.transition_id = (
            SELECT MAX(a.transition_id) FROM queue_transition_wakes a
             WHERE a.qitem_id = w.qitem_id AND a.phase = 'armed'
          )`,
    ).all().map((row) => (row as { wake_ref: string }).wake_ref);
  }

  private isLive(kind: ParkWakeKind, ref: string): boolean {
    if (kind === "blocker") {
      const row = this.db.prepare("SELECT state FROM queue_items WHERE qitem_id = ?").get(ref) as
        | { state: string }
        | undefined;
      return row !== undefined && isOpenState(row.state);
    }
    const row = this.db.prepare("SELECT state FROM watchdog_jobs WHERE job_id = ?").get(ref) as
      | { state: string }
      | undefined;
    return row?.state === "active";
  }

  private isRepeatingTimer(ref: string): boolean {
    const row = this.db.prepare("SELECT spec_yaml FROM watchdog_jobs WHERE job_id = ? AND state = 'active'").get(ref) as { spec_yaml: string } | undefined;
    return row ? isQueueWait(row.spec_yaml) : false;
  }

  private isUsageLimitBlocker(qitemId: QitemId): boolean {
    const row = this.db.prepare("SELECT tags FROM queue_items WHERE qitem_id = ?").get(qitemId) as
      | { tags: string | null }
      | undefined;
    if (!row?.tags) return false;
    try {
      return (JSON.parse(row.tags) as unknown[]).includes(USAGE_LIMIT_BLOCKER_TAG);
    } catch {
      return false;
    }
  }

  private wakeExpiry(qitemId: QitemId, kind: ParkWakeKind, ref: string): Instant | { reason: "stored_numeric_unavailable" } | undefined {
    if (kind === "timer" && this.isUsageLimitBlocker(qitemId)) return this.timerExpiry(ref);
    if (kind === "blocker" && this.isUsageLimitBlocker(mintQitemId(ref))) return this.usageLimitBlockerExpiry(mintQitemId(ref));
    return undefined;
  }

  private usageLimitBlockerExpiry(qitemId: QitemId): Instant | { reason: "stored_numeric_unavailable" } | undefined {
    const row = this.db.prepare(
      `SELECT wake_ref FROM queue_transition_wakes
        WHERE qitem_id = ? AND phase = 'armed' AND wake_kind = 'timer'
        ORDER BY transition_id DESC LIMIT 1`,
    ).get(qitemId) as { wake_ref: string } | undefined;
    return row ? this.timerExpiry(row.wake_ref) : undefined;
  }

  private timerExpiry(jobId: string): Instant | { reason: "stored_numeric_unavailable" } | undefined {
    const row = this.db.prepare(
      "SELECT registered_at, interval_seconds FROM watchdog_jobs WHERE job_id = ?",
    ).get(jobId) as { registered_at: string; interval_seconds: number } | undefined;
    if (!row) return undefined;
    if (!Number.isSafeInteger(row.interval_seconds) || row.interval_seconds <= 0) return { reason: "stored_numeric_unavailable" };
    // The stored text is read at the boundary as the moment it is: canonical ISO, or SQLite's UTC datetime text; anything else has no expiry.
    const registeredAt = storedTransitionInstant(row.registered_at);
    return registeredAt === null ? undefined : timerExpiresAt(registeredAt, row.interval_seconds);
  }

  private row(row: WakeRow): QueueWakeRecord {
    const kind = row.wake_kind as ParkWakeKind;
    const expiry = this.wakeExpiry(row.qitem_id, kind, row.wake_ref);
    return {
      transitionId: safeSqliteInteger(row.transition_id, "queue_transition_wakes.transition_id"),
      qitemId: row.qitem_id,
      phase: row.phase as ParkWakePhase,
      kind,
      ref: row.wake_ref,
      deliveryStatus: row.delivery_status,
      ...(typeof expiry === "string" ? { expiresAt: expiry } : {}),
      ...(expiry && typeof expiry !== "string" ? { expiryUnavailableReason: expiry.reason } : {}),
    };
  }
}
