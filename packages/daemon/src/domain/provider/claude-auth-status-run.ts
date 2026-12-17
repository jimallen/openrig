// workspaces-pocg.3 step 4, hexagonal burn-down: how the Claude auth-status reader runs `claude auth status --json`. The domain resolves the executable and judges what the run
// reports; the node adapter (src/adapters/node-claude-auth-status.ts) starts the process in its own group, bounds it and stops the group however it ends.

import type { HostEnvVars, ProcessSignal } from "../host-environment.js";
import type { ProgramStartFailure } from "../program-start.js";

export interface ClaudeAuthStatusRequest {
  /** The absolute path of the claude executable. */
  file: string;
  env: HostEnvVars;
  cwd?: string | undefined;
  timeoutMs: number;
  /** How long a stopped process group gets after TERM before KILL (and after KILL before giving up). */
  graceMs: number;
}

/** What the run ended with: the exit (code or signal), what it printed, why it could not start (in the domain's words,
 *  domain/program-start.ts), or that the bound passed. Never a rejection. */
export interface ClaudeAuthStatusRun {
  code: number | null;
  signal?: ProcessSignal | null;
  stdout: string;
  startFailure?: ProgramStartFailure;
  timedOut: boolean;
}

export type RunClaudeAuthStatus = (request: ClaudeAuthStatusRequest) => Promise<ClaudeAuthStatusRun>;
