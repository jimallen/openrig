import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import type { RigEvent, PersistedEvent } from "./types.js";
import type { RigId } from "./rig-id.js";
import type { CallerTransactionEventLog, RigEventLog, StoredEvent } from "./rig-event-log.js";

type Subscriber = (event: PersistedEvent) => void;

declare const notifyTokenBrand: unique symbol;
export type NotifyToken = PersistedEvent & { readonly [notifyTokenBrand]: true };
export type NotifyRegister = (token: PersistedEvent) => void;

export interface NotifyDrainStatus {
  state: "healthy" | "unparseable";
  watermark: number;
  lastPoison: { seq: number; error: string; payloadSha: string } | null;
}

export class NotifyEnvelopeError extends Error {
  readonly code: "notify_registration_mismatch" | "nested_notify_envelope" | "envelope_inside_transaction";

  constructor(code: NotifyEnvelopeError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

interface ActiveEnvelope {
  persisted: Set<PersistedEvent>;
  registered: Set<PersistedEvent>;
  deferredNotifications: PersistedEvent[];
}

/** Committed-before-heard: envelope events reach subscribers once, in sequence,
 * only after commit; rolled-back events never reach them or advance the watermark. */
export class EventBus {
  private subscribers = new Set<Subscriber>();
  private activeEnvelope: ActiveEnvelope | null = null;
  private drainingNotifyRows = false;
  private notifyingSubscribers = false;
  private notifyEnvelopeRuns = 0;
  private notifyDrainStatus: NotifyDrainStatus;
  readonly db: Database.Database;

  /** The log this bus appends through and reads from, for readers that ask it questions (workspaces-pocg.9 U7b): handed on explicitly, never looked up. */
  get eventLog(): RigEventLog {
    return this.log;
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  /**
   * `db` stays TRANSITIONALLY (pocg.9 U7a, build-arch rule A): the not-yet-ported callers are domain files that open their own transaction on
   * this connection and call persistWithinTransaction inside it, so the bus still holds the connection for that path, and the same-
   * connection guards (`deps.db !== eventBus.db`) still read it. Everything else the log keeps (the standalone append, the replay reads, the latest
   * seq) goes through `log`, which the composition root builds over the SAME connection (sharesConnectionWith is checked here).
   */
  constructor(db: Database.Database, private readonly log: RigEventLog & CallerTransactionEventLog) {
    if (!log.sharesConnectionWith(db)) {
      throw new Error("EventBus: the event log must write through the same database connection as the bus's own (db)");
    }
    this.db = db;
    this.notifyDrainStatus = {
      state: "healthy",
      watermark: this.maxSeq(),
      lastPoison: null,
    };
  }

  /**
   * Persist an event and notify subscribers. Use this for standalone emit
   * outside of a caller-managed transaction.
   */
  emit(event: RigEvent): PersistedEvent {
    if (this.activeEnvelope) {
      const persisted = this.persistWithinTransaction(event);
      this.activeEnvelope.registered.add(persisted);
      return persisted;
    }
    const persisted = this.log.append(event);
    this.notifySubscribers(persisted);
    return persisted;
  }

  /**
   * Insert an event row into the events table and return a PersistedEvent.
   * Call this inside a caller-managed db.transaction() so the event insert
   * is atomic with other writes (e.g., session + binding + event in one txn).
   * Does NOT notify subscribers. A notify envelope drains after commit;
   * legacy single-event callers retain their explicit post-commit notify.
   */
  persistWithinTransaction(event: RigEvent): NotifyToken {
    const token = this.log.appendInCallerTransaction(event) as NotifyToken;
    this.activeEnvelope?.persisted.add(token);
    return token;
  }

  /**
   * Register an exact token from a nested transactional writer with the
   * caller's active notify envelope. Returns false outside an envelope so the
   * same writer can collect the token for legacy post-commit notification.
   */
  registerPersistedWithinActiveEnvelope(token: PersistedEvent): boolean {
    if (!this.activeEnvelope) return false;
    this.activeEnvelope.registered.add(token);
    return true;
  }

  /**
   * Run one caller-owned synchronous transaction under the W2b notification
   * envelope. Every token persisted through EventBus during the callback must
   * be registered before it returns. The exact object-identity sets are
   * compared before commit; committed rows are then delivered from the log.
   */
  withNotifyEnvelope<T>(callback: (register: NotifyRegister) => T): T {
    if (this.db.inTransaction) {
      throw new NotifyEnvelopeError(
        "envelope_inside_transaction",
        "notify envelope must be the outermost transaction",
      );
    }
    if (this.activeEnvelope) {
      throw new NotifyEnvelopeError(
        "nested_notify_envelope",
        "notify envelope cannot be nested",
      );
    }

    const envelope: ActiveEnvelope = { persisted: new Set(), registered: new Set(), deferredNotifications: [] };
    const register: NotifyRegister = (token) => {
      envelope.registered.add(token);
    };
    this.notifyEnvelopeRuns += 1;

    const txn = this.db.transaction(() => {
      this.activeEnvelope = envelope;
      try {
        const result = callback(register);
        if (!setsEqual(envelope.persisted, envelope.registered)) {
          throw new NotifyEnvelopeError(
            "notify_registration_mismatch",
            `notify envelope persisted ${envelope.persisted.size} token(s) but registered ${envelope.registered.size} exact token(s)`,
          );
        }
        return result;
      } finally {
        this.activeEnvelope = null;
      }
    });

    let result: T;
    try {
      result = txn();
    } catch (error) {
      if (envelope.deferredNotifications.length > 0) this.deliverEnvelopeNotifications(envelope);
      throw error;
    }
    this.deliverEnvelopeNotifications(envelope);
    return result;
  }

  private deliverEnvelopeNotifications(envelope: ActiveEnvelope): void {
    const delivered = new Set<number>();
    this.drainNotifyRowsToQuiescence(this.notifyDrainStatus.watermark, delivered);
    for (const event of envelope.deferredNotifications) {
      if (event.seq <= this.notifyDrainStatus.watermark && !delivered.has(event.seq)) this.notifySubscribers(event);
    }
  }

  getNotifyDrainStatus(): NotifyDrainStatus {
    return {
      ...this.notifyDrainStatus,
      lastPoison: this.notifyDrainStatus.lastPoison
        ? { ...this.notifyDrainStatus.lastPoison }
        : null,
    };
  }

  assertNotifyEnvelopeExercised(): void {
    if (this.notifyEnvelopeRuns === 0) {
      throw new Error("zero notify envelope transactions examined");
    }
  }

  /**
   * Fan out a persisted event to in-memory subscribers.
   * Does NOT insert into DB. Subscriber errors are isolated.
   */
  notifySubscribers(event: PersistedEvent): void {
    if (this.activeEnvelope) {
      if (!this.activeEnvelope.persisted.has(event)) this.activeEnvelope.deferredNotifications.push(event);
      return;
    }
    // A subscriber may persist another event. Finish this event's fanout
    // before draining those rows, so all observers see each seq once in order.
    if (this.notifyingSubscribers) return;
    const nestedRowsStartAfter = this.maxSeq();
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
    this.notifyDrainStatus.watermark = Math.max(this.notifyDrainStatus.watermark, event.seq);
    if (!this.drainingNotifyRows) {
      this.drainNotifyRowsToQuiescence(nestedRowsStartAfter);
    }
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

  private drainNotifyRowsToQuiescence(startAfter: number, delivered?: Set<number>): void {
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
            this.persistWithinTransaction({
              type: "event.delivery_poisoned",
              poisonedSeq: row.seq,
              error,
              payloadSha,
            });
            cursor = row.seq;
            continue;
          }
          this.notifySubscribers(event);
          delivered?.add(event.seq);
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
      createdAt: row.createdAt,
    };
  }
}

function setsEqual<T>(left: ReadonlySet<T>, right: ReadonlySet<T>): boolean {
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}
