// workspaces-pocg.3 step 4, hexagonal burn-down: how the domain asks a runtime CLI whether it is logged in. The domain holds the command lines (`claude auth status`, the codex login status)
// and judges what they print; the node adapter (src/adapters/node-auth-status-command.ts) runs one, bounded to five seconds, and reports what it printed even when it failed.

export interface AuthProbeOutput {
  stdout: string;
  stderr: string;
  /** null when the command never produced one (timeout, missing binary). */
  exitCode: number | null;
}

/** Runs one auth-status command line and reports its output; never rejects (a failure is an output with no or a non-zero exit code). */
export type AuthStatusCommand = (command: string) => Promise<AuthProbeOutput>;
