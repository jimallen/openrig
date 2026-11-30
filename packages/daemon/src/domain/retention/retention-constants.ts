/**
 * Zero-import retention constants safe for CLI-shared settings surfaces (workspaces-vxhz).
 * Keeps `settings-store.ts` (loaded by `packages/cli` before `checkNodeRuntime`) completely free
 * of `better-sqlite3` and RSI module graphs. `retention-policy.ts` verifies this floor stays
 * strictly above RSI D6's 7-day high-water lookback (168h + 24h = 8d).
 */
export const MIN_USAGE_SAMPLES_RETENTION_DAYS = 8;
