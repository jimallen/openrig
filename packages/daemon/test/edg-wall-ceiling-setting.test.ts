// workspaces-egtav: policies.edg.max_wall_ceiling_ms, the host's EDG wall ceiling. Default 1800000; a value under it, over the absolute
// cap 14400000 or not a whole number is refused at every input layer (rig config set, the environment, the file).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SETTINGS_ENV_MAP, SETTINGS_KEY_TO_PATH, SETTINGS_VALID_KEYS } from "../src/settings-keys-surface.js";
import { openSettingsStore } from "../src/adapters/node-settings-file.js";

const KEY = "policies.edg.max_wall_ceiling_ms";
const ENV = "OPENRIG_POLICIES_EDG_MAX_WALL_CEILING_MS";
let dir = "";
let configPath = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "edg-wall-ceiling-"));
  configPath = join(dir, "config.json");
  vi.stubEnv(ENV, "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("policies.edg.max_wall_ceiling_ms", () => {
  it("is a known key with its own env name and file path", () => {
    expect(SETTINGS_VALID_KEYS).toContain(KEY);
    expect(SETTINGS_ENV_MAP[KEY]).toEqual({ primary: ENV });
    expect(SETTINGS_KEY_TO_PATH[KEY]).toEqual(["policies", "edg", "maxWallCeilingMs"]);
  });

  it("resolves to the 30-minute default when unset, so the ceiling in force is visible", () => {
    expect(openSettingsStore(configPath).resolveOne(KEY)).toEqual({ value: 1_800_000, source: "default", defaultValue: 1_800_000 });
  });

  it.each(["1800000", "3600000", "14400000"])("rig config set takes %s", (raw) => {
    const store = openSettingsStore(configPath);
    store.set(KEY, raw);
    expect(store.resolveOne(KEY)).toMatchObject({ value: Number(raw), source: "file" });
  });

  it.each(["14400001", "1799999", "0", "-3600000", "3600000.5", "1h", "12abc"])("rig config set refuses %s", (raw) => {
    expect(() => { openSettingsStore(configPath).set(KEY, raw); }).toThrow(/policies\.edg\.max_wall_ceiling_ms.*1800000\.\.14400000/);
  });

  it("the environment wins over the file and is held to the same bounds: an invalid env value is dropped for the file", () => {
    writeFileSync(configPath, JSON.stringify({ policies: { edg: { maxWallCeilingMs: 3_600_000 } } }));
    vi.stubEnv(ENV, "7200000");
    expect(openSettingsStore(configPath).resolveOne(KEY)).toMatchObject({ value: 7_200_000, source: "env" });
    vi.stubEnv(ENV, "14400001");
    expect(openSettingsStore(configPath).resolveOne(KEY)).toMatchObject({ value: 3_600_000, source: "file" });
  });

  it.each([14_400_001, 1_799_999, 3_600_000.5])("a hand-written file value %j is refused, not read: the default is in force", (bad) => {
    writeFileSync(configPath, JSON.stringify({ policies: { edg: { maxWallCeilingMs: bad } } }));
    expect(openSettingsStore(configPath).resolveOne(KEY)).toEqual({ value: 1_800_000, source: "default", defaultValue: 1_800_000 });
  });
});
