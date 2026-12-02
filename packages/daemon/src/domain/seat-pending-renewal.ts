// A seat's requested future handover. The durable claim is the at-most-once boundary: an interrupted claim is unknown, never retried.
import { judgeIdleSeat, type IdleSeatFacts } from "./idle-seat-alert.js";

export interface PendingRenewal {
  readonly id: string;
  readonly seat: string;
  readonly requestedAt: string;
  readonly expiresAt: string;
  readonly source: string;
  readonly reason: string;
  readonly requestedBy: string;
  readonly state: string;
}

export interface PendingRenewalStore {
  sharesConnectionWith(handle: unknown): boolean;
  create(row: PendingRenewal): void;
  list(seat?: string): PendingRenewal[];
  pending(): PendingRenewal[];
  cancel(id: string): boolean;
  claim(id: string, now: string): boolean;
  expireDue(now: string): void;
  defer(id: string, detail: string): void;
  failPending(id: string, detail: string): void;
  finish(id: string, state: "completed" | "failed", detail?: string | null): void;
}

/** Unsupported is distinct from a failed observation: only the former can use two consecutive confirmed idle sweeps. */
export type RenewalBackgroundEvidence = "observed" | "unsupported" | "failed";
export interface RenewalObservation {
  readonly facts: IdleSeatFacts;
  readonly backgroundEvidence: RenewalBackgroundEvidence;
}
export interface PendingRenewalPorts {
  pending(): readonly PendingRenewal[];
  now(): Date;
  expireDue(now: string): void;
  observe(row: PendingRenewal): Promise<RenewalObservation | null>;
  hold(row: PendingRenewal): Promise<string | null>;
  /** Compare-and-set pending to claimed, durably; cancellation competes with this operation. */
  claim(id: string, now: string): boolean;
  /** Existing handover, holding its lifecycle lease, invokes beforeCutover immediately before terminating the retiree. */
  handover(row: PendingRenewal, beforeCutover: () => Promise<boolean>): Promise<{ readonly ok: boolean; readonly deferred?: boolean; readonly message?: string }>;
  defer(id: string, detail: string): void;
  failPending(id: string, detail: string): void;
  finish(id: string, state: "completed" | "failed", detail?: string | null): void;
}

function confirmedIdle(observation: RenewalObservation | null): observation is RenewalObservation {
  return observation !== null && observation.facts.liveState === "idle" && observation.backgroundEvidence !== "failed" && judgeIdleSeat(observation.facts).kind === "alert";
}

export class PendingRenewalSweep {
  private readonly consecutiveIdle = new Set<string>();
  private running = false;
  constructor(private readonly ports: PendingRenewalPorts) {}

  async sweep(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      this.ports.expireDue(this.ports.now().toISOString());
      for (const row of this.ports.pending()) {
        const first = await this.ports.observe(row);
        if (!confirmedIdle(first)) { this.consecutiveIdle.delete(row.id); continue; }
        if (first.backgroundEvidence === "unsupported" && !this.consecutiveIdle.has(row.id)) { this.consecutiveIdle.add(row.id); continue; }
        let claimed = false;
        try {
          const result = await this.ports.handover(row, async () => {
            try {
              const inside = await this.ports.observe(row);
              if (!confirmedIdle(inside) || inside.backgroundEvidence !== first.backgroundEvidence) { this.consecutiveIdle.delete(row.id); return false; }
              const held = await this.ports.hold(row);
              if (held) { this.ports.defer(row.id, held); return false; }
              const checkedAt = this.ports.now().toISOString();
              this.ports.expireDue(checkedAt);
              claimed = this.ports.claim(row.id, checkedAt);
              if (claimed) this.consecutiveIdle.delete(row.id);
              return claimed;
            } catch (error) {
              this.consecutiveIdle.delete(row.id);
              this.ports.defer(row.id, `Final check unavailable: ${error instanceof Error ? error.message : String(error)}`);
              return false;
            }
          });
          if (claimed) this.ports.finish(row.id, result.ok ? "completed" : "failed", result.ok ? null : result.message ?? "Handover failed.");
          else if (!result.ok && result.message) {
            if (result.deferred) this.ports.defer(row.id, result.message);
            else this.ports.failPending(row.id, result.message);
          }
        } catch (error) {
          if (claimed) this.ports.finish(row.id, "failed", error instanceof Error ? error.message : String(error));
          else this.ports.failPending(row.id, error instanceof Error ? error.message : String(error));
        }
      }
    } finally { this.running = false; }
  }
}
