/** Raw stored sample time. Transitional exception to the StoredTime rule: the
 * existing health summary parses this text as before; migration is workspaces-ywab. */
export interface ContextSampledTime { readonly text: string }
export interface ContextUsageSample { usedPercentage: number | null; sampledAt: ContextSampledTime | null }
export interface ContextUsageSamples { allCurrent(): ContextUsageSample[] }
