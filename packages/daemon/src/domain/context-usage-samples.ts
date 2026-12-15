import type { StoredTime } from "./time-values.js";

export type StoredUsagePercentage = number | { kind: "unavailable"; reason: "stored percentage is not finite" };
export interface ContextUsageSample { usedPercentage: StoredUsagePercentage | null; sampledAt: StoredTime | null }
export interface ContextUsageSamples { allCurrent(): ContextUsageSample[] }
