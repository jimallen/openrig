import { DEFAULT_SETTINGS, type SettingsReader } from "./user-settings/ports.js";

const DEFAULT_READINESS_TIMEOUT_SECONDS = 30;
/** The readiness window when nothing sets one (`runtime.readiness_timeout_seconds`, an integer in [1, 600], default 30). */
export const DEFAULT_READINESS_TIMEOUT_MS: number = DEFAULT_READINESS_TIMEOUT_SECONDS * 1000;
export type ReadinessWarningSink = (message: string) => void;

/** Resolve at launch time so a config change applies to the next seat, while
 * preserving explicit millisecond overrides used by callers and tests. A
 * settings read that throws (e.g. config.json edited into invalid JSON while
 * the daemon runs) costs a warning and the 30-second default, never a launch. */
export function resolveReadinessTimeoutMs(
  explicitMs: number | undefined,
  settings: SettingsReader = DEFAULT_SETTINGS,
  warn?: ReadinessWarningSink,
): number {
  if (explicitMs !== undefined) return explicitMs;
  try {
    return (settings.resolveOne("runtime.readiness_timeout_seconds").value as number) * 1000;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    warn?.(
      `[openrig-settings] read of runtime.readiness_timeout_seconds failed: ${reason}; falling back to ${String(DEFAULT_READINESS_TIMEOUT_SECONDS)}s default\n`,
    );
    return DEFAULT_READINESS_TIMEOUT_SECONDS * 1000;
  }
}
