// S01 ladder marker vocabulary (the seam contract). S01 writes these transition-note
// prefixes; the sweep derives "live ladder" from the latest marker. An attempt/rung is
// LIVE, an exhausted marker hands the row back, and a later attempt starts a live cycle
// again.
// A leaf module (workspaces-43k2.38): the wake ladder at the domain root reads it through queue/ports.ts, and
// queue-stuck-sweep.ts loads queue-repository.ts, which loads those ports, so publishing it from the sweep would close a load cycle.
export const LADDER_ATTEMPT_PREFIX = "wake-attempt:";
export const LADDER_RUNG_PREFIX = "escalation-rung:";
export const LADDER_EXHAUSTED_PREFIX = "ladder-exhausted:";
