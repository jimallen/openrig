import { createHash } from "node:crypto";
import { QueueRepositoryError, type QueueRepository } from "../queue-repository.js";
import type { SeatDeliveryGuard } from "../seat-delivery-guard.js";
import type { HeldBinding, HeldMessages, HoldStatus, SenderReturn, SenderReturnResult } from "./pump-ports.js";
import { qitemId as mintQitemId, type QitemId } from "../qitem-id.js";
import type { BlockedSeatNote, BlockedSeatTeller } from "./blocked-seat-notice.js";
import { socketRefusalNote } from "./endpoint-lost.js";

// workspaces-f34: the better-sqlite3-backed DbSeatDirectory (the SeatDirectory port's persistence adapter) moved to
// src/adapters/sqlite-seat-directory-repository.ts, so this domain module no longer names Database. GuardHeldMessages and QueueSenderReturn stay
// here — they implement domain ports over domain deps (a SeatDeliveryGuard, a QueueRepository), not the database.

/** The sender queue item's id, one per message, so a crash after the create repeats it on the same item (QueueRepository.create). */
export function returnQitemId(id: string): QitemId {
  return mintQitemId(`qitem-returned-${createHash("sha256").update(id).digest("hex").slice(0, 24)}`);
}

/** Whether the guard that held a message has lifted, and the seat is still the one that held it. */
export class GuardHeldMessages implements HeldMessages {
  constructor(private readonly guard: Pick<SeatDeliveryGuard, "preference" | "maybeTarget">) {}

  status(binding: HeldBinding | null, seat: string): HoldStatus {
    const target = this.guard.maybeTarget(binding?.nodeId ?? seat);
    const nodeId = binding?.nodeId ?? target?.nodeId;
    if (nodeId !== undefined) {
      const preference = this.guard.preference(nodeId);
      if (preference.desired || preference.effective) return "held";
    }
    // A binding that cannot be read has lost who held the message: that is never proof the seat is the same one.
    return binding !== null && target?.occupant === binding.occupant ? "lifted" : "occupant_changed";
  }
}

/** The sender's queue item for a message that can never arrive. Its text travels with it, so nothing is lost with the seat. */
/** Who a queue item can reach: a seat's address. A send with no identity has the sender `unknown`, which is what the compaction enforcer sends as,
 *  and the daemon's own senders read no queue: `watchdog@system` and the like, and `daemon@kernel`, whose rig exists so the queue would take it. */
function hasQueue(sender: string): boolean {
  return /^[^@\s]+@[^@\s]+$/.test(sender) && !sender.endsWith("@system") && sender !== "daemon@kernel";
}

export class QueueSenderReturn implements SenderReturn {
  constructor(private readonly queue: Pick<QueueRepository, "create">) {}

  async returnToSender(message: { id: string; seat: string; sender: string; body: string }, reason: string): Promise<SenderReturnResult> {
    if (!hasQueue(message.sender)) return { kind: "no_return_path", reason: `no sender a queue can reach (${message.sender})` };
    const qitemId = returnQitemId(message.id);
    try {
      await this.queue.create({
        qitemId, sourceSession: "daemon@kernel", destinationSession: message.sender, tags: ["seat-messaging:returned"],
        body: `Your message ${message.id} to ${message.seat} was not delivered and will not be: ${reason}. Its text:\n\n${message.body}`,
      });
    } catch (error) {
      // The queue checks the destination before it writes, so this one is final: a later pass would be refused the same way.
      if (error instanceof QueueRepositoryError && error.code === "unknown_destination_rig") return { kind: "no_return_path", reason: error.message };
      throw error;
    }
    return { kind: "returned", qitemId };
  }
}

/** The notice's queue item id, one per (head message, destination), so a repeat after a restart is the same item (workspaces-7w59). */
export function blockedSeatQitemId(headId: string, destination: string): QitemId {
  return mintQitemId(`qitem-blocked-${createHash("sha256").update(`${headId}\0${destination}`).digest("hex").slice(0, 24)}`);
}

/** The blocked-seat notice as a queue item from the daemon: a sender's item wakes it, the human inbox's is read, not woken. */
export class QueueBlockedSeatTeller implements BlockedSeatTeller {
  constructor(private readonly queue: Pick<QueueRepository, "create">) {}

  async tell(note: BlockedSeatNote): Promise<void> {
    if (!note.toHuman && !hasQueue(note.destination)) return;
    const why = `${note.pauseReason}${socketRefusalNote(note.socketRefusal)}`;
    const body = `${note.open} message(s) to ${note.seat} are waiting: its oldest (${note.headId}, accepted ${note.since}) is paused: ${why}, and the rest wait behind it. `
      + `Nothing is lost: each text stays on its row and goes when the seat can take it. See them with: rig seat queued ${note.seat}`;
    try {
      await this.queue.create({
        qitemId: blockedSeatQitemId(note.headId, note.destination), sourceSession: "daemon@kernel", destinationSession: note.destination,
        tags: ["seat-messaging:blocked"], body,
        ...(note.toHuman ? { nudge: false, summary: `${note.seat}: ${note.open} message(s) blocked (${why})`, evidenceRef: `seat-messaging head ${note.headId} on ${note.seat}` } : {}),
      });
    } catch (error) {
      // A sender on a rig this host does not know: the queue refuses before it writes, so a later pass would be refused the same way.
      if (error instanceof QueueRepositoryError && error.code === "unknown_destination_rig") return;
      throw error;
    }
  }
}
