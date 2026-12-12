import { nativeMarker } from "../claude-native-inbox.js";
import { OutboxHandlerError } from "../outbox-handler.js";
import type { MessagePump } from "./message-pump.js";
import type { MessageAcceptInput, MessageOutcome, SeatMessages, RetiringOccupantHandOver } from "./message-store.js";
import { messageId, type MessageId } from "./ports.js";
import type { SeatMessagingPorts } from "./pump-ports.js";
import { TargetNodeAdmissionError, type TargetNode } from "./target-node.js";
import type { Supersession } from "./supersession.js";
import { instantOf, storedInstantOf, type Instant } from "../time-values.js";

export type HandOffResult =
  /** `supersession`: what its replace key superseded; absent when it carried none (workspaces-eb1z.1). */
  | { readonly kind: "accepted"; readonly id: string; readonly supersession?: Supersession }
  | { readonly kind: "conflict" }
  | { readonly kind: "ambiguous"; readonly reason: string }
  /** The id ended earlier: `received` true when it arrived. A repeat changes nothing. */
  | { readonly kind: "ended"; readonly received: boolean; readonly unverifiable?: true };

/**
 * One driver per row. For a seat the pump serves, SessionTransport never writes a message: it commits the row here and answers. Reached
 * through the host adapter, as the delivery guard is, so no SessionTransport a caller builds can miss it. Absent: the pump is off.
 *
 * This is all a consumer needs of the pump (S4): `takes` picks the branch, because an ungated seat keeps its old path until S5.
 */
export interface MessageHandOff {
  takes(seat: string): boolean;
  targetAtAdmission(seat: string): TargetNode;
  accept(input: MessageAcceptInput & { freezeBody?: boolean | undefined }, target?: TargetNode): HandOffResult;
  /** Rows a drain claimed: they become the pump's, so the drain's send stops here and its final write finds nothing to move. Several rows are one
   *  wake group, and go out as one text. */
  adoptClaimed(ids: readonly string[], options?: { deferPump?: boolean }): void;
  /** Waits up to `waitMs`. `open` is not a failure: the pump goes on until someone calls `cancel`. */
  awaitReceived(id: MessageId, waitMs: number): Promise<MessageOutcome>;
  /** Ends a row nobody should still deliver, with no notice. False when it was not open. */
  cancel(id: MessageId, reason: string, actor?: string | null): boolean;
  /** A pass of this seat now, in the caller's context, so a caller waiting under a lifecycle lease has its own retries made under that lease. */
  drive(seat: string): void;
  /** What a paste of this message put in the composer, given the text it was accepted with: the text and its marker, whatever its length (decision
   *  35: startup text never goes as a note). Null when no paste went: nothing was attempted, or it went by socket. */
  stagedPaste(id: MessageId, text: string): string | null;
  /** Lane 2 waits on this seat until the returned function is called, for a sequence of lower-lane messages that each wait for the last, so
   *  nothing lands between two of them. Call it in a `finally`. It lives and dies with this process: a daemon that died mid-sequence is not
   *  still running it, and a hold on disk would wedge the seat's queue for good. */
  holdContentLane(seat: string): () => void;
  /** workspaces-o9o.7: a fresh launch stopped `seat`'s occupant. What it took from `sinceIso` on, and what was attempted on it and is still open,
   *  goes to the fresh occupant (MessageStore.handOverFromRetiringOccupant). A seat the pump does not serve has nothing here to carry it: its
   *  messages delivered since are named in `notHandedOver`, never dropped in silence. Call it once the old session is gone. */
  handOverFromRetiringOccupant(seat: string, sinceIso: string, retiringTag: string): RetiringOccupantHandOver & { readonly notHandedOver: readonly MessageId[] };
  /** workspaces-ulss: how many messages a hand-over from `sinceIso` would carry (or, for a seat the pump does not serve, name), with nothing
   *  changed: what a launch that did not reach that far back tells the operator it left. */
  countHandOverSince(seat: string, sinceIso: string): number;
}

export class PumpHandOff implements MessageHandOff {
  private readonly store: SeatMessages;
  private readonly pump: MessagePump;
  private readonly ports: SeatMessagingPorts;
  constructor(store: SeatMessages, pump: MessagePump, ports: SeatMessagingPorts) {
    this.store = store;
    this.pump = pump;
    this.ports = ports;
  }

  targetAtAdmission(seat: string): TargetNode { return this.pump.targetAtAdmission(seat); }

  takes(seat: string): boolean {
    let target: TargetNode;
    try { target = this.targetAtAdmission(seat); }
    catch (error) { if (error instanceof TargetNodeAdmissionError) return true; throw error; }
    return this.ports.gateFor(seat, target) !== null && this.ports.hopFor(seat, target) !== null;
  }

  private handoverTarget(seat: string): TargetNode | null {
    try {
      const target = this.targetAtAdmission(seat);
      return this.ports.gateFor(seat, target) !== null && this.ports.hopFor(seat, target) !== null ? target : null;
    } catch (error) {
      if (error instanceof TargetNodeAdmissionError) return null;
      throw error;
    }
  }

  accept(input: MessageAcceptInput & { freezeBody?: boolean }, target?: TargetNode): HandOffResult {
    try {
      const accepted = this.pump.accept(input, target);
      return { kind: "accepted", id: accepted.id, ...(accepted.supersession ? { supersession: accepted.supersession } : {}) };
    } catch (error) {
      if (error instanceof TargetNodeAdmissionError) return { kind: "ambiguous", reason: error.message };
      if (!(error instanceof OutboxHandlerError)) throw error;
      if (error.code === "delivery_identity_conflict") return { kind: "conflict" };
      if (error.code === "delivery_already_attempted") {
        const outcome = this.store.outcomeOf(input.id);
        return { kind: "ended", received: outcome === "received", ...(outcome === "unverifiable" ? { unverifiable: true as const } : {}) };
      }
      throw error;
    }
  }

  adoptClaimed(ids: readonly string[], options?: { deferPump?: boolean }): void {
    this.store.adoptClaimed(ids.map(messageId));
    const seat = ids[0] === undefined ? null : this.store.seatOf(messageId(ids[0]));
    if (seat !== null && !options?.deferPump) void this.pump.ask(seat);
  }

  awaitReceived(id: MessageId, waitMs: number): Promise<MessageOutcome> {
    return this.pump.awaitReceived(id, waitMs);
  }

  cancel(id: MessageId, reason: string, actor: string | null = null): boolean {
    return this.pump.cancel(id, reason, actor);
  }

  drive(seat: string): void {
    void this.pump.ask(seat);
  }

  stagedPaste(id: MessageId, text: string): string | null {
    const nonce = this.store.nonceOf(id);
    if (nonce === null || this.store.lastSocketWriteMs(id) !== null) return null;
    return `${text}\n${nativeMarker(id, nonce)}`;
  }

  holdContentLane(seat: string): () => void {
    return this.pump.holdContentLane(seat);
  }

  private parseSince(sinceIso: string): Instant | null {
    const stored = storedInstantOf(sinceIso);
    if (stored !== null) return stored;
    const ms = Date.parse(sinceIso);
    return Number.isFinite(ms) ? instantOf(new Date(ms)) : null;
  }

  handOverFromRetiringOccupant(seat: string, sinceIso: string, retiringTag: string): RetiringOccupantHandOver & { readonly notHandedOver: readonly MessageId[] } {
    const since = this.parseSince(sinceIso);
    const target = this.handoverTarget(seat);
    if (!target) return { carried: [], reissued: [], notHandedOver: since === null ? [] : this.store.deliveredSinceUnpumped(seat, since) };
    if (since === null) throw new OutboxHandlerError("invalid_hand_over_since", `The hand-over time "${sinceIso}" is not a time.`);
    // No pass is asked for here: the caller holds the seat's lifecycle lease and the new occupant does not exist yet, so a pass now would judge the
    // rows against the occupant that just ended. They are due at once, and go on the first pass after the launch.
    return { ...this.store.handOverFromRetiringOccupant(seat, since, retiringTag, target), notHandedOver: [] };
  }

  countHandOverSince(seat: string, sinceIso: string): number {
    const since = this.parseSince(sinceIso);
    if (!this.handoverTarget(seat)) return since === null ? 0 : this.store.deliveredSinceUnpumped(seat, since).length;
    if (since === null) throw new OutboxHandlerError("invalid_hand_over_since", `The hand-over time "${sinceIso}" is not a time.`);
    return this.store.countTakenSince(seat, since);
  }
}
