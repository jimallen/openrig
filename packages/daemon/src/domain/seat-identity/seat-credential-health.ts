import type { HealthDetectorObservation, HealthObservationSource, HealthSourceCoverage } from "../health/health-detectors.js";

export class SeatCredentialHealthSource implements HealthObservationSource {
  readonly name = "seat-credential-readiness";
  constructor(private readonly missing: () => readonly string[], private readonly clock: () => Date = () => new Date()) {}
  read(): readonly HealthDetectorObservation[] { return []; }
  coverage(): readonly HealthSourceCoverage[] {
    const seats = this.missing();
    if (!seats.length) return [];
    return [{ source: this.name, evaluatedAt: this.clock().toISOString(), status: "notice", partial: false,
      reason: `Seat credential enforcement is on, but these running seats have no confirmed live credential: ${seats.join(", ")}. Their acting requests may be refused; inspect the launch and relaunch the affected seats.` }];
  }
}
