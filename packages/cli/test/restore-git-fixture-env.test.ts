import { expect, it } from "vitest";
import { GIT_FIXTURE_ENV_KEYS, restoreGitFixtureEnv } from "./helpers/restore-git-fixture-env.js";

it("restores every supported Git fixture key to its saved value or absence", () => {
  const original = Object.fromEntries(GIT_FIXTURE_ENV_KEYS.map((key) => [key, process.env[key]]));
  try {
    for (const key of GIT_FIXTURE_ENV_KEYS) process.env[key] = "temporary";
    restoreGitFixtureEnv(Object.fromEntries(GIT_FIXTURE_ENV_KEYS.map((key) => [key, undefined])));
    for (const key of GIT_FIXTURE_ENV_KEYS) expect(Object.hasOwn(process.env, key)).toBe(false);

    const saved = Object.fromEntries(GIT_FIXTURE_ENV_KEYS.map((key) => [key, `saved-${key}`]));
    restoreGitFixtureEnv(saved);
    for (const key of GIT_FIXTURE_ENV_KEYS) expect(process.env[key]).toBe(saved[key]);
    expect(() => { restoreGitFixtureEnv({ UNLISTED_GIT_KEY: undefined }); }).toThrow(/Unknown Git fixture environment keys/);
  } finally {
    restoreGitFixtureEnv(original);
  }
});
