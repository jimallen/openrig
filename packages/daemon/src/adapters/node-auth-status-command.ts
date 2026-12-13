// Bounded Node command runner used by the runtime authentication adapter.
import { exec } from "node:child_process";
import { promisify } from "node:util";
export interface AuthProbeOutput { stdout: string; stderr: string; exitCode: number | null }
type AuthStatusCommand = (command: string) => Promise<AuthProbeOutput>;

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
