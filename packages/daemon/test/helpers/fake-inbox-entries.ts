import type { InboxClaim, InboxDropRecord, InboxEntries, StoredInboxEntry } from "../../src/domain/inbox-entries.js";
import { qitemId } from "../../src/domain/qitem-id.js";
import { timeTextOf } from "../../src/domain/time-values.js";

/** A deterministic mailbox fake. A failed claim restores its prior records. */
export class FakeInboxEntries implements InboxEntries {
  private rows = new Map<string, StoredInboxEntry>();
  private usable = true;
  close(): void { this.usable = false; }
  dropTable(): void { this.usable = false; }
  private check(): void { if (!this.usable) throw new Error("inbox storage unavailable"); }
  insertIfAbsent(entry: InboxDropRecord): boolean {
    this.check();
    if (this.rows.has(entry.inboxId)) return false;
    this.rows.set(entry.inboxId, { inboxId: entry.inboxId, destinationSession: entry.destinationSession, senderSession: entry.senderSession,
      body: entry.body, tags: entry.tags ? [...entry.tags] : null, urgency: entry.urgency, tsDropped: timeTextOf(entry.tsDropped), state: "pending",
      absorbedAt: null, absorbedQitemId: null, deniedAt: null, deniedReason: null, auditPointer: entry.auditPointer });
    return true;
  }
  getById(id: string): StoredInboxEntry | null { this.check(); const row = this.rows.get(id); return row ? { ...row, tags: row.tags ? [...row.tags] : null } : null; }
  listPending(destination: string): StoredInboxEntry[] {
    this.check(); return [...this.rows.values()].filter((e) => e.destinationSession === destination && e.state === "pending")
      .sort((a, b) => a.tsDropped < b.tsDropped ? -1 : a.tsDropped > b.tsDropped ? 1 : 0).map((row) => ({ ...row, tags: row.tags ? [...row.tags] : null }));
  }
  listForDestination(destination: string, limit: number): StoredInboxEntry[] {
    this.check(); return [...this.rows.values()].map((row, index) => ({ row, index })).filter(({ row }) => row.destinationSession === destination)
      .sort((a, b) => a.row.tsDropped < b.row.tsDropped ? 1 : a.row.tsDropped > b.row.tsDropped ? -1 : b.index - a.index)
      .slice(0, limit).map(({ row }) => ({ ...row, tags: row.tags ? [...row.tags] : null }));
  }
  claim<T>(_id: string, _lostCode: "inbox_absorb_lost" | "inbox_deny_lost", action: (claim: InboxClaim) => T): T {
    this.check(); const prior = new Map(this.rows);
    const claim: InboxClaim = {
      getById: (id) => this.getById(id),
      claimAbsorbed: (id, at) => { const row = this.rows.get(id); if (!row || row.state !== "pending") return false; this.rows.set(id, { ...row, state: "absorbed", absorbedAt: timeTextOf(at) }); return true; },
      claimDenied: (id, at, reason) => { const row = this.rows.get(id); if (!row || row.state !== "pending") return false; this.rows.set(id, { ...row, state: "denied", deniedAt: timeTextOf(at), deniedReason: reason }); return true; },
      promote: (entry) => { const id = qitemId(`fake-${entry.inboxId}`); const row = this.rows.get(entry.inboxId); if (!row) throw new Error("entry missing"); this.rows.set(entry.inboxId, { ...row, absorbedQitemId: id }); return id; },
      recordDenied: () => {},
    };
    try { return action(claim); } catch (error) { this.rows = prior; throw error; }
  }
}
