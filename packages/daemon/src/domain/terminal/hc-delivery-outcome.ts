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

/** The code a terminal operation carries when the hc core refused it (any refusal kind not named on its own), so nothing was typed.
 *  The terminal context owns this word: the adapter that talks to hc reports it, and refusal is decided on it, never on message text. */
export const HC_REFUSED_CODE = "hc_refused";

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

/**
 * workspaces-6oe5x (F518): authoritative unsettled-send evidence classification, restart margin, turn/at-rest
 * predicates, submit-refusal classification, and blocked-dialog policy (moved from adapters/hc-delivery.ts).
 */

/** Margin between send wall clock and core start time before a core is judged restarted after the send. */
export const CORE_RESTART_MARGIN_MS: number = 2_000;

/** What to do when the program says it is blocked on a dialog (OSC 7501 `blocked`). */
export type BlockedPolicy = "refuse" | "allow";

/** Minimal structural lease-origin port satisfied by SeatDeliveryGuard. */
export interface LeaseOriginReader {
  leaseOrigin(target: string): "automatic" | "human" | null;
}

/** Minimal structural terminal observation satisfied by adapter terminal DTOs. */
export interface HcTerminalObservation {
  readonly turn?: number | undefined;
  readonly status?: { readonly state: string } | null | undefined;
}

/** Statuses of a program at rest: not mid-turn, not on a dialog, not failed. */
const HC_AT_REST_STATUSES: ReadonlySet<string> = new Set(["idle", "done"]);

/** Everything verify reads about a send, as facts. */
export interface HcEvidence {
  /** The screen (with history) was read. */
  screenRead: boolean;
  /** This send's token is on it. False when there is no token, and when the screen was not read. */
  tokenOnScreen: boolean;
  /** The turn counter moved past the send's baseline, for a program that reports status and was not mid-turn at the send. */
  turnStarted: boolean;
  /** The core now answering started at least CORE_RESTART_MARGIN_MS after the send was issued. */
  restarted: boolean;
  /** Reports status, at rest before and now, same turn. */
  atRestNoTurn: boolean;
  /** The text began like a slash command. */
  commandLed: boolean;
  /** The screen is byte-identical to the one read before the send (false when either was not read). */
  screenUnchanged: boolean;
  /** The caller declared that this program shows a paste on its screen. */
  pasteEchoes: boolean;
  /** What this daemon knows of the core connection it held for the send (default `unrecorded`). */
  held?: "open" | "lost" | "unrecorded";
}

export type HcVerdict = { state: "delivered" } | { state: "gone" } | { state: "waiting"; cause: HcWaitingCause };

/** Pure 8-row exact-once unsettled-send verdict state machine. Anything not matched by delivered or gone waits. */
export function classifyEvidence(e: HcEvidence): HcVerdict {
  if (!e.screenRead) return { state: "waiting", cause: "screen_unreadable" };                                          // row 2
  if (e.turnStarted && e.tokenOnScreen) return { state: "delivered" };                                                 // row 3
  if (e.tokenOnScreen) return { state: "waiting", cause: "text_present_no_turn" };                                     // row 4
  if (e.turnStarted) return { state: "waiting", cause: "turn_without_token" };                                         // row 5
  if (e.restarted && e.atRestNoTurn && !e.commandLed && e.screenUnchanged && e.pasteEchoes) return { state: "gone" };  // row 6
  if (e.restarted) return { state: "waiting", cause: "restart_unsettled" };                                            // row 7
  if (e.held === "open") return { state: "waiting", cause: "held_by_core" };                                           // row 8a
  if (e.held === "lost") return { state: "waiting", cause: "held_send_lost" };                                         // row 8b
  return { state: "waiting", cause: "queued_in_core" };                                                                // row 8c
}

/** Whether the core answering now started at least CORE_RESTART_MARGIN_MS after the send began. */
export function coreRestartedAfterSend(sendStartedAtMs: number, coreStartedAtMs: number | null): boolean {
  return coreStartedAtMs !== null && coreStartedAtMs >= sendStartedAtMs + CORE_RESTART_MARGIN_MS;
}

/** The turn counter moved past the send's baseline, for a program that reports status and was not already mid-turn. */
export function turnAdvanced(pending: HcPendingSend, now: Pick<HcTerminalObservation, "turn">): boolean {
  return pending.preReported && pending.preStatus !== null && pending.preStatus !== "working" && (now.turn ?? 0) > pending.preTurn;
}

/** A program that reports status was at rest before the send, is at rest now, and its turn counter is unchanged. */
export function noTurnSince(pending: HcPendingSend, now: HcTerminalObservation): boolean {
  return pending.preStatus !== null && HC_AT_REST_STATUSES.has(pending.preStatus)
    && now.status != null && HC_AT_REST_STATUSES.has(now.status.state)
    && (now.turn ?? 0) === pending.preTurn;
}

/** The refusals after which nothing was typed, by the code HcInput gives them. Anything else is silence. */
export function definiteRefusal(code: string, message: string): HcDeliveryOutcome | null {
  const reason = ((): HcNotDelivered | null => {
    switch (code) {
      case "session_not_found": return "not_found";
      case "seat_blocked": return "blocked";
      case "status_mismatch": return "status_mismatch";
      case "transport_unavailable": return "core_unreachable";
      default: break;
    }
    if (code.startsWith("guard_") || code === "typing_guard_enabled") return "guard_refused";
    if (code === HC_REFUSED_CODE) return "refused";
    return null;
  })();
  return reason ? { state: "not_delivered", reason, message, code } : null;
}

/** Who is typing decides whether a blocked dialog may be answered: a person in the viewer may, an automatic send may not. */
export function defaultBlockedPolicy(guard: LeaseOriginReader | undefined, target: string): BlockedPolicy {
  try {
    return guard?.leaseOrigin(target) === "human" ? "allow" : "refuse";
  } catch {
    return "refuse";
  }
}
