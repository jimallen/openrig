// workspaces-egy6.5: `@openrig/daemon/settings-keys` is a narrow *-surface entry. Pins the package export, the names it carries (the key
// list and the two tables beside it, plus the ordered env names a key answers to (43k2.62: a pure read over those tables); no store,
// no writer), what it imports, and that each name is the daemon's own value.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as surface from "../src/settings-keys-surface.js";
import { ENV_MAP, KEY_TO_PATH, SETTINGS_VALID_KEYS, settingEnvNames } from "../src/domain/user-settings/settings-store.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, unknown> };

describe("@openrig/daemon/settings-keys surface", () => {
  it("the package export points at the surface file", () => {
    expect(pkg.exports["./settings-keys"]).toEqual({ types: "./dist/settings-keys-surface.d.ts", import: "./dist/settings-keys-surface.js" });
  });

  it("carries exactly the key list, its two tables and the env-name order, the daemon's own values", () => {
    expect(Object.keys(surface).sort()).toEqual(["SETTINGS_ENV_MAP", "SETTINGS_KEY_TO_PATH", "SETTINGS_VALID_KEYS", "settingEnvNames"]);
    expect(surface.settingEnvNames).toBe(settingEnvNames);
    expect(surface.SETTINGS_VALID_KEYS).toBe(SETTINGS_VALID_KEYS);
    expect(surface.SETTINGS_ENV_MAP).toBe(ENV_MAP);
    expect(surface.SETTINGS_KEY_TO_PATH).toBe(KEY_TO_PATH);
  });

  it("imports only the settings store module", () => {
    const imports = [...readFileSync(new URL("../src/settings-keys-surface.ts", import.meta.url), "utf8").matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(imports).toEqual(["./domain/user-settings/settings-store.js", "./domain/user-settings/settings-store.js"]);
  });

  it("every key has an environment name and a file path (the tables are total over the list)", () => {
    expect(SETTINGS_VALID_KEYS.length).toBeGreaterThan(80); // control: the population is the real registry
    for (const key of SETTINGS_VALID_KEYS) {
      expect(ENV_MAP[key]?.primary, key).toMatch(/^OPENRIG_/);
      expect(KEY_TO_PATH[key]?.length, key).toBeGreaterThan(0);
    }
  });
});
