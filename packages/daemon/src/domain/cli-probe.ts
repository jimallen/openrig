// workspaces-pocg.3 step 4, hexagonal burn-down: how the domain asks the host about a command-line tool. A CLOSED set of questions, each bounded, none a general command
// runner: what the tool's `--help` prints (to learn which flags it has), and whether a tool is on the PATH. The node adapter (src/adapters/node-cli-probe.ts) runs the
// commands; the domain judges the text. A split-trigger for arch (2026-11-22): when a second provider's account status appears, it becomes its own port.

import type { HostEnvVars } from "./host-environment.js";

export interface ToolHelpRequest {
  /** The tool: a bare name looked up on PATH, or an absolute path (a managed launch pins the one it resolved). */
  executable: string;
  cwd?: string;
  /** The environment the tool runs with; absent: the daemon's own. */
  env?: HostEnvVars;
  /** Merge these overrides over the host environment at the moment the probe starts. */
  inheritEnvironment?: boolean;
  /** The longest the probe may take. Past it the probe is ended and the read rejects with CliProbeTimeoutError. */
  timeoutMs: number;
  /** Ends the probe with SIGKILL, not SIGTERM, at the bound (for a tool that may ignore SIGTERM). */
  forceKill?: boolean;
  /** The most stdout the read accepts (default 1 MiB). */
  maxBytes?: number;
}

/** The probe did not answer within its bound. */
export class CliProbeTimeoutError extends Error {
  readonly timeoutMs: number;
  constructor(timeoutMs: number) {
    super(`timed out after ${String(timeoutMs)} ms`);
    this.timeoutMs = timeoutMs;
    this.name = "CliProbeTimeoutError";
  }
}

export interface CliProbe {
  /** `<executable> --help`'s stdout. Rejects when it fails to start, exits non-zero, prints past `maxBytes`, or runs past `timeoutMs` (CliProbeTimeoutError). */
  toolHelp(request: ToolHelpRequest): Promise<string>;
  /** Whether `bin` resolves on the PATH (a shell `command -v`); false on any failure. Synchronous: its caller judges inside a synchronous site. */
  toolPresent(bin: string): boolean;
}
