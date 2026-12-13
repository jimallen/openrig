import type Database from "better-sqlite3";
import { InboxHandlerError } from "../domain/inbox-handler.js";
import type { InboxDropRecord, InboxEntries, InboxState, StoredInboxEntry } from "../domain/inbox-entries.js";
import type { EventBus } from "../domain/event-bus.js";
import type { ComposedQueueRepository } from "./sqlite-queue-ports.js";
import { RowColumnReader } from "../domain/unreadable-row.js";
import type { QitemId } from "../domain/qitem-id.js";
import { instantOf, timeTextOf } from "../domain/time-values.js";
import type { PersistedEvent } from "../domain/rig-event-types.js";
import { decideInboxAbsorption, decideInboxDenial } from "../domain/inbox-decisions.js";
import { appendEventInTransaction, sqliteConnectionForEventBus } from "./sqlite-rig-event-log.js";

interface InboxEntryRow {
  inbox_id: string; destination_session: string; sender_session: string; body: string;
  tags: string | null; urgency: string; ts_dropped: string; state: string;
  absorbed_at: string | null; absorbed_qitem_id: QitemId | null;
  denied_at: string | null; denied_reason: string | null; audit_pointer: string | null;
}

export class SqliteInboxEntries implements InboxEntries {
  private readonly db: Database.Database;
  private readonly eventBus: EventBus;
  private readonly queueRepo: ComposedQueueRepository;
  private readonly hasIdentityProvenanceColumn: boolean;
  constructor(db: Database.Database, eventBus: EventBus, queueRepo: ComposedQueueRepository) {
    this.db = db;
    this.eventBus = eventBus;
    this.queueRepo = queueRepo;
    if (!queueRepo.sharesConnectionWith(db)) throw new Error("SqliteInboxEntries: queue repository must use the same database connection");
    if (!sqliteConnectionForEventBus(eventBus).sharesConnectionWith(db)) throw new Error("SqliteInboxEntries: event bus must use the same database connection");
    this.hasIdentityProvenanceColumn = (db.prepare("PRAGMA table_info(inbox_entries)").all() as Array<{ name: string }>).some((col) => col.name === "identity_provenance");
  }

  insertIfAbsent(entry: InboxDropRecord): boolean {
    const tags = entry.tags ? JSON.stringify(entry.tags) : null;
    if (this.hasIdentityProvenanceColumn) {
      return this.db.prepare(`INSERT INTO inbox_entries (inbox_id, destination_session, sender_session, body, tags, urgency, ts_dropped, audit_pointer, identity_provenance)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(inbox_id) DO NOTHING`)
        .run(entry.inboxId, entry.destinationSession, entry.senderSession, entry.body, tags, entry.urgency, entry.tsDropped, entry.auditPointer, entry.identityProvenance).changes !== 0;
    }
    return this.db.prepare(`INSERT INTO inbox_entries (inbox_id, destination_session, sender_session, body, tags, urgency, ts_dropped, audit_pointer)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(inbox_id) DO NOTHING`)
      .run(entry.inboxId, entry.destinationSession, entry.senderSession, entry.body, tags, entry.urgency, entry.tsDropped, entry.auditPointer).changes !== 0;
  }

  getById(inboxId: string): StoredInboxEntry | null {
    const row = this.db.prepare("SELECT * FROM inbox_entries WHERE inbox_id = ?").get(inboxId) as InboxEntryRow | undefined;
    return row ? this.rowToEntry(row) : null;
  }
  listPending(destinationSession: string): StoredInboxEntry[] {
    const rows = this.db.prepare("SELECT * FROM inbox_entries WHERE destination_session = ? AND state = 'pending' ORDER BY ts_dropped ASC").all(destinationSession) as InboxEntryRow[];
    return rows.map((row) => this.rowToEntry(row, "mark"));
  }
  listForDestination(destinationSession: string, limit: number): StoredInboxEntry[] {
    const rows = this.db.prepare("SELECT * FROM inbox_entries WHERE destination_session = ? ORDER BY ts_dropped DESC, rowid DESC LIMIT ?").all(destinationSession, limit) as InboxEntryRow[];
    return rows.map((row) => this.rowToEntry(row, "mark"));
  }

  absorb(inboxId: string, receiverSession: string, identityProvenance: string | null): { entry: StoredInboxEntry; qitemId: QitemId } {
    const result = this.retryClaim(inboxId, "inbox_absorb_lost", () => this.db.transaction(() => {
      const decision = decideInboxAbsorption({ inboxId, receiverSession, entry: this.getById(inboxId) });
      if (decision.kind === "refuse") throw new InboxHandlerError(decision.code, decision.message);
      if (decision.kind === "already_absorbed") return { entry: decision.entry, qitemId: decision.qitemId, events: [] as PersistedEvent[] };
      const { entry, queueItem } = decision;
      const claimed = this.db.prepare("UPDATE inbox_entries SET state = 'absorbed', absorbed_at = ? WHERE inbox_id = ? AND state = 'pending'").run(instantOf(new Date()), inboxId);
      if (claimed.changes !== 1) throw new InboxHandlerError("inbox_absorb_lost", `inbox ${inboxId} was no longer pending when absorb claimed it; nothing was created`);
      const created = this.queueRepo.createWithinTransaction({
        sourceSession: queueItem.sourceSession,
        destinationSession: queueItem.destinationSession,
        body: queueItem.body,
        tags: queueItem.tags,
        priority: queueItem.priority,
        summary: queueItem.summary,
        evidenceRef: queueItem.evidenceRef,
        nudge: false,
        identityProvenance,
      });
      this.db.prepare("UPDATE inbox_entries SET absorbed_qitem_id = ? WHERE inbox_id = ?").run(created.qitemId, inboxId);
      const event = appendEventInTransaction(this.db, { type: "inbox.absorbed", inboxId, destinationSession: entry.destinationSession,
        senderSession: entry.senderSession, promotedQitemId: created.qitemId });
      return { entry, qitemId: created.qitemId, events: [created.persistedEvent, event] };
    })());
    for (const event of result.events) this.eventBus.notifySubscribers(event);
    return { entry: result.events.length === 0 ? result.entry : this.getByIdOrThrow(inboxId), qitemId: result.qitemId };
  }

  deny(inboxId: string, receiverSession: string, reason: string): StoredInboxEntry {
    const event = this.retryClaim(inboxId, "inbox_deny_lost", () => this.db.transaction(() => {
      const decision = decideInboxDenial({ inboxId, receiverSession, entry: this.getById(inboxId) });
      if (decision.kind === "refuse") throw new InboxHandlerError(decision.code, decision.message);
      const claimed = this.db.prepare("UPDATE inbox_entries SET state = 'denied', denied_at = ?, denied_reason = ? WHERE inbox_id = ? AND state = 'pending'").run(instantOf(new Date()), reason, inboxId);
      if (claimed.changes !== 1) throw new InboxHandlerError("inbox_deny_lost", `inbox ${inboxId} was no longer pending when deny claimed it; nothing was written`);
      return appendEventInTransaction(this.db, { type: "inbox.denied", inboxId, destinationSession: decision.entry.destinationSession,
        senderSession: decision.entry.senderSession, reason });
    })());
    this.eventBus.notifySubscribers(event);
    return this.getByIdOrThrow(inboxId);
  }

  private retryClaim<T>(inboxId: string, lostCode: "inbox_absorb_lost" | "inbox_deny_lost", action: () => T): T {
    for (let attempt = 0; ; attempt += 1) {
      try { return action(); }
      catch (err) {
        const code = (err as { code?: unknown }).code;
        if (typeof code !== "string" || !code.startsWith("SQLITE_BUSY")) throw err;
        if (attempt >= 2) throw new InboxHandlerError(lostCode, `inbox ${inboxId} was claimed by another writer while this call held a stale read (the database stayed busy); nothing was written`);
      }
    }
  }

  private getByIdOrThrow(inboxId: string): StoredInboxEntry {
    const entry = this.getById(inboxId);
    if (!entry) throw new InboxHandlerError("inbox_not_found", `inbox ${inboxId} not found after write`);
    return entry;
  }

  private rowToEntry(row: InboxEntryRow, damage: "refuse" | "mark" = "refuse"): StoredInboxEntry {
    const columns = new RowColumnReader("inbox_entries", row.inbox_id);
    const tags = columns.strings("tags", row.tags);
    if (damage === "refuse") columns.refuseIfDamaged();
    return { inboxId: row.inbox_id, destinationSession: row.destination_session, senderSession: row.sender_session, body: row.body, tags,
      ...(columns.unreadable.length > 0 ? { unreadable: columns.unreadable } : {}), urgency: row.urgency, tsDropped: timeTextOf(row.ts_dropped),
      state: row.state as InboxState, absorbedAt: row.absorbed_at === null ? null : timeTextOf(row.absorbed_at), absorbedQitemId: row.absorbed_qitem_id,
      deniedAt: row.denied_at === null ? null : timeTextOf(row.denied_at), deniedReason: row.denied_reason, auditPointer: row.audit_pointer };
  }
}
