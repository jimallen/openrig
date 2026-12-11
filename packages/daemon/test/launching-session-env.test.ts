import { afterEach, describe, expect, it, vi } from "vitest";
import { PARENT_SESSION_ENV_KEYS, withoutParentSessionEnv } from "../src/domain/parent-session-env.js";
import { scrubLaunchingSessionFromProcessEnv } from "../src/adapters/launching-session-env.js";

afterEach(() => vi.unstubAllEnvs());

describe("scrubLaunchingSessionFromProcessEnv", () => {
  it("filters a copied environment without changing the caller's object", () => {
    const original = { CLAUDECODE: "1", CLAUDE_EFFORT: "high", HOME: "/home/example" };
    const result = withoutParentSessionEnv(original);
    expect(result.env).toEqual({ HOME: "/home/example" });
    expect(result.removed).toEqual(["CLAUDECODE", "CLAUDE_EFFORT"]);
    expect(original).toEqual({ CLAUDECODE: "1", CLAUDE_EFFORT: "high", HOME: "/home/example" });
  });
  it("removes every parent identity from the live environment and preserves configuration", () => {
    for (const key of PARENT_SESSION_ENV_KEYS) vi.stubEnv(key, "parent");
    vi.stubEnv("CLAUDE_EFFORT", "high");
    vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", "1");
    const sameEnv = process.env;
    const removed = scrubLaunchingSessionFromProcessEnv();
    expect(process.env).toBe(sameEnv);
    expect(removed.sort()).toEqual([...PARENT_SESSION_ENV_KEYS, "CLAUDE_EFFORT"].sort());
    for (const key of [...PARENT_SESSION_ENV_KEYS, "CLAUDE_EFFORT"]) expect(process.env[key]).toBeUndefined();
    expect(process.env["CLAUDE_CODE_USE_BEDROCK"]).toBe("1");
  });

  it("keeps user effort when there is no Claude parent", () => {
    vi.stubEnv("CLAUDECODE", undefined);
    vi.stubEnv("CLAUDE_EFFORT", "high");
    vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", "1");
    scrubLaunchingSessionFromProcessEnv();
    expect(process.env["CLAUDE_EFFORT"]).toBe("high");
    expect(process.env["CLAUDE_CODE_USE_BEDROCK"]).toBe("1");
  });
});
