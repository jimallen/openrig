import type { HealthDetectorObservation, HealthObservationSource, HealthSourceCoverage } from "../health/ports.js";
import type { NodeInventoryEntry } from "../node-inventory-types.js";

type CredentialHealthSeat = Pick<NodeInventoryEntry, "nodeId" | "storedSessionStatus" | "canonicalSessionName" | "logicalId">;

export function missingSeatCredentials(enabled: boolean, inventory: () => readonly CredentialHealthSeat[], ready: (id: CredentialHealthSeat["nodeId"]) => boolean): string[] {
  if (!enabled) return [];
  return inventory().filter((entry) => {
    if (entry.storedSessionStatus !== "running") return false;
    try { return !ready(entry.nodeId); } catch { return true; }
  }).map((entry) => entry.canonicalSessionName ?? entry.logicalId);
}

export function failedSeatCredentialRevocations(inventory: readonly CredentialHealthSeat[], failed: readonly CredentialHealthSeat["nodeId"][]): string[] {
  const failures = new Set(failed);
  return inventory.filter((entry) => failures.has(entry.nodeId)).map((entry) => entry.canonicalSessionName ?? entry.logicalId);
}

export class SeatCredentialHealthSource implements HealthObservationSource {
  private readonly missing: () => readonly string[];
  private readonly clock: () => Date;
  private readonly failed: () => readonly string[];
  readonly name = "seat-credential-readiness";
  constructor(missing: () => readonly string[], clock: () => Date = () => new Date(), failed: () => readonly string[] = () => []) {
    this.missing = missing;
    this.clock = clock;
    this.failed = failed;
  }
  read(): readonly HealthDetectorObservation[] { return []; }
  coverage(): readonly HealthSourceCoverage[] {
    const seats = this.missing();
    const failures = this.failed();
    const rows: HealthSourceCoverage[] = [];
    if (seats.length) rows.push({ source: this.name, evaluatedAt: this.clock().toISOString(), status: "notice", partial: false,
      reason: `Seat credential enforcement is on, but these running seats have no confirmed live credential: ${seats.join(", ")}. Their acting requests may be refused; inspect the launch and relaunch the affected seats.` });
    if (failures.length) rows.push({ source: "seat-credential-revocation", evaluatedAt: this.clock().toISOString(), status: "notice", partial: false,
      reason: `Seat credential revocation could not be recorded for ${failures.join(", ")}; their respawns were refused. Inspect the credential store before retrying.` });
    return rows;
  }
}
