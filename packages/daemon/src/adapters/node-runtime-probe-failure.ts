import type { ProbeFailureDescription, RuntimeProbeExec } from "../domain/runtime-probe-failure.js";
import type { ShellExec } from "../domain/shell-exec.js";

/** Codes a probe failure may echo: they name a failure category, never the runtime's output. Any other code is not echoed. */
const ECHOED_CODES = ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ETIMEDOUT", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"];
/** Signals a probe failure may echo. */
const ECHOED_SIGNALS = ["SIGTERM", "SIGKILL", "SIGABRT"];

function field(rejection: object, key: string): unknown {
  const value: unknown = key in rejection ? Reflect.get(rejection, key) : undefined;
  return value;
}

/** Do not echo a runtime's arbitrary output, environment, paths or stack trace.
 * Retain only bounded process status and recognisable failure categories. */
export function runtimeProbeFailure(rejection: unknown): string {
  if (!rejection || typeof rejection !== "object") return "execution failed";
  const code = field(rejection, "code") ?? field(rejection, "status");
  const detail: string[] = [];
  if (typeof code === "number" && Number.isSafeInteger(code)) detail.push(`exit status ${String(code)}`);
  else if (typeof code === "string" && ECHOED_CODES.includes(code)) detail.push(code);
  const signal = String(field(rejection, "signal"));
  if (ECHOED_SIGNALS.includes(signal)) detail.push(signal);
  const stderrField = field(rejection, "stderr");
  const stderr = Buffer.isBuffer(stderrField) ? stderrField.toString() : stderrField;
  const diagnostic = [stderr, field(rejection, "message")].filter((value) => typeof value === "string").join("\n");
  if (/\b(?:uv_cwd|getcwd)\b/.test(diagnostic)) detail.push("working-directory lookup failed");
  else if (/(?:command not found|: (?:pi|codex|claude): not found)/.test(diagnostic)) detail.push("executable not found on PATH");
  return detail.join("; ") || "execution failed";
}

/** The node reading of a rejected runtime probe (child_process exec errors, and the seat-runtime-probe adapter's own). */
export function describeRuntimeProbeFailure(rejection: unknown): ProbeFailureDescription {
  const detail = runtimeProbeFailure(rejection);
  return {
    detail,
    executableMissing: detail === "ENOENT" || detail.includes("executable not found on PATH"),
    noSuchProgram: typeof rejection === "object" && rejection !== null && field(rejection, "code") === "ENOENT",
  };
}

/** Pairs a node shell exec with the node describer of its failures. */
export function nodeRuntimeProbeExec(run: ShellExec): RuntimeProbeExec {
  return { run, describeFailure: describeRuntimeProbeFailure };
}
