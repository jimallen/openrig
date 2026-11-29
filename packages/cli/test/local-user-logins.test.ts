import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { localRead } from "../src/local-reading.js";
import { mkTemp } from "./helpers/temp-roots.js";

let home: string;
beforeEach(() => {
  home = mkTemp(path.join(tmpdir(), "local-login-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("OPENRIG_HOME", path.join(home, "instance"));
  vi.stubEnv("OPENRIG_FILES_ALLOWLIST", `all:${home}`);
  for (const key of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "OPENRIG_PDA_TOKEN_FILE", "OPENRIG_PI_OPERATOR_LOGIN_DIR"]) vi.stubEnv(key, undefined);
});
afterEach(() => { vi.unstubAllEnvs(); });
const write = (name: string) => { const file = path.join(home, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, "private fixture"); };
const read = (name: string) => localRead({ op: "read", root: "all", path: name });

it.each([
  ["Codex defaults", [".codex/auth.json", ".codex/config.toml", ".codex/auth-profiles/saved.json"], "CODEX_HOME", "other-codex", ["other-codex/auth.json", "other-codex/config.toml", "other-codex/auth-profiles/saved.json"]],
  ["Claude defaults", [".claude/.credentials.json", ".claude/.claude.json", ".claude.json"], "CLAUDE_CONFIG_DIR", "other-claude", ["other-claude/.credentials.json", "other-claude/.claude.json"]],
  ["PDA default", [".pi-durable/token"], "OPENRIG_PDA_TOKEN_FILE", "other-pda/token", ["other-pda/token"]],
  ["Pi default", [".pi/agent/auth.json", ".pi/agent/models.json"], "OPENRIG_PI_OPERATOR_LOGIN_DIR", "other-pi", ["other-pi/auth.json", "other-pi/models.json"]],
])("refuses %s and the configured location together", (_label, defaults, key, configured, overrides) => {
  vi.stubEnv(key, path.join(home, configured));
  for (const name of [...defaults, ...overrides]) write(name);
  write("ordinary.md");
  for (const name of [...defaults, ...overrides]) expect(() => read(name), name).toThrow(expect.objectContaining({ code: "path_protected" }));
  expect(read("ordinary.md")).toMatchObject({ content: "private fixture" });
});

it.each([".credentials.json", ".claude.json"])("refuses %s in any unknown seat home and through a benign symlink", (name) => {
  write(`unknown-seat/${name}`);
  fs.symlinkSync(path.join(home, "unknown-seat", name), path.join(home, "alias.txt"));
  expect(() => read(`unknown-seat/${name}`)).toThrow(expect.objectContaining({ code: "path_protected" }));
  expect(() => read("alias.txt")).toThrow(expect.objectContaining({ code: "path_protected" }));
  const listing = localRead({ op: "list", root: "all", path: "" }) as { entries: Array<{ label: string; error?: string }> };
  expect(listing.entries.find((entry) => entry.label === "alias.txt")?.error).toContain("protected");
});

it.each(["CODEX_HOME", "CLAUDE_CONFIG_DIR", "OPENRIG_PDA_TOKEN_FILE", "OPENRIG_PI_OPERATOR_LOGIN_DIR"])("refuses a relative or empty %s instead of dropping it", (key) => {
  write("ordinary.md");
  for (const value of ["relative", ""]) {
    vi.stubEnv(key, value);
    expect(() => read("ordinary.md"), `${key}=${value}`).toThrow(key);
  }
});
