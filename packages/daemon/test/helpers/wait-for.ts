import { waitBound, waitTimedOut } from "./wait-timeout.js";

export async function waitFor(cond: () => boolean, what: string, ms = 5000): Promise<void> {
  const bound = waitBound(ms);
  while (!cond()) {
    if (bound.expired()) throw waitTimedOut(`timed out waiting for: ${what}`, bound);
    await new Promise((r) => setTimeout(r, 5));
  }
}
