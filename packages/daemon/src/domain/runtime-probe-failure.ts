/** Do not echo a runtime's arbitrary output, environment, paths or stack trace.
 * Retain only bounded process status and recognisable failure categories. */
export function runtimeProbeFailure(err: unknown): string {
  if (!err || typeof err !== "object") return "execution failed";
  const failure = err as { code?: unknown; status?: unknown; signal?: unknown; stderr?: unknown; message?: unknown };
  const code = failure.code ?? failure.status;
  const detail: string[] = [];
  if (typeof code === "number" && Number.isSafeInteger(code)) detail.push(`exit status ${code}`);
  else if (typeof code === "string" && ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ETIMEDOUT", "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"].includes(code)) detail.push(code);
  if (["SIGTERM", "SIGKILL", "SIGABRT"].includes(String(failure.signal))) detail.push(String(failure.signal));
  const stderr = Buffer.isBuffer(failure.stderr) ? failure.stderr.toString() : failure.stderr;
  const diagnostic = [stderr, failure.message].filter((value) => typeof value === "string").join("\n");
  if (/\b(?:uv_cwd|getcwd)\b/.test(diagnostic)) detail.push("working-directory lookup failed");
  else if (/(?:command not found|: (?:pi|omp|codex|claude): not found)/.test(diagnostic)) detail.push("executable not found on PATH");
  return detail.join("; ") || "execution failed";
}
