import { formatHeldAge, type HeldMessages, type SeatMessageUrgency } from "./seat-messaging/ports.js";

// The wording `rig send` gives its sender about the messages already waiting for a seat (OF-278, workspaces-o9o.9). Only the send path
// (session-transport.ts) says it; Seat Messaging owns the held reading it words (`HeldMessages`, `formatHeldAge`). Moved here from the
// seat-messaging context, whose ports carry only contracts other contexts use (workspaces-43k2.37).

/** The same rows as `rig send` names them to its sender: queued for a busy seat, not "held". "Held" is the typing guard's word for a retained
 *  message (`rig seat held-messages` lists only those), and on 2026-11-16 "3 held" next to an empty held-messages list read as a stuck seat.
 *  `busy` (the seat's posture is a turn in progress) adds "(seat busy)"; a seat waiting on something else is named by its posture line instead. */
export function describeQueuedForSend(held: HeldMessages, nowMs: number, busy: boolean, urgency: SeatMessageUrgency = "routine"): string {
  const oldestMs = Date.parse(held.oldestAt);
  const tail = `${busy ? " (seat busy)" : ""} for this seat${Number.isFinite(oldestMs) ? `, oldest ${formatHeldAge(Math.max(0, nowMs - oldestMs))}` : ""}`;
  if (urgency === "routine") return `${String(held.count)} queued${tail}`;
  // workspaces-m5ju: `held.count` includes the urgent message itself, and "7 queued" after `rig send --urgent` read as "waiting behind 7".
  // An urgent message goes ahead of every routine message not yet tried (the pump's delivery order), so the reply says that and counts the others.
  const others = Math.max(0, held.count - 1);
  return `urgent: it goes ahead of the routine messages not yet tried; ${String(others)} other${others === 1 ? "" : "s"} queued${tail}`;
}

/** The command a sender is pointed at to see the rows behind a "queued" count. `word` quotes the seat name for a shell. */
export function queuedListCommand(seat: string, word: (value: string) => string): string {
  return `rig seat queued ${word(seat)}`;
}
