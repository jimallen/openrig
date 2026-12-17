// workspaces-5nd1 census: the launch routes rebase every OpenRig env name that SINGLE_PATH_ENV matches against the caller's cwd
// (daemon-path-env.ts). A settings override is such a name only when its key holds a path. Every settings env name (ENV_MAP primary
// and legacy) that the pattern matches must belong to a key whose default is a string, unless NOT_PATH_ENV names it; and each
// NOT_PATH_ENV name must be a settings env name that is not a path (a non-string default), so the exception list cannot go stale.
// A new boolean or number setting named *_SOCKET, *_PATH, *_DIR (...) fails here, not at someone's `rig daemon start`.
import { describe, expect, it } from "vitest";
import { isSinglePathEnv, NOT_PATH_ENV, SINGLE_PATH_ENV } from "../src/daemon-path-env.js";
import { ENV_MAP, getDefaultValue, type SettingsValidKey } from "../src/domain/user-settings/settings-store.js";
import { must } from "./helpers/must.js";

const names = Object.entries(ENV_MAP).flatMap(([key, n]) =>
  [n.primary, ...(n.legacy ? [n.legacy] : [])].map((name) => ({ key: key as SettingsValidKey, name })));
const defaultType = (key: SettingsValidKey) => typeof getDefaultValue(key, "/w", "/h");

describe("5nd1: settings env names the launch routes rebase as paths", () => {
  it("the population: every settings env name, and those the path pattern matches (positive control)", () => {
    expect(names.length).toBeGreaterThan(90);
    expect(names.filter((n) => SINGLE_PATH_ENV.test(n.name)).length).toBeGreaterThan(10);
  });

  it("every settings env name rebased as a path belongs to a path-valued (string-default) key", () => {
    const wrong = names.filter((n) => isSinglePathEnv(n.name) && defaultType(n.key) !== "string").map((n) => `${n.name} (${n.key}: ${defaultType(n.key)})`);
    expect(wrong).toEqual([]);
  });

  it("each name excepted from rebasing is a settings env name the pattern matches, whose key is not a path", () => {
    for (const name of NOT_PATH_ENV) {
      const found = names.find((n) => n.name === name);
      expect(found, name).toBeDefined();
      expect(SINGLE_PATH_ENV.test(name), name).toBe(true);
      expect(defaultType(must(found).key), name).not.toBe("string");
    }
    expect([...NOT_PATH_ENV]).toEqual(["OPENRIG_TRANSPORT_CODEX_SOCKET"]);
  });
});
