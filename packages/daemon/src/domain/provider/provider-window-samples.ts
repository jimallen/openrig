import { timeTextOf, type TimeText } from "../time-values.js";
import type { ProviderSignal } from "./provider-types.js";

interface ProviderWindowSample {
  seatSession: string;
  window: "five_hour" | "weekly";
  usedPercent: number | null;
  resetsAt: TimeText | null;
  asOf: string;
}

/** Map the read model's statusline signals to window-sample inputs. Only the two
 *  normalized subscription windows ride the series; rows without a seat identity
 *  or an asOf stamp are skipped (nothing is fabricated — the Option-A bar). */
export function providerWindowSamplesFromSignals(signals: ProviderSignal[]): ProviderWindowSample[] {
  const out: ProviderWindowSample[] = [];
  for (const sig of signals) {
    if (!sig.seatSession || !sig.asOf) continue;
    // SignalWindow admits provider-native strings; only the two normalized
    // windows ride the series (an explicit re-literal narrows the open union).
    const window = sig.window === "five_hour" ? "five_hour" : sig.window === "weekly" ? "weekly" : null;
    if (!window) continue;
    out.push({
      seatSession: sig.seatSession,
      window,
      usedPercent: typeof sig.usedPercent === "number" ? sig.usedPercent : null,
      resetsAt: sig.resetsAt === undefined ? null : timeTextOf(sig.resetsAt),
      asOf: sig.asOf,
    });
  }
  return out;
}
