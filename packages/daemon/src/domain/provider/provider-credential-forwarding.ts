const KNOWN_PROVIDER_AUTH_ENV = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  // The Claude-side counterpart of OPENAI_BASE_URL: a key or token issued by an
  // Anthropic-compatible gateway is only valid together with that gateway's
  // endpoint, so both must be able to reach the seat.
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_ORG_ID",
  "OPENAI_PROJECT_ID",
  // OPR.0.4.6.PI1 FR-7 — Pi seat providers. Without these in the KNOWN set,
  // a daemon-launched Pi seat can never receive its provider key (the
  // pi-runner's own deny-by-default allowlist then has nothing to pass
  // through). Double opt-in preserved: the operator must still name each var
  // in recovery.provider_auth_env_allowlist. OpenRouter is the founder-ruled
  // preferred path (2026-07-06); zai/kimi-coding are the secondary natives;
  // minimax follows the same per-family pattern (one key var per native slug).
  "OPENROUTER_API_KEY",
  "ZAI_API_KEY",
  "KIMI_API_KEY",
  "MINIMAX_API_KEY",
  // Issue #194: the bearer token of a Codex Amazon Bedrock provider
  // (`env_key = "AWS_BEARER_TOKEN_BEDROCK"`). Still forwarded only when the
  // operator names it in recovery.provider_auth_env_allowlist.
  "AWS_BEARER_TOKEN_BEDROCK",
]);

/** Values supplied by the host for the configured provider names. */
export type ProviderCredentialEnvironment = Readonly<Record<string, string | undefined>>;

/** Select configured provider credentials from the launch environment allowlist. */
export function collectAllowlistedProviderAuthEnv(
  raw: string | null | undefined,
  env: ProviderCredentialEnvironment,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of (raw ?? "").split(",")) {
    const name = item.trim();
    if (!name) continue;
    if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) continue;
    if (!KNOWN_PROVIDER_AUTH_ENV.has(name)) continue;
    const value = env[name];
    if (typeof value === "string" && value.length > 0) {
      out[name] = value;
    }
  }
  return out;
}
