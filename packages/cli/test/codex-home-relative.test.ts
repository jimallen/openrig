// workspaces-bjn57: the CLI's Codex home follows the daemon's rule. A relative CODEX_HOME, or a missing or relative HOME when CODEX_HOME is
// unset, is refused instead of resolving against the current directory, where `rig auth` would read and write credential files and
// `rig setup` would read config.toml. Every run here uses a scratch HOME or OPENRIG_HOME; no real ~/.codex is touched.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InvalidSharedCodexHomeError } from "@openrig/daemon/shared-codex-home";
import { resolveCodexHome } from "../src/lib/codex-auth.js";
import { checkCodexAuth } from "../src/provider-auth.js";

const CLI_BIN = fileURLToPath(new URL("../dist/bin-wrapper.js", import.meta.url));

let root: string;
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-home-relative-"))); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe("resolveCodexHome refuses a Codex home that is not absolute", () => {
  it.each([
    ["a relative CODEX_HOME", { CODEX_HOME: "rel-codex", HOME: "/home/u" }, /CODEX_HOME must be an absolute path/],
    ["no HOME and no CODEX_HOME", {}, /home directory must be an absolute path/],
    ["a relative HOME and no CODEX_HOME", { HOME: "rel-home" }, /home directory must be an absolute path/],
  ])("%s", (_label, env, message) => {
    expect(() => resolveCodexHome(env)).toThrow(InvalidSharedCodexHomeError);
    expect(() => resolveCodexHome(env)).toThrow(message);
  });

  it("keeps an absolute CODEX_HOME, and HOME/.codex for an absolute HOME", () => {
    expect(resolveCodexHome({ CODEX_HOME: "/fix/codex", HOME: "rel-home" }).codexHome).toBe("/fix/codex");
    expect(resolveCodexHome({ HOME: "/home/u", CODEX_HOME: "" }).codexHome).toBe("/home/u/.codex");
  });
});

describe("rig auth writes nothing under the current directory for such a home", () => {
  it.each([
    ["a relative CODEX_HOME", (scratch: string) => ({ HOME: path.join(scratch, "home"), CODEX_HOME: "rel-codex" })],
    ["no HOME and no CODEX_HOME", (scratch: string) => ({ OPENRIG_HOME: path.join(scratch, "openrig") })],
  ])("%s: rig auth seats set is refused and the working directory stays empty", (_label, envOf) => {
    const cwd = path.join(root, "cwd");
    fs.mkdirSync(cwd);
    fs.mkdirSync(path.join(root, "home"));
    const run = spawnSync(process.execPath, [CLI_BIN, "auth", "seats", "set", "--seat", "s1@r", "--rig", "r"], {
      cwd, env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", ...envOf(root) }, encoding: "utf8", timeout: 15_000,
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("rig auth: codex_home_refused:");
    expect(fs.readdirSync(cwd)).toEqual([]);
  });
});

describe("rig setup and doctor do not read config.toml from such a home", () => {
  it("fails the codex_auth check with the reason and reads no file", () => {
    const reads: string[] = [];
    const result = checkCodexAuth({
      exec: () => "",
      readFile: (p) => { reads.push(p); return null; },
      readCodexConfig: (p) => { reads.push(p); return { ok: false, problem: "missing", message: "missing" }; },
      env: { CODEX_HOME: "rel-codex", HOME: "/home/u" },
    }, true);
    expect(result.status).toBe("fail");
    expect(result.message).toContain("CODEX_HOME must be an absolute path");
    expect(reads).toEqual([]);
  });
});
