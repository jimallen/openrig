import { expect, it } from "vitest";
import { HOST_FIXTURE_ENV_KEYS, isolateHostFixtureEnv } from "./helpers/host-fixture-env.js";

it.each(HOST_FIXTURE_ENV_KEYS)("clears and restores host fixture key %s", (key) => {
  const original = process.env[key];
  const existed = Object.hasOwn(process.env, key);
  const restoreOriginal = isolateHostFixtureEnv([key]);
  try {
    expect(Object.hasOwn(process.env, key)).toBe(false);
    const restoreAbsent = isolateHostFixtureEnv([key]);
    process.env[key] = "temporary";
    restoreAbsent();
    expect(Object.hasOwn(process.env, key)).toBe(false);

    process.env[key] = "saved-value";
    const restorePresent = isolateHostFixtureEnv([key]);
    expect(Object.hasOwn(process.env, key)).toBe(false);
    restorePresent();
    expect(process.env[key]).toBe("saved-value");
  } finally {
    restoreOriginal();
  }
  expect(process.env[key]).toBe(original);
  expect(Object.hasOwn(process.env, key)).toBe(existed);
});
