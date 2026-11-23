// workspaces-xquh, verify-screen2 N1: a private hc core's config.toml is only ever written under the core's OWN config home. herdr-core reads
// ~/.config/herdr-core/config.toml for the live core, and Sparky has no such file today, so a caller whose XDG_CONFIG_HOME reached the real
// home would CREATE the live core's config. ensurePrivateCoreConfig refuses that before it makes anything.
//
// The account's home is a parameter of the function, and these rows hand it a stand-in under /tmp: a mutant of the check can only ever write
// inside a temp dir, never the real ~/.config. Nothing here starts a core.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensurePrivateCoreConfig, PRIVATE_CORE_CONFIG } from "./helpers/hc-scratch.js";
import { registerPrivateHcRoot } from "./helpers/private-hc-target.js";

describe("ensurePrivateCoreConfig never reaches the account's own config home", () => {
  let realHome: string;      // the stand-in for the account's home
  let outside: string;       // a temp dir outside it
  const made: string[] = []; // everything a row created, removed one by one (no recursive delete)

  beforeEach(() => {
    realHome = mkdtempSync(join(tmpdir(), "hc-cfg-home-"));
    outside = mkdtempSync(join(tmpdir(), "hc-cfg-out-"));
    made.push(realHome, outside);
  });
  afterEach(() => {
    for (const path of made.splice(0).reverse()) {
      try { unlinkSync(path); } catch { try { rmdirSync(path); } catch { /* not there, or not empty: left for the OS temp sweep */ } }
    }
  });

  const track = (...paths: string[]) => { made.push(...paths); };
  const refusal = /real home or lies under it/;

  it("control: a config home inside a private root this run made is allowed even when that root sits under the home, and gets the private config", () => {
    const root = join(realHome, "scratch"); mkdirSync(root); registerPrivateHcRoot(root);
    const xdg = join(root, "c");
    const file = ensurePrivateCoreConfig({ HOME: join(root, "h"), XDG_CONFIG_HOME: xdg }, realHome);
    track(root, xdg, join(xdg, "herdr-core"), file);
    expect(readFileSync(file, "utf8")).toBe(PRIVATE_CORE_CONFIG);
  });

  it("control: a config home outside the home is allowed (the rule is about the home, not a blanket refusal)", () => {
    const xdg = join(outside, "c");
    const file = ensurePrivateCoreConfig({ HOME: outside, XDG_CONFIG_HOME: xdg }, realHome);
    track(xdg, join(xdg, "herdr-core"), file);
    expect(existsSync(file)).toBe(true);
  });

  it("refuses XDG_CONFIG_HOME = <home>/.config, the live core's own config home, and makes nothing there", () => {
    const live = join(realHome, ".config");
    mkdirSync(live); track(live);
    expect(() => ensurePrivateCoreConfig({ HOME: outside, XDG_CONFIG_HOME: live }, realHome)).toThrow(refusal);
    expect(existsSync(join(live, "herdr-core"))).toBe(false);
  });

  it("refuses the home itself and any depth under it, whether or not the path exists yet, and makes nothing", () => {
    for (const xdg of [realHome, join(realHome, "deep", "er", "still"), join(realHome, ".config", "not-yet", "c")]) {
      expect(() => ensurePrivateCoreConfig({ HOME: outside, XDG_CONFIG_HOME: xdg }, realHome), xdg).toThrow(refusal);
    }
    expect(existsSync(join(realHome, "deep"))).toBe(false);
    expect(existsSync(join(realHome, ".config"))).toBe(false);
  });

  it("refuses a config home reached through a symlink: the check reads where the path lands, not how it is spelled", () => {
    const live = join(realHome, ".config");
    mkdirSync(live);
    const link = join(outside, "link");
    symlinkSync(live, link);
    track(live, link);
    expect(() => ensurePrivateCoreConfig({ HOME: outside, XDG_CONFIG_HOME: link }, realHome)).toThrow(refusal);
    expect(existsSync(join(live, "herdr-core"))).toBe(false);
  });

  it("still refuses what it refused before: no HOME and no XDG_CONFIG_HOME, and HOME = the real home with no XDG_CONFIG_HOME", () => {
    expect(() => ensurePrivateCoreConfig({}, realHome)).toThrow(/not set/);
    expect(() => ensurePrivateCoreConfig({ HOME: realHome }, realHome)).toThrow(/not set/);
    expect(existsSync(join(realHome, ".config"))).toBe(false);
  });
});
