// workspaces-pocg.3 step 4: the node implementation of the domain's AuthStatusCommand (domain/auth-status-command.ts): a shell command line with a five-second bound.
import { exec } from "node:child_process";
import { promisify } from "node:util";
import type { AuthProbeOutput, AuthStatusCommand } from "../domain/auth-status-command.js";

const execAsync = promisify(exec);

export const nodeAuthStatusCommand: AuthStatusCommand = async (cmd): Promise<AuthProbeOutput> => {
  try {
    const { stdout, stderr } = await execAsync(cmd, { timeout: 5000 });
    return { stdout, stderr, exitCode: 0 };
  } catch (err) {
    // exec rejects on a non-zero exit, a timeout (killed, no numeric code) or a missing binary (string code).
    const e = err as { stdout?: unknown; stderr?: unknown; code?: unknown };
    return {
      stdout: typeof e.stdout === "string" ? e.stdout : "",
      stderr: typeof e.stderr === "string" ? e.stderr : "",
      exitCode: typeof e.code === "number" ? e.code : null,
    };
  }
};
