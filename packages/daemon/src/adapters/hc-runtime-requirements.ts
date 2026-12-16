// Node child_process adapter for probing the host's Codex version under herdr-core (hc), plus re-exports of
// the pure Codex hc eligibility rules owned by `domain/provider/codex/codex-hc-floor.ts` (workspaces-pocg.37, F613).

import {
  CODEX_MINIMUM_VERSION,
  probeCodexVersion,
  type CodexVersionDetector,
} from "../domain/provider/codex/codex-hc-floor.js";

export {
  CODEX_MINIMUM_VERSION,
  CODEX_OSC_7501_FIRST_RELEASE,
  CODEX_UPDATE_CHECK_KEY,
  checkCodexVersion,
  codexArgvDisablesUpdateCheck,
  codexArgvUsesNoDaemon,
  codexCommandDisablesUpdateCheck,
  codexCommandUsesNoDaemon,
  codexHcEligibility,
  codexHcLaunchRefusal,
  codexHcPreflight,
  compareSemVer,
  parseSemVer,
  probeCodexVersion,
  splitShellWords,
  type CodexHcEligibility,
  type CodexVersionCheck,
  type CodexVersionDetector,
  type SemVer,
} from "../domain/provider/codex/codex-hc-floor.js";

/** The production detector for the Codex a seat in `cwd` would run: `codex --version` with the launch PATH, bounded.
 *  Same shape as codexDaemonSupportProbe, so the two answers describe one binary. */
export function codexVersionProbe(
  launchPath?: string,
  timeoutMs = 10_000,
  codexHome?: string,
  minimum: string = CODEX_MINIMUM_VERSION,
): CodexVersionDetector {
  return (cwd) => probeCodexVersion(async () => {
    const { execFile } = await import("node:child_process");
    const env = { ...process.env, ...(launchPath ? { PATH: launchPath } : {}), ...(codexHome ? { CODEX_HOME: codexHome } : {}) };
    let deadline: ReturnType<typeof setTimeout> | undefined;
    return new Promise<string>((resolve, reject) => {
      deadline = setTimeout(() => { reject(new Error(`timed out after ${String(timeoutMs)} ms`)); }, timeoutMs);
      execFile("codex", ["--version"], { cwd, env, timeout: timeoutMs, killSignal: "SIGKILL", encoding: "utf-8" }, (error, stdout) => {
        if (error) reject(error.killed ? new Error(`timed out after ${String(timeoutMs)} ms`) : error);
        else resolve(stdout);
      });
    }).finally(() => { clearTimeout(deadline); });
  }, minimum);
}

// ── Claude Code: no self-update ──────────────────────────────────────────────────────────────────────────────────
export const CLAUDE_SELF_UPDATE_OFF_ENV: Readonly<Record<string, string>> = Object.freeze({ DISABLE_UPDATES: "1" });

/** Env a seat of `runtime` needs so it cannot update the CLI it shares, to merge into `terminal.run.env`.
 *  Codex is switched off by a launch flag and Pi's RPC mode never checks (see the report), so they add nothing. */
export function selfUpdateOffEnv(runtime: string): Record<string, string> {
  return runtime === "claude-code" ? { ...CLAUDE_SELF_UPDATE_OFF_ENV } : {};
}

export {
  REMOTE_CONTROL_BLOCKING_ENV,
  REMOTE_CONTROL_CONDITIONAL_ENV,
  REMOTE_CONTROL_ENDPOINT_ENV,
  REMOTE_CONTROL_ENV_NAMES,
  remoteControlEnvFindings,
  remoteControlEnvWarnings,
  type RemoteControlEnvFindings,
} from "./hc-remote-control-env.js";
