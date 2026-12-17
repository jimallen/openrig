// workspaces-xquh: the sends this daemon is HOLDING a core connection open for.
//
// MEASURED on herdr-core 0.1.22 (2026-11-23) and 0.1.23 (2026-12-12, private cores): a send that is WAITING in the core (a person's unfinished draft holds it, or the
// paste is in and the Enter is pending) is dropped when the client that made it disconnects. draft_wait = 0 and a person typing then stopping:
// a client that timed out at 1.5 s never saw the text arrive (50 s); a client that stayed connected 90 s saw it 3.0 s after the person stopped.
// Before this, the adapter assumed the opposite ("a queued send outlives the client", spike 1+2 on hc 0.1.15 and 0.1.18) and answered a caller's
// timeout with "queued in the core: it will arrive". On the measured versions that is true ONLY while a connection holds it.
//
// So when a caller's timeout elapses, HcClient does not close the connection: it keeps it open for a bounded time and reports how it ended
// here, and HcDelivery.verify reads that record. What this bridges is a caller's timeout WITHIN a live daemon. It is not durability: if the
// daemon stops, or the cap passes without an answer, the connection closes and the core drops the send; the record then says so and a person
// decides (never "will arrive", never a blind resend).
//
// RE-MEASURED on herdr-core 0.1.23 (2026-12-12, workspaces-pjlxm, private core started from the 0.1.23 binary at release-7 d91bcaf02): the
// premise and the hold, cap, concurrent-bound and dead-daemon rows of test/hc-held-sends.real.test.ts all hold unchanged.
//
// RE-MEASURE when herdr-core changes: HC_HELD_SEND_MEASURED_VERSIONS names the versions the assumption was measured on, and
// test/hc-held-sends.real.test.ts fails on any other installed version until the three measurements are repeated.
import { randomUUID } from "node:crypto";
import type { MonotonicClock } from "../domain/monotonic-clock.js";
import type { Clock } from "../domain/time-values.js";
import type { HcHeldEnd, HcHold } from "./hc-client.js";
import { nodeMonotonicClock } from "./node-monotonic-clock.js";
import { systemClock } from "./system-clock.js";
import { HC_HELD_SEND_CAP_MS } from "../transport-budget.js";
export { HC_HELD_SEND_CAP_MS } from "../transport-budget.js";

/** The herdr-core versions on which "a waiting send is dropped when its client disconnects" was measured. */
export const HC_HELD_SEND_MEASURED_VERSIONS: readonly string[] = ["0.1.22", "0.1.23"];

/** How many connections are held at once: a resource bound. A send that finds it reached is not held (it is dropped by the core when its caller
 *  gives up) and is recorded as such, immediately. */
export const HC_HELD_SENDS_MAX = 32;

/** How long the record of a finished hold is kept for a later verify. Longer than the unsettled sweep's reach after a hold ends (15 s cadence). */
const KEEP_ENDED_MS = 15 * 60_000;

export type HeldSendState =
  | { kind: "open"; sinceMs: number }
  | { kind: "ended"; end: HcHeldEnd; atMs: number }
  /** No record in this process: a hold made by a daemon that has since stopped (its connection died with it), or one that was never made. */
  | { kind: "unknown" };

type Entry = { phase: "armed" } | { phase: "open"; sinceMs: number } | { phase: "ended"; end: HcHeldEnd; atMs: number; endedAtMonoMs: number };

export class HeldSends {
  private readonly clock: Clock;
  private readonly monotonicClock: MonotonicClock;
  private readonly capMs: number;
  private readonly max: number;
  private readonly entries: Map<string, Entry> = new Map();

  constructor(
    clock: Clock,
    monotonicClock: MonotonicClock,
    capMs: number = HC_HELD_SEND_CAP_MS,
    max: number = HC_HELD_SENDS_MAX,
  ) {
    this.clock = clock;
    this.monotonicClock = monotonicClock;
    this.capMs = capMs;
    this.max = max;
  }

  /** A hold for one send, or null when the concurrent bound is reached. `onEnd` is told how the hold ended (the reply, an error, a closed
   *  connection, the cap), beside the record this keeps for verify. */
  begin(onEnd?: (end: HcHeldEnd) => void): { id: string; hold: HcHold } | null {
    this.prune();
    if (this.openCount() >= this.max) return null;
    const id = randomUUID();
    this.entries.set(id, { phase: "armed" });
    const hold: HcHold = {
      capMs: this.capMs,
      onHold: () => { this.entries.set(id, { phase: "open", sinceMs: Date.parse(this.clock.now()) }); },
      onEnd: (end) => { this.entries.set(id, { phase: "ended", end, atMs: Date.parse(this.clock.now()), endedAtMonoMs: this.monotonicClock.nowMs() }); onEnd?.(end); },
    };
    return { id, hold };
  }

  /** The call finished before its caller's timeout: it never held, so there is nothing to remember. */
  release(id: string): void {
    if (this.entries.get(id)?.phase === "armed") this.entries.delete(id);
  }

  state(id: string): HeldSendState {
    const entry = this.entries.get(id);
    if (!entry || entry.phase === "armed") return { kind: "unknown" };
    return entry.phase === "open" ? { kind: "open", sinceMs: entry.sinceMs } : { kind: "ended", end: entry.end, atMs: entry.atMs };
  }

  /** Connections held now (armed ones count: their call is in flight and may hold). */
  openCount(): number {
    let n = 0;
    for (const entry of this.entries.values()) if (entry.phase !== "ended") n += 1;
    return n;
  }

  private prune(): void {
    const cutoff = this.monotonicClock.nowMs() - KEEP_ENDED_MS;
    for (const [id, entry] of this.entries) if (entry.phase === "ended" && entry.endedAtMonoMs < cutoff) this.entries.delete(id);
  }
}

/** The daemon's one registry: several HcInput instances exist (the adapter, the terminal websocket) and a verify must see any hold. */
export const sharedHeldSends: HeldSends = new HeldSends(systemClock, nodeMonotonicClock);
