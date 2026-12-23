// workspaces-wdrmu, in the seat messaging context: what holds a seat's head message when the hold ends only once someone acts, and what ends it.
// `rig health`, the held line of `rig ps` (its short form) and `rig seat queued` all say it from here, so the three cannot disagree. On stu, 2026-12-23, a seat held 21
// messages for 160 min; only `rig health` and the queue notice said why, and the operator was reading `rig ps`.
//
// It decides nothing about delivery. The keys below are the one list of such pauses: `NOTICE_PAUSES` is made from it. `busy`, `guard_held` and a dialog end
// on their own (a dialog's own policy answers it), and a draft is a person at that screen, so none of them is here.

import { shellWord } from "../active-occupant.js";
import { endpointLost, LACKS_ACCEPT_SETTING, socketRefusalNote } from "./endpoint-lost.js";
import { LONG_INLINE_AFTER_MS } from "./pump-timing.js";

export interface BlockedHead {
  /** The cause in a few words, for a roster row. */
  readonly short: string;
  /** What is wrong, as the end of "messages wait: ...". */
  readonly cause: string;
  /** What ends the wait. */
  readonly ends: string;
}

/** `at` is " (head <id>)" or empty; `id` is " (<id>)" or empty. */
type Wording = (head: { readonly at: string; readonly id: string; readonly refusal: string | null }) => BlockedHead;

/** A running Claude without the accept setting, said of the seat and not of a message: nothing need be waiting (workspaces-9oyay). */
export const LACKS_SETTING: BlockedHead = {
  short: "Claude launched without the accept setting",
  cause: "the Claude process running there was launched without the accept setting, so OpenRig cannot use its socket until OpenRig launches the seat again",
  ends: `Until then a short message is pasted, and a long one waits ${String(LONG_INLINE_AFTER_MS / 60_000)} min and goes in parts`,
};

/** The command that launches a seat again. It stops the conversation there and starts a blank one. */
export function relaunchCommandOf(seat: string): string {
  return `rig seat launch ${shellWord(seat)} --fresh --stop --reason "<why>"`;
}

const WORDING: ReadonlyMap<string, Wording> = new Map<string, Wording>([
  ["long_no_socket", ({ id, refusal }) => ({
    short: refusal === LACKS_ACCEPT_SETTING ? LACKS_SETTING.short : endpointLost(refusal) ? "Claude endpoint lost" : "long message, no working socket",
    cause: `the head${id} is too long to paste and the seat has no working socket${socketRefusalNote(refusal)}`,
    ends: `It goes by socket if one comes back, else in parts pasted whole after ${String(LONG_INLINE_AFTER_MS / 60_000)} min; its lane waits behind it`,
  })],
  ["agent_absent", ({ at }) => ({
    short: "agent not running",
    cause: `its agent is not running in its terminal${at}`,
    ends: "Nothing is typed there; they go when the agent is back, or return to their senders if the seat is archived",
  })],
  ["seat_stopped", ({ at }) => ({
    short: "terminal not running",
    cause: `its terminal is not running${at}`,
    ends: "They go when the seat is back, or return to their senders if it is archived",
  })],
  ["screen_unreadable", ({ at }) => ({
    short: "no input line on screen",
    cause: `its screen shows no composer, such as a picker${at}`,
    ends: "Nothing is typed there; they go when it is closed",
  })],
  ["far_not_gated", ({ at }) => ({
    short: "no gate on its host",
    cause: `that seat has no gate on its host now${at}`,
    ends: "They are tried again every so often, and can be cancelled by id",
  })],
]);

/** Pauses that do not end by themselves: a person, a relaunch or a working socket must come first. */
export const NOTICE_PAUSES: ReadonlySet<string> = new Set(WORDING.keys());

/** Why the head waits and what ends it, or null for no pause and for one that ends by itself. The id is named only where the reader needs it. */
export function blockedHead(head: { readonly pauseReason: string | null; readonly lastRefusal: string | null }, headId?: string): BlockedHead | null {
  const wording = head.pauseReason === null ? undefined : WORDING.get(head.pauseReason);
  return wording?.({ at: headId === undefined ? "" : ` (head ${headId})`, id: headId === undefined ? "" : ` (${headId})`, refusal: head.lastRefusal }) ?? null;
}

/** Cause and end as one text, with no full stop at its end. */
export function blockedHeadText(blocked: BlockedHead): string {
  return `${blocked.cause}. ${blocked.ends}`;
}
