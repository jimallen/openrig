import { createHash } from "node:crypto";
import type { RigEvent, PersistedEvent } from "./types.js";
import type { RigId } from "./rig-id.js";
import type { RigEventLog, StoredEvent } from "./rig-event-log.js";

type Subscriber = (event: PersistedEvent) => void;

export interface NotifyDrainStatus {
  state: "healthy" | "unparseable";
  watermark: number;
  lastPoison: { seq: number; error: string; payloadSha: string } | null;
}

/** Committed-before-heard and delivered-through: subscribers hear committed rows once,
 * in sequence, and the watermark covers every row delivered or poisoned through it. */
export class EventBus {
  private subscribers = new Set<Subscriber>();
  private drainingNotifyRows = false;
  private notifyingSubscribers = false;
  private drainScheduled = false;
  private notifyDrainStatus: NotifyDrainStatus;

  /** The log this bus appends through and reads from, for readers that ask it questions (workspaces-pocg.9 U7b): handed on explicitly, never looked up. */
  get eventLog(): RigEventLog {
    return this.log;
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  constructor(private readonly log: RigEventLog) {
    this.notifyDrainStatus = {
      state: "healthy",
      watermark: this.maxSeq(),
      lastPoison: null,
    };
  }

  sharesConnectionWith(handle: unknown): boolean {
    return this.log.sharesConnectionWith(handle);
  }

  isConnectionSharedBy(peer: { sharesConnectionWith(handle: unknown): boolean }): boolean {
    return this.log.isConnectionSharedBy(peer);
  }

  /**
   * Persist an event and notify subscribers. When called while an outer store transaction
   * is open, appends inside that transaction and defers subscriber drain until after commit.
   */
  emit(event: RigEvent): PersistedEvent {
    if (this.log.isInTransaction?.()) {
      const persisted = this.log.append(event);
      this.scheduleDrainAfterTransaction();
      return persisted;
    }
    const persisted = this.log.append(event);
    this.drainNotifyRowsToQuiescence(this.notifyDrainStatus.watermark);
    return persisted;
  }

  private scheduleDrainAfterTransaction(): void {
    if (this.drainScheduled) return;
    this.drainScheduled = true;
    queueMicrotask(() => {
      this.drainScheduled = false;
      if ((this.log.isOpen?.() ?? true) && !(this.log.isInTransaction?.() ?? false)) {
        this.drainNotifyRowsToQuiescence(this.notifyDrainStatus.watermark);
      }
    });
  }

  getNotifyDrainStatus(): NotifyDrainStatus {
    return {
      ...this.notifyDrainStatus,
      lastPoison: this.notifyDrainStatus.lastPoison
        ? { ...this.notifyDrainStatus.lastPoison }
        : null,
    };
  }

  /** Request delivery of committed log rows after the delivered-through watermark. */
  notifySubscribers(_event: PersistedEvent): void {
    void _event; // A notification requests a drain; the supplied token is not delivered directly.
    if (this.log.isInTransaction?.()) {
      this.scheduleDrainAfterTransaction();
      return;
    }
    this.drainNotifyRowsToQuiescence(this.notifyDrainStatus.watermark);
  }

  private fanOut(event: PersistedEvent): void {
    this.notifyingSubscribers = true;
    try {
      for (const subscriber of this.subscribers) {
        try {
          subscriber(event);
        } catch (err) {
          console.error("EventBus subscriber error:", err);
        }
      }
    } finally {
      this.notifyingSubscribers = false;
    }
    this.notifyDrainStatus.watermark = event.seq;
  }

  subscribe(cb: Subscriber): () => void {
    this.subscribers.add(cb);
    return () => {
      this.subscribers.delete(cb);
    };
  }

  replaySince(seq: number, rigId: RigId): PersistedEvent[] {
    return this.readableEvents(this.log.eventsForRigAfter(rigId, seq));
  }

  replayAll(seq: number): PersistedEvent[] {
    return this.readableEvents(this.log.eventsAfter(seq));
  }

  /** OF-51: replay serves the events it can read. A row whose payload is damaged is left out here (live delivery
   *  records the same row as `event.delivery_poisoned`, see drainNotifyRowsToQuiescence) so one bad row never ends
   *  the replay, the event stream or the history route for every other event. */
  private readableEvents(rows: StoredEvent[]): PersistedEvent[] {
    return rows.flatMap((row) => {
      try {
        return [this.rowToPersistedEvent(row)];
      } catch {
        return [];
      }
    });
  }

  private drainNotifyRowsToQuiescence(startAfter: number): void {
    if (this.drainingNotifyRows || this.notifyingSubscribers) return;
    this.drainingNotifyRows = true;
    let cursor = startAfter;
    try {
      for (;;) {
        const rows = this.rowsAfter(cursor);
        if (rows.length === 0) return;
        for (const row of rows) {
          let event: PersistedEvent;
          try {
            event = this.rowToPersistedEvent(row);
          } catch (caught) {
            const error = caught instanceof SyntaxError
              ? "invalid event payload JSON"
              : "invalid event payload shape";
            const payloadSha = createHash("sha256").update(row.payload).digest("hex");
            this.notifyDrainStatus = {
              state: "unparseable",
              watermark: row.seq,
              lastPoison: { seq: row.seq, error, payloadSha },
            };
            this.log.append({
              type: "event.delivery_poisoned",
              poisonedSeq: row.seq,
              error,
              payloadSha,
            });
            cursor = row.seq;
            continue;
          }
          this.fanOut(event);
          cursor = row.seq;
        }
      }
    } finally {
      this.drainingNotifyRows = false;
    }
  }

  /** The newest seq in the log (0 when empty): where a subscriber that wants no history starts (`/api/events?since=latest`,
   *  workspaces-di2). */
  latestSeq(): number {
    return this.maxSeq();
  }

  private maxSeq(): number {
    return this.log.latestSeq();
  }

  private rowsAfter(seq: number): StoredEvent[] {
    return this.log.eventsAfter(seq);
  }

  private rowToPersistedEvent(row: StoredEvent): PersistedEvent {
    const parsed = JSON.parse(row.payload) as unknown;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed) ||
      typeof (parsed as { type?: unknown }).type !== "string" ||
      (parsed as { type: string }).type.length === 0
    ) {
      throw new Error("invalid event payload shape");
    }
    const event = parsed as RigEvent;
    return {
      ...event,
      seq: row.seq,
      createdAt: row.createdAt.text,
    };
  }
}
