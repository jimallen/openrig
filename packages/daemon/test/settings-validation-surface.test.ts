// workspaces-un1t: `@openrig/daemon/settings-validation` is a narrow *-surface entry. Pins the package export, the names it carries, what it imports, and that each name is
// the settings store's own function (the CLI's `rig config` reads defaults and validation through it).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as surface from "../src/settings-validation-surface.js";
import { coerceAndValidate, getDefaultValue, validateTypedFileValue, SETTINGS_VALID_KEYS } from "../src/domain/user-settings/settings-store.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, unknown> };

describe("@openrig/daemon/settings-validation surface", () => {
  it("the package export points at the surface file", () => {
    expect(pkg.exports["./settings-validation"]).toEqual({ types: "./dist/settings-validation-surface.d.ts", import: "./dist/settings-validation-surface.js" });
  });

  it("carries exactly the default, the coerce-and-validate and the file-value check, the store's own functions", () => {
    expect(Object.keys(surface).sort()).toEqual(["WORKSPACE_DERIVED_SETTING_KEYS", "coerceAndValidateSetting", "settingsDefaultValue", "validateTypedSettingFileValue"]);
    expect(surface.settingsDefaultValue).toBe(getDefaultValue);
    expect(surface.coerceAndValidateSetting).toBe(coerceAndValidate);
    expect(surface.validateTypedSettingFileValue).toBe(validateTypedFileValue);
  });

  it("imports only the settings store module", () => {
    const imports = [...readFileSync(new URL("../src/settings-validation-surface.ts", import.meta.url), "utf8").matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(imports).toEqual(["./domain/user-settings/settings-store.js"]);
  });

  it("the defaults are total over the key list: every key resolves to a string, number or boolean (none undefined)", () => {
    expect(SETTINGS_VALID_KEYS.length).toBeGreaterThan(80);
    for (const key of SETTINGS_VALID_KEYS) expect(["string", "number", "boolean"], key).toContain(typeof surface.settingsDefaultValue(key, "/ws", "/home"));
    expect(surface.settingsDefaultValue("workflow.exception_routing", "/ws", "/home")).toBe("");
    expect(surface.settingsDefaultValue("daemon.port", "/ws", "/home")).toBe(7433);
  });

  it("a key's validation is the daemon's: a bad value is refused with the daemon's message, a good one coerced", () => {
    expect(() => surface.coerceAndValidateSetting("retention.usage_samples_days", "0", "/ws")).toThrow(/usage_samples_days/);
    expect(surface.coerceAndValidateSetting("retention.usage_samples_days", "30", "/ws")).toBe(30);
    expect(() => surface.validateTypedSettingFileValue("retention.usage_samples_days", 1.5)).toThrow(/usage_samples_days/);
  });
});
