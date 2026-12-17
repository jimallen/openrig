import { PendingRenewalSweep, type PendingRenewalPorts, type PendingRenewalStore, type RenewalObservation, type PendingRenewal } from "../domain/seat-pending-renewal.js";
import { systemClock } from "./system-clock.js";

/** A daemon-owned timer. An unbound executor does nothing, rather than inventing a handover path. */
export class PendingRenewalRunner {
  private readonly store: PendingRenewalStore;
  private readonly observe: (row: PendingRenewal) => Promise<RenewalObservation | null>;
  private timer: ReturnType<typeof setInterval> | null = null;
  private sweep: PendingRenewalSweep | null = null;
  constructor(store: PendingRenewalStore, observe: (row: PendingRenewal) => Promise<RenewalObservation | null>) {
    this.store = store;
    this.observe = observe;
  }

  servesStore(store: PendingRenewalStore): boolean { return this.store === store; }

  bind(ports: Pick<PendingRenewalPorts, "hold" | "handover">): void {
    this.sweep = new PendingRenewalSweep({
      pending: () => this.store.pending(), clock: systemClock, expireDue: (now) => { this.store.expireDue(now); }, observe: this.observe,
      hold: ports.hold, handover: ports.handover,
      claim: (id, now) => this.store.claim(id, now), defer: (id, detail) => { this.store.defer(id, detail); }, failPending: (id, detail) => { this.store.failPending(id, detail); },
      finish: (id, state, detail) => { this.store.finish(id, state, detail); },
    });
  }
  async tick(): Promise<void> { await this.sweep?.sweep(); }
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick().catch((error: unknown) => { console.warn("[pending-renewal]", error); }); }, 60_000);
    this.timer.unref();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }
}
