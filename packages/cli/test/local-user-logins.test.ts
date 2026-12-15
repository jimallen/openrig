import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { localRead } from "../src/local-reading.js";
import { mkTemp } from "./helpers/temp-roots.js";

let home: string;
beforeEach(() => {
  home = mkTemp(path.join(tmpdir(), "local-login-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("OPENRIG_HOME", path.join(home, "instance"));
  vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `all:${home}`);
  for (const key of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "OPENRIG_PI_OPERATOR_LOGIN_DIR", "PI_CODING_AGENT_DIR", "XDG_CONFIG_HOME"]) vi.stubEnv(key, undefined);
});
afterEach(() => { vi.unstubAllEnvs(); });
const write = (name: string) => { const file = path.join(home, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, "private fixture"); };
const read = (name: string) => localRead({ op: "read", root: "all", path: name });

function expectUserLoginRefused(name: string): void {
  let caught: unknown;
  try { read(name); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(Error);
  expect(caught).toMatchObject({ code: "path_protected" });
  expect(caught instanceof Error ? caught.message : "").toMatch(/user login.*not served/i);
}

it.each([
  ["Codex defaults", [".codex/auth.json", ".codex/config.toml", ".codex/auth-profiles/saved.json"], "CODEX_HOME", "other-codex", ["other-codex/auth.json", "other-codex/config.toml", "other-codex/auth-profiles/saved.json"]],
  ["Claude defaults", [".claude/.credentials.json", ".claude/.claude.json", ".claude.json"], "CLAUDE_CONFIG_DIR", "other-claude", ["other-claude/.credentials.json", "other-claude/.claude.json"]],
  ["Pi default", [".pi/agent/auth.json", ".pi/agent/models.json"], "OPENRIG_PI_OPERATOR_LOGIN_DIR", "other-pi", ["other-pi/auth.json", "other-pi/models.json"]],
  // workspaces-pt4r: agy keeps its conversations under ~/.gemini and its login under the config folder, which XDG_CONFIG_HOME moves.
  ["agy defaults", [".gemini/antigravity-cli/conversations/c.db", ".gemini/antigravity-cli/brain/c/transcript.md", ".gemini/antigravity-cli/jetski_state.pbtxt", ".gemini/config/mcp_config.json",
    ".config/antigravity/credential-user-scope", ".config/antigravity/plugin-secrets.json"], "XDG_CONFIG_HOME", "other-config",
    ["other-config/antigravity/credential-user-scope", "other-config/antigravity/plugin-secrets.json"]],
])("refuses %s and the configured location together", (_label, defaults, key, configured, overrides) => {
  vi.stubEnv(key, path.join(home, configured));
  for (const name of [...defaults, ...overrides]) write(name);
  write("ordinary.md");
  for (const name of [...defaults, ...overrides]) expect(() => read(name), name).toThrow(expect.objectContaining({ code: "path_protected" }));
  expect(read("ordinary.md")).toMatchObject({ content: "private fixture" });
});

it("keeps a legacy token at its default location protected", () => {
  write(".pi-durable/token");
  expectUserLoginRefused(".pi-durable/token");
});

it("protects Pi runtime override and leaves ordinary files readable", () => {
  vi.stubEnv("PI_CODING_AGENT_DIR", path.join(home, "runtime-pi"));
  for (const name of ["runtime-pi/auth.json", "runtime-pi/models.json", "ordinary.md"]) write(name);
  for (const name of ["runtime-pi/auth.json", "runtime-pi/models.json"]) expectUserLoginRefused(name);
  expect(read("ordinary.md")).toMatchObject({ content: "private fixture" });
});

it.each(["tilde", "file-url"])("protects a %s Pi runtime override and a symlink", (form) => {
  const dir = path.join(home, "runtime-pi");
  vi.stubEnv("PI_CODING_AGENT_DIR", form === "tilde" ? "~/runtime-pi" : pathToFileURL(dir).href);
  write("runtime-pi/auth.json");
  fs.symlinkSync(path.join(dir, "auth.json"), path.join(home, "alias-pi"));
  expectUserLoginRefused("runtime-pi/auth.json");
  expectUserLoginRefused("alias-pi");
});

it("fails closed and names an unplaceable Pi override", () => {
  vi.stubEnv("PI_CODING_AGENT_DIR", "relative/pi");
  write("ordinary.md");
  expect(() => read("ordinary.md")).toThrow("PI_CODING_AGENT_DIR");
});

it("treats an empty PI_CODING_AGENT_DIR as Pi's default instead of refusing local reads", () => {
  vi.stubEnv("PI_CODING_AGENT_DIR", "");
  for (const name of [".pi/agent/auth.json", ".pi/agent/models.json", "ordinary.md"]) write(name);
  for (const name of [".pi/agent/auth.json", ".pi/agent/models.json"]) expectUserLoginRefused(name);
  expect(read("ordinary.md")).toMatchObject({ content: "private fixture" });
});

it.each([".credentials.json", ".claude.json"])("refuses %s in any unknown seat home and through a benign symlink", (name) => {
  write(`unknown-seat/${name}`);
  fs.symlinkSync(path.join(home, "unknown-seat", name), path.join(home, "alias.txt"));
  expect(() => read(`unknown-seat/${name}`)).toThrow(expect.objectContaining({ code: "path_protected" }));
  expect(() => read("alias.txt")).toThrow(expect.objectContaining({ code: "path_protected" }));
  const listing = localRead({ op: "list", root: "all", path: "" }) as { entries: { label: string; error?: string }[] };
  expect(listing.entries.find((entry) => entry.label === "alias.txt")?.error).toContain("protected");
});

it.each(["CODEX_HOME", "CLAUDE_CONFIG_DIR", "OPENRIG_PI_OPERATOR_LOGIN_DIR"])("refuses a relative or empty %s instead of dropping it", (key) => {
  write("ordinary.md");
  for (const value of ["relative", ""]) {
    vi.stubEnv(key, value);
    expect(() => read("ordinary.md"), `${key}=${value}`).toThrow(key);
  }
});

it.each([".CLAUDE.json", ".Credentials.JSON"])("refuses mixed-case %s on read and listing anywhere", (name) => {
  write(`unknown-seat/${name}`);
  expectUserLoginRefused(`unknown-seat/${name}`);
});

it.each([".CLAUDE.json", ".Credentials.JSON"])("refuses a listing alias to mixed-case %s", (name) => {
  write(`unknown-seat/${name}`);
  fs.symlinkSync(path.join(home, "unknown-seat", name), path.join(home, "alias.txt"));
  const listing = localRead({ op: "list", root: "all", path: "" }) as { entries: { label: string; error?: string }[] };
  expect(listing.entries.find((entry) => entry.label === "alias.txt")?.error).toEqual(expect.stringMatching(/user login.*not served/i));
});

it.each([
  ".codex/AUTH.JSON", ".codex/CONFIG.TOML", ".pi/agent/AUTH.JSON", ".pi/agent/MODELS.JSON", ".pi-durable/TOKEN",
])("refuses case variants of protected configured locations: %s", (name) => {
  write(name);
  expectUserLoginRefused(name);
});

it("describes an exact-path user login refusal without calling it daemon credentials", () => {
  write(".codex/auth.json");
  expectUserLoginRefused(".codex/auth.json");
});

it("refuses a mixed-case Codex login in a directory listing", () => {
  write(".codex/AUTH.JSON");
  const listing = localRead({ op: "list", root: "all", path: ".codex" }) as { entries: { label: string; error?: string }[] };
  expect(listing.entries.find((entry) => entry.label === "AUTH.JSON")?.error).toEqual(expect.stringMatching(/user login.*not served/i));
});

it.each([
  ".CLAUDE/PROJECTS/p/t.jsonl",
  ".codex/SESSIONS/x.jsonl",
])("refuses a case-variant runtime conversation folder: %s", (name) => {
  write(name);
  write("ordinary.md");
  expectUserLoginRefused(name);
  expect(read("ordinary.md")).toMatchObject({ content: "private fixture" });
});
