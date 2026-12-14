import { describe, expect, it } from "vitest";
import { collectAllowlistedProviderAuthEnv } from "../src/domain/provider/provider-credential-forwarding.js";

const approvedNames = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_ORG_ID", "OPENAI_PROJECT_ID", "OPENROUTER_API_KEY",
  "ZAI_API_KEY", "KIMI_API_KEY", "MINIMAX_API_KEY", "AWS_BEARER_TOKEN_BEDROCK",
];

describe("provider credential forwarding policy", () => {
  it("preserves every existing opt-in name and only forwards nonempty values", () => {
    const env = Object.fromEntries(approvedNames.map((name, index) => [name, `synthetic-${String(index)}`]));
    expect(collectAllowlistedProviderAuthEnv(approvedNames.join(","), env)).toEqual(env);
    expect(collectAllowlistedProviderAuthEnv("", env)).toEqual({});
    expect(collectAllowlistedProviderAuthEnv("OPENAI_API_KEY", { OPENAI_API_KEY: "" })).toEqual({});
  });

  it("requires exact approved names and explicit opt-in", () => {
    const env = { OPENAI_API_KEY: "synthetic", OPENAI_API_KEY_EXTRA: "synthetic-extra", openai_api_key: "synthetic-lower", OTHER_SECRET: "synthetic-other" };
    expect(collectAllowlistedProviderAuthEnv("OPENAI_API_KEY_EXTRA,openai_api_key,OTHER_SECRET", env)).toEqual({});
    expect(collectAllowlistedProviderAuthEnv(" OPENAI_API_KEY ", env)).toEqual({ OPENAI_API_KEY: "synthetic" });
  });
});
