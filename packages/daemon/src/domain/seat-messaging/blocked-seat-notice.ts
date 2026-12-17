import type { Clock } from "../time-values.js";
import { MESSAGE_STUCK_AFTER_MS } from "./message-health.js";
import type { SeatMessages } from "./message-store.js";

/**
 * workspaces-7w59 (c), in the seat messaging context: a seat whose oldest message is held by a pause that ends only when someone acts is
 * pushed to the people it keeps waiting, not left for whoever next reads `rig health`. On stu one message held 21 behind it for 15 h, named
 * only on a pull-only health row. Each sender of a waiting message, and the local human inbox, is told once per head message.
 *
 * Invariant, owned here: one notice per (head message, destination). A head that moves on is a new head and may be told again; the same
 * head is never told twice, across passes here and, through the teller's id, across daemon restarts.
 */

/** Pauses that do not end by themselves: a person, a relaunch or a working socket must come first. `busy`, `guard_held` and a dialog end on
 *  their own (a dialog's own policy answers it), and a draft is a person at that screen. */
export const NOTICE_PAUSES: ReadonlySet<string> = new Set(["long_no_socket", "agent_absent", "seat_stopped", "screen_unreadable", "far_not_gated"]);

/** One notice: who is told, about which head. `toHuman` is the local human inbox. */
export interface BlockedSeatNote {
  readonly seat: string;
  readonly headId: string;
  readonly destination: string;
  readonly toHuman: boolean;
  readonly pauseReason: string;
  /** Why the socket refused the head, when the row says (`message_last_refusal`). */
  readonly socketRefusal: string | null;
  readonly open: number;
  /** When the head was accepted, as the row stores it. */
  readonly since: string;
}

/** Outbound port: carries a notice to its destination. Telling the same (head, destination) again must be the same notice. */
export interface BlockedSeatTeller {
  tell(note: BlockedSeatNote): Promise<void>;
}

export interface BlockedSeatNoticesDeps {
  readonly store: Pick<SeatMessages, "openBySeat" | "sendersWaiting">;
  readonly teller: BlockedSeatTeller;
  /** The local human inbox's address. */
  readonly human: string;
  /** How long the head has waited before anyone is told. Default: the age at which health calls a message stuck. */
  readonly afterMs?: number;
  readonly clock: Clock;
  readonly log?: (line: string) => void;
}

export class BlockedSeatNotices {
  private readonly deps: BlockedSeatNoticesDeps;
  /** (head, destination) pairs already carried by this process, for heads still open. The teller's id holds the invariant across restarts. */
  private told: Set<string> = new Set();
  constructor(deps: BlockedSeatNoticesDeps) {
    this.deps = deps;
  }

  /** One look at every seat with an open message. Never throws: a notice that could not be carried is tried again on the next pass. */
  async pass(): Promise<void> {
    const { store, teller, human } = this.deps;
    const now = Date.parse(this.deps.clock.now());
    const after = this.deps.afterMs ?? MESSAGE_STUCK_AFTER_MS;
    const heads: Set<string> = new Set();
    try {
      for (const seat of store.openBySeat()) {
        heads.add(seat.headId);
        const key = (destination: string) => `${seat.headId}\0${destination}`;
        if (seat.pauseReason === null || !NOTICE_PAUSES.has(seat.pauseReason)) continue;
        const acceptedMs = seat.oldestAcceptedAt === null ? Number.NaN : Date.parse(seat.oldestAcceptedAt);
        if (!(now - acceptedMs >= after)) continue;
        const senders = [...new Set(store.sendersWaiting(seat.seat))].filter((sender) => sender !== seat.seat && sender !== human);
        for (const destination of [...senders, human]) {
          if (this.told.has(key(destination))) continue;
          try {
            await teller.tell({
              seat: seat.seat, headId: seat.headId, destination, toHuman: destination === human, pauseReason: seat.pauseReason,
              socketRefusal: seat.lastRefusal, open: seat.open, since: seat.headAcceptedAtText,
            });
            this.told.add(key(destination));
          } catch (error) {
            this.deps.log?.(`seat ${seat.seat}: telling ${destination} it is blocked failed: ${(error as Error).message}`);
          }
        }
      }
    } catch (error) {
      this.deps.log?.(`blocked-seat notices: the pass failed: ${(error as Error).message}`);
      return;
    }
    this.told = new Set([...this.told].filter((key) => heads.has(key.slice(0, key.indexOf("\0")))));
  }
}
