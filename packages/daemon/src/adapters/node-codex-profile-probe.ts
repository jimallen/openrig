// Node/CLI adapter for CodexProfileProbe (workspaces-43k2.87, F202):
// owns `codex -p <profile> mcp list` command construction, timeout bounding,
// and Node child_process `{ stderr?: string | Buffer }` error classification.

import type {
  CodexProfileLoadOutcome,
  CodexProfileProbe,
} from "../domain/provider/codex/codex-profile-preflight.js";

class ProfileProbeTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Codex profile probe timed out after ${String(timeoutMs)}ms`);
  }
}

/** Build the Codex profile-LOAD probe command line for a profile name. */
export function buildCodexProfileProbeCommand(profile: string): string {
  return `codex -p ${shellQuoteProfile(profile)} mcp list`;
}

/** Classify a failed Codex profile probe execution into a typed domain outcome. */
export function classifyCodexProfileProbeError(
  err: unknown,
): Extract<CodexProfileLoadOutcome, { kind: "legacy_table" } | { kind: "failed" }> {
  const stderrField: unknown = typeof err === "object" && err !== null && "stderr" in err
    ? Reflect.get(err, "stderr")
    : undefined;
  const stderr = typeof stderrField === "string" && stderrField.length > 0
    ? stderrField.trim()
    : Buffer.isBuffer(stderrField)
      ? stderrField.toString().trim()
      : (err instanceof Error ? err.message : String(err));
  const isLegacyTable = /legacy.*profiles?\./i.test(stderr) ||
    /cannot be used while.*contains legacy/i.test(stderr) ||
    /\[profiles\./i.test(stderr) ||
    /legacy profile selector/i.test(stderr);
  const stderrLines = stderr.split("\n").filter((l) => l.trim());
  const reason = stderrLines.slice(0, 3).join("; ");
  return isLegacyTable ? { kind: "legacy_table", reason } : { kind: "failed", reason };
}

/** Create a CodexProfileProbe backed by a shell command executor. */
export function createNodeCodexProfileProbe(
  exec: (cmd: string) => Promise<string>,
): CodexProfileProbe {
  return async (
    profile: string,
    timeoutMs: number,
  ): Promise<CodexProfileLoadOutcome> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        exec(buildCodexProfileProbeCommand(profile)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new ProfileProbeTimeoutError(timeoutMs));
          }, timeoutMs);
        }),
      ]);
      return { kind: "loaded" };
    } catch (err) {
      if (err instanceof ProfileProbeTimeoutError) {
        return { kind: "timed_out", timeoutMs };
      }
      return classifyCodexProfileProbeError(err);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}

function shellQuoteProfile(s: string): string {
  if (/^[a-zA-Z0-9._\-/]+$/.test(s)) return s;
  return `'${s.replace(/'/g, "'\\''")}'`;
}
