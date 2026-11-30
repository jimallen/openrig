import type { StoredTime } from "./time-values.js";

export interface ContextUsageSample { usedPercentage: number | null; sampledAt: StoredTime | null }
export interface ContextUsageSamples { allCurrent(): ContextUsageSample[] }
