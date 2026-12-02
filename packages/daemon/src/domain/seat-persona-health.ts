import type { HealthDetectorObservation, HealthObservationSource, HealthSourceCoverage } from "./health/health-detectors.js";
import type { NodeInventoryEntry } from "./types.js";

export type PersonaHealthSeat = Pick<NodeInventoryEntry, "logicalId" | "rigName" | "personaRelease">;

/** Read-only notice: do not infer a healthy persona from missing launch evidence. */
export class SeatPersonaHealthSource implements HealthObservationSource {
  readonly name = "seat-persona-release";
  constructor(private readonly inventory: () => readonly PersonaHealthSeat[], private readonly clock: () => Date = () => new Date()) {}
  read(): readonly HealthDetectorObservation[] { return []; }
  coverage(): readonly HealthSourceCoverage[] {
    const seats = this.inventory();
    const drifted = seats.filter(seat => seat.personaRelease?.state === "drifted").map(seat => `${seat.logicalId}@${seat.rigName}`);
    const unknown = seats.flatMap(seat => seat.personaRelease?.state === "unknown" ? [`${seat.logicalId}@${seat.rigName} (${seat.personaRelease.reason})`] : []);
    const reason = [drifted.length ? `Persona bytes differ for ${drifted.join(", ")}; inspect and consider rig seat handover <seat> --source rebuild` : "",
      unknown.length ? `Persona release is unknown for ${unknown.join(", ")}` : ""].filter(Boolean).join(". ");
    return reason ? [{ source: this.name, evaluatedAt: this.clock().toISOString(), status: "notice", partial: false, reason }] : [];
  }
}
