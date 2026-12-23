import type { Instant } from "../time-values.js";
import { shellWord } from "../active-occupant.js";
import { blockedHead, LACKS_SETTING } from "./blocked-head.js";
import type { SeatMessages, StoredMessage } from "./message-store.js";

// OF-278 — what a person or a sending peer may be told about messages that wait for a seat. On 2026-11-07 seven rig messages sat for
// 160 to 382 min behind one open question, and nothing said so ("Accepted, not yet received" named only the seat's own state).
// This is the one reading of those rows: how many are open for the seat and how old the oldest is. It decides nothing.

/** An open message younger than this is a delivery in flight, not a wait; nothing is shown for it. */
export const HELD_NOTICE_AFTER_MS = 60_000;

export interface HeldMessages {
  /** Open messages for the seat (accepted, or attempting and not yet received). */
  count: number;
  /** When the oldest one was accepted, ISO. */
  oldestAt: string;
  /** "3 held, oldest 381m", then the cause in a few words and where to read the rest, when the head waits until someone acts (workspaces-wdrmu). */
  line: string;
}

export function formatHeldAge(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  return minutes < 120 ? `${String(minutes)}m` : `${String(Math.floor(minutes / 60))}h${String(minutes % 60).padStart(2, "0")}m`;
}

/** The held reading for a seat's open rows, or null when there is nothing worth saying (none, or only a delivery in flight). The head is the
 *  message that goes next: the rest wait behind it, so its pause is why they wait. */
export function describeHeld(
  open: { open: number; oldestAcceptedAt: Instant | null } | null | undefined, nowMs: number,
  waiting: { readonly seat: string; readonly head: Pick<StoredMessage, "pauseReason" | "lastRefusal"> | null } | null = null,
): HeldMessages | null {
  if (!open || open.open < 1) return null;
  const acceptedMs = open.oldestAcceptedAt === null ? Number.NaN : Date.parse(open.oldestAcceptedAt);
  if (!Number.isFinite(acceptedMs)) return null;
  const ageMs = Math.max(0, nowMs - acceptedMs);
  if (ageMs < HELD_NOTICE_AFTER_MS) return null;
  const blocked = waiting?.head ? blockedHead(waiting.head) : null;
  const why = waiting === null || blocked === null ? "" : `: ${blocked.short}, see rig seat queued ${shellWord(waiting.seat)}`;
  return { count: open.open, oldestAt: new Date(acceptedMs).toISOString(), line: `${String(open.open)} held, oldest ${formatHeldAge(ageMs)}${why}` };
}

/** What a roster row says of a seat whose Claude lacks the accept setting, or null when the held line beside it already says it. */
export function lacksSettingNote(seat: string, held: HeldMessages | null): { line: string } | null {
  return held?.line.includes(LACKS_SETTING.short) ? null : { line: `${LACKS_SETTING.short}, see rig seat queued ${shellWord(seat)}` };
}

/** The held reading of one seat from the store. The head is read only when something is open, so a seat with nothing waiting costs one query. */
export function heldMessagesOf(store: Pick<SeatMessages, "openFor" | "headOf">, seat: string, nowMs: number): HeldMessages | null {
  const open = store.openFor(seat);
  return open === null ? null : describeHeld(open, nowMs, { seat, head: store.headOf(seat) });
}
