// The host wall clock behind the domain Clock port (workspaces-43k2.76 C0). The domain declares Clock (domain/time-values.ts) and never reads
// the clock itself; the composition root passes this.
import { instantOf, type Clock } from "../domain/time-values.js";

export const systemClock: Clock = {
  now: () => instantOf(new Date()),
};
