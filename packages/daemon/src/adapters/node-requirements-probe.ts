import type { RequirementProbeExec, RequirementProbeOutcome } from "../domain/requirements-probe.js";
import type { ShellExec } from "../domain/shell-exec.js";

/** Interpret only recognized probe failures here; arbitrary errors are not evidence of absence. */
export function classifyRequirementFailure(error: unknown, provider: "cli" | "brew", command: string): RequirementProbeOutcome {
  const message = error instanceof Error ? error.message : String(error);
  const code: unknown = typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
  const failedCommand: unknown = typeof error === "object" && error !== null ? Reflect.get(error, "cmd") : undefined;
  const stderr: unknown = typeof error === "object" && error !== null ? Reflect.get(error, "stderr") : undefined;
  if ((provider === "cli" && (code === 1 || code === 127) && failedCommand === command && stderr === "") ||
      (provider === "brew" && /(?:^|\n)(?:Error: )?No such keg(?:\b|:)/.test(message))) {
    return { kind: "missing" };
  }
  return { kind: "unknown", error: message };
}

export function nodeRequirementsProbe(exec: ShellExec): RequirementProbeExec {
  return async (command, provider) => {
    try {
      return { kind: "present", output: await exec(command) };
    } catch (error) {
      return classifyRequirementFailure(error, provider, command);
    }
  };
}
