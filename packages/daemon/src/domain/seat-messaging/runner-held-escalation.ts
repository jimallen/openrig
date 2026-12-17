import type { LogicalId } from "../logical-id.js";
import type { RigChiefOfStaff } from "../rig-chief-of-staff.js";
import type { RigId } from "../rig-id.js";
import type { Clock } from "../time-values.js";
import { MESSAGE_STUCK_AFTER_MS } from "./message-health.js";
import type { SeatMessages } from "./message-store.js";

/**
 * workspaces-1ozn, in the seat messaging context: when a Pi/OMP runner holds incoming messages behind a hung
 * tool call (`pauseReason === "runner_held"`) past a bound, OpenRig proactively escalates to that rig's Chief of
 * Staff through the existing daemon queue notice path (`daemon@kernel`), naming the seat, the hold age, and all
 * held message IDs.
 *
 * Invariants owned here:
 * - Delivery NEVER bypasses `runner_held`, and no held message is ever dropped or reordered (OF-214 + FIFO invariant 5).
 * - Under `firstBoundMs` (default 15 min = `MESSAGE_STUCK_AFTER_MS`), zero escalations are sent.
 * - At or past `firstBoundMs`, one stage-1 escalation is sent for that `(headId, destination)`.
 * - Only if the same held head keeps growing to or past `secondBoundMs` (default 60 min) is one stage-2
 *   re-notification sent; no further escalations are sent for the same head (and deterministic qitem ids keep
 *   this invariant across daemon restarts).
 * - If the held seat IS the rig Chief of Staff (or the rig has no Chief of Staff), escalate to the local human
 *   inbox fallback instead of sending a notice into the held seat's own queue.
 */
export const RUNNER_HELD_FIRST_ESCALATION_MS: typeof MESSAGE_STUCK_AFTER_MS = MESSAGE_STUCK_AFTER_MS;
export const RUNNER_HELD_SECOND_ESCALATION_MS: number = 60 * 60 * 1000;

export type RunnerHeldEscalationStage = 1 | 2;

export interface RunnerHeldEscalationNote {
  readonly seat: string;
  readonly destination: string;
  readonly toHuman: boolean;
  readonly rigId: RigId | null;
  readonly logicalId: LogicalId | null;
  readonly headId: string;
  readonly heldMessageIds: readonly string[];
  readonly heldCount: number;
  readonly ageMs: number;
  readonly ageMinutes: number;
  readonly since: string;
  readonly stage: RunnerHeldEscalationStage;
  readonly secondBoundMinutes: number;
}

/** Outbound port: carries a runner_held escalation to the rig Chief of Staff (or human fallback). */
export interface RunnerHeldEscalationTeller {
  tell(note: RunnerHeldEscalationNote): Promise<void>;
}

export interface RunnerHeldEscalationsDeps {
  readonly store: Pick<SeatMessages, "openBySeat" | "openMessageIds">;
  readonly teller: RunnerHeldEscalationTeller;
  /** Resolves a seat's canonical session name to its live rig id and logical id; null when unknown. */
  readonly seatRef: (seat: string) => { readonly rigId: RigId; readonly logicalId: LogicalId } | null;
  /** Resolves a rig's Chief of Staff via the Rig topology port (`rigChiefOfStaff`). */
  readonly chiefOfStaff: (rigId: RigId) => RigChiefOfStaff;
  /** Local human inbox fallback when a rig has no CoS or the held seat IS the CoS. */
  readonly human: string;
  /** First escalation bound in ms (default: 15 min = `RUNNER_HELD_FIRST_ESCALATION_MS`). */
  readonly firstBoundMs?: number;
  /** Second re-notification bound in ms (default: 60 min = `RUNNER_HELD_SECOND_ESCALATION_MS`). */
  readonly secondBoundMs?: number;
  readonly clock: Clock;
  readonly log?: (line: string) => void;
}

export class RunnerHeldEscalations {
  private readonly deps: RunnerHeldEscalationsDeps;
  /** Highest escalation stage (1 or 2) already sent by this process per `(headId, destination)` while `headId` stays open. */
  private escalatedStage: Map<string, RunnerHeldEscalationStage> = new Map();

  constructor(deps: RunnerHeldEscalationsDeps) {
    this.deps = deps;
  }

  /** One pass over every seat with open messages. Never throws: failed deliveries retry on the next pass. */
  async pass(): Promise<void> {
    const { store, teller, seatRef, chiefOfStaff, human } = this.deps;
    const now = Date.parse(this.deps.clock.now());
    const firstBound = this.deps.firstBoundMs ?? RUNNER_HELD_FIRST_ESCALATION_MS;
    const secondBound = Math.max(firstBound + 1, this.deps.secondBoundMs ?? RUNNER_HELD_SECOND_ESCALATION_MS);
    const secondBoundMinutes = Math.round(secondBound / 60_000);
    const openHeads: Set<string> = new Set();

    try {
      for (const seat of store.openBySeat()) {
        openHeads.add(seat.headId);
        if (seat.pauseReason !== "runner_held") continue;

        const oldestMs = seat.oldestAcceptedAt === null ? Number.NaN : Date.parse(seat.oldestAcceptedAt);
        const headMs = seat.headAcceptedAt === null ? Number.NaN : Date.parse(seat.headAcceptedAt);
        const sinceMs = Number.isFinite(oldestMs) ? oldestMs : headMs;
        const ageMs = now - sinceMs;
        if (!(ageMs >= firstBound)) continue;

        const stage: RunnerHeldEscalationStage = ageMs >= secondBound ? 2 : 1;
        const ref = seatRef(seat.seat);
        let destination: string;
        let toHuman: boolean;
        if (ref !== null) {
          const cos = chiefOfStaff(ref.rigId);
          if (cos.ok && cos.session !== seat.seat) {
            destination = cos.session;
            toHuman = false;
          } else {
            destination = human;
            toHuman = true;
          }
        } else {
          destination = human;
          toHuman = true;
        }

        const key = `${seat.headId}\0${destination}`;
        const prevStage = this.escalatedStage.get(key) ?? 0;
        if (prevStage >= stage) continue;

        const heldIds = store.openMessageIds(seat.seat);
        const heldMessageIds: readonly string[] = heldIds.length > 0 ? heldIds : [seat.headId];
        const ageMinutes = Math.floor(ageMs / 60_000);
        const since = Number.isFinite(oldestMs) ? seat.oldestAcceptedAtText : seat.headAcceptedAtText;

        try {
          await teller.tell({
            seat: seat.seat,
            destination,
            toHuman,
            rigId: ref?.rigId ?? null,
            logicalId: ref?.logicalId ?? null,
            headId: seat.headId,
            heldMessageIds,
            heldCount: Math.max(seat.open, heldMessageIds.length),
            ageMs,
            ageMinutes,
            since,
            stage,
            secondBoundMinutes,
          });
          this.escalatedStage.set(key, stage);
        } catch (error) {
          this.deps.log?.(`seat ${seat.seat}: escalating runner_held (stage ${String(stage)}) to ${destination} failed: ${(error as Error).message}`);
        }
      }
    } catch (error) {
      this.deps.log?.(`runner-held escalations: the pass failed: ${(error as Error).message}`);
      return;
    }

    for (const key of this.escalatedStage.keys()) {
      const headId = key.slice(0, key.indexOf("\0"));
      if (!openHeads.has(headId)) this.escalatedStage.delete(key);
    }
  }
}
