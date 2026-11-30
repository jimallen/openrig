// workspaces-pocg.3 step 4: the node implementation of the domain's CliProbe port (domain/cli-probe.ts): `<tool> --help` through execFile and `command -v` through a shell.
import { execFile, spawnSync } from "node:child_process";
import { runSyncSite } from "../domain/sync-site-wrap.js";
import { CliProbeTimeoutError, type CliProbe, type ToolHelpRequest } from "../domain/cli-probe.js";

const DEFAULT_MAX_BYTES = 1024 * 1024;

function toolHelp(request: ToolHelpRequest): Promise<string> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  return new Promise<string>((resolve, reject) => {
    // execFile closes its pipes on timeout, but can report success if a wrapper already exited zero while a descendant kept them open. The decision is bounded
    // separately; execFile still owns pipe and direct-child cleanup, not the whole tree.
    deadline = setTimeout(() => reject(new CliProbeTimeoutError(request.timeoutMs)), request.timeoutMs);
    execFile(request.executable, ["--help"], {
      ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
      ...(request.inheritEnvironment ? { env: { ...process.env, ...request.env } } : request.env !== undefined ? { env: request.env } : {}),
      timeout: request.timeoutMs,
      ...(request.forceKill ? { killSignal: "SIGKILL" as const } : {}),
      encoding: "utf8",
      maxBuffer: request.maxBytes ?? DEFAULT_MAX_BYTES,
    }, (error, stdout) => {
      if (!error) { resolve(stdout); return; }
      const failure: Error = error;
      reject(error.killed ? new CliProbeTimeoutError(request.timeoutMs) : failure);
    });
  }).finally(() => clearTimeout(deadline));
}

/** OPR.0.4.6.02 S1: the default `command -v <bin>` probe (a POSIX shell builtin). Cheap and best-effort: any failure (spawn error, non-shell env) reads as absent. */
function toolPresent(bin: string): boolean {
  try {
    const r = runSyncSite("tmux_options.command_v", () =>
      spawnSync(`command -v ${bin}`, { shell: true, stdio: "ignore" })
    );
    return r.status === 0;
  } catch {
    return false;
  }
}

export function createNodeCliProbe(): CliProbe {
  return { toolHelp, toolPresent };
}
