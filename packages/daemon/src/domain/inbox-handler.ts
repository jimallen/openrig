import type Database from "better-sqlite3";
import type { EventBus } from "./event-bus.js";
import { QueueRepository } from "./queue-repository.js";
import { RowColumnReader } from "./unreadable-row.js";
import type { QitemId } from "./qitem-id.js";
import type { PersistedEvent } from "./types.js";

export const INBOX_STATES = ["pending", "absorbed", "denied"] as const;
export type InboxState = (typeof INBOX_STATES)[number];

export interface InboxEntry {
  inboxId: string;
  destinationSession: string;
  senderSession: string;
  body: string;
  tags: string[] | null;
  /** OF-117: set on an entry served by a listing when its saved `tags` are not readable (read as null BECAUSE of that).
   *  Absorbing it, which copies the tags into a queue item, refuses instead (UnreadableRowError). */
  unreadable?: string[];
  urgency: string;
  tsDropped: string;
  state: InboxState;
  absorbedAt: string | null;
  absorbedQitemId: QitemId | null;
  deniedAt: string | null;
  deniedReason: string | null;
  auditPointer: string | null;
}

interface InboxEntryRow {
  inbox_id: string;
  destination_session: string;
  sender_session: string;
  body: string;
  tags: string | null;
  urgency: string;
  ts_dropped: string;
  state: string;
  absorbed_at: string | null;
  absorbed_qitem_id: QitemId | null;
  denied_at: string | null;
  denied_reason: string | null;
  audit_pointer: string | null;
}

export interface InboxDropInput {
  inboxId?: string;
  destinationSession: string;
  senderSession: string;
  body: string;
  tags?: string[];
  urgency?: string;
  auditPointer?: string;
  /** P21 §4 era-stamp: the route passes `transport:v1` (senderSession derived from the transport
   *  header chokepoint). Written onto the channel-of-record row; absence = claimed-era. */
  identityProvenance?: string | null;
}

export class InboxHandlerError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function newInboxId(): string {
  const ts = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  const hex = Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, "0");
  return `inbox-${ts}-${hex}`;
}

/**
 * Inbox mailbox handler. Drop-and-go path; the receiver chooses absorb (promote to queue_item) or
 * deny (record reason).
 *
 * P18 sender-provenance: `input.senderSession` is authoritative and MUST be a transport-derived
 * identity supplied by the caller route (the /inbox/drop route derives it from the X-OpenRig-Session
 * header, refusing when absent). This handler no longer carries a pluggable `authenticate` predicate
 * or an `authenticatedSender` parameter — the prior allow-all default + body-forwarded principal were
 * the fabricated-authority surface (P18); identity verification now lives at the ONE transport
 * chokepoint, not behind a re-introducible body-claim fallback here.
 */
export class InboxHandler {
  readonly db: Database.Database;
  private readonly eventBus: EventBus;
  private readonly queueRepo: QueueRepository;
  /** P21 §4: detected once — a curated-migration test DB (or a pre-067 daemon) may lack the
   *  era-stamp column, so the writer degrades (omits it) instead of throwing. */
  private readonly hasIdentityProvenanceColumn: boolean;

  constructor(
    db: Database.Database,
    eventBus: EventBus,
    queueRepo: QueueRepository,
  ) {
    this.db = db;
    this.eventBus = eventBus;
    this.queueRepo = queueRepo;
    this.hasIdentityProvenanceColumn = (
      this.db.prepare("PRAGMA table_info(inbox_entries)").all() as Array<{ name: string }>
    ).some((col) => col.name === "identity_provenance");
  }

  drop(input: InboxDropInput): InboxEntry {
    return this.dropWithOutcome(input).entry;
  }

  /**
   * drop() that also says whether this call created the entry. A drop of an id that already exists never writes and never reports plain success
   * against a row another writer already handled: `created` is false, and the entry it answers with carries that row's state (pending, absorbed or
   * denied), so a caller (the route) can say "already dropped" instead of "created" (workspaces-zppa round 2, verify-qa2).
   */
  dropWithOutcome(input: InboxDropInput): { entry: InboxEntry; created: boolean } {

    const id = input.inboxId ?? newInboxId();

    const ts = new Date().toISOString();
    const tags = input.tags ? JSON.stringify(input.tags) : null;
    const urgency = input.urgency ?? "routine";

    // Insert-if-absent is ONE statement (ON CONFLICT DO NOTHING on the primary key), not a read followed by an insert: a drop of an id that exists,
    // whatever state it is in, never writes and answers with the stored entry.
    let inserted: { changes: number };
    if (this.hasIdentityProvenanceColumn) {
      inserted = this.db
        .prepare(
          `INSERT INTO inbox_entries (
            inbox_id, destination_session, sender_session, body, tags, urgency, ts_dropped, audit_pointer, identity_provenance
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(inbox_id) DO NOTHING`
        )
        .run(
          id,
          input.destinationSession,
          input.senderSession,
          input.body,
          tags,
          urgency,
          ts,
          input.auditPointer ?? null,
          input.identityProvenance ?? null
        );
    } else {
      inserted = this.db
        .prepare(
          `INSERT INTO inbox_entries (
            inbox_id, destination_session, sender_session, body, tags, urgency, ts_dropped, audit_pointer
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(inbox_id) DO NOTHING`
        )
        .run(
          id,
          input.destinationSession,
          input.senderSession,
          input.body,
          tags,
          urgency,
          ts,
          input.auditPointer ?? null
        );
    }

    if (inserted.changes === 0) {
      const existing = this.getByIdRaw(id);
      if (existing) return { entry: this.rowToEntry(existing), created: false };
    }
    return { entry: this.getByIdOrThrow(id), created: true };
  }

  /**
   * Run one claim transaction. Under two connections to one file a writer whose read snapshot went stale before its write loses with SQLITE_BUSY
   * (SQLITE_BUSY_SNAPSHOT): that is contention, not a fault. The transaction rolled back, so it is run again on a fresh snapshot, which now sees the
   * winner's row and decides by the normal rules (an absorbed entry answers idempotently, a deny of it is inbox_not_pending). A claim that is still
   * busy after the retries is the named lost refusal, never a database error.
   */
  private claim<T>(lostCode: "inbox_absorb_lost" | "inbox_deny_lost", inboxId: string, txn: () => T): T {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return txn();
      } catch (err) {
        const code = (err as { code?: unknown }).code;
        if (typeof code !== "string" || !code.startsWith("SQLITE_BUSY")) throw err;
        if (attempt >= 2) {
          throw new InboxHandlerError(lostCode, `inbox ${inboxId} was claimed by another writer while this call held a stale read (the database stayed busy); nothing was written`);
        }
      }
    }
  }

  /**
   * Receiver absorbs a pending inbox entry into their main queue.
   * Idempotent on inbox_id: if already absorbed, returns the existing
   * `absorbed_qitem_id` rather than creating a duplicate.
   *
   * One unit of work (workspaces-zppa). The read, the claim, the queue item and the absorbed mark are ONE synchronous transaction with no
   * await inside it, so two absorbs of one inbox id cannot interleave: the second runs after the first committed and finds the entry
   * absorbed. The claim is also a compare-and-set (`WHERE state = 'pending'`, exactly one row changed): a claim that finds the row no
   * longer pending (another writer) is a named refusal, and the queue item created after the claim rolls back with it. The queue item
   * goes through createWithinTransaction, so its subscribers and the inbox event are told only after the commit.
   *
   * Inbox-absorb suppresses the default queue create-time nudge: the inbox surface already had its own delivery (the original drop), so a
   * second nudge on absorb is duplicative. The destination knows it absorbed. (nudge: false, so there is no post-commit nudge to run.)
   */
  absorb(inboxId: string, receiverSession: string, identityProvenance?: string | null): Promise<{ entry: InboxEntry; qitemId: QitemId }> {
    // Callers await it, so it still answers with a promise (a refusal is a rejection); the work itself is synchronous and starts now.
    return new Promise((resolve) => resolve(this.absorbNow(inboxId, receiverSession, identityProvenance)));
  }

  private absorbNow(inboxId: string, receiverSession: string, identityProvenance?: string | null): { entry: InboxEntry; qitemId: QitemId } {
    const txn = this.db.transaction((): { entry: InboxEntry; qitemId: QitemId; events: PersistedEvent[] } => {
      const entry = this.getById(inboxId);
      if (!entry) {
        throw new InboxHandlerError("inbox_not_found", `inbox ${inboxId} not found`);
      }
      if (entry.destinationSession !== receiverSession) {
        throw new InboxHandlerError(
          "absorb_destination_mismatch",
          `inbox ${inboxId} is destined for ${entry.destinationSession}, not ${receiverSession}`
        );
      }
      if (entry.state === "absorbed") {
        return { entry, qitemId: entry.absorbedQitemId!, events: [] };
      }
      if (entry.state === "denied") {
        throw new InboxHandlerError(
          "inbox_already_denied",
          `inbox ${inboxId} was denied; cannot absorb`
        );
      }
      const ts = new Date().toISOString();
      // The claim: only a still-pending row is taken, and exactly one row must change.
      const claimed = this.db
        .prepare(`UPDATE inbox_entries SET state = 'absorbed', absorbed_at = ? WHERE inbox_id = ? AND state = 'pending'`)
        .run(ts, inboxId);
      if (claimed.changes !== 1) {
        throw new InboxHandlerError("inbox_absorb_lost", `inbox ${inboxId} was no longer pending when absorb claimed it; nothing was created`);
      }
      const created = this.queueRepo.createWithinTransaction({
        sourceSession: entry.senderSession,
        destinationSession: entry.destinationSession,
        body: entry.body,
        tags: entry.tags ?? undefined,
        priority: entry.urgency === "critical" ? "critical" : entry.urgency === "urgent" ? "urgent" : "routine",
        nudge: false,
        identityProvenance: identityProvenance ?? null, // P21 §4 era-stamp: transport-derived receiver action
      });
      this.db.prepare(`UPDATE inbox_entries SET absorbed_qitem_id = ? WHERE inbox_id = ?`).run(created.qitemId, inboxId);
      const absorbedEvent = this.eventBus.persistWithinTransaction({
        type: "inbox.absorbed",
        inboxId,
        destinationSession: entry.destinationSession,
        senderSession: entry.senderSession,
        promotedQitemId: created.qitemId,
      });
      return { entry, qitemId: created.qitemId, events: [created.persistedEvent, absorbedEvent] };
    });

    const { entry, qitemId, events } = this.claim("inbox_absorb_lost", inboxId, txn);
    for (const event of events) this.eventBus.notifySubscribers(event);
    return { entry: events.length === 0 ? entry : this.getByIdOrThrow(inboxId), qitemId };
  }

  /**
   * Receiver denies a pending inbox entry. Like absorb (workspaces-zppa), the read, the claim and the event are ONE synchronous transaction, and
   * the claim is a compare-and-set (`WHERE state = 'pending'`, exactly one row changed): a deny that finds the row no longer pending (another
   * writer, e.g. a committed absorb on another connection) is the named refusal inbox_deny_lost and writes nothing, so a stale deny can never
   * overwrite an absorb.
   */
  deny(inboxId: string, receiverSession: string, reason: string): InboxEntry {
    const txn = this.db.transaction((): PersistedEvent => {
      const entry = this.getById(inboxId);
      if (!entry) {
        throw new InboxHandlerError("inbox_not_found", `inbox ${inboxId} not found`);
      }
      if (entry.destinationSession !== receiverSession) {
        throw new InboxHandlerError(
          "deny_destination_mismatch",
          `inbox ${inboxId} is destined for ${entry.destinationSession}, not ${receiverSession}`
        );
      }
      if (entry.state !== "pending") {
        throw new InboxHandlerError(
          "inbox_not_pending",
          `inbox ${inboxId} is in state ${entry.state}; only pending entries can be denied`
        );
      }
      const ts = new Date().toISOString();
      const claimed = this.db
        .prepare(`UPDATE inbox_entries SET state = 'denied', denied_at = ?, denied_reason = ? WHERE inbox_id = ? AND state = 'pending'`)
        .run(ts, reason, inboxId);
      if (claimed.changes !== 1) {
        throw new InboxHandlerError("inbox_deny_lost", `inbox ${inboxId} was no longer pending when deny claimed it; nothing was written`);
      }
      return this.eventBus.persistWithinTransaction({
        type: "inbox.denied",
        inboxId,
        destinationSession: entry.destinationSession,
        senderSession: entry.senderSession,
        reason,
      });
    });

    const persistedEvent = this.claim("inbox_deny_lost", inboxId, txn);
    this.eventBus.notifySubscribers(persistedEvent);

    return this.getByIdOrThrow(inboxId);
  }

  getById(inboxId: string): InboxEntry | null {
    const row = this.getByIdRaw(inboxId);
    return row ? this.rowToEntry(row) : null;
  }

  listPending(destinationSession: string): InboxEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM inbox_entries
          WHERE destination_session = ? AND state = 'pending'
          ORDER BY ts_dropped ASC`
      )
      .all(destinationSession) as InboxEntryRow[];
    return rows.map((r) => this.rowToEntry(r, "mark"));
  }

  listForDestination(destinationSession: string, limit = 100): InboxEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM inbox_entries WHERE destination_session = ? ORDER BY ts_dropped DESC, rowid DESC LIMIT ?`
      )
      .all(destinationSession, limit) as InboxEntryRow[];
    return rows.map((r) => this.rowToEntry(r, "mark"));
  }

  private getByIdRaw(inboxId: string): InboxEntryRow | undefined {
    return this.db
      .prepare("SELECT * FROM inbox_entries WHERE inbox_id = ?")
      .get(inboxId) as InboxEntryRow | undefined;
  }

  private getByIdOrThrow(inboxId: string): InboxEntry {
    const entry = this.getById(inboxId);
    if (!entry) throw new InboxHandlerError("inbox_not_found", `inbox ${inboxId} not found after write`);
    return entry;
  }

  /** OF-117: "refuse" (default; absorb and every by-id read) throws UnreadableRowError for damaged tags; "mark" (the two
   *  listings) serves the entry with tags null and `unreadable: ["tags"]`. */
  private rowToEntry(row: InboxEntryRow, damage: "refuse" | "mark" = "refuse"): InboxEntry {
    const columns = new RowColumnReader("inbox_entries", row.inbox_id);
    const tags = columns.strings("tags", row.tags);
    if (damage === "refuse") columns.refuseIfDamaged();
    return {
      inboxId: row.inbox_id,
      destinationSession: row.destination_session,
      senderSession: row.sender_session,
      body: row.body,
      tags,
      ...(columns.unreadable.length > 0 ? { unreadable: columns.unreadable } : {}),
      urgency: row.urgency,
      tsDropped: row.ts_dropped,
      state: row.state as InboxState,
      absorbedAt: row.absorbed_at,
      absorbedQitemId: row.absorbed_qitem_id,
      deniedAt: row.denied_at,
      deniedReason: row.denied_reason,
      auditPointer: row.audit_pointer,
    };
  }
}
