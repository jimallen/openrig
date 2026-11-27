// workspaces-m56m: how urgent a seat's context usage is, from its used percentage: 80 and over is critical, 60 and over is warning, anything lower is low,
// and no reading is unknown. The daemon's health summary counts seats by it and the CLI's `rig ps` words it (through `@openrig/daemon/context-urgency`),
// so the two cannot read one percentage two ways. (health-detectors' 99% context-pressure policy is a different rule: a sampled-series alarm, not this tier.)
export const CONTEXT_URGENCY_CRITICAL_PCT = 80;
export const CONTEXT_URGENCY_WARNING_PCT = 60;

export type ContextUrgency = "critical" | "warning" | "low" | "unknown";

export function contextUrgency(usedPercentage: number | null | undefined): ContextUrgency {
  if (typeof usedPercentage !== "number") return "unknown";
  if (usedPercentage >= CONTEXT_URGENCY_CRITICAL_PCT) return "critical";
  if (usedPercentage >= CONTEXT_URGENCY_WARNING_PCT) return "warning";
  return "low";
}
