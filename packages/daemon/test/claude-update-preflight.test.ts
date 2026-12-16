import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { claudeManagedSettingsDir, claudeSettingsGitRoots, preflightClaudeUpdateSettings } from "./helpers/claude-update-preflight.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "p94rw-settings-"))); roots.push(root);
  const home = path.join(root, "home"), workspaceDir = path.join(root, "work"), managedDir = path.join(root, "managed");
  const gitRoot = path.join(root, "git-root"), mainWorktreeRoot = path.join(root, "main-root");
  for (const p of [home, workspaceDir, managedDir, gitRoot, mainWorktreeRoot]) mkdirSync(p, { recursive: true });
  const opts = { home, workspaceDir, managedDir, gitRoot, mainWorktreeRoot };
  const write = (p: string, value: unknown) => { mkdirSync(path.dirname(p), { recursive: true }); writeFileSync(p, JSON.stringify(value)); };
  return { root, ...opts, opts, write };
}

describe("p94rw: Claude update settings preflight", () => {
  it.each([
    ["user", (f: ReturnType<typeof fixture>) => path.join(f.home, ".claude", "settings.json")],
    ["project", (f: ReturnType<typeof fixture>) => path.join(f.workspaceDir, ".claude", "settings.json")],
    ["local", (f: ReturnType<typeof fixture>) => path.join(f.workspaceDir, ".claude", "settings.local.json")],
    ["repository local", (f: ReturnType<typeof fixture>) => path.join(f.gitRoot, ".claude", "settings.local.json")],
    ["main worktree local", (f: ReturnType<typeof fixture>) => path.join(f.mainWorktreeRoot, ".claude", "settings.local.json")],
    ["managed", (f: ReturnType<typeof fixture>) => path.join(f.managedDir, "managed-settings.json")],
    ["managed drop-in", (f: ReturnType<typeof fixture>) => path.join(f.managedDir, "managed-settings.d", "10-policy.json")],
  ])("refuses a conflicting %s setting without exposing unrelated values", (_label, target) => {
    const f = fixture(); f.write(target(f), { env: { DISABLE_UPDATES: "0", SECRET_TOKEN: "private-marker" } });
    let message = "";
    try { preflightClaudeUpdateSettings(f.opts); } catch (error) { message = error instanceof Error ? error.message : String(error); }
    expect(message).toMatch(/DISABLE_UPDATES/); expect(message).toContain(target(f)); expect(message).not.toContain("private-marker");
  });
  it("refuses an uppercase JSON managed drop-in and names its path without exposing values", () => {
    const f = fixture(); const target = path.join(f.managedDir, "managed-settings.d", "10-policy.JSON");
    f.write(target, { env: { DISABLE_UPDATES: "0", SECRET_TOKEN: "private-marker" } });
    let message = "";
    try { preflightClaudeUpdateSettings(f.opts); } catch (error) { message = error instanceof Error ? error.message : String(error); }
    expect(message).toContain(target); expect(message).toContain("DISABLE_UPDATES"); expect(message).not.toContain("private-marker");
  });
  it("accepts absent sources and the explicit disabling value", () => {
    const f = fixture(); f.write(path.join(f.workspaceDir, ".claude", "settings.json"), { env: { DISABLE_UPDATES: "1", SECRET_TOKEN: "private-marker" } });
    expect(() => { preflightClaudeUpdateSettings(f.opts); }).not.toThrow();
  });
  it.each(["0", "false", "", 0, false, null])("refuses a disabling switch value other than the literal string 1", (value) => {
    const f = fixture(); f.write(path.join(f.home, ".claude", "settings.json"), { env: { DISABLE_UPDATES: value } });
    expect(() => { preflightClaudeUpdateSettings(f.opts); }).toThrow(/DISABLE_UPDATES/);
  });
  it("checks an explicit Claude config directory", () => {
    const f = fixture(); const configDir = path.join(f.root, "selected-config");
    f.write(path.join(configDir, "settings.json"), { env: { DISABLE_UPDATES: "0" } });
    expect(() => { preflightClaudeUpdateSettings({ ...f.opts, configDir }); }).toThrow(/DISABLE_UPDATES/);
  });
  it("refuses malformed local settings without including their contents", () => {
    const f = fixture(); const target = path.join(f.home, ".claude", "settings.json"); mkdirSync(path.dirname(target), { recursive: true }); writeFileSync(target, '{"private-marker":');
    expect(() => { preflightClaudeUpdateSettings(f.opts); }).toThrow(/settings/);
    try { preflightClaudeUpdateSettings(f.opts); } catch (error) { expect(String(error)).toContain(target); expect(String(error)).not.toContain("private-marker"); }
  });
  it("resolves the main checkout local settings for a Git worktree", () => {
    const f = fixture();
    const main = path.join(f.root, "main "), worktree = path.join(f.root, "linked ");
    mkdirSync(main);
    const git = (cwd: string, args: string[]) => execFileSync("git", args, {
      cwd, timeout: 10000, stdio: "ignore",
      env: { PATH: process.env["PATH"], HOME: f.home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
    });
    git(main, ["init", "-q"]);
    git(main, ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "fixture"]);
    git(main, ["worktree", "add", "--detach", "-q", worktree]);
    const roots = claudeSettingsGitRoots(worktree);
    expect(roots.gitRoot).toBe(worktree);
    expect(roots.mainWorktreeRoot).toBe(main);
    const nested = path.join(worktree, "nested"); mkdirSync(nested);
    expect(claudeSettingsGitRoots(nested)).toEqual(roots);
    f.write(path.join(main, ".claude", "settings.local.json"), { env: { DISABLE_UPDATES: "0" } });
    expect(() => { preflightClaudeUpdateSettings({ home: f.home, workspaceDir: worktree, managedDir: f.managedDir, ...roots }); }).toThrow(/DISABLE_UPDATES/);
  });
  it("selects documented file-based managed paths and refuses unsupported platforms", () => {
    expect(claudeManagedSettingsDir("linux")).toBe("/etc/claude-code");
    expect(claudeManagedSettingsDir("darwin")).toBe("/Library/Application Support/ClaudeCode");
    expect(() => claudeManagedSettingsDir("win32")).toThrow(/platform/);
  });
});
