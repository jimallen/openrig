import { QueueRepositoryError, hasReturnQueue, returnQitemId, type QueueRepository } from "../queue-repository.js";
import type { SeatDeliveryGuard } from "../seat-delivery-guard.js";
import type { HeldBinding, HeldMessages, HoldStatus, SenderReturn, SenderReturnResult } from "./pump-ports.js";
import { qitemId as mintQitemId, type QitemId } from "../qitem-id.js";
import { createHash } from "node:crypto";
import { shellWord } from "../active-occupant.js";
import type { BlockedSeatNote, BlockedSeatTeller } from "./blocked-seat-notice.js";
import type { RunnerHeldEscalationNote, RunnerHeldEscalationStage, RunnerHeldEscalationTeller } from "./runner-held-escalation.js";
import { socketRefusalNote } from "./endpoint-lost.js";
import type { LacksSettingNote, LacksSettingTeller } from "./accept-setting-watch.js";
import { blockedHeadText, LACKS_SETTING, relaunchCommandOf } from "./blocked-head.js";
import { blockedSeatFields, oneLine, returnedMessageFields, type SenderNoticeFields } from "./sender-notice-fields.js";

// workspaces-f34: the better-sqlite3-backed DbSeatDirectory (the SeatDirectory port's persistence adapter) moved to
// src/adapters/sqlite-seat-directory-repository.ts, so this domain module no longer names Database. GuardHeldMessages and QueueSenderReturn stay
// here — they implement domain ports over domain deps (a SeatDeliveryGuard, a QueueRepository), not the database.

/** The sender queue item's id, one per message, so a crash after the create repeats it on the same item (QueueRepository.create). */
export { returnQitemId };

/** Whether the guard that held a message has lifted, and the seat is still the one that held it. */
export class GuardHeldMessages implements HeldMessages {
  private readonly guard: Pick<SeatDeliveryGuard, "preference" | "maybeTarget">;
  constructor(guard: Pick<SeatDeliveryGuard, "preference" | "maybeTarget">) {
    this.guard = guard;
  }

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

export class QueueSenderReturn implements SenderReturn {
  private readonly queue: Pick<QueueRepository, "create">;
  constructor(queue: Pick<QueueRepository, "create">) {
    this.queue = queue;
  }

  async returnToSender(message: { id: string; seat: string; sender: string; body: string }, reason: string): Promise<SenderReturnResult> {
    if (!hasReturnQueue(message.sender)) return { kind: "no_return_path", reason: `no sender a queue can reach (${message.sender})` };
    const qitemId = returnQitemId(message.id);
    try {
      await this.queue.create({
        qitemId, sourceSession: "daemon@kernel", destinationSession: message.sender, tags: ["seat-messaging:returned"],
        ...returnedMessageFields(message),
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

/** The runner_held escalation queue item id, one per (head message, stage, destination), so a daemon restart repeats on the same item (workspaces-1ozn). */
export function runnerHeldQitemId(headId: string, stage: RunnerHeldEscalationStage, destination: string): QitemId {
  return mintQitemId(`qitem-runner-held-${String(stage)}-${createHash("sha256").update(`${headId}\0${String(stage)}\0${destination}`).digest("hex").slice(0, 24)}`);
}

const MAX_LISTED_HELD_IDS = 20;

/** The runner_held CoS escalation as a queue item from the daemon: a CoS item wakes it; a human-inbox fallback item is read, not woken. */
export class QueueRunnerHeldEscalationTeller implements RunnerHeldEscalationTeller {
  private readonly queue: Pick<QueueRepository, "create">;
  constructor(queue: Pick<QueueRepository, "create">) {
    this.queue = queue;
  }

  async tell(note: RunnerHeldEscalationNote): Promise<void> {
    if (!note.toHuman && !hasReturnQueue(note.destination)) return;
    const shown = note.heldMessageIds.slice(0, MAX_LISTED_HELD_IDS);
    const omitted = note.heldMessageIds.length - shown.length;
    const idList = omitted > 0 ? `${shown.join(", ")} (+${String(omitted)} more)` : shown.join(", ");
    const stagePrefix = note.stage === 2
      ? `Continued runner_held escalation (past ${String(note.secondBoundMinutes)} min): `
      : "";
    const launchCmd = note.rigId && note.logicalId
      ? `rig launch ${shellWord(note.rigId)} ${shellWord(note.logicalId)}`
      : "rig launch <rig id> <logical id>";
    const body = `${stagePrefix}${note.seat} has held ${String(note.heldCount)} message(s) behind a running tool call (pauseReason: runner_held) for ${String(note.ageMinutes)} min (since ${note.since}).\n`
      + `Held message ids (FIFO): ${idList}\n`
      + `No held message was dropped or reordered; each stays on its outbox row until the tool call ends or you intervene.\n`
      + `Inspect: rig seat queued ${shellWord(note.seat)}\n`
      + `Restart the hung runner on its own conversation (in order):\n`
      + `  rig seat stop ${shellWord(note.seat)} --reason "<why>"\n`
      + `  ${launchCmd}\n`
      + `Or cancel the head message:\n`
      + `  rig seat cancel-message ${shellWord(note.seat)} ${shellWord(note.headId)} --reason "<why>"`;
    const summary = `runner_held (stage ${String(note.stage)}): ${note.seat} held ${String(note.heldCount)} message(s) for ${String(note.ageMinutes)} min (head ${note.headId})`;
    try {
      await this.queue.create({
        qitemId: runnerHeldQitemId(note.headId, note.stage, note.destination),
        sourceSession: "daemon@kernel",
        destinationSession: note.destination,
        tags: ["seat-messaging:runner-held", `stage:${String(note.stage)}`],
        summary,
        body,
        ...(note.toHuman ? { nudge: false, evidenceRef: `seat-messaging runner_held head ${note.headId} on ${note.seat}` } : {}),
      });
    } catch (error) {
      if (error instanceof QueueRepositoryError && error.code === "unknown_destination_rig") return;
      throw error;
    }
  }
}

/** The blocked-seat notice as a queue item from the daemon: a sender's item wakes it, the human inbox's is read, not woken. */
export class QueueBlockedSeatTeller implements BlockedSeatTeller, LacksSettingTeller {
  private readonly queue: Pick<QueueRepository, "create">;
  constructor(queue: Pick<QueueRepository, "create">) {
    this.queue = queue;
  }

  /** workspaces-9oyay: the seat takes no message by socket, whether or not one waits. One item per (process, destination). */
  async tellLacksSetting(note: LacksSettingNote): Promise<void> {
    if (!note.toHuman && !hasReturnQueue(note.destination)) return;
    const process = `Claude process ${String(note.process.pid)}, started ${note.process.startedAt}`;
    const body = `${note.seat} (${process}): ${blockedHeadText(LACKS_SETTING)}.\nRelaunch it: ${relaunchCommandOf(note.seat)}\n`
      + `That stops the conversation there and starts a blank one. See what it would do first: add --plan. What waits for it now: rig seat queued ${note.seat}`;
    await this.file({
      qitemId: blockedSeatQitemId(`${note.seat}\0${process}`, note.destination), destination: note.destination, toHuman: note.toHuman, body,
      summary: `${oneLine(note.seat)}: ${LACKS_SETTING.short}`, evidenceRef: `seat-messaging ${process} on ${note.seat}`,
    });
  }

  async tell(note: BlockedSeatNote): Promise<void> {
    if (!note.toHuman && !hasReturnQueue(note.destination)) return;
    const why = `${note.pauseReason}${socketRefusalNote(note.socketRefusal)}`;
    const body = `${String(note.open)} message(s) to ${note.seat} are waiting: its head (${note.headId}, accepted ${note.since}) is paused: ${why}, and the rest wait behind it. `
      + `Nothing is lost: each text stays on its row and goes when the seat can take it. See them with: rig seat queued ${note.seat}`;
    await this.file({
      qitemId: blockedSeatQitemId(note.headId, note.destination), destination: note.destination, toHuman: note.toHuman, body,
      ...blockedSeatFields({ seat: note.seat, open: note.open, why, headId: note.headId }),
    });
  }

  private async file(item: SenderNoticeFields & { readonly qitemId: QitemId; readonly destination: string; readonly toHuman: boolean; readonly body: string }): Promise<void> {
    try {
      await this.queue.create({
        qitemId: item.qitemId, sourceSession: "daemon@kernel", destinationSession: item.destination,
        tags: ["seat-messaging:blocked"], body: item.body, summary: item.summary, evidenceRef: item.evidenceRef,
        ...(item.toHuman ? { nudge: false } : {}),
      });
    } catch (error) {
      // A destination on a rig this host does not know: the queue refuses before it writes, so a later pass would be refused the same way.
      if (error instanceof QueueRepositoryError && error.code === "unknown_destination_rig") return;
      throw error;
    }
  }
}
