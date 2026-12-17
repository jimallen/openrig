import type { InboxDropRecord, InboxEntries, StoredInboxEntry } from "../../src/domain/inbox-entries.js";
import { InboxHandlerError } from "../../src/domain/inbox-handler.js";
import { decideInboxAbsorption, decideInboxDenial } from "../../src/domain/inbox-decisions.js";
import { qitemId, type QitemId } from "../../src/domain/qitem-id.js";
import { instantOf, timeTextOf } from "../../src/domain/time-values.js";
import { must } from "./must.js";

/** A deterministic mailbox fake. A failed claim restores its prior records. */
export class FakeInboxEntries implements InboxEntries {
  private rows: Map<string, StoredInboxEntry> = new Map();
  private usable = true;
  private promotionFails = false;
  failPromotion(): void { this.promotionFails = true; }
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
  absorb(inboxId: string, receiverSession: string): { entry: StoredInboxEntry; qitemId: QitemId } {
    this.check();
    const decision = decideInboxAbsorption({ inboxId, receiverSession, entry: this.getById(inboxId) });
    if (decision.kind === "refuse") throw new InboxHandlerError(decision.code, decision.message);
    if (decision.kind === "already_absorbed") return { entry: decision.entry, qitemId: decision.qitemId };
    const previous = decision.entry;
    const id = qitemId(`fake-${inboxId}`);
    const absorbedAt = timeTextOf(instantOf(new Date()));
    try {
      this.rows.set(inboxId, { ...previous, state: "absorbed", absorbedAt });
      if (this.promotionFails) throw new Error("promotion refused");
      this.rows.set(inboxId, { ...previous, state: "absorbed", absorbedAt, absorbedQitemId: id });
      return { entry: must(this.getById(inboxId)), qitemId: id };
    } catch (error) { this.rows.set(inboxId, previous); throw error; }
  }
  deny(inboxId: string, receiverSession: string, reason: string): StoredInboxEntry {
    this.check();
    const decision = decideInboxDenial({ inboxId, receiverSession, entry: this.getById(inboxId) });
    if (decision.kind === "refuse") throw new InboxHandlerError(decision.code, decision.message);
    const row = { ...decision.entry, state: "denied" as const, deniedAt: timeTextOf(instantOf(new Date())), deniedReason: reason };
    this.rows.set(inboxId, row); return must(this.getById(inboxId));
  }
}
