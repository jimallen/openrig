import { parentSessionEnvKeys } from "../domain/parent-session-env.js";

/** Scrub the actual process environment before the daemon starts child processes. */
export function scrubLaunchingSessionFromProcessEnv(): string[] {
  const removed = parentSessionEnvKeys(process.env);
  if (process.env["CLAUDECODE"]) delete process.env["CLAUDE_EFFORT"];
  delete process.env["BEADS_ACTOR"];
  delete process.env["CLAUDECODE"];
  delete process.env["CLAUDE_CODE_SESSION_ID"];
  delete process.env["CLAUDE_CODE_ENTRYPOINT"];
  delete process.env["CLAUDE_CODE_EXECPATH"];
  delete process.env["CLAUDE_CODE_MESSAGING_SOCKET"];
  delete process.env["CLAUDE_CODE_MESSAGING_TOKEN"];
  delete process.env["CLAUDE_CODE_CHILD_SESSION"];
  delete process.env["CLAUDE_CODE_SESSION_ATTENDED"];
  delete process.env["CLAUDE_PID"];
  delete process.env["HERDR_ENV"];
  delete process.env["HERDR_PANE_ID"];
  delete process.env["HERDR_TAB_ID"];
  delete process.env["HERDR_WORKSPACE_ID"];
  delete process.env["HERDR_STARTUP_CWD"];
  delete process.env["OPENRIG_SEAT_CREDENTIAL"];
  delete process.env["HC_SCOPE"];
  delete process.env["HC_TERMINAL_ID"];
  delete process.env["HC_TERMINAL_SOCKET"];
  return removed;
}
