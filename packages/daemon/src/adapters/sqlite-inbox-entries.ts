import type Database from "better-sqlite3";
import { InboxHandlerError } from "../domain/inbox-handler.js";
import type { InboxClaim, InboxDropRecord, InboxEntries, InboxState, StoredInboxEntry } from "../domain/inbox-entries.js";
import type { EventBus } from "../domain/event-bus.js";
import type { QueueRepository } from "../domain/queue-repository.js";
import { RowColumnReader } from "../domain/unreadable-row.js";
import type { QitemId } from "../domain/qitem-id.js";
import { timeTextOf } from "../domain/time-values.js";
import type { PersistedEvent } from "../domain/types.js";

interface InboxEntryRow {
  inbox_id: string; destination_session: string; sender_session: string; body: string;
  tags: string | null; urgency: string; ts_dropped: string; state: string;
  absorbed_at: string | null; absorbed_qitem_id: QitemId | null;
  denied_at: string | null; denied_reason: string | null; audit_pointer: string | null;
}

export class SqliteInboxEntries implements InboxEntries {
  private readonly hasIdentityProvenanceColumn: boolean;
  constructor(private readonly db: Database.Database, private readonly eventBus: EventBus, private readonly queueRepo: QueueRepository) {
    if (queueRepo.db !== db) throw new Error("SqliteInboxEntries: queue repository must use the same database connection");
    if (eventBus.db !== db) throw new Error("SqliteInboxEntries: event bus must use the same database connection");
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

  claim<T>(inboxId: string, lostCode: "inbox_absorb_lost" | "inbox_deny_lost", action: (claim: InboxClaim) => T): T {
    for (let attempt = 0; ; attempt += 1) {
      const events: PersistedEvent[] = [];
      const claim: InboxClaim = {
        getById: (id) => this.getById(id),
        claimAbsorbed: (id, at) => this.db.prepare("UPDATE inbox_entries SET state = 'absorbed', absorbed_at = ? WHERE inbox_id = ? AND state = 'pending'").run(at, id).changes === 1,
        claimDenied: (id, at, reason) => this.db.prepare("UPDATE inbox_entries SET state = 'denied', denied_at = ?, denied_reason = ? WHERE inbox_id = ? AND state = 'pending'").run(at, reason, id).changes === 1,
        promote: (entry, identityProvenance) => {
          const created = this.queueRepo.createWithinTransaction({ sourceSession: entry.senderSession, destinationSession: entry.destinationSession,
            body: entry.body, tags: entry.tags ?? undefined, priority: entry.urgency === "critical" ? "critical" : entry.urgency === "urgent" ? "urgent" : "routine", nudge: false, identityProvenance });
          this.db.prepare("UPDATE inbox_entries SET absorbed_qitem_id = ? WHERE inbox_id = ?").run(created.qitemId, entry.inboxId);
          events.push(created.persistedEvent, this.eventBus.persistWithinTransaction({ type: "inbox.absorbed", inboxId: entry.inboxId,
            destinationSession: entry.destinationSession, senderSession: entry.senderSession, promotedQitemId: created.qitemId }));
          return created.qitemId;
        },
        recordDenied: (entry, reason) => { events.push(this.eventBus.persistWithinTransaction({ type: "inbox.denied", inboxId: entry.inboxId,
          destinationSession: entry.destinationSession, senderSession: entry.senderSession, reason })); },
      };
      let value: T;
      try { value = this.db.transaction(() => action(claim))(); }
      catch (err) {
        const code = (err as { code?: unknown }).code;
        if (typeof code !== "string" || !code.startsWith("SQLITE_BUSY")) throw err;
        if (attempt >= 2) throw new InboxHandlerError(lostCode, `inbox ${inboxId} was claimed by another writer while this call held a stale read (the database stayed busy); nothing was written`);
        continue;
      }
      for (const event of events) this.eventBus.notifySubscribers(event);
      return value;
    }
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
