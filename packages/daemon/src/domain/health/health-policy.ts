import { createHash, randomUUID } from "node:crypto";
import type { Clock } from "../time-values.js";
import type { HealthPolicyFiles } from "./health-files.js";

export const HEALTH_DETECTORS = ["process.ceremony-amplification", "process.review-carousel", "process.redundant-wake-storm", "governance.stale-directive", "governance.scope-admission-drift", "context.pressure", "seat.lost", "seat.model-error-loop", "seat.code-mode-drift"] as const;
/** Ids a policy may list in `disabledDetectors`. */
export const DISABLEABLE_DETECTORS: readonly string[] = [...HEALTH_DETECTORS];
/** Retired RSI detector ids tolerated on read and write by dropping them from the effective `disabledDetectors` set (workspaces-oxsk F1). */
export const RETIRED_RSI_DETECTORS: readonly string[] = [
  "rsi.archived-rig-live-session",
  "rsi.startup-failure-class",
  "rsi.bootstrap-failure-class",
  "rsi.orphaned-parked-owner-job",
  "rsi.slow-op-subthreshold-flood",
  "rsi.compaction-storm",
  "rsi.context-high-water",
  "rsi.provider-weekly-window",
  "rsi.outbox-unsettled",
  "rsi.permission-stall",
  "rsi.retention-lag",
  "rsi.watchdog-delivery-failure",
  "rsi.project-report",
  "rsi.retention-disabled-growth",
];
const RETIRED_RSI_DETECTOR_SET: Set<string> = new Set(RETIRED_RSI_DETECTORS);
export interface HealthPolicy {
  schema: "openrig.health-policy/v0alpha1";
  disabledDetectors: string[];
  thresholds: { ceremonyTransitions: number; ceremonyRatio: number; reviewReturns: number; redundantWakes: number };
  observationWindowSeconds: number;
  freshnessSeconds: number;
  diagnosis: { enabled: boolean; owner: string | null; detectors: string[]; cooldownSeconds: number; maxRepresentations: number };
  human: { address: string | null; conditions: ("critical" | "established pathology" | "confirmed ceremony")[] };
}
export interface EffectiveHealthPolicy {
  version: string;
  policy: HealthPolicy;
  contextPressure: { warningPercent: number; criticalPercent: number };
}
export const DEFAULT_HEALTH_POLICY: HealthPolicy = {
  schema: "openrig.health-policy/v0alpha1", disabledDetectors: [],
  thresholds: { ceremonyTransitions: 20, ceremonyRatio: 12, reviewReturns: 4, redundantWakes: 4 },
  observationWindowSeconds: 86400, freshnessSeconds: 600,
  diagnosis: { enabled: false, owner: null, detectors: ["process.ceremony-amplification"], cooldownSeconds: 3600, maxRepresentations: 1 },
  human: { address: null, conditions: [] },
};
export function healthHash(value: unknown): string {
  const stable = (v: unknown): unknown => Array.isArray(v) ? v.map(stable) : v && typeof v === "object"
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, stable(x)])) : v;
  return createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");
}
function hasKeys<K extends string>(value: Record<string, unknown>, keys: readonly K[]): value is Record<K, unknown> {
  return keys.every((key) => key in value);
}
export function object<const K extends string>(value: unknown, keys: readonly K[]): Record<K, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object");
  const result = value as Record<string, unknown>;
  if (Object.keys(result).some((k) => !keys.some((key) => key === k)) || !hasKeys(result, keys)) throw new Error(`Expected exactly: ${keys.join(", ")}`);
  return result;
}
function number(value: unknown, min: number, max: number): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new Error(`Expected integer ${String(min)}..${String(max)}`);
}
export function validateHealthPolicy(value: unknown): HealthPolicy {
  const p = object(value, ["schema", "disabledDetectors", "thresholds", "observationWindowSeconds", "freshnessSeconds", "diagnosis", "human"]);
  if (p.schema !== DEFAULT_HEALTH_POLICY.schema) throw new Error("Unsupported health policy schema");
  if (!Array.isArray(p.disabledDetectors)) throw new Error("Unknown or duplicate detector");
  // Tolerate retired RSI detector ids on read and write by dropping them from the effective set (workspaces-oxsk F1);
  // any other unknown id (or duplicate active id) is still rejected.
  const effectiveDisabled = p.disabledDetectors.filter(
    (x) => typeof x !== "string" || !RETIRED_RSI_DETECTOR_SET.has(x),
  );
  const diagnosisDetectors = p.diagnosis && typeof p.diagnosis === "object" ? (p.diagnosis as { detectors?: unknown }).detectors : undefined;
  for (const [list, allowed] of [[effectiveDisabled, DISABLEABLE_DETECTORS], [diagnosisDetectors, HEALTH_DETECTORS]] as const) {
    if (!Array.isArray(list) || list.some((x) => !(allowed as readonly unknown[]).includes(x)) || new Set(list).size !== list.length) throw new Error("Unknown or duplicate detector");
  }
  const t = object(p.thresholds, ["ceremonyTransitions", "ceremonyRatio", "reviewReturns", "redundantWakes"]);
  Object.values(t).forEach((v) => { number(v, 1, 100000); });
  number(p.observationWindowSeconds, 60, 604800); number(p.freshnessSeconds, 1, 86400);
  const d = object(p.diagnosis, ["enabled", "owner", "detectors", "cooldownSeconds", "maxRepresentations"]);
  if (typeof d.enabled !== "boolean" || (d.owner !== null && (typeof d.owner !== "string" || !/^[^\s@]+@[^\s@]+$/.test(d.owner) || d.owner.endsWith("@external")))) throw new Error("Diagnosis owner must be an agent seat address");
  if (d.enabled && !d.owner) throw new Error("Enabled diagnosis requires an owner");
  number(d.cooldownSeconds, 60, 604800); number(d.maxRepresentations, 0, 10);
  const h = object(p.human, ["address", "conditions"]);
  if (h.address !== null && (typeof h.address !== "string" || !/^[a-z0-9._-]+@external$/.test(h.address))) throw new Error("Human address must be registered @external");
  if (!Array.isArray(h.conditions) || h.conditions.some((c) => c !== "critical" && c !== "established pathology" && c !== "confirmed ceremony")) throw new Error("Unknown human escalation condition");
  if (h.conditions.length && !h.address) throw new Error("Human escalation requires a registered address");
  const normalized = structuredClone(value as HealthPolicy);
  normalized.disabledDetectors = [...(effectiveDisabled as string[])];
  return normalized;
}
export class HealthPolicyStore {
  private readonly contextPressure: () => EffectiveHealthPolicy["contextPressure"];
  private readonly files: HealthPolicyFiles;
  private readonly clock: Clock;
  constructor(contextPressure: () => EffectiveHealthPolicy["contextPressure"], files: HealthPolicyFiles, clock: Clock) {
    this.contextPressure = contextPressure;
    this.files = files;
    this.clock = clock;
  }
  read(): EffectiveHealthPolicy {
    const stored = this.files.read();
    const policy = stored !== undefined ? validateHealthPolicy(JSON.parse(stored)) : structuredClone(DEFAULT_HEALTH_POLICY);
    const contextPressure = this.contextPressure();
    return { policy, contextPressure, version: healthHash({ policy, contextPressure }) };
  }
  apply(value: unknown, actor: string): EffectiveHealthPolicy {
    if (!actor.trim()) throw new Error("Policy change needs an actor");
    const policy = validateHealthPolicy(value);
    const previous = this.read();
    if (healthHash(policy) === healthHash(previous.policy)) return previous;
    const id = randomUUID();
    // Retain the proposed bytes and predecessor before atomically replacing the live policy.
    this.files.publish(id, JSON.stringify({ actor, at: this.clock.now(), previous, policy }, null, 2), JSON.stringify(policy, null, 2) + "\n");
    return this.read();
  }
}
