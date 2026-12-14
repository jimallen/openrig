import type { CrossHostResult } from "./cross-host-executor.js";
import { printRefusalHint } from "./daemon-refusal.js";

/**
 * Shared CLI-side helpers for commands that gate on `--host`. Centralizes
 * the structured failure formatting + JSON envelope so `send.ts` and
 * `capture.ts` (and any future v1 cross-host command) format identically.
 */

/**
 * OPR.0.4.6.MH4 — structured failure surface for the http transport branch.
 * Each branch names its OWN step taxonomy: the http branch surfaces
 * `runRemoteHttpOp`'s steps (registry/unknown-host/permission-gate/
 * remote-daemon-unreachable/remote-command-failed) with the host named and
 * the remote route's own error text as the detail — never a generic
 * "failed", never a locally-invented message.
 */
export function emitRemoteHttpFailure(
  hostId: string,
  target: string,
  result: { failedStep: string; error?: string; data?: unknown },
  json?: boolean,
  hint?: string,
): void {
  const remoteError = (result.data as { error?: string } | undefined)?.error;
  const detail = [result.error, remoteError].filter(Boolean).join(" — ");
  if (json) {
    console.log(JSON.stringify({
      ok: false,
      cross_host: { host: hostId, target, transport: "http" },
      failedStep: result.failedStep,
      error: detail,
      ...(hint ? { hint } : {}),
    }));
  } else {
    console.error(`cross-host (host=${hostId}, ${target}): http ${result.failedStep}: ${detail}`);
    // workspaces-x29a: the remote daemon's refusal names the next step (since workspaces-06u5 a 403 outside_tailnet names the tailnet).
    printRefusalHint(result.data);
    if (hint) console.error(`hint: ${hint}`);
  }
  process.exitCode = 1;
}

export function emitCrossHostError(hostId: string, code: string, message: string, json?: boolean): void {
  if (json) {
    console.log(JSON.stringify({ ok: false, cross_host: { host: hostId }, failedStep: code, error: message }));
  } else {
    console.error(`cross-host (host=${hostId}): ${message}`);
  }
  process.exitCode = 1;
}

export function emitCrossHostFailure(
  hostId: string,
  target: string,
  result: CrossHostResult,
  json?: boolean,
): void {
  if (result.ok) return;
  const message = formatCrossHostFailure(hostId, target, result);
  if (json) {
    console.log(JSON.stringify({
      ok: false,
      cross_host: { host: hostId, target },
      failedStep: result.failedStep,
      error: message,
      ...(result.failedStep === "permission-gate" && result.hint ? { hint: result.hint } : {}),
    }));
  } else {
    console.error(message);
  }
  process.exitCode = 1;
}

export function formatCrossHostFailure(
  hostId: string,
  target: string,
  result: Extract<CrossHostResult, { ok: false }>,
): string {
  switch (result.failedStep) {
    case "ssh-unreachable":
      return `ssh to host=${hostId} (target=${target}) failed: ${oneLine(result.sshStderr)}. Verify SSH access and host registry config.`;
    case "permission-gate":
      return `ssh to host=${hostId} (target=${target}) hit a permission/auth gate: ${oneLine(result.sshStderr)}. ${result.hint ?? ""}`.trim();
    case "remote-daemon-unreachable":
      return `remote rig command on host=${hostId} could not reach the remote daemon (exit=${String(result.remoteExitCode)}): ${remoteDetail(result.stdout, result.stderr)}. Start the daemon on the remote with 'ssh ${target} rig daemon start'.`;
    case "remote-command-not-found":
    case "remote-command-failed":
      return `remote rig command on host=${hostId} failed (exit=${String(result.remoteExitCode)}): ${remoteDetail(result.stdout, result.stderr)}`;
  }
}

/** Preserve the remote refusal's next step even when its reason is long or stderr is populated. */
function remoteDetail(stdout: string, stderr: string): string {
  const split = (stream: string) => {
    const lines = stream.split("\n");
    const start = lines.findIndex((line) => line.trim().startsWith("what to do: "));
    return start < 0 ? { reason: stream, hint: "" } : {
      reason: lines.slice(0, start).join("\n"),
      hint: lines.slice(start).join("\n").trim(),
    };
  };
  const out = split(stdout);
  const err = split(stderr);
  const hints = [...new Set([out.hint, err.hint].filter(Boolean))];
  const reason = oneLine((stderr ? err : out).reason);
  return [reason, ...hints].filter(Boolean).join(" | ");
}

function oneLine(s: string): string {
  return s.split("\n").map((l) => l.trim()).filter(Boolean).join(" | ").slice(0, 400);
}
