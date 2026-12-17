// Slice 01 (OPR.0.7.0.1) — the identity half of the Claude usage view: one bounded `claude auth status --json`,
// run only on an explicit refresh (ordinary provider reads never call it). The windows come from the seats'
// status-line samples (claude-usage-windows.ts); this answers which login the daemon's Claude config dir holds.
//
// `claude` is resolved on the reader's PATH and run by absolute path, in its own process group with stdin
// closed, bounded (10 s); however it ends, its group is stopped (a moment, TERM, KILL) and the child reaped, so
// nothing it started keeps running. Facts are taken only from an exit-0 answer, with one exception from Claude's
// documented contract: logged out, it prints {"loggedIn": false, ...} and exits 1, which is not_logged_in (no
// identity fact is taken from it). Any other nonzero exit is auth_status_failed, whatever it printed. Only loggedIn, authMethod, email and orgId are read, plus orgName and
// subscriptionType as labels. It runs with the HOME, CLAUDE_CONFIG_DIR and PATH a seat session gets, without
// the terminal client's variables (HostEnvironment.terminalClientVariables) or any OpenRig seat variable. It starts a Claude CLI process, not a session; what that
// process may write in the config dir is open for the native run. The reader never opens a credentials file.

import type { ClaudeExecutableFiles } from "./provider-files.js";
import path from "node:path";
import type { UsageReadOutcome } from "./usage-windows.js";
import { programOfNative } from "../runtime.js";
import type { RunClaudeAuthStatus } from "./claude-auth-status-run.js";
import type { HostEnvironment, HostEnvVars } from "../host-environment.js";
import type { Clock } from "../time-values.js";

export type ClaudeAuthFailureReason = "binary_not_found" | "auth_status_failed" | "not_logged_in" | "not_subscription_login";

/** The `auth status` fields this reader uses; nothing else is kept. */
export interface ClaudeAuthFacts {
  loggedIn: boolean;
  authMethod: string | null;
  email: string | null;
  orgId: string | null;
  /** Labels only: never part of a key. */
  orgName: string | null;
  subscriptionType: string | null;
}

export interface ClaudeAuthAnswer { auth: ClaudeAuthFacts }
export type ClaudeAuthReader = () => Promise<UsageReadOutcome<ClaudeAuthAnswer>>;

export interface ClaudeAuthReaderOptions {
  launchPath?: string | undefined;
  home?: string;
  claudeConfigDir?: string | undefined;
  timeoutMs?: number;
  /** How long a stopped process group gets after TERM before KILL (and after KILL before giving up). */
  graceMs?: number;
  clock: Clock;
}

export const CLAUDE_AUTH_STATUS_TIMEOUT_MS = 10_000;
export const GRACE_MS = 1_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const stringOrNull = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null);

/** The `claude` executable on the reader's own PATH, as an absolute path, or null. */
export function resolveClaudeExecutable(env: HostEnvVars, files: ClaudeExecutableFiles): string | null {
  for (const dir of (env["PATH"] ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, programOfNative("claude-code"));
    if (files.isExecutableFile(candidate)) return path.resolve(candidate);
  }
  return null;
}

/** The child environment: the seat's HOME/CLAUDE_CONFIG_DIR/PATH, never the terminal client's variables (the host names them) or seat variables. */
export function claudeAuthReaderEnv(options: Pick<ClaudeAuthReaderOptions, "launchPath" | "home" | "claudeConfigDir">, base: HostEnvVars, terminalClientVariables: readonly string[]): HostEnvVars {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (terminalClientVariables.includes(key) || key === "CLAUDECODE") continue;
    if (key.startsWith("OPENRIG_") || key.startsWith("RIGGED_") || key.startsWith("CLAUDE_CODE_")) continue;
    env[key] = value;
  }
  if (options.launchPath) env["PATH"] = options.launchPath;
  if (options.home) env["HOME"] = options.home;
  if (options.claudeConfigDir) env["CLAUDE_CONFIG_DIR"] = options.claudeConfigDir;
  env["DISABLE_AUTOUPDATER"] = "1";
  return env;
}

export function claudeAuthStatusReader(run: RunClaudeAuthStatus, host: Pick<HostEnvironment, "environment" | "terminalClientVariables">, files: ClaudeExecutableFiles, options: ClaudeAuthReaderOptions): ClaudeAuthReader {
  const timeoutMs = options.timeoutMs ?? CLAUDE_AUTH_STATUS_TIMEOUT_MS;
  const graceMs = options.graceMs ?? GRACE_MS;
  const { clock } = options;
  return async () => {
    const env = claudeAuthReaderEnv(options, host.environment(), host.terminalClientVariables());
    const fail = (reason: ClaudeAuthFailureReason, detail: string) => ({ ok: false as const, at: clock.now(), reason, detail });
    const claude = resolveClaudeExecutable(env, files);
    if (claude === null) return fail("binary_not_found", "no claude executable on the daemon's PATH");
    const r = await run({ file: claude, env, cwd: options.home, timeoutMs, graceMs });
    if (r.startFailure?.kind === "not_installed") return fail("binary_not_found", "no claude executable on the daemon's PATH");
    if (r.timedOut) return fail("auth_status_failed", `claude auth status did not answer within ${String(Math.round(timeoutMs / 1000))} s`);
    if (r.startFailure) return fail("auth_status_failed", `claude auth status could not run (${r.startFailure.detail})`);
    let parsed: unknown;
    try { parsed = JSON.parse(r.stdout); } catch { parsed = null; }
    if (r.code !== 0) {
      // Facts come only from a command that succeeded. The one exception is Claude's documented logged-out answer:
      // exit 1 exactly. Any other exit (9, a signal...) is an unexpected failure, whatever the JSON says.
      if (!r.signal && r.code === 1 && isRecord(parsed) && parsed["loggedIn"] === false) {
        return fail("not_logged_in", `claude auth status reports no login (exit ${String(r.code)})`);
      }
      return fail("auth_status_failed", `claude auth status failed (${r.signal ? `signal ${r.signal}` : `exit ${String(r.code ?? "?")}`})`);
    }
    if (!isRecord(parsed)) return fail("auth_status_failed", "claude auth status returned no JSON (exit 0)");
    const auth: ClaudeAuthFacts = {
      loggedIn: parsed["loggedIn"] === true,
      authMethod: stringOrNull(parsed["authMethod"]),
      email: stringOrNull(parsed["email"]),
      orgId: stringOrNull(parsed["orgId"]),
      orgName: stringOrNull(parsed["orgName"]),
      subscriptionType: stringOrNull(parsed["subscriptionType"]),
    };
    if (!auth.loggedIn) return fail("not_logged_in", "claude auth status reports no login");
    if (auth.authMethod !== "claude.ai") {
      return fail("not_subscription_login", `the login is not a claude.ai subscription (${auth.authMethod ?? "unknown method"})`);
    }
    return { ok: true, observedAt: clock.now(), auth };
  };
}
