import type { HealthDetectorObservation, HealthObservationSource, HealthSourceCoverage } from "./health/health-detectors.js";
import type { NodeInventoryEntry } from "./node-inventory-types.js";
import { conversationSizeHealth } from "./seat-conversation-size.js";

type Seat = Pick<NodeInventoryEntry, "logicalId" | "rigName" | "conversationSize">;

export class SeatConversationHealthSource implements HealthObservationSource {
  private readonly inventory: () => readonly Seat[];
  private readonly threshold: () => number;
  private readonly clock: () => Date;
  readonly name = "seat-conversation-size";
  constructor(inventory: () => readonly Seat[], threshold: () => number, clock: () => Date = () => new Date()) {
    this.inventory = inventory;
    this.threshold = threshold;
    this.clock = clock;
  }
  read(): readonly HealthDetectorObservation[] { return []; }
  coverage(): readonly HealthSourceCoverage[] {
    const threshold = this.threshold();
    const entries = this.inventory().map(seat => {
      const size = conversationSizeHealth(seat.conversationSize ?? { state: "unknown", reason: "not measured" }, threshold);
      return size.state === "unknown" ? `${seat.logicalId}@${seat.rigName}: unknown (${size.reason})` : `${seat.logicalId}@${seat.rigName}: ${size.bytes} bytes${"large" in size && size.large ? " (large)" : ""}`;
    });
    return entries.length ? [{ source: this.name, evaluatedAt: this.clock().toISOString(), status: "notice", partial: false, reason: `Conversation size: ${entries.join("; ")}` }] : [];
  }
}
