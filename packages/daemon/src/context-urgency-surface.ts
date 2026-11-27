// workspaces-m56m: the NARROW `@openrig/daemon/context-urgency` public surface. The daemon owns the context-usage tiers (80 critical, 60 warning);
// `rig ps` reads them from here instead of keeping its own thresholds. Data and one pure function; nothing else.
export { CONTEXT_URGENCY_CRITICAL_PCT, CONTEXT_URGENCY_WARNING_PCT, contextUrgency } from "./domain/context-urgency.js";
export type { ContextUrgency } from "./domain/context-urgency.js";
