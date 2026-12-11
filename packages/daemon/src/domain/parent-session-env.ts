/** workspaces-cn79 (upstream #2737): the hc terminal a process was started in. When that terminal closes, hc ends every process
 *  whose start environment carries its HC_SCOPE. HC_SESSION and HC_SOCKET only pick the core, so they stay. The CLI already
 *  leaves these out when it starts the daemon (daemon-lifecycle.ts); this keeps them out of what the daemon starts too. */
export const HERDR_CORE_TERMINAL_ENV_KEYS = ["HC_SCOPE", "HC_TERMINAL_ID", "HC_TERMINAL_SOCKET"] as const;

// Identity of the Claude Code session, Herdr pane or hc terminal that started the daemon.
// The daemon starts the tmux server, so anything left here reaches every seat.
// Named variables, never prefixes: CLAUDE_CODE_* also carries user configuration
// (for example CLAUDE_CODE_USE_BEDROCK) that seats must keep.
export const PARENT_SESSION_ENV_KEYS: readonly [
  "BEADS_ACTOR", "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_EXECPATH", "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_PID", "HERDR_ENV", "HERDR_PANE_ID",
  "HERDR_TAB_ID", "HERDR_WORKSPACE_ID", "HERDR_STARTUP_CWD", "OPENRIG_SEAT_CREDENTIAL", ...typeof HERDR_CORE_TERMINAL_ENV_KEYS,
] = [
  "BEADS_ACTOR",
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_PID",
  "HERDR_ENV",
  "HERDR_PANE_ID",
  "HERDR_TAB_ID",
  "HERDR_WORKSPACE_ID",
  "HERDR_STARTUP_CWD",
  // workspaces-8en0: a seat's launch credential is its own. A process started from a seat's shell (an inner instance, a child seat) never
  // inherits it; a launch that mints its own states it and keeps it (the keep lists in tmux.ts and hc-seat.ts).
  "OPENRIG_SEAT_CREDENTIAL",
  ...HERDR_CORE_TERMINAL_ENV_KEYS,
] as const;

/** The parent-session names present in `env`. CLAUDE_EFFORT is user
 * configuration unless CLAUDECODE shows a parent Claude Code session set it. */
export function parentSessionEnvKeys(env: Readonly<Record<string, string | undefined>>): string[] {
  const keys: string[] = [...PARENT_SESSION_ENV_KEYS];
  if (env["CLAUDECODE"]) keys.push("CLAUDE_EFFORT");
  return keys.filter((key) => key in env);
}

/** Return a copy without the parent session's identity, and the removed names. */
export function withoutParentSessionEnv(env: Readonly<Record<string, string | undefined>>): { env: Record<string, string | undefined>; removed: string[] } {
  const removed = parentSessionEnvKeys(env);
  const removedNames = new Set(removed);
  return { env: Object.fromEntries(Object.entries(env).filter(([key]) => !removedNames.has(key))), removed };
}
