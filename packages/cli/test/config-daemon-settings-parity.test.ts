// workspaces-egy6.5 (F007): `rig config` accepts exactly the daemon's settings keys. The CLI's key list is the daemon's SETTINGS_VALID_KEYS,
// published through the `@openrig/daemon/settings-keys` surface (the c09x pattern), not a second list; the tables the CLI keeps beside it
// (environment names, file paths, defaults) cannot disagree with the daemon's for any key.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ConfigStore, ENV_MAP, KEY_TO_PATH, VALID_KEYS } from "../src/config-store.js";
import { configCommand } from "../src/commands/config.js";
import { SETTINGS_ENV_MAP, SETTINGS_KEY_TO_PATH } from "@openrig/daemon/settings-keys";
import { SETTINGS_VALID_KEYS } from "../../daemon/src/domain/user-settings/settings-store.js";

describe("rig config accepts exactly the daemon's settings keys (workspaces-egy6.5)", () => {
  let dir: string;
  let store: ConfigStore;

  beforeEach(() => {
    for (const k of Object.keys(process.env)) if (k.startsWith("OPENRIG_") || k.startsWith("RIGGED_")) vi.stubEnv(k, undefined);
    dir = mkdtempSync(join(tmpdir(), "cfg-parity-"));
    store = new ConfigStore(join(dir, "config.json"));
  });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

  it("the user's symptom: rig config set ui.terminal.max_live_terminals and retention.usage_samples_days are accepted and read back", () => {
    store.set("ui.terminal.max_live_terminals", "12");
    expect(store.resolveWithSource("ui.terminal.max_live_terminals")).toMatchObject({ source: "file" });
    expect(String(store.get("ui.terminal.max_live_terminals"))).toBe("12");
    store.set("retention.usage_samples_days", "30");
    expect(store.get("retention.usage_samples_days")).toBe(30);
    const written: unknown = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
    expect(written).toMatchObject({ retention: { usageSamplesDays: 30 } });
    expect((written as { ui: { terminal: { maxLiveTerminals: unknown } } }).ui.terminal.maxLiveTerminals).toBeDefined();
  });

  it("retention.usage_samples_days keeps the daemon's validation: an integer of at least 8 (D6 7d lookback), default 14", () => {
    expect(store.get("retention.usage_samples_days")).toBe(14);
    for (const bad of ["0", "1", "7", "-3", "1.5", "abc"]) expect(() => { store.set("retention.usage_samples_days", bad); }, bad).toThrow(/usage_samples_days/);
    store.set("retention.usage_samples_days", "8");
    expect(store.get("retention.usage_samples_days")).toBe(8);
  });

  it("the CLI's key list equals the daemon's, in order, with no key on one side only", () => {
    expect([...VALID_KEYS]).toEqual([...SETTINGS_VALID_KEYS]);
  });

  it("config-store.ts takes the registry from the daemon surface and holds no key list of its own", () => {
    const src = readFileSync(fileURLToPath(new URL("../src/config-store.ts", import.meta.url)), "utf8");
    expect(src).toContain('from "@openrig/daemon/settings-keys"');
    // The annotation names the daemon's own type (oi4t.11.2: isolatedDeclarations needs one); a written-out key tuple would be a second list.
    expect(src).toMatch(/export const VALID_KEYS: typeof SETTINGS_VALID_KEYS = SETTINGS_VALID_KEYS;/);
    // Everywhere in the file, a key as a bare string-literal element on its own line would be a second list (the subset table that once held a few is gone: defaults
    // are the daemon's, workspaces-un1t).
    expect(src.split("\n").filter((l) => /^\s+"[a-z_]+(\.[a-z_]+)+",\s*(\/\/.*)?$/.test(l))).toEqual([]);
    expect(src.split("\n").length, "control: the file was read").toBeGreaterThan(300);
  });

  it("the CLI's environment-name and file-path tables are the daemon's published tables, not copies", () => {
    expect(ENV_MAP).toBe(SETTINGS_ENV_MAP);
    expect(KEY_TO_PATH).toBe(SETTINGS_KEY_TO_PATH);
  });

  it("the resolved config carries both keys, typed, with the daemon's defaults", () => {
    const config = store.resolve();
    expect(config.retention.usageSamplesDays).toBe(14);
    expect(config.ui.terminal.maxLiveTerminals).toBe("");
    store.set("retention.usage_samples_days", "30");
    expect(store.resolve().retention.usageSamplesDays).toBe(30);
  });

  it("resolves and updates the conversation threshold through the CLI store", () => {
    expect(store.resolve().health.conversationSize.largeBytes).toBe(32 * 1024 * 1024);
    store.set("health.conversation_size.large_bytes", "12345");
    expect(store.resolve().health.conversationSize.largeBytes).toBe(12345);
  });

  it("rig config --help names both keys", () => {
    const cmd = configCommand(join(dir, "config.json"));
    let help = "";
    cmd.configureOutput({ writeOut: (t) => { help += t; }, writeErr: () => { /* noop */ } });
    cmd.outputHelp();
    expect(help).toContain("max_live_terminals");
    expect(help).toContain("usage_samples_days");
  });

  it("every daemon key resolves in the CLI store (none is refused as unknown), with the daemon's environment name", () => {
    expect(SETTINGS_VALID_KEYS.length).toBeGreaterThan(80); // control: the population is the real registry
    for (const key of SETTINGS_VALID_KEYS) {
      expect(() => store.resolveWithSource(key), key).not.toThrow();
      expect(ENV_MAP[key].primary, key).toMatch(/^OPENRIG_/);
    }
  });
});
