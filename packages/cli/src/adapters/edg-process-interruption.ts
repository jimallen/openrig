import { constants } from "node:os";
import type { RunInterruption } from "@openrig/daemon/edg";

/** Ctrl-C, a plain kill, and the terminal going away. */
const INTERRUPT_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
type InterruptSignal = (typeof INTERRUPT_SIGNALS)[number];

/** The exit code a shell gives a command that `signal` ended: 128 plus its number; null for a name this host does not know. */
export function exitCodeOfSignal(signal: string): number | null {
  const known = INTERRUPT_SIGNALS.find((s) => s === signal);
  return known === undefined ? null : 128 + constants.signals[known];
}

/**
 * The run's interruption, from the signals sent to this process (workspaces-wp0fx). A graph step has its own process group, so a signal to
 * this process or its group never reaches it: whoever runs a step registers here to stop it. The first signal counts; later ones change
 * nothing, because one Ctrl-C can arrive twice (from the terminal and from a wrapper that forwards it) and must not cut the step's grace.
 */
export class EdgProcessInterruption implements RunInterruption {
  private signal: InterruptSignal | null = null;
  private readonly listeners: Set<(signal: string) => void> = new Set();

  interruptedBy(): string | null { return this.signal; }

  /** Calls `listener` once with the signal, at once when it has already come. Returns the way to stop listening. */
  onInterrupt(listener: (signal: string) => void): () => void {
    if (this.signal !== null) { listener(this.signal); return () => undefined; }
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Takes the signals over from their default (end this process at once) while `work` runs. */
  async during<T>(work: () => Promise<T>): Promise<T> {
    const receive = (signal: NodeJS.Signals): void => {
      const known = INTERRUPT_SIGNALS.find((s) => s === signal);
      if (this.signal !== null || known === undefined) return;
      this.signal = known;
      for (const listener of [...this.listeners]) listener(known);
      this.listeners.clear();
    };
    for (const signal of INTERRUPT_SIGNALS) process.on(signal, receive);
    try { return await work(); } finally { for (const signal of INTERRUPT_SIGNALS) process.off(signal, receive); }
  }
}
