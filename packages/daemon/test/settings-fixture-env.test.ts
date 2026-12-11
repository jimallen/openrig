import { afterEach, expect, it, vi } from "vitest";
import { isolateSettingsFixtureEnv, restoreSettingsFixtureEnv, SETTINGS_FIXTURE_ENV_KEYS } from "../../../test/settings-fixture-env.js";

afterEach(() => { vi.unstubAllEnvs(); });

it.each(SETTINGS_FIXTURE_ENV_KEYS)("restores the value and absence of settings fixture key %s", (key) => {
  vi.stubEnv(key, "original");
  const restorePresent = isolateSettingsFixtureEnv([key]);
  expect(Object.hasOwn(process.env, key)).toBe(false);
  restorePresent();
  expect(process.env[key]).toBe("original");
  const clearAgain = isolateSettingsFixtureEnv([key]);
  const restoreAbsent = isolateSettingsFixtureEnv([key]);
  process.env[key] = "temporary";
  restoreAbsent();
  expect(Object.hasOwn(process.env, key)).toBe(false);
  clearAgain();
  expect(process.env[key]).toBe("original");
  restoreSettingsFixtureEnv({ [key]: undefined });
  expect(Object.hasOwn(process.env, key)).toBe(false);
  restoreSettingsFixtureEnv({ [key]: "original" });
  expect(process.env[key]).toBe("original");
});

it("rejects an unknown key before clearing any requested key", () => {
  const key = SETTINGS_FIXTURE_ENV_KEYS[0];
  vi.stubEnv(key, "original");
  expect(() => isolateSettingsFixtureEnv([key, "UNKNOWN_SETTINGS_FIXTURE_KEY"])).toThrow(/Unknown settings fixture/);
  expect(process.env[key]).toBe("original");
});
