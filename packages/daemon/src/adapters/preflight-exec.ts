import { exec } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { ExecFn } from "./tmux.js";
import { execCommand } from "./tmux-exec.js";

const execAsync = promisify(exec);

/** Preserve healthy relative PATH lookup; use the executable's filesystem root
 * only when the daemon's inherited cwd is unavailable. Profile/config probes
 * and all other commands keep their existing context. */
export function runtimeVersionProbeCwd(cmd: string): string | undefined {
  if (!/^(pi|omp|codex|claude) --version$/.test(cmd)) return undefined;
  try {
    const cwd = process.cwd();
    // Node can cache cwd even after the directory has been removed.
    if (statSync(cwd).isDirectory()) return cwd;
  } catch { /* Unavailable cwd: a version probe can run from the root. */ }
  return path.parse(process.execPath).root;
}

/** Production preflight only; callers still prefer an explicitly injected exec. */
export const execPreflightCommand: ExecFn = async (cmd) => {
  const cwd = runtimeVersionProbeCwd(cmd);
  if (cwd === undefined) return execCommand(cmd);
  const { stdout } = await execAsync(cmd, { cwd });
  return stdout;
};

export { runtimeProbeFailure } from "../domain/runtime-probe-failure.js";
