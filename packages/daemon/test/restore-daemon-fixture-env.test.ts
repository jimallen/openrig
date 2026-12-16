import { afterEach, describe, expect, it, vi } from "vitest";
import { DAEMON_FIXTURE_ENV_KEYS, restoreDaemonFixtureEnvironment } from "./helpers/restore-daemon-fixture-env.js";

afterEach(() => { vi.unstubAllEnvs(); });

describe("daemon fixture environment restoration", () => {
  it.each(DAEMON_FIXTURE_ENV_KEYS)("restores both a value and absence for %s", (key) => {
    vi.stubEnv(key, "fixture");
    restoreDaemonFixtureEnvironment(new Map([[key, "original"]]));
    expect(process.env[key]).toBe("original");
    restoreDaemonFixtureEnvironment(new Map([[key, undefined]]));
    expect(Object.hasOwn(process.env, key)).toBe(false);
  });

  it("rejects keys outside the closed set", () => {
    expect(() => { restoreDaemonFixtureEnvironment(new Map([["UNEXPECTED_FIXTURE_KEY", "value"]])); }).toThrow(/Unexpected environment key/);
  });
});
