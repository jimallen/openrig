/**
 * Outbound port: yield control back to the host event loop between steps of a
 * multi-item domain batch (workspaces-4irw9).
 *
 * Transcript rotation yields between batched pane writes so one chunk never
 * monopolizes a single event-loop task.
 */
export interface LoopYield {
  yieldToLoop(): Promise<void>;
}

/**
 * The port itself, or a throw naming who needed it. Fails closed at construction /
 * start so a missing or malformed port can never degrade silently into a no-op.
 */
export function requireLoopYield(loopYield: unknown, needer: string): LoopYield {
  if (!isLoopYield(loopYield)) {
    throw new TypeError(`${needer} needs a LoopYield port`);
  }
  return loopYield;
}

function isLoopYield(loopYield: unknown): loopYield is LoopYield {
  return typeof loopYield === "object" && loopYield !== null
    && typeof Reflect.get(loopYield, "yieldToLoop") === "function";
}
