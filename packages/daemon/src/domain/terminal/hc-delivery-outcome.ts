// workspaces-pocg.3: the delivery outcome, the pending-send record and the two rules about a send's text. They are what the domain's session
// transport and unsettled sweep read of an hc delivery, so the domain declares them; the HcDelivery adapter (adapters/hc-delivery.ts) imports
// them back and re-exports them for every existing importer. They name no process, file or socket.

/** Runtimes declared to show a pasted text on their screen (the table, row 6: the only thing that lets an unchanged screen mean "the
 *  text never arrived"). EMPTY on purpose: none has been measured on a real agent yet, so `gone` is unavailable and a send lost in a
 *  restart waits for a person. A runtime is added here only with that measurement behind it. */
export const PASTE_ECHOING_RUNTIMES: ReadonlySet<string> = new Set<string>();

/** What a later check needs to settle a send whose reply never came. Plain JSON; kept in the outbox row. */
export interface HcPendingSend {
  version: 1;
  seat: string;
  /** The terminal's address when the send was issued. A new address is a new terminal. */
  address: string;
  token: string | null;
  /** Wall clock when the send was issued. */
  sendStartedAtMs: number;
  preTurn: number;
  /** `status.state` before the send; null when the program reports none. */
  preStatus: string | null;
  /** Whether the program ever reported a status: without it a turn counter says nothing. */
  preReported: boolean;
  /** The text began like a slash command. A program takes one without starting a turn (measured on a stub: `terminal.get`
   *  is the same afterwards as after a send that never arrived), so "no turn" proves nothing about such a send. Absent on a
   *  record saved before the field existed: read as true, the side that never claims "gone". */
  commandLed: boolean;
  /** sha256 of the screen (and its recent history) read just before the send; null when it could not be read. A screen that is the
   *  same afterwards is the only way, for a seat with no token, to say the text never arrived. Absent on a record saved before the
   *  field existed: read as null, the side that never claims "gone". */
  preScreen: string | null;
  /** The caller declares this program shows a paste on its screen. Without it an unchanged screen proves nothing (a program that
   *  renders nothing on a paste looks the same), so `gone` is not available. Absent on a record saved before the field: false. */
  pasteEchoes: boolean;
  /** workspaces-xquh: the id of the core connection THIS daemon held open for the send after its caller's timeout (adapters/hc-held-sends.ts).
   *  herdr-core 0.1.22 drops a waiting send when its client disconnects, so "the core still holds it" is true only while that hold is open.
   *  Absent on a record saved before the field existed or by a daemon that did not hold. */
  heldId?: string;
  /** The send was NOT held, and why (the concurrent bound of holds was reached): the core drops it with its client. */
  heldLost?: string;
}

export type HcNotDelivered =
  | "not_found" | "finished" | "blocked" | "status_mismatch" | "core_unreachable" | "refused" | "guard_refused" | "core_restarted_send_gone";

/** Why a send is `waiting`, for whoever reads it: the core holds the text and this daemon holds the connection (`held_by_core`, provisional);
 *  the core may still hold it (`queued_in_core`, only for a record that says nothing about a hold); a hold ended without the core's answer, or
 *  was never made, so on herdr-core 0.1.22 the core dropped the send (`held_send_lost`); the core restarted and the text was either delivered
 *  first or lost; or the text is on the screen and nothing started (typed but not submitted, or taken by a command: not told apart); or the
 *  screen could not be read, so whether the text is on it is not known. */
export type HcWaitingCause = "held_by_core" | "held_send_lost" | "queued_in_core" | "restart_unsettled" | "text_present_no_turn" | "screen_unreadable" | "turn_without_token";

export type HcDeliveryOutcome =
  | { state: "delivered"; evidence: "reply" | "turn_with_token"; verified: boolean; started: boolean | null; status: string | null; turn: number | null }
  /** Nothing was typed, or the send is proved gone. The only state a blind retry is allowed to follow. */
  | { state: "not_delivered"; reason: HcNotDelivered; message: string; code: string }
  /** The core still holds the send and nothing says it was delivered: a person is typing, or the program is slow. Not a failure. */
  | { state: "waiting"; reason: "waiting_on_person"; cause: HcWaitingCause; pending: HcPendingSend; message: string }
  /** The evidence cannot settle it and the core no longer holds it, or cannot be asked. Never resend; the seat or an operator decides. */
  | { state: "unknown"; reason: "seat_ended" | "terminal_replaced" | "core_unreachable"; pending: HcPendingSend; message: string };

/** The only outcome after which sending the same text again cannot double it. */
export function isBlindRetrySafe(outcome: HcDeliveryOutcome): boolean {
  return outcome.state === "not_delivered";
}

/** The text begins like a slash command (after any leading blanks). Deliberately only that: the one class this module has
 *  measured as taken with no turn; a `!` shell escape or other prefix is not claimed (unverified, and the sweep still never
 *  resends). */
export function startsLikeCommand(text: string): boolean {
  return /^\s*\//.test(text);
}
