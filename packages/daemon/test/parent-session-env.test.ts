import { describe, it, expect } from "vitest";
import { PARENT_SESSION_ENV_KEYS, withoutParentSessionEnv } from "../src/domain/parent-session-env.js";

const CONFIGURATION = {
  PATH: "/usr/bin",
  HOME: "/home/u",
  CLAUDE_CONFIG_DIR: "/c",
  CODEX_HOME: "/x",
  ANTHROPIC_API_KEY: "a",
  OPENAI_API_KEY: "o",
  OPENRIG_HOME: "/r",
  CLAUDE_CODE_USE_BEDROCK: "1",
  CLAUDE_CODE_OAUTH_TOKEN: "t",
  CLAUDE_CODE_MAX_OUTPUT_TOKENS: "9",
  HERDR_SOCKET_PATH: "/h.sock",
};

describe("withoutParentSessionEnv", () => {
  it("drops the parent seat's Beads actor", () => {
    const env: Record<string, string | undefined> = { BEADS_ACTOR: "parent@rig", HOME: "/h" };
    expect(withoutParentSessionEnv(env)).toEqual({ env: { HOME: "/h" }, removed: ["BEADS_ACTOR"] });
    expect(env).toEqual({ BEADS_ACTOR: "parent@rig", HOME: "/h" });
  });
  it("removes the named identity variables and CLAUDE_EFFORT from a Claude Code parent, leaving configuration untouched", () => {
    const env: Record<string, string | undefined> = {
      ...CONFIGURATION,
      ...Object.fromEntries(PARENT_SESSION_ENV_KEYS.map((k) => [k, "1"])),
      CLAUDE_EFFORT: "max",
    };
    const result = withoutParentSessionEnv(env);
    expect(result.removed.sort()).toEqual([...PARENT_SESSION_ENV_KEYS, "CLAUDE_EFFORT"].sort());
    expect(result.env).toEqual(CONFIGURATION);
  });

  it("keeps CLAUDE_EFFORT when no parent Claude Code session is present", () => {
    const env: Record<string, string | undefined> = { ...CONFIGURATION, CLAUDE_EFFORT: "high", HERDR_PANE_ID: "p1" };
    expect(withoutParentSessionEnv(env)).toEqual({ env: { ...CONFIGURATION, CLAUDE_EFFORT: "high" }, removed: ["HERDR_PANE_ID"] });
  });

  // workspaces-cn79 (upstream #2737's seat half, re-authored; DEFENCE, not measured: hc seats get their own terminal's scope from
  // `hc run`, so the probe's seats survived without it). A seat, or a core the daemon starts, never carries the scope of the hc
  // terminal that started the daemon. HC_SESSION and HC_SOCKET only pick the core, and stay. The names are restated, not imported.
  it("removes the starting hc terminal's HC_SCOPE, HC_TERMINAL_ID and HC_TERMINAL_SOCKET, keeping HC_SESSION and HC_SOCKET", () => {
    const env: Record<string, string | undefined> = { ...CONFIGURATION, HC_SCOPE: "129-ab", HC_TERMINAL_ID: "t1", HC_TERMINAL_SOCKET: "/r/t1.sock",
      HC_SESSION: "default", HC_SOCKET: "/r/default.sock" };
    const result = withoutParentSessionEnv(env);
    expect(result.removed.sort()).toEqual(["HC_SCOPE", "HC_TERMINAL_ID", "HC_TERMINAL_SOCKET"]);
    expect(result.env).toEqual({ ...CONFIGURATION, HC_SESSION: "default", HC_SOCKET: "/r/default.sock" });
  });

  it("is a no-op on a clean environment", () => {
    const env: Record<string, string | undefined> = { ...CONFIGURATION };
    expect(withoutParentSessionEnv(env)).toEqual({ env: CONFIGURATION, removed: [] });
    expect(env).toEqual(CONFIGURATION);
  });
});
