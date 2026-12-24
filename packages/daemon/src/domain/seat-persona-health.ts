import type { Clock } from "./time-values.js";
import type { HealthDetectorObservation, HealthObservationSource, HealthSourceCoverage } from "./health/ports.js";
import type { NodeInventoryEntry } from "./node-inventory-types.js";

export type PersonaHealthSeat = Pick<NodeInventoryEntry, "logicalId" | "rigName"> & Required<Pick<NodeInventoryEntry, "personaRelease">>;

/** Read-only notice: do not infer a healthy persona from missing launch evidence. */
export class SeatPersonaHealthSource implements HealthObservationSource {
  private readonly inventory: () => readonly PersonaHealthSeat[];
  private readonly clock: Clock;
  readonly name = "seat-persona-release";
  constructor(inventory: () => readonly PersonaHealthSeat[], clock: Clock) {
    this.inventory = inventory;
    this.clock = clock;
  }
  read(): readonly HealthDetectorObservation[] { return []; }
  coverage(): readonly HealthSourceCoverage[] {
    const seats = this.inventory();
    const drifted = seats.filter(seat => seat.personaRelease.state === "drifted").map(seat => `${seat.logicalId}@${seat.rigName}`);
    const unknown = seats.flatMap(seat => seat.personaRelease.state === "unknown" ? [`${seat.logicalId}@${seat.rigName} (${seat.personaRelease.reason})`] : []);
    const reason = [drifted.length ? `Persona bytes differ for ${drifted.join(", ")}; inspect and consider rig seat handover <seat> --source rebuild` : "",
      unknown.length ? `Persona release is unknown for ${unknown.join(", ")}` : ""].filter(Boolean).join(". ");
    return reason ? [{ source: this.name, evaluatedAt: this.clock.now(), status: "notice", partial: false, reason }] : [];
  }
}
