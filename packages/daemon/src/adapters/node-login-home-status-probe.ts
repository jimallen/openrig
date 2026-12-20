// workspaces-fuenh: exit-code-only Node adapter for LoginHomeStatusProbe.
// Runs `claude auth status` or `codex login status` with stdio: "ignore" (stdout and stderr are never captured,
// read, logged, or returned) in its own process group, bounded by timeoutMs, and stops the process group on exit
// or timeout. Never opens or reads any auth file.
import { spawn } from "node:child_process";
import type { HostEnvironment, HostEnvVars } from "../domain/host-environment.js";
import { nativeRuntimeOf, programOfNative } from "../domain/runtime.js";
import type {
  LoginHomeEnvVar,
  LoginHomeState,
  LoginHomeStatusProbe,
  LoginRuntime,
} from "../domain/seat-login-homes/seat-login-homes.js";

export const LOGIN_HOME_PROBE_TIMEOUT_MS = 10_000;
const GRACE_MS = 1_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function groupGone(pgid: number, withinMs: number): Promise<boolean> {
  const until = performance.now() + withinMs;
  for (;;) {
    try {
      process.kill(-pgid, 0);
    } catch {
      return true;
    }
    if (performance.now() >= until) return false;
    await sleep(20);
  }
}

async function stopProcessGroup(pgid: number, graceMs: number): Promise<void> {
  for (const signal of [null, "SIGTERM", "SIGKILL"] as const) {
    if (signal) {
      try {
        process.kill(-pgid, signal);
      } catch {
        return;
      }
    }
    if (await groupGone(pgid, signal ? graceMs : Math.min(graceMs, 200))) return;
  }
}

/** Build the child environment for an exit-code-only login status check, stripping terminal/seat variables and setting or unsetting only the requested login home variable. */
export function buildLoginHomeProbeEnv(
  runtime: LoginRuntime,
  envVar: LoginHomeEnvVar | null,
  envValue: string | null,
  base: HostEnvVars,
  options: { readonly homeDir: string; readonly launchPath?: string | undefined; readonly terminalClientVariables: readonly string[] },
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (options.terminalClientVariables.includes(key) || key === "CLAUDECODE") continue;
    if (key.startsWith("OPENRIG_") || key.startsWith("RIGGED_") || key.startsWith("CLAUDE_CODE_")) continue;
    env[key] = value;
  }
  if (options.launchPath) env["PATH"] = options.launchPath;
  env["HOME"] = options.homeDir;
  if (nativeRuntimeOf(runtime) === "claude-code") {
    env["DISABLE_AUTOUPDATER"] = "1";
    if (envVar === "CLAUDE_CONFIG_DIR" && envValue !== null) {
      env["CLAUDE_CONFIG_DIR"] = envValue;
    } else {
      delete env["CLAUDE_CONFIG_DIR"];
    }
  } else {
    if (envVar === "CODEX_HOME" && envValue !== null) {
      env["CODEX_HOME"] = envValue;
    } else {
      delete env["CODEX_HOME"];
    }
  }
  return env;
}

export interface NodeLoginHomeStatusProbeOptions {
  readonly host: Pick<HostEnvironment, "environment" | "homeDir" | "terminalClientVariables">;
  readonly launchPath?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly graceMs?: number | undefined;
}

export function makeNodeLoginHomeStatusProbe(options: NodeLoginHomeStatusProbeOptions): LoginHomeStatusProbe {
  const timeoutMs = options.timeoutMs ?? LOGIN_HOME_PROBE_TIMEOUT_MS;
  const graceMs = options.graceMs ?? GRACE_MS;
  return {
    check(runtime, envVar, envValue): Promise<LoginHomeState> {
      const nativeRuntime = nativeRuntimeOf(runtime);
      const command = programOfNative(nativeRuntime);
      const args = nativeRuntime === "claude-code" ? ["auth", "status"] : ["login", "status"];
      const env = buildLoginHomeProbeEnv(runtime, envVar, envValue, options.host.environment(), {
        homeDir: options.host.homeDir(),
        launchPath: options.launchPath,
        terminalClientVariables: options.host.terminalClientVariables(),
      });
      return new Promise((resolve) => {
        let child: ReturnType<typeof spawn>;
        try {
          child = spawn(command, args, {
            env,
            cwd: options.host.homeDir(),
            stdio: "ignore",
            detached: true,
          });
        } catch {
          resolve("unavailable");
          return;
        }
        let settled = false;
        const reaped: Promise<void> = new Promise((resolveReap) => {
          child.once("exit", () => {
            resolveReap();
          });
        });
        const finish = async (state: LoginHomeState): Promise<void> => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try {
            if (child.pid !== undefined) {
              await stopProcessGroup(child.pid, graceMs);
              let reapTimer: ReturnType<typeof setTimeout> | undefined;
              await Promise.race([
                reaped,
                new Promise<void>((r) => {
                  reapTimer = setTimeout(r, graceMs);
                }),
              ]);
              clearTimeout(reapTimer);
            }
          } catch {
            // Bounded cleanup: always settle the probe state.
          }
          resolve(state);
        };
        const timer = setTimeout(() => {
          void finish("unavailable").catch(() => undefined);
        }, Math.max(1, Math.floor(timeoutMs)));
        child.once("error", () => {
          void finish("unavailable").catch(() => undefined);
        });
        child.once("exit", (code, signal) => {
          if (signal !== null || code === null) {
            void finish("unavailable").catch(() => undefined);
            return;
          }
          void finish(code === 0 ? "logged_in" : "not_logged_in").catch(() => undefined);
        });
      });
    },
  };
}
