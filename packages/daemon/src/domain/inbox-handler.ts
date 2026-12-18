import type { InboxEntries } from "./inbox-entries.js";
import type { Clock } from "./time-values.js";
import type { QitemId } from "./qitem-id.js";

export { INBOX_STATES } from "./inbox-entries.js";
export type { InboxEntry, InboxState } from "./inbox-entries.js";
import type { InboxEntry } from "./inbox-entries.js";

export interface InboxDropInput {
  inboxId?: string | undefined;
  destinationSession: string;
  senderSession: string;
  body: string;
  tags?: string[] | undefined;
  urgency?: string | undefined;
  auditPointer?: string | undefined;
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

function newInboxId(clock: Clock): string {
  const ts = clock.now().replace(/[-:T.Z]/g, "").slice(0, 14);
  const hex = Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, "0");
  return `inbox-${ts}-${hex}`;
}

function hasUnsafeInboxIdCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

function validateCallerInboxId(inboxId: string): string {
  if (inboxId.length === 0 || inboxId !== inboxId.trim() || hasUnsafeInboxIdCharacter(inboxId)) {
    throw new InboxHandlerError(
      "invalid_inbox_id",
      "inboxId must be a non-empty string without leading or trailing whitespace or control characters",
    );
  }
  return inboxId;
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
  private readonly entries: InboxEntries;
  private readonly clock: Clock;
  constructor(entries: InboxEntries, clock: Clock) {
    this.entries = entries;
    this.clock = clock;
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
    const id = input.inboxId !== undefined ? validateCallerInboxId(input.inboxId) : newInboxId(this.clock);
    const inserted = this.entries.insertIfAbsent({ inboxId: id, destinationSession: input.destinationSession,
      senderSession: input.senderSession, body: input.body, tags: input.tags ?? null, urgency: input.urgency ?? "routine",
      tsDropped: this.clock.now(), auditPointer: input.auditPointer ?? null, identityProvenance: input.identityProvenance ?? null });
    const entry = this.getByIdOrThrow(id);
    return { entry, created: inserted };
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
    return new Promise((resolve) => { resolve(this.absorbNow(inboxId, receiverSession, identityProvenance)); });
  }

  private absorbNow(inboxId: string, receiverSession: string, identityProvenance?: string | null): { entry: InboxEntry; qitemId: QitemId } {
    return this.entries.absorb(inboxId, receiverSession, identityProvenance ?? null);
  }

  /**
   * Receiver denies a pending inbox entry. Like absorb (workspaces-zppa), the read, the claim and the event are ONE synchronous transaction, and
   * the claim is a compare-and-set (`WHERE state = 'pending'`, exactly one row changed): a deny that finds the row no longer pending (another
   * writer, e.g. a committed absorb on another connection) is the named refusal inbox_deny_lost and writes nothing, so a stale deny can never
   * overwrite an absorb.
   */
  deny(inboxId: string, receiverSession: string, reason: string): InboxEntry {
    return this.entries.deny(inboxId, receiverSession, reason);
  }

  getById(inboxId: string): InboxEntry | null { return this.entries.getById(inboxId); }
  listPending(destinationSession: string): InboxEntry[] { return this.entries.listPending(destinationSession); }
  listForDestination(destinationSession: string, limit = 100): InboxEntry[] { return this.entries.listForDestination(destinationSession, limit); }
  private getByIdOrThrow(inboxId: string): InboxEntry {
    const entry = this.getById(inboxId);
    if (!entry) throw new InboxHandlerError("inbox_not_found", `inbox ${inboxId} not found after write`);
    return entry;
  }
}
