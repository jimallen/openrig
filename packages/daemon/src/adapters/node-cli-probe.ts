// workspaces-pocg.3 step 4: the node implementation of the domain's CliProbe port (domain/cli-probe.ts): `<tool> --help` through execFile and `command -v` through a shell.
import { execFile, spawnSync } from "node:child_process";
import { runSyncSite } from "../domain/sync-site-wrap.js";
import { SyncChildTimeoutError } from "../domain/sync-child-timeout-error.js";
import { CliProbeTimeoutError, type CliProbe, type ToolHelpRequest } from "../domain/cli-probe.js";
import { throwIfChildTimedOut } from "./sync-child-bound.js";

const DEFAULT_MAX_BYTES = 1024 * 1024;
/** Default upper bound for the synchronous `command -v` PATH probe (workspaces-6rya). */
export const TOOL_PRESENT_TIMEOUT_MS = 2_000;

function toolHelp(request: ToolHelpRequest): Promise<string> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  return new Promise<string>((resolve, reject) => {
    // execFile closes its pipes on timeout, but can report success if a wrapper already exited zero while a descendant kept them open. The decision is bounded
    // separately; execFile still owns pipe and direct-child cleanup, not the whole tree.
    deadline = setTimeout(() => { reject(new CliProbeTimeoutError(request.timeoutMs)); }, request.timeoutMs);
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
  }).finally(() => { clearTimeout(deadline); });
}

/** OPR.0.4.6.02 S1: the default `command -v <bin>` probe (a POSIX shell builtin). Bounded (workspaces-6rya): fails closed with SyncChildTimeoutError on timeout; other failures read as absent. */
function makeToolPresent(timeoutMs: number, shell: boolean | string): (bin: string) => boolean {
  const boundMs = Math.max(1, Math.trunc(timeoutMs));
  return (bin: string): boolean => {
    try {
      const r = runSyncSite("tmux_options.command_v", () =>
        spawnSync(`command -v ${bin}`, { shell, stdio: "ignore", timeout: boundMs, killSignal: "SIGKILL" }),
      );
      throwIfChildTimedOut(r.error, `command -v ${bin}`, boundMs);
      return r.status === 0;
    } catch (err) {
      if (err instanceof SyncChildTimeoutError) throw err;
      return false;
    }
  };
}

export function createNodeCliProbe(options?: {
  toolPresentTimeoutMs?: number;
  shell?: boolean | string;
}): CliProbe {
  const toolPresent = makeToolPresent(
    options?.toolPresentTimeoutMs ?? TOOL_PRESENT_TIMEOUT_MS,
    options?.shell ?? true,
  );
  return { toolHelp, toolPresent };
}
