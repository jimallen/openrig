import { setImmediate as yieldImmediate } from "node:timers/promises";
import type { LoopYield } from "../domain/loop-yield.js";

/** Node `timers/promises` (`setImmediate`) implementation of {@link LoopYield} (workspaces-4irw9). */
export const nodeLoopYield: LoopYield = {
  yieldToLoop: () => yieldImmediate(),
};
