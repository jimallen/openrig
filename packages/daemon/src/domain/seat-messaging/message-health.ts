import { UNBOUND_REMOTE_CLOSED_REASON } from "./far-seat.js";
import type { HealthDetectorObservation, HealthObservationSource, HealthSourceCoverage } from "../health/ports.js";
import { shellWord } from "../active-occupant.js";
import type { SeatMessages } from "./message-store.js";
import { LONG_INLINE_AFTER_MS } from "./long-message.js";
import { socketRefusalNote } from "./endpoint-lost.js";
import type { SeatMessagingPorts } from "./pump-ports.js";
import type { LogicalId } from "../logical-id.js";
import type { RigId } from "../rig-id.js";
import { instantOf } from "../time-values.js";

/** A message older than this and still open is stuck. Attempts go on regardless: this says so, it decides nothing. */
export const MESSAGE_STUCK_AFTER_MS: number = 15 * 60 * 1000;
const ENDED_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * `rig health`: what the pump has delivered, and what it has not. Coverage rows only, read-only (SELECT), like the other notice
 * sources. One row per stuck seat names its head message, because a seat is the unit the pump serves. A seat with no gate is named
 * as such, since the pump will not serve it.
 */
export class SeatMessagingHealthSource implements HealthObservationSource {
  private readonly store: SeatMessages;
  private readonly ports: SeatMessagingPorts;
  private readonly clock: () => Date;
  /** The rig id and logical id of a seat's session, for the restart command a stuck hold names; null or absent when they are not known. */
  private readonly seatRef: (seat: string) => { rigId: RigId; logicalId: LogicalId } | null;
  readonly name = "seat-messaging";
  constructor(
    store: SeatMessages,
    ports: SeatMessagingPorts,
    clock: () => Date = () => new Date(),
    seatRef: (seat: string) => { rigId: RigId; logicalId: LogicalId } | null = () => null,
  ) {
    this.store = store;
    this.ports = ports;
    this.clock = clock;
    this.seatRef = seatRef;
  }

  read(): readonly HealthDetectorObservation[] { return []; }

  coverage(): readonly HealthSourceCoverage[] {
    const now = this.clock();
    const nowInstant = instantOf(now);
    const notice = (reason: string): HealthSourceCoverage => ({ source: this.name, evaluatedAt: nowInstant, status: "notice", partial: false, reason });
    const rows: HealthSourceCoverage[] = [];
    const since = instantOf(new Date(now.getTime() - ENDED_WINDOW_MS));
    const ended = this.store.endedSince(since);
    if (ended.received > 0 || ended.returned > 0) {
      rows.push(notice(`${String(ended.received)} message(s) received and ${String(ended.returned)} returned to their senders as undeliverable, in the last 24 h.`));
    }
    const unboundReturned = this.store.unboundRemoteClosedSince(since);
    if (unboundReturned > 0) rows.push(notice(`${String(unboundReturned)} legacy remote message(s) closed in the last 24 h. ${UNBOUND_REMOTE_CLOSED_REASON}`));
    const unreturned = this.store.unreturnedSince(since);
    const first = unreturned[0];
    if (first !== undefined) {
      rows.push(notice(`${String(unreturned.length)} message(s) could not be delivered and have no sender to return them to, in the last 24 h (oldest ${first.id} to ${first.seat}: ${first.reason ?? "no reason recorded"}). Nobody else was told; each text stays on its outbox row.`));
    }
    for (const seat of this.store.openBySeat()) {
      const ageMs = now.getTime() - (seat.oldestAcceptedAt === null ? Number.NaN : Date.parse(seat.oldestAcceptedAt));
      const headAgeMs = now.getTime() - (seat.headAcceptedAt === null ? Number.NaN : Date.parse(seat.headAcceptedAt));
      const headAge = Number.isFinite(headAgeMs) ? `${String(Math.floor(headAgeMs / 60_000))} min` : "age unknown";
      if (seat.pauseReason === "target_ambiguous") {
        rows.push(notice(`${String(seat.open)} message(s) to ${seat.seat} wait: the name answers more than one live seat (head ${seat.headId}). They wait until one remains.`));
        continue;
      }
      // Compatibility can affect any open row, not just the head whose pause is described below.
      if (seat.farUnboundCount > 0) {
        const detail = seat.farBindingMode === "far_unbound" && seat.pauseReason === "far_unbound"
          ? "the receiver now supports binding, so the head is held rather than rebound"
          : "compatibility delivery continues without remote node verification";
        rows.push(notice(`${String(seat.farUnboundCount)} message(s) to ${seat.seat} are far_unbound; ${detail}.`));
      }
      // A draft is named at once: a person is the only one who can clear it, and they may not know a message waits behind it.
      if (seat.pauseReason === "draft") {
        rows.push(notice(`${String(seat.open)} message(s) to ${seat.seat} wait behind a draft in its composer (head ${seat.headId}). The draft is never touched; they go the moment it is sent or cleared.`));
        continue;
      }
      // So is a dialog: an agent waiting for an answer takes nothing until a person gives one.
      if (seat.pauseReason === "blocked") {
        rows.push(notice(`${String(seat.open)} message(s) to ${seat.seat} wait: it is waiting on a dialog (head ${seat.headId}). Nothing is typed into a dialog; they go when it is answered.`));
        continue;
      }
      // So is a picker or anything else with no composer: it is the same wait as a dialog, and it has no status to say so.
      if (seat.pauseReason === "screen_unreadable") {
        rows.push(notice(`${String(seat.open)} message(s) to ${seat.seat} wait: its screen shows no composer, such as a picker (head ${seat.headId}). Nothing is typed there; they go when it is closed.`));
        continue;
      }
      // So is a message nothing can carry yet: it holds its lane, so the rest of that lane waits behind it.
      if (seat.pauseReason === "long_no_socket") {
        const socket = socketRefusalNote(seat.lastRefusal);
        rows.push(notice(`${String(seat.open)} message(s) to ${seat.seat} wait: the head (${seat.headId}) is too long to paste and the seat has no working socket${socket}. It goes by socket if one comes back, else in parts pasted whole after ${String(LONG_INLINE_AFTER_MS / 60_000)} min; its lane waits behind it.`));
        continue;
      }
      // A far seat that lost its gate: only that host can change it, and the row can be cancelled here by id.
      if (seat.pauseReason === "far_unbound" && seat.farBindingMode === "far_unbound") continue;
      if (seat.pauseReason === "far_unbound") {
        rows.push(notice(`${String(seat.open)} message(s) to ${seat.seat} have no captured remote node (head ${seat.headId}). They cannot be safely rebound; cancel the row by id or inspect whether it was already received.`));
        continue;
      }
      if (seat.pauseReason === "far_not_gated") {
        rows.push(notice(`${String(seat.open)} message(s) to ${seat.seat} wait: that seat has no gate on its host now (head ${seat.headId}). They are tried again every so often, and can be cancelled by id.`));
        continue;
      }
      if (seat.pauseReason === "seat_stopped") {
        rows.push(notice(`${String(seat.open)} message(s) to ${seat.seat} wait: its terminal is not running (head ${seat.headId}). They go when the seat is back, or return to their senders if it is archived.`));
        continue;
      }
      // So is a seat with no agent: nothing restarts it from here, so "keeps trying" alone would hide that a person or a restore must act.
      if (seat.pauseReason === "agent_absent") {
        rows.push(notice(`${String(seat.open)} message(s) to ${seat.seat} wait: its agent is not running in its terminal (head ${seat.headId}). Nothing is typed there; they go when the agent is back, or return to their senders if the seat is archived.`));
        continue;
      }
      // The seat's runner has the head message and shows it when its turn's tool calls end: nothing is sent again meanwhile (OF-214).
      if (seat.pauseReason === "runner_held" && ageMs > MESSAGE_STUCK_AFTER_MS) {
        const ref = this.seatRef(seat.seat);
        rows.push(notice(`${String(seat.open)} message(s) to ${seat.seat} wait: its runner holds the head (${seat.headId}, ${headAge}) and shows it when the running turn's tool calls end. It is not sent again; the rest wait behind it. It stays held until Pi's current turn ends. If that turn has ended or the seat looks idle, the hold is stuck. Restart the seat's runner on its own conversation, which settles the message against the session file (run these, in order):\n  rig seat stop ${shellWord(seat.seat)} --reason "<why>"\n  rig launch ${ref ? `${shellWord(ref.rigId)} ${shellWord(ref.logicalId)}` : "<rig id> <logical id>"}\nOr end the message, which is then not delivered (run this):\n  rig seat cancel-message ${shellWord(seat.seat)} ${shellWord(seat.headId)} --reason "<why>"`));
        continue;
      }
      // The seat's native queue already holds the head message waiting for its current turn to end (workspaces-e3915).
      if (seat.pauseReason === "native_queued" && ageMs > MESSAGE_STUCK_AFTER_MS) {
        rows.push(notice(`${String(seat.open)} message(s) to ${seat.seat} wait: head (${seat.headId}, ${headAge}) is paused as native_queued (held in the seat's native queue behind an open turn). Routine messages wait behind it until the current turn ends; use rig send --urgent (or --steer on rig queue create|handoff|handoff-and-complete) to interrupt, or end it with:\n  rig seat cancel-message ${shellWord(seat.seat)} ${shellWord(seat.headId)} --reason "<why>"`));
        continue;
      }
      if (!(ageMs > MESSAGE_STUCK_AFTER_MS)) continue;
      const age = `${String(seat.open)} message(s) to ${seat.seat} not received (head ${seat.headId}, ${headAge}`;
      if (!this.ports.gateFor(seat.seat)) { rows.push(notice(`${age}): the seat declares no gate, so the pump does not serve it.`)); continue; }
      const why = seat.pauseReason ? `, paused: ${seat.pauseReason}` : seat.lastRefusal ? `, last refused: ${seat.lastRefusal}` : "";
      rows.push(notice(`${age}, ${String(seat.attempts)} attempt(s)${why}). The pump keeps trying.`));
    }
    return rows;
  }
}
