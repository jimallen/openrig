import type { AuthProbe, AuthState } from "../domain/auth-status-command.js";
import type { NativeRuntime } from "../domain/runtime.js";
import { nodeAuthStatusCommand, type AuthProbeOutput } from "./node-auth-status-command.js";

/** Translate only recognized CLI evidence; unrecognized or failed probes never claim a login. */
export function classifyAuthOutput(runtime: NativeRuntime, output: AuthProbeOutput): AuthState {
  let parsed: Record<string, unknown> | null = null;
  if (runtime === "claude-code") {
    try {
      const value: unknown = JSON.parse(output.stdout);
      if (value && typeof value === "object" && !Array.isArray(value)) parsed = value as Record<string, unknown>;
    } catch { /* Legacy text or unrecognized output. */ }
  }
  const method = typeof parsed?.["authMethod"] === "string" && /^[A-Za-z0-9._-]{1,32}$/.test(parsed["authMethod"])
    ? parsed["authMethod"] : undefined;
  const withMethod = method ? { method } : {};
  if (parsed?.["loggedIn"] === false) return { kind: "signed_out", reason: "reported_signed_out", ...withMethod };
  const text = `${output.stdout}\n${output.stderr}`.trim();
  if (/\b(?:not logged|not authenticated|login required)\b/i.test(text)) return { kind: "signed_out", reason: "reported_signed_out", ...withMethod };
  if (output.exitCode !== 0) return { kind: "unknown", reason: "probe_failed", ...withMethod };
  if (parsed?.["loggedIn"] === true || /^logged in(?:[ \t]+(?:as|using)[ \t]+\S[^\r\n]*|[ \t]*)$/im.test(text)) return { kind: "signed_in", reason: "confirmed", ...withMethod };
  return { kind: "unknown", reason: "unrecognized_output", ...withMethod };
}

export function makeNodeAuthProbe(run: typeof nodeAuthStatusCommand = nodeAuthStatusCommand): AuthProbe {
  return {
    claude: async () => classifyAuthOutput("claude-code", await run("claude auth status")),
    codex: async () => classifyAuthOutput("codex", await run("codex login status")),
    codexExecutableAvailable: async () => (await run("codex --version")).exitCode === 0,
  };
}

export const nodeAuthProbe: AuthProbe = makeNodeAuthProbe();
