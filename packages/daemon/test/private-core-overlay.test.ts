import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OVERLAY_KEYS, PRIVATE_CORE_ENV_KEYS, overlayProcessEnv, privateCoreEnv } from "./helpers/hc-scratch.js";

describe("private core environment overlay", () => {
  it("constructs only the seven named private-core keys", () => {
    expect(PRIVATE_CORE_ENV_KEYS).toEqual(["PATH", "HOME", "HC_SESSION", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR"]);
    expect(OVERLAY_KEYS).toEqual([...PRIVATE_CORE_ENV_KEYS, "HC_TERMINAL_ID"]);
    const env = privateCoreEnv("/private/root", "control", "2");
    expect(Object.keys(env)).toEqual([...PRIVATE_CORE_ENV_KEYS]);
    expect(env.HOME).toBe(join("/private/root", "h2"));
    expect(env.HC_SESSION).toBe(`control${String(process.pid)}`);
    expect(env.XDG_RUNTIME_DIR).toBe(join("/private/root", "r2"));
  });

  it.each(OVERLAY_KEYS)("restores %s to its exact prior value or absence", (key) => {
    const before = process.env[key];
    const existed = Object.hasOwn(process.env, key);
    const overlay = overlayProcessEnv({ [key]: "private-core-overlay-test" });
    try {
      expect(process.env[key]).toBe("private-core-overlay-test");
    } finally {
      overlay.restore();
    }
    expect(process.env[key]).toBe(before);
    expect(Object.hasOwn(process.env, key)).toBe(existed);
  });
});
