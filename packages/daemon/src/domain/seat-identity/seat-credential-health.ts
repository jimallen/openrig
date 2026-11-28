import type { HealthDetectorObservation, HealthObservationSource, HealthSourceCoverage } from "../health/health-detectors.js";

export class SeatCredentialHealthSource implements HealthObservationSource {
  readonly name = "seat-credential-readiness";
  constructor(private readonly missing: () => readonly string[], private readonly clock: () => Date = () => new Date()) {}
  read(): readonly HealthDetectorObservation[] { return []; }
  coverage(): readonly HealthSourceCoverage[] {
    void this.missing;
    void this.clock;
    return [];
  }
}
