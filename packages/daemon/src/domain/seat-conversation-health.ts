import type { Clock } from "./time-values.js";
import type { HealthDetectorObservation, HealthObservationSource, HealthSourceCoverage } from "./health/ports.js";
import type { NodeInventoryEntry } from "./node-inventory-types.js";
import { conversationSizeHealth } from "./seat-conversation-size.js";

type Seat = Pick<NodeInventoryEntry, "logicalId" | "rigName" | "conversationSize">;

export class SeatConversationHealthSource implements HealthObservationSource {
  private readonly inventory: () => readonly Seat[];
  private readonly threshold: () => number;
  private readonly clock: Clock;
  readonly name = "seat-conversation-size";
  constructor(inventory: () => readonly Seat[], threshold: () => number, clock: Clock) {
    this.inventory = inventory;
    this.threshold = threshold;
    this.clock = clock;
  }
  read(): readonly HealthDetectorObservation[] { return []; }
  coverage(): readonly HealthSourceCoverage[] {
    const threshold = this.threshold();
    const entries = this.inventory().map(seat => {
      const size = conversationSizeHealth(seat.conversationSize ?? { state: "unknown", reason: "not measured" }, threshold);
      return size.state === "unknown" ? `${seat.logicalId}@${seat.rigName}: unknown (${size.reason})` : `${seat.logicalId}@${seat.rigName}: ${String(size.bytes)} bytes${"large" in size && size.large ? " (large)" : ""}`;
    });
    return entries.length ? [{ source: this.name, evaluatedAt: this.clock.now(), status: "notice", partial: false, reason: `Conversation size: ${entries.join("; ")}` }] : [];
  }
}
