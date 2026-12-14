/** Closed environment keys used by daemon fixture setup and teardown. */
export const DAEMON_FIXTURE_ENV_KEYS = [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "GIT_AUTHOR_EMAIL",
  "GIT_AUTHOR_NAME",
  "GIT_COMMITTER_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "HC_SESSION",
  "HC_SOCKET",
  "HC_TERMINAL_ID",
  "HC_TERMINAL_SOCKET",
  "HOME",
  "OPENAI_API_KEY",
  "OPENRIG_CONTEXT_SYSTEM_WORLD",
  "OPENRIG_DB",
  "OPENRIG_HOME",
  "OPENRIG_HOST",
  "OPENRIG_NODE_ID",
  "OPENRIG_NO_KERNEL",
  "OPENRIG_PORT",
  "OPENRIG_RECOVERY_PROVIDER_AUTH_ENV_ALLOWLIST",
  "OPENRIG_RUNTIME_CODEX_HOOKS_ENABLED",
  "OPENRIG_SESSION_NAME",
  "OPENRIG_SHARED_DOCS_ROOT",
  "OPENRIG_SKILLS_ROOT",
  "OPENRIG_TRANSCRIPTS_PATH",
  "OPENRIG_URL",
  "OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME",
  "OPENRIG_WORKSPACE_ROOT",
  "PATH",
  "RIGGED_HOME",
  "RIGGED_URL",
  "TMUX",
  "TMUX_PANE",
  "TMUX_TMPDIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR",
  "XDG_STATE_HOME",
] as const;

const allowed: ReadonlySet<string> = new Set(DAEMON_FIXTURE_ENV_KEYS);

/** Restore the captured values or absence of known fixture keys. */
export function restoreDaemonFixtureEnvironment(saved: ReadonlyMap<string, string | undefined>): void {
  for (const key of saved.keys()) if (!allowed.has(key)) throw new Error(`Unexpected environment key: ${key}`);
  for (const [key, value] of saved) {
    if (value !== undefined) { process.env[key] = value; continue; }
    switch (key) {
      case "CLAUDE_CONFIG_DIR": delete process.env["CLAUDE_CONFIG_DIR"]; break;
      case "CODEX_HOME": delete process.env["CODEX_HOME"]; break;
      case "GIT_AUTHOR_EMAIL": delete process.env["GIT_AUTHOR_EMAIL"]; break;
      case "GIT_AUTHOR_NAME": delete process.env["GIT_AUTHOR_NAME"]; break;
      case "GIT_COMMITTER_EMAIL": delete process.env["GIT_COMMITTER_EMAIL"]; break;
      case "GIT_COMMITTER_NAME": delete process.env["GIT_COMMITTER_NAME"]; break;
      case "GIT_CONFIG_GLOBAL": delete process.env["GIT_CONFIG_GLOBAL"]; break;
      case "GIT_CONFIG_SYSTEM": delete process.env["GIT_CONFIG_SYSTEM"]; break;
      case "HC_SESSION": delete process.env["HC_SESSION"]; break;
      case "HC_SOCKET": delete process.env["HC_SOCKET"]; break;
      case "HC_TERMINAL_ID": delete process.env["HC_TERMINAL_ID"]; break;
      case "HC_TERMINAL_SOCKET": delete process.env["HC_TERMINAL_SOCKET"]; break;
      case "HOME": delete process.env["HOME"]; break;
      case "OPENAI_API_KEY": delete process.env["OPENAI_API_KEY"]; break;
      case "OPENRIG_CONTEXT_SYSTEM_WORLD": delete process.env["OPENRIG_CONTEXT_SYSTEM_WORLD"]; break;
      case "OPENRIG_DB": delete process.env["OPENRIG_DB"]; break;
      case "OPENRIG_HOME": delete process.env["OPENRIG_HOME"]; break;
      case "OPENRIG_HOST": delete process.env["OPENRIG_HOST"]; break;
      case "OPENRIG_NODE_ID": delete process.env["OPENRIG_NODE_ID"]; break;
      case "OPENRIG_NO_KERNEL": delete process.env["OPENRIG_NO_KERNEL"]; break;
      case "OPENRIG_PORT": delete process.env["OPENRIG_PORT"]; break;
      case "OPENRIG_RECOVERY_PROVIDER_AUTH_ENV_ALLOWLIST": delete process.env["OPENRIG_RECOVERY_PROVIDER_AUTH_ENV_ALLOWLIST"]; break;
      case "OPENRIG_RUNTIME_CODEX_HOOKS_ENABLED": delete process.env["OPENRIG_RUNTIME_CODEX_HOOKS_ENABLED"]; break;
      case "OPENRIG_SESSION_NAME": delete process.env["OPENRIG_SESSION_NAME"]; break;
      case "OPENRIG_SHARED_DOCS_ROOT": delete process.env["OPENRIG_SHARED_DOCS_ROOT"]; break;
      case "OPENRIG_SKILLS_ROOT": delete process.env["OPENRIG_SKILLS_ROOT"]; break;
      case "OPENRIG_TRANSCRIPTS_PATH": delete process.env["OPENRIG_TRANSCRIPTS_PATH"]; break;
      case "OPENRIG_URL": delete process.env["OPENRIG_URL"]; break;
      case "OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME": delete process.env["OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME"]; break;
      case "OPENRIG_WORKSPACE_ROOT": delete process.env["OPENRIG_WORKSPACE_ROOT"]; break;
      case "PATH": delete process.env["PATH"]; break;
      case "RIGGED_HOME": delete process.env["RIGGED_HOME"]; break;
      case "RIGGED_URL": delete process.env["RIGGED_URL"]; break;
      case "TMUX": delete process.env["TMUX"]; break;
      case "TMUX_PANE": delete process.env["TMUX_PANE"]; break;
      case "TMUX_TMPDIR": delete process.env["TMUX_TMPDIR"]; break;
      case "XDG_CONFIG_HOME": delete process.env["XDG_CONFIG_HOME"]; break;
      case "XDG_DATA_HOME": delete process.env["XDG_DATA_HOME"]; break;
      case "XDG_RUNTIME_DIR": delete process.env["XDG_RUNTIME_DIR"]; break;
      case "XDG_STATE_HOME": delete process.env["XDG_STATE_HOME"]; break;
    }
  }
}
